import asyncio
from collections import OrderedDict
import hashlib
import logging
import os
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

logger = logging.getLogger("whiteboard_tutor.db")

DEFAULT_DAILY_CREDITS = 15
DEFAULT_GUEST_CREDITS = 3
CREDITS_RESET_WINDOW = timedelta(hours=24)

USER_PDFS_BUCKET = "user-pdfs"
MAX_USER_LECTURES = 50
MAX_USER_SESSIONS = 100

_PROFILE_SELECT_V2 = (
    "id, email, daily_credits, credits_reset_at, plan, pro_expires_at"
)
_PROFILE_SELECT_V1 = (
    "id, email, daily_credits, credits_reset_at"
)

_LECTURE_SELECT_V2 = (
    "id, user_id, file_hash, title, total_pages, storage_path, file_size_bytes, created_at"
)
_LECTURE_SELECT_V1 = (
    "id, user_id, file_hash, title, total_pages, created_at"
)


class _BoundedTTLCache:
    """Bounded LRU+TTL cache to prevent unbounded memory growth in fallback paths."""

    def __init__(self, max_size: int = 2048, ttl_seconds: float = 86400.0) -> None:
        self.max_size = max(1, int(max_size))
        self.ttl_seconds = max(1.0, float(ttl_seconds))
        self._store: OrderedDict[str, tuple[float, Any]] = OrderedDict()

    def _purge_expired(self, now: float) -> None:
        expired = [k for k, (exp, _) in self._store.items() if exp <= now]
        for k in expired:
            self._store.pop(k, None)

    def get(self, key: str, default: Any = None) -> Any:
        entry = self._store.get(key)
        if entry is None:
            return default
        expires_at, value = entry
        if expires_at <= time.monotonic():
            self._store.pop(key, None)
            return default
        self._store.move_to_end(key)
        return value

    def set(self, key: str, value: Any) -> None:
        now = time.monotonic()
        self._store[key] = (now + self.ttl_seconds, value)
        self._store.move_to_end(key)
        if len(self._store) > self.max_size:
            self._purge_expired(now)
            while len(self._store) > self.max_size:
                self._store.popitem(last=False)

    def delete(self, key: str) -> None:
        self._store.pop(key, None)

    def __contains__(self, key: str) -> bool:
        entry = self._store.get(key)
        if entry is None:
            return False
        expires_at, _ = entry
        if expires_at <= time.monotonic():
            self._store.pop(key, None)
            return False
        return True

    def __len__(self) -> int:
        self._purge_expired(time.monotonic())
        return len(self._store)


# Bounded, lock-protected in-memory fallbacks so credit enforcement still works
# gracefully even before supabase_stage18_auth.sql is executed or when Supabase is offline.
_mem_profiles = _BoundedTTLCache(max_size=2048, ttl_seconds=86400)
_mem_guest_trials = _BoundedTTLCache(max_size=2048, ttl_seconds=86400)
_mem_lock = asyncio.Lock()

try:
    from supabase import Client, create_client
except ImportError:  # pragma: no cover - handled gracefully if package not installed yet
    Client = Any  # type: ignore[misc, assignment]
    create_client = None  # type: ignore[assignment]

_supabase_client: Optional[Client] = None


def get_supabase_credentials() -> tuple[str, str]:
    url = os.getenv("SUPABASE_URL", "").strip().rstrip("/")
    key = (
        os.getenv("SUPABASE_SERVICE_ROLE_KEY", "").strip()
        or os.getenv("SUPABASE_KEY", "").strip()
        or os.getenv("SUPABASE_ANON_KEY", "").strip()
    )
    return url, key


def _get_supabase_credentials() -> tuple[str, str]:
    return get_supabase_credentials()


def init_supabase() -> bool:
    """Initialize the shared Supabase client from environment variables."""
    global _supabase_client
    url, key = _get_supabase_credentials()

    if not url or not key:
        _supabase_client = None
        logger.warning(
            "SUPABASE_URL or SUPABASE_KEY is not set; running without Supabase caching/RAG."
        )
        return False

    if create_client is None:
        _supabase_client = None
        logger.warning(
            "supabase package is not installed; run 'pip install -r requirements.txt' to enable caching/RAG."
        )
        return False

    try:
        _supabase_client = create_client(url, key)
        logger.info("Supabase client initialized | url=%s", url)
        return True
    except Exception as exc:
        _supabase_client = None
        logger.error("Failed to initialize Supabase client: %s", exc)
        return False


def close_supabase() -> None:
    """Release the shared Supabase client reference during shutdown."""
    global _supabase_client
    _supabase_client = None


def is_configured() -> bool:
    """Return True when the Supabase client is initialized and ready."""
    return _supabase_client is not None


def _format_pgvector(embedding: list[float]) -> str:
    """Serialize a Python float vector into pgvector text format: [0.1,0.2,...]."""
    return "[" + ",".join(f"{float(v):.8f}" for v in embedding) + "]"


# ---------------------------------------------------------------------------
# Stage 18/19: User Profiles, Atomic Daily Credits (15 / 24h), & Guest Trials
# ---------------------------------------------------------------------------
def _parse_iso_dt(value: Any) -> Optional[datetime]:
    if not value:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    try:
        raw = str(value).strip().replace("Z", "+00:00")
        dt = datetime.fromisoformat(raw)
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except Exception:
        return None


def hash_activation_code(code: str) -> str:
    """Normalize (strip + uppercase) and SHA-256 hash an activation code for DB lookup."""
    return hashlib.sha256((code or "").strip().upper().encode("utf-8")).hexdigest()


def _resolve_effective_plan(
    raw_plan: Any,
    pro_expires_at: Any,
    now: Optional[datetime] = None,
) -> tuple[str, Optional[str]]:
    """
    Resolve effective plan ('free' | 'pro') and normalized pro_expires_at ISO string.
    Returns ('pro', iso_str) strictly when raw_plan == 'pro' and pro_expires_at > now.
    """
    ref_now = now if now is not None else datetime.now(timezone.utc)
    if ref_now.tzinfo is None:
        ref_now = ref_now.replace(tzinfo=timezone.utc)

    dt = _parse_iso_dt(pro_expires_at)
    if dt is not None:
        pro_expires_str: Optional[str] = dt.isoformat()
    elif isinstance(pro_expires_at, str) and pro_expires_at.strip():
        pro_expires_str = pro_expires_at.strip()
    else:
        pro_expires_str = None

    if str(raw_plan or "").strip().lower() == "pro" and dt is not None and dt > ref_now:
        return "pro", pro_expires_str
    return "free", pro_expires_str


def _clamp_credits(value: Any, max_credits: int) -> int:
    try:
        parsed = int(0 if value is None else value)
    except (TypeError, ValueError):
        parsed = 0
    return max(0, min(max(0, int(max_credits)), parsed))


def _normalize_dev_key(ip_key: str, dev_key: Optional[str]) -> Optional[str]:
    if not isinstance(dev_key, str):
        return None
    cleaned = dev_key.strip()
    if not cleaned or cleaned == ip_key:
        return None
    return cleaned


def _extract_rpc_row(data: Any) -> Optional[dict[str, Any]]:
    if isinstance(data, list):
        return dict(data[0]) if data and isinstance(data[0], dict) else None
    if isinstance(data, dict):
        return dict(data)
    return None


def _extract_rpc_int(data: Any) -> Optional[int]:
    if isinstance(data, bool):
        return None
    if isinstance(data, (int, float)):
        return int(data)
    if isinstance(data, str) and data.strip():
        try:
            return int(data.strip())
        except ValueError:
            return None
    if isinstance(data, list) and data:
        return _extract_rpc_int(data[0])
    if isinstance(data, dict) and data:
        first_val = next(iter(data.values()))
        return _extract_rpc_int(first_val)
    return None


async def get_or_reset_user_profile(
    user_id: str,
    email: Optional[str] = None,
    max_daily_credits: int = DEFAULT_DAILY_CREDITS,
) -> dict[str, Any]:
    """
    Fetch or auto-provision public.profiles for user_id, resetting daily_credits to
    max_daily_credits whenever >= 24h have elapsed since credits_reset_at.
    Clamps daily_credits to [0, max_daily_credits] on read and resolves effective
    subscription tier ('free' | 'pro') against pro_expires_at.
    Falls back cleanly to locked, bounded in-memory tracking if Postgres isn't ready.
    """
    now = datetime.now(timezone.utc)
    now_iso = now.isoformat()
    max_cap = max(0, int(max_daily_credits))

    async def _mem_get_or_reset() -> dict[str, Any]:
        async with _mem_lock:
            prof = _mem_profiles.get(user_id)
            if prof is None:
                prof = {
                    "id": user_id,
                    "email": email,
                    "daily_credits": max_cap,
                    "credits_reset_at": now_iso,
                    "plan": "free",
                    "pro_expires_at": None,
                }
                _mem_profiles.set(user_id, dict(prof))
                return dict(prof)
            prof = dict(prof)
            reset_dt = _parse_iso_dt(prof.get("credits_reset_at"))
            if reset_dt is None or (now - reset_dt) >= CREDITS_RESET_WINDOW:
                prof["daily_credits"] = max_cap
                prof["credits_reset_at"] = now_iso
            else:
                prof["daily_credits"] = _clamp_credits(prof.get("daily_credits"), max_cap)
            if email and not prof.get("email"):
                prof["email"] = email
            effective_plan, pro_expires_at_iso = _resolve_effective_plan(
                prof.get("plan"), prof.get("pro_expires_at"), now=now
            )
            prof["plan"] = effective_plan
            prof["pro_expires_at"] = pro_expires_at_iso
            _mem_profiles.set(user_id, dict(prof))
            return prof

    if _supabase_client is None:
        return await _mem_get_or_reset()

    def _sync() -> dict[str, Any]:
        resp = None
        for cols in (_PROFILE_SELECT_V2, _PROFILE_SELECT_V1):
            try:
                resp = (
                    _supabase_client.table("profiles")
                    .select(cols)
                    .eq("id", user_id)
                    .limit(1)
                    .execute()
                )
                break
            except Exception:
                if cols == _PROFILE_SELECT_V1:
                    raise
        rows = (resp.data if resp is not None else None) or []
        if not rows:
            new_row = {
                "id": user_id,
                "email": email,
                "daily_credits": max_cap,
                "credits_reset_at": now_iso,
                "updated_at": now_iso,
            }
            _supabase_client.table("profiles").upsert(
                new_row, on_conflict="id"
            ).execute()
            return {
                "id": user_id,
                "email": email,
                "daily_credits": max_cap,
                "credits_reset_at": now_iso,
                "plan": "free",
                "pro_expires_at": None,
            }

        row = dict(rows[0])
        reset_dt = _parse_iso_dt(row.get("credits_reset_at"))
        current_credits = row.get("daily_credits")
        needs_reset = (
            current_credits is None
            or reset_dt is None
            or (now - reset_dt) >= CREDITS_RESET_WINDOW
        )
        if needs_reset:
            _supabase_client.table("profiles").update(
                {
                    "daily_credits": max_cap,
                    "credits_reset_at": now_iso,
                    "updated_at": now_iso,
                    **({"email": email} if email else {}),
                }
            ).eq("id", user_id).execute()
            row["daily_credits"] = max_cap
            row["credits_reset_at"] = now_iso
            if email:
                row["email"] = email

        effective_plan, pro_expires_at_iso = _resolve_effective_plan(
            row.get("plan"), row.get("pro_expires_at"), now=now
        )
        return {
            "id": user_id,
            "email": row.get("email") or email,
            "daily_credits": _clamp_credits(row.get("daily_credits"), max_cap),
            "credits_reset_at": row.get("credits_reset_at") or now_iso,
            "plan": effective_plan,
            "pro_expires_at": pro_expires_at_iso,
        }

    try:
        prof = await asyncio.to_thread(_sync)
        async with _mem_lock:
            _mem_profiles.set(user_id, dict(prof))
        return prof
    except Exception as exc:
        logger.warning("Supabase profiles lookup failed (using memory fallback): %s", exc)
        return await _mem_get_or_reset()


async def redeem_activation_code(
    code: str,
    user_id: str,
    email: Optional[str] = None,
) -> dict[str, Any]:
    """
    Atomically redeem a hashed activation code via Postgres RPC `redeem_activation_code`.
    Never logs raw activation codes. Updates `_mem_profiles` cache on success.
    """
    if _supabase_client is None or not user_id:
        return {
            "success": False,
            "status_code": "SERVICE_UNAVAILABLE",
            "plan": "free",
            "pro_expires_at": None,
        }

    if not isinstance(code, str) or not code.strip():
        return {
            "success": False,
            "status_code": "INVALID_CODE",
            "plan": "free",
            "pro_expires_at": None,
        }

    code_hash = hash_activation_code(code)

    def _rpc() -> dict[str, Any]:
        resp = _supabase_client.rpc(
            "redeem_activation_code",
            {
                "p_code_hash": code_hash,
                "p_user_id": user_id,
                "p_email": email,
            },
        ).execute()
        row = _extract_rpc_row(resp.data)
        if row is None or "success" not in row or "status_code" not in row:
            raise ValueError(f"Unexpected redeem_activation_code RPC payload: {resp.data!r}")

        success = bool(row.get("success"))
        status_code = str(row.get("status_code") or ("OK" if success else "INVALID_CODE"))

        raw_expires = row.get("pro_expires_at")
        parsed_expires = _parse_iso_dt(raw_expires)
        if parsed_expires is not None:
            pro_expires_str: Optional[str] = parsed_expires.isoformat()
        elif isinstance(raw_expires, str) and raw_expires.strip():
            pro_expires_str = raw_expires.strip()
        else:
            pro_expires_str = None

        raw_plan = str(row.get("plan") or "free").strip().lower()
        resolved_plan = "pro" if (success and raw_plan == "pro") else "free"
        return {
            "success": success,
            "status_code": status_code,
            "plan": resolved_plan,
            "pro_expires_at": pro_expires_str if success else None,
        }

    try:
        result = await asyncio.to_thread(_rpc)
    except Exception as exc:
        logger.warning("Supabase redeem_activation_code RPC failed: %s", exc)
        return {
            "success": False,
            "status_code": "SERVICE_UNAVAILABLE",
            "plan": "free",
            "pro_expires_at": None,
        }

    if result["success"]:
        now_iso = datetime.now(timezone.utc).isoformat()
        async with _mem_lock:
            existing = _mem_profiles.get(user_id)
            if isinstance(existing, dict):
                prof_snapshot = dict(existing)
            else:
                prof_snapshot = {
                    "id": user_id,
                    "email": email,
                    "daily_credits": DEFAULT_DAILY_CREDITS,
                    "credits_reset_at": now_iso,
                }
            prof_snapshot["id"] = user_id
            if email and not prof_snapshot.get("email"):
                prof_snapshot["email"] = email
            prof_snapshot["plan"] = result["plan"]
            prof_snapshot["pro_expires_at"] = result["pro_expires_at"]
            _mem_profiles.set(user_id, prof_snapshot)

    return result


async def update_user_credits(
    user_id: str,
    new_credits: int,
    max_daily_credits: int = DEFAULT_DAILY_CREDITS,
) -> int:
    clamped = _clamp_credits(new_credits, max_daily_credits)
    now_iso = datetime.now(timezone.utc).isoformat()
    async with _mem_lock:
        existing = _mem_profiles.get(user_id)
        if existing is not None:
            updated = dict(existing)
            updated["daily_credits"] = clamped
            _mem_profiles.set(user_id, updated)

    if _supabase_client is None:
        return clamped

    def _update() -> int:
        _supabase_client.table("profiles").update(
            {"daily_credits": clamped, "updated_at": now_iso}
        ).eq("id", user_id).execute()
        return clamped

    try:
        return await asyncio.to_thread(_update)
    except Exception as exc:
        logger.warning("Supabase update_user_credits failed (kept in memory): %s", exc)
        return clamped


async def consume_user_credits(
    user_id: str,
    cost: int,
    email: Optional[str] = None,
    max_daily_credits: int = DEFAULT_DAILY_CREDITS,
) -> tuple[bool, int, Optional[str]]:
    """
    Atomically check, reset (if >=24h elapsed), and deduct `cost` credits for `user_id`.
    Uses row-locked Postgres RPC `consume_user_credits`, falling back to locked
    `_BoundedTTLCache` if Supabase is unconfigured or the RPC fails.
    """
    max_cap = max(0, int(max_daily_credits))
    cost_int = int(cost)

    async def _mem_consume() -> tuple[bool, int, Optional[str]]:
        now = datetime.now(timezone.utc)
        now_iso = now.isoformat()
        async with _mem_lock:
            prof = _mem_profiles.get(user_id)
            if prof is None:
                prof = {
                    "id": user_id,
                    "email": email,
                    "daily_credits": max_cap,
                    "credits_reset_at": now_iso,
                    "plan": "free",
                    "pro_expires_at": None,
                }
            else:
                prof = dict(prof)
                reset_dt = _parse_iso_dt(prof.get("credits_reset_at"))
                if reset_dt is None or (now - reset_dt) >= CREDITS_RESET_WINDOW:
                    prof["daily_credits"] = max_cap
                    prof["credits_reset_at"] = now_iso
                else:
                    prof["daily_credits"] = _clamp_credits(prof.get("daily_credits"), max_cap)
                if email and not prof.get("email"):
                    prof["email"] = email

            current = _clamp_credits(prof.get("daily_credits"), max_cap)
            reset_at = prof.get("credits_reset_at") or now_iso

            if cost_int <= 0:
                prof["daily_credits"] = current
                _mem_profiles.set(user_id, prof)
                return True, current, reset_at

            if current < cost_int:
                prof["daily_credits"] = current
                _mem_profiles.set(user_id, prof)
                return False, current, reset_at

            remaining = current - cost_int
            prof["daily_credits"] = remaining
            _mem_profiles.set(user_id, prof)
            return True, remaining, reset_at

    if _supabase_client is None:
        return await _mem_consume()

    def _rpc() -> tuple[bool, int, Optional[str]]:
        resp = _supabase_client.rpc(
            "consume_user_credits",
            {
                "p_user_id": user_id,
                "p_cost": cost_int,
                "p_email": email,
                "p_max_credits": max_cap,
            },
        ).execute()
        row = _extract_rpc_row(resp.data)
        if row is None or "allowed" not in row or "remaining_credits" not in row:
            raise ValueError(f"Unexpected consume_user_credits RPC payload: {resp.data!r}")
        allowed = bool(row["allowed"])
        remaining = _clamp_credits(row["remaining_credits"], max_cap)
        reset_at_raw = row.get("credits_reset_at")
        reset_at = str(reset_at_raw) if reset_at_raw is not None else None
        return allowed, remaining, reset_at

    try:
        allowed, remaining, reset_at = await asyncio.to_thread(_rpc)
        async with _mem_lock:
            existing = _mem_profiles.get(user_id)
            prof_snapshot = dict(existing) if isinstance(existing, dict) else {"id": user_id}
            prof_snapshot["id"] = user_id
            if email and not prof_snapshot.get("email"):
                prof_snapshot["email"] = email
            prof_snapshot["daily_credits"] = remaining
            if reset_at is not None:
                prof_snapshot["credits_reset_at"] = reset_at
            _mem_profiles.set(user_id, prof_snapshot)
        return allowed, remaining, reset_at
    except Exception as exc:
        logger.warning("Supabase consume_user_credits RPC failed (using memory fallback): %s", exc)
        return await _mem_consume()


async def refund_user_credits(
    user_id: str,
    amount: int,
    max_daily_credits: int = DEFAULT_DAILY_CREDITS,
) -> int:
    """
    Atomically refund `amount` credits to `user_id`, clamped to [0, max_daily_credits].
    Uses Postgres RPC `refund_user_credits`, falling back to locked `_BoundedTTLCache`.
    """
    max_cap = max(0, int(max_daily_credits))
    refund_amount = max(0, int(amount))

    async def _mem_refund() -> int:
        async with _mem_lock:
            existing = _mem_profiles.get(user_id)
            if existing is None:
                return _clamp_credits(refund_amount, max_cap)
            prof = dict(existing)
            current = _clamp_credits(prof.get("daily_credits"), max_cap)
            updated = _clamp_credits(current + refund_amount, max_cap)
            prof["daily_credits"] = updated
            _mem_profiles.set(user_id, prof)
            return updated

    if _supabase_client is None:
        return await _mem_refund()

    def _rpc() -> int:
        resp = _supabase_client.rpc(
            "refund_user_credits",
            {
                "p_user_id": user_id,
                "p_amount": refund_amount,
                "p_max_credits": max_cap,
            },
        ).execute()
        val = _extract_rpc_int(resp.data)
        if val is None:
            raise ValueError(f"Unexpected refund_user_credits RPC payload: {resp.data!r}")
        return _clamp_credits(val, max_cap)

    try:
        updated = await asyncio.to_thread(_rpc)
        async with _mem_lock:
            existing = _mem_profiles.get(user_id)
            if isinstance(existing, dict):
                prof_snapshot = dict(existing)
                prof_snapshot["daily_credits"] = updated
                _mem_profiles.set(user_id, prof_snapshot)
        return updated
    except Exception as exc:
        logger.warning("Supabase refund_user_credits RPC failed (using memory fallback): %s", exc)
        return await _mem_refund()


async def get_guest_trial_remaining(
    ip_key: str,
    dev_key: Optional[str] = None,
    max_ip_credits: int = DEFAULT_GUEST_CREDITS,
    max_dev_credits: int = DEFAULT_GUEST_CREDITS,
) -> int:
    """
    Strictly read-only lookup of remaining guest trial credits across IP and optional
    device keys. Never inserts rows into Supabase or in-memory cache on read.
    Returns min(ip_remaining, dev_remaining).
    """
    max_ip = max(0, int(max_ip_credits))
    max_dev = max(0, int(max_dev_credits))
    norm_ip = (ip_key or "").strip()
    norm_dev = _normalize_dev_key(norm_ip, dev_key)

    if not norm_ip and not norm_dev:
        return max_ip

    async def _mem_read() -> int:
        async with _mem_lock:
            ip_used = int(_mem_guest_trials.get(norm_ip, 0) or 0) if norm_ip else 0
            ip_rem = max(0, max_ip - max(0, ip_used))
            if norm_dev:
                dev_used = int(_mem_guest_trials.get(norm_dev, 0) or 0)
                dev_rem = max(0, max_dev - max(0, dev_used))
                return min(ip_rem, dev_rem)
            return ip_rem

    if _supabase_client is None:
        return await _mem_read()

    keys = [k for k in (norm_ip, norm_dev) if k]

    def _query() -> int:
        resp = (
            _supabase_client.table("guest_trials")
            .select("guest_id, credits_used")
            .in_("guest_id", keys)
            .execute()
        )
        rows = resp.data or []
        used_by_key: dict[str, int] = {}
        for row in rows:
            gid = row.get("guest_id")
            if isinstance(gid, str):
                used_by_key[gid] = max(0, int(row.get("credits_used") or 0))
        ip_rem = max(0, max_ip - used_by_key.get(norm_ip, 0)) if norm_ip else max_ip
        if norm_dev:
            dev_rem = max(0, max_dev - used_by_key.get(norm_dev, 0))
            return min(ip_rem, dev_rem)
        return ip_rem

    try:
        return await asyncio.to_thread(_query)
    except Exception as exc:
        logger.warning("Supabase guest_trials read failed (memory fallback): %s", exc)
        return await _mem_read()


async def consume_guest_credits(
    ip_key: str,
    dev_key: Optional[str] = None,
    cost: int = 1,
    max_ip_credits: int = DEFAULT_GUEST_CREDITS,
    max_dev_credits: int = DEFAULT_GUEST_CREDITS,
) -> tuple[bool, int]:
    """
    Atomically check and consume guest trial credits across `ip_key` (checked/locked first)
    and optional `dev_key`. Never inserts `dev_key` if `ip_key` is already exhausted.
    """
    max_ip = max(0, int(max_ip_credits))
    max_dev = max(0, int(max_dev_credits))
    cost_int = int(cost)
    norm_ip = (ip_key or "").strip()
    norm_dev = _normalize_dev_key(norm_ip, dev_key)

    if not norm_ip:
        return False, 0

    async def _mem_consume() -> tuple[bool, int]:
        async with _mem_lock:
            ip_used = max(0, int(_mem_guest_trials.get(norm_ip, 0) or 0))
            ip_rem = max(0, max_ip - ip_used)
            if (cost_int > 0 and ip_rem < cost_int) or (cost_int <= 0 and ip_rem <= 0):
                # Do NOT touch or insert norm_dev when IP is exhausted
                return False, ip_rem

            dev_used = 0
            dev_rem = max_dev
            if norm_dev:
                dev_used = max(0, int(_mem_guest_trials.get(norm_dev, 0) or 0))
                dev_rem = max(0, max_dev - dev_used)
                if (cost_int > 0 and dev_rem < cost_int) or (cost_int <= 0 and dev_rem <= 0):
                    return False, min(ip_rem, dev_rem)

            if cost_int <= 0:
                return True, (min(ip_rem, dev_rem) if norm_dev else ip_rem)

            new_ip_used = ip_used + cost_int
            _mem_guest_trials.set(norm_ip, new_ip_used)
            new_ip_rem = max(0, max_ip - new_ip_used)

            if norm_dev:
                new_dev_used = dev_used + cost_int
                _mem_guest_trials.set(norm_dev, new_dev_used)
                new_dev_rem = max(0, max_dev - new_dev_used)
                return True, min(new_ip_rem, new_dev_rem)

            return True, new_ip_rem

    if _supabase_client is None:
        return await _mem_consume()

    def _rpc() -> tuple[bool, int]:
        resp = _supabase_client.rpc(
            "consume_guest_credits",
            {
                "p_ip_key": norm_ip,
                "p_dev_key": norm_dev,
                "p_cost": cost_int,
                "p_max_ip_credits": max_ip,
                "p_max_dev_credits": max_dev,
            },
        ).execute()
        row = _extract_rpc_row(resp.data)
        if row is None or "allowed" not in row or "remaining_credits" not in row:
            raise ValueError(f"Unexpected consume_guest_credits RPC payload: {resp.data!r}")
        return bool(row["allowed"]), max(0, int(row["remaining_credits"]))

    try:
        return await asyncio.to_thread(_rpc)
    except Exception as exc:
        logger.warning("Supabase consume_guest_credits RPC failed (using memory fallback): %s", exc)
        return await _mem_consume()


async def refund_guest_credits(
    ip_key: str,
    dev_key: Optional[str] = None,
    amount: int = 1,
    max_ip_credits: int = DEFAULT_GUEST_CREDITS,
    max_dev_credits: int = DEFAULT_GUEST_CREDITS,
) -> int:
    """
    Atomically refund `amount` guest trial credits on `ip_key` and optional `dev_key`
    (when present), returning min(ip_remaining, dev_remaining).
    """
    max_ip = max(0, int(max_ip_credits))
    max_dev = max(0, int(max_dev_credits))
    refund_amount = max(0, int(amount))
    norm_ip = (ip_key or "").strip()
    norm_dev = _normalize_dev_key(norm_ip, dev_key)

    async def _mem_refund() -> int:
        async with _mem_lock:
            ip_rem = max_ip
            if norm_ip:
                cur_ip = _mem_guest_trials.get(norm_ip)
                if cur_ip is not None:
                    new_ip_used = max(0, int(cur_ip) - refund_amount)
                    _mem_guest_trials.set(norm_ip, new_ip_used)
                    ip_rem = max(0, max_ip - new_ip_used)

            if norm_dev:
                dev_rem = max_dev
                cur_dev = _mem_guest_trials.get(norm_dev)
                if cur_dev is not None:
                    new_dev_used = max(0, int(cur_dev) - refund_amount)
                    _mem_guest_trials.set(norm_dev, new_dev_used)
                    dev_rem = max(0, max_dev - new_dev_used)
                return min(ip_rem, dev_rem)

            return ip_rem

    if _supabase_client is None:
        return await _mem_refund()

    def _rpc() -> int:
        resp = _supabase_client.rpc(
            "refund_guest_credits",
            {
                "p_ip_key": norm_ip,
                "p_dev_key": norm_dev,
                "p_amount": refund_amount,
                "p_max_ip_credits": max_ip,
                "p_max_dev_credits": max_dev,
            },
        ).execute()
        val = _extract_rpc_int(resp.data)
        if val is None:
            raise ValueError(f"Unexpected refund_guest_credits RPC payload: {resp.data!r}")
        return max(0, val)

    try:
        return await asyncio.to_thread(_rpc)
    except Exception as exc:
        logger.warning("Supabase refund_guest_credits RPC failed (using memory fallback): %s", exc)
        return await _mem_refund()


async def set_guest_trial_used(
    guest_id: str,
    credits_used: int,
    max_credits: int = DEFAULT_GUEST_CREDITS,
) -> int:
    max_cap = max(0, int(max_credits))
    clamped_used = _clamp_credits(credits_used, max_cap)
    async with _mem_lock:
        _mem_guest_trials.set(guest_id, clamped_used)
    remaining = max(0, max_cap - clamped_used)

    if _supabase_client is None:
        return remaining

    now_iso = datetime.now(timezone.utc).isoformat()

    def _upsert() -> int:
        _supabase_client.table("guest_trials").upsert(
            {
                "guest_id": guest_id,
                "credits_used": clamped_used,
                "updated_at": now_iso,
            },
            on_conflict="guest_id",
        ).execute()
        return remaining

    try:
        return await asyncio.to_thread(_upsert)
    except Exception as exc:
        logger.warning("Supabase guest_trials write failed (kept in memory): %s", exc)
        return remaining


# ---------------------------------------------------------------------------
# Stage 20: Private Cloud PDF Storage Helpers (Bucket: user-pdfs)
# ---------------------------------------------------------------------------
def _is_valid_user_storage_path(storage_path: str, user_id: str) -> bool:
    """Validate storage_path is non-empty, free of traversal, and strictly under `<user_id>/`."""
    if not isinstance(storage_path, str) or not isinstance(user_id, str):
        return False
    uid = user_id.strip()
    if not uid or not storage_path or storage_path != storage_path.strip():
        return False
    if "/" in uid or "\\" in uid or ".." in uid or "\x00" in uid:
        return False
    if (
        storage_path.startswith("/")
        or ".." in storage_path
        or "\\" in storage_path
        or "\x00" in storage_path
    ):
        return False
    prefix = f"{uid}/"
    if not storage_path.startswith(prefix):
        return False
    remainder = storage_path[len(prefix) :]
    if not remainder or remainder.startswith("/") or "//" in remainder:
        return False
    return True


async def upload_user_pdf(
    user_id: str,
    file_hash: str,
    pdf_bytes: bytes,
) -> Optional[str]:
    """Upload a validated user PDF into private bucket `user-pdfs` under `<user_id>/<file_hash>.pdf`."""
    if _supabase_client is None or not user_id or not file_hash or not pdf_bytes:
        return None
    clean_uid = str(user_id).strip()
    clean_hash = str(file_hash).strip()
    if not clean_uid or not clean_hash or "/" in clean_hash or "\\" in clean_hash or ".." in clean_hash:
        return None
    storage_path = f"{clean_uid}/{clean_hash}.pdf"
    if not _is_valid_user_storage_path(storage_path, clean_uid):
        return None

    def _upload() -> str:
        bucket = _supabase_client.storage.from_(USER_PDFS_BUCKET)
        file_options = {"content-type": "application/pdf", "upsert": "true"}
        try:
            bucket.upload(
                path=storage_path,
                file=pdf_bytes,
                file_options=file_options,
            )
        except Exception as upload_exc:
            err_msg = str(upload_exc).lower()
            if "already exists" in err_msg or "duplicate" in err_msg or "409" in err_msg:
                bucket.update(
                    path=storage_path,
                    file=pdf_bytes,
                    file_options=file_options,
                )
            else:
                raise
        return storage_path

    try:
        return await asyncio.to_thread(_upload)
    except Exception as exc:
        logger.warning("Supabase upload_user_pdf failed: %s", exc)
        return None


async def download_user_pdf(
    storage_path: str,
    expected_user_id: str,
) -> Optional[bytes]:
    """Download a private PDF from `user-pdfs` after verifying strict `<expected_user_id>/` ownership."""
    if _supabase_client is None:
        return None
    if not _is_valid_user_storage_path(storage_path, expected_user_id):
        logger.warning(
            "Rejected download_user_pdf for invalid/unowned storage_path=%r user_id=%r",
            storage_path,
            expected_user_id,
        )
        return None

    def _download() -> Optional[bytes]:
        data = _supabase_client.storage.from_(USER_PDFS_BUCKET).download(storage_path)
        if isinstance(data, (bytes, bytearray)):
            return bytes(data)
        return None

    try:
        return await asyncio.to_thread(_download)
    except Exception as exc:
        logger.warning("Supabase download_user_pdf failed: %s", exc)
        return None


async def delete_user_pdf(
    storage_path: str,
    expected_user_id: str,
) -> bool:
    """Remove a private PDF from `user-pdfs` after verifying strict `<expected_user_id>/` ownership."""
    if _supabase_client is None:
        return False
    if not _is_valid_user_storage_path(storage_path, expected_user_id):
        logger.warning(
            "Rejected delete_user_pdf for invalid/unowned storage_path=%r user_id=%r",
            storage_path,
            expected_user_id,
        )
        return False

    def _remove() -> bool:
        _supabase_client.storage.from_(USER_PDFS_BUCKET).remove([storage_path])
        return True

    try:
        return await asyncio.to_thread(_remove)
    except Exception as exc:
        logger.warning("Supabase delete_user_pdf failed: %s", exc)
        return False


# ---------------------------------------------------------------------------
# Lectures CRUD (Strictly Isolated per user_id)
# ---------------------------------------------------------------------------
def _select_lecture_row_sync(filters: dict[str, Any]) -> Optional[dict[str, Any]]:
    """Select a single lecture row trying Stage 20 columns first, with Stage 18 fallback."""
    for cols in (_LECTURE_SELECT_V2, _LECTURE_SELECT_V1):
        try:
            query = _supabase_client.table("lectures").select(cols)
            for col, val in filters.items():
                query = query.eq(col, val)
            resp = query.limit(1).execute()
            rows = resp.data or []
            return rows[0] if rows else None
        except Exception:
            if cols == _LECTURE_SELECT_V1:
                raise
    return None


async def get_lecture_by_hash(
    file_hash: str,
    user_id: Optional[str] = None,
) -> Optional[dict[str, Any]]:
    if _supabase_client is None or not user_id:
        return None

    def _query() -> Optional[dict[str, Any]]:
        return _select_lecture_row_sync({"file_hash": file_hash, "user_id": user_id})

    try:
        return await asyncio.to_thread(_query)
    except Exception as exc:
        logger.warning("Supabase get_lecture_by_hash failed: %s", exc)
        return None


async def create_or_get_lecture(
    file_hash: str,
    title: str,
    total_pages: int,
    user_id: Optional[str] = None,
    storage_path: Optional[str] = None,
    file_size_bytes: Optional[int] = None,
) -> Optional[dict[str, Any]]:
    """Insert a user-isolated lecture record or fetch the existing one for (user_id, file_hash)."""
    if _supabase_client is None or not user_id:
        return None

    base_payload: dict[str, Any] = {
        "user_id": user_id,
        "file_hash": file_hash,
        "title": title,
        "total_pages": total_pages,
    }
    full_payload = dict(base_payload)
    if storage_path is not None and _is_valid_user_storage_path(storage_path, user_id):
        full_payload["storage_path"] = storage_path
    if file_size_bytes is not None:
        full_payload["file_size_bytes"] = max(0, int(file_size_bytes))

    def _upsert() -> Optional[dict[str, Any]]:
        try:
            resp = (
                _supabase_client.table("lectures")
                .upsert(full_payload, on_conflict="user_id,file_hash")
                .execute()
            )
        except Exception:
            if full_payload == base_payload:
                raise
            # Graceful fallback if Stage 20 migration columns haven't been applied yet
            resp = (
                _supabase_client.table("lectures")
                .upsert(base_payload, on_conflict="user_id,file_hash")
                .execute()
            )
        rows = resp.data or []
        if rows:
            return rows[0]
        return _select_lecture_row_sync({"file_hash": file_hash, "user_id": user_id})

    try:
        return await asyncio.to_thread(_upsert)
    except Exception as exc:
        logger.warning("Supabase create_or_get_lecture failed: %s", exc)
        return None


async def update_lecture_storage_path(
    lecture_id: str,
    user_id: str,
    storage_path: str,
    file_size_bytes: Optional[int] = None,
) -> bool:
    """Attach a validated private storage_path (and optional size) to an owned lecture row."""
    if (
        _supabase_client is None
        or not lecture_id
        or not user_id
        or not _is_valid_user_storage_path(storage_path, user_id)
    ):
        return False

    update_payload: dict[str, Any] = {"storage_path": storage_path}
    if file_size_bytes is not None:
        update_payload["file_size_bytes"] = max(0, int(file_size_bytes))

    def _update() -> bool:
        resp = (
            _supabase_client.table("lectures")
            .update(update_payload)
            .eq("id", lecture_id)
            .eq("user_id", user_id)
            .execute()
        )
        return bool(resp.data)

    try:
        return await asyncio.to_thread(_update)
    except Exception as exc:
        logger.warning("Supabase update_lecture_storage_path failed: %s", exc)
        return False


async def get_lecture_by_id(
    lecture_id: str,
    user_id: str,
) -> Optional[dict[str, Any]]:
    """Fetch a single lecture strictly owned by user_id."""
    if _supabase_client is None or not lecture_id or not user_id:
        return None

    def _query() -> Optional[dict[str, Any]]:
        return _select_lecture_row_sync({"id": lecture_id, "user_id": user_id})

    try:
        return await asyncio.to_thread(_query)
    except Exception as exc:
        logger.warning("Supabase get_lecture_by_id failed: %s", exc)
        return None


async def count_user_lectures(user_id: str) -> int:
    """Return total count of lectures owned by user_id."""
    if _supabase_client is None or not user_id:
        return 0

    def _count() -> int:
        resp = (
            _supabase_client.table("lectures")
            .select("id", count="exact")
            .eq("user_id", user_id)
            .execute()
        )
        if getattr(resp, "count", None) is not None:
            return max(0, int(resp.count))
        return len(resp.data or [])

    try:
        return await asyncio.to_thread(_count)
    except Exception as exc:
        logger.warning("Supabase count_user_lectures failed: %s", exc)
        return 0


async def delete_lecture(lecture_id: str, user_id: str) -> bool:
    """Delete an owned lecture (and its private cloud PDF if present). Returns True if deleted."""
    if _supabase_client is None or not lecture_id or not user_id:
        return False

    lecture = await get_lecture_by_id(lecture_id, user_id)
    if lecture is None:
        return False

    storage_path = lecture.get("storage_path")
    if isinstance(storage_path, str) and storage_path.strip():
        await delete_user_pdf(storage_path.strip(), user_id)

    def _delete() -> bool:
        resp = (
            _supabase_client.table("lectures")
            .delete()
            .eq("id", lecture_id)
            .eq("user_id", user_id)
            .execute()
        )
        return bool(resp.data)

    try:
        return await asyncio.to_thread(_delete)
    except Exception as exc:
        logger.warning("Supabase delete_lecture failed: %s", exc)
        return False


# ---------------------------------------------------------------------------
# Lecture Chunks & Vector Similarity Search (pgvector)
# ---------------------------------------------------------------------------
async def has_lecture_chunks(lecture_id: str) -> bool:
    if _supabase_client is None:
        return False

    def _check() -> bool:
        resp = (
            _supabase_client.table("lecture_chunks")
            .select("id")
            .eq("lecture_id", lecture_id)
            .limit(1)
            .execute()
        )
        return bool(resp.data)

    try:
        return await asyncio.to_thread(_check)
    except Exception as exc:
        logger.warning("Supabase has_lecture_chunks failed: %s", exc)
        return False


async def insert_lecture_chunks(
    lecture_id: str,
    chunks: list[dict[str, Any]],
    batch_size: int = 100,
) -> int:
    """Bulk-insert embedded lecture chunks in batches. Returns number of inserted rows."""
    if _supabase_client is None or not chunks:
        return 0

    rows = [
        {
            "lecture_id": lecture_id,
            "page_number": int(item["page_number"]),
            "chunk_text": str(item["chunk_text"]),
            "embedding": _format_pgvector(item["embedding"]),
        }
        for item in chunks
    ]

    def _insert_batches() -> int:
        inserted = 0
        for start in range(0, len(rows), batch_size):
            batch = rows[start : start + batch_size]
            _supabase_client.table("lecture_chunks").insert(batch).execute()
            inserted += len(batch)
        return inserted

    try:
        return await asyncio.to_thread(_insert_batches)
    except Exception as exc:
        logger.warning("Supabase insert_lecture_chunks failed: %s", exc)
        return 0


async def match_lecture_chunks(
    lecture_id: str,
    exclude_page_number: int,
    query_embedding: list[float],
    match_count: int = 3,
    match_threshold: float = 0.25,
) -> list[dict[str, Any]]:
    """Query match_lecture_chunks RPC for top related chunks from OTHER pages of the same lecture."""
    if _supabase_client is None or not query_embedding:
        return []

    def _rpc() -> list[dict[str, Any]]:
        resp = _supabase_client.rpc(
            "match_lecture_chunks",
            {
                "query_embedding": _format_pgvector(query_embedding),
                "target_lecture_id": lecture_id,
                "exclude_page_number": exclude_page_number,
                "match_count": match_count,
                "match_threshold": match_threshold,
            },
        ).execute()
        return list(resp.data or [])

    try:
        return await asyncio.to_thread(_rpc)
    except Exception as exc:
        logger.warning("Supabase match_lecture_chunks RPC failed: %s", exc)
        return []


# ---------------------------------------------------------------------------
# Explained Pages Cache
# ---------------------------------------------------------------------------
async def get_cached_explained_page(
    lecture_id: str,
    page_number: int,
    board_mode: str,
    use_deep_model: bool,
) -> Optional[dict[str, Any]]:
    if _supabase_client is None:
        return None

    def _query() -> Optional[dict[str, Any]]:
        resp = (
            _supabase_client.table("explained_pages")
            .select(
                "id, lecture_id, page_number, board_mode, use_deep_model, "
                "plan_json, page_image_base64, slide_width, slide_height, "
                "step_audios_json, created_at"
            )
            .eq("lecture_id", lecture_id)
            .eq("page_number", page_number)
            .eq("board_mode", board_mode)
            .eq("use_deep_model", use_deep_model)
            .limit(1)
            .execute()
        )
        rows = resp.data or []
        return rows[0] if rows else None

    try:
        return await asyncio.to_thread(_query)
    except Exception as exc:
        logger.warning("Supabase get_cached_explained_page failed: %s", exc)
        return None


async def save_explained_page(
    lecture_id: str,
    page_number: int,
    board_mode: str,
    use_deep_model: bool,
    plan_json: dict[str, Any],
    page_image_base64: str,
    slide_width: int,
    slide_height: int,
    step_audios_json: list[dict[str, Any]],
) -> bool:
    if _supabase_client is None:
        return False

    def _upsert() -> bool:
        _supabase_client.table("explained_pages").upsert(
            {
                "lecture_id": lecture_id,
                "page_number": page_number,
                "board_mode": board_mode,
                "use_deep_model": use_deep_model,
                "plan_json": plan_json,
                "page_image_base64": page_image_base64,
                "slide_width": slide_width,
                "slide_height": slide_height,
                "step_audios_json": step_audios_json,
            },
            on_conflict="lecture_id,page_number,board_mode,use_deep_model",
        ).execute()
        return True

    try:
        return await asyncio.to_thread(_upsert)
    except Exception as exc:
        logger.warning("Supabase save_explained_page failed: %s", exc)
        return False


# ---------------------------------------------------------------------------
# Mobile "Recent Lectures" Listing & Direct Cached Page Retrieval
# ---------------------------------------------------------------------------
async def list_lectures_with_cached_pages(
    user_id: Optional[str] = None,
    limit: int = 30,
) -> list[dict[str, Any]]:
    """Return recent indexed lectures strictly isolated to user_id (empty list for guests)."""
    if _supabase_client is None or not user_id:
        return []

    def _query() -> list[dict[str, Any]]:
        try:
            lectures_resp = (
                _supabase_client.table("lectures")
                .select(_LECTURE_SELECT_V2)
                .eq("user_id", user_id)
                .order("created_at", desc=True)
                .limit(limit)
                .execute()
            )
        except Exception:
            # Graceful fallback if Stage 20 migration columns haven't been applied yet
            lectures_resp = (
                _supabase_client.table("lectures")
                .select(_LECTURE_SELECT_V1)
                .eq("user_id", user_id)
                .order("created_at", desc=True)
                .limit(limit)
                .execute()
            )
        lectures = list(lectures_resp.data or [])
        if not lectures:
            return []

        lecture_ids = [lec["id"] for lec in lectures]

        # Avoid selecting heavy base64 image/audio blobs when listing recent lectures
        try:
            pages_resp = (
                _supabase_client.table("explained_pages")
                .select(
                    "lecture_id, page_number, board_mode, use_deep_model, "
                    "created_at, slide_title:plan_json->>title"
                )
                .in_("lecture_id", lecture_ids)
                .order("page_number", desc=False)
                .execute()
            )
            page_rows = list(pages_resp.data or [])
        except Exception:
            # Fallback for older PostgREST versions without JSON arrow select alias
            pages_resp = (
                _supabase_client.table("explained_pages")
                .select("lecture_id, page_number, board_mode, use_deep_model, created_at")
                .in_("lecture_id", lecture_ids)
                .order("page_number", desc=False)
                .execute()
            )
            page_rows = list(pages_resp.data or [])

        by_lecture: dict[str, list[dict[str, Any]]] = {}
        for row in page_rows:
            lid = row["lecture_id"]
            by_lecture.setdefault(lid, []).append(
                {
                    "page_number": int(row["page_number"]),
                    "board_mode": row["board_mode"],
                    "use_deep_model": bool(row["use_deep_model"]),
                    "title": row.get("slide_title") or None,
                    "created_at": row.get("created_at"),
                }
            )

        enriched: list[dict[str, Any]] = []
        for lec in lectures:
            cached_entries = by_lecture.get(lec["id"], [])
            unique_pages = sorted({entry["page_number"] for entry in cached_entries})
            storage_path = lec.get("storage_path") or None
            raw_size = lec.get("file_size_bytes")
            file_size_bytes = int(raw_size) if raw_size is not None else None
            enriched.append(
                {
                    "id": lec["id"],
                    "title": lec["title"],
                    "total_pages": int(lec["total_pages"]),
                    "created_at": lec.get("created_at"),
                    "storage_path": storage_path,
                    "has_cloud_pdf": bool(storage_path),
                    "file_size_bytes": file_size_bytes,
                    "cached_page_numbers": unique_pages,
                    "cached_pages": cached_entries,
                }
            )
        return enriched

    try:
        return await asyncio.to_thread(_query)
    except Exception as exc:
        logger.warning("Supabase list_lectures_with_cached_pages failed: %s", exc)
        return []


async def get_cached_page_by_lecture_id(
    lecture_id: str,
    page_number: int,
    board_mode: Optional[str] = None,
    use_deep_model: Optional[bool] = None,
    user_id: Optional[str] = None,
) -> Optional[tuple[dict[str, Any], dict[str, Any]]]:
    """Fetch a user-isolated lecture row and matching cached explained_page row."""
    if _supabase_client is None or not user_id:
        return None

    def _query() -> Optional[tuple[dict[str, Any], dict[str, Any]]]:
        lecture = _select_lecture_row_sync({"id": lecture_id, "user_id": user_id})
        if lecture is None:
            return None

        query = (
            _supabase_client.table("explained_pages")
            .select(
                "id, lecture_id, page_number, board_mode, use_deep_model, "
                "plan_json, page_image_base64, slide_width, slide_height, "
                "step_audios_json, created_at"
            )
            .eq("lecture_id", lecture_id)
            .eq("page_number", page_number)
        )
        if board_mode is not None:
            query = query.eq("board_mode", board_mode)
        if use_deep_model is not None:
            query = query.eq("use_deep_model", use_deep_model)

        page_resp = query.order("created_at", desc=True).limit(1).execute()
        page_rows = page_resp.data or []
        if not page_rows:
            return None
        return lecture, page_rows[0]

    try:
        return await asyncio.to_thread(_query)
    except Exception as exc:
        logger.warning("Supabase get_cached_page_by_lecture_id failed: %s", exc)
        return None


# ---------------------------------------------------------------------------
# Stage 20: Saved Whiteboard Sessions CRUD (Strictly Isolated per user_id)
# ---------------------------------------------------------------------------
_BOARD_SESSION_SELECT_FULL = (
    "id, user_id, title, messages, board_snapshot, active_lecture_id, created_at, updated_at"
)


def _normalize_board_session_row(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "user_id": row["user_id"],
        "title": row["title"],
        "messages": row.get("messages") if isinstance(row.get("messages"), list) else [],
        "board_snapshot": (
            row.get("board_snapshot") if isinstance(row.get("board_snapshot"), dict) else {}
        ),
        "active_lecture_id": row.get("active_lecture_id"),
        "created_at": row.get("created_at"),
        "updated_at": row.get("updated_at"),
    }


async def list_board_sessions(
    user_id: str,
    limit: int = 50,
) -> list[dict[str, Any]]:
    """Return lightweight whiteboard session summaries strictly isolated to user_id."""
    if _supabase_client is None or not user_id:
        return []

    safe_limit = max(1, min(int(limit), MAX_USER_SESSIONS))

    def _query() -> list[dict[str, Any]]:
        # Prefer JSON arrow projection to avoid transferring heavy slide_image_data_uri blobs
        try:
            resp = (
                _supabase_client.table("board_sessions")
                .select(
                    "id, title, active_lecture_id, created_at, updated_at, "
                    "messages, plan_steps:board_snapshot->plan->steps"
                )
                .eq("user_id", user_id)
                .order("updated_at", desc=True)
                .limit(safe_limit)
                .execute()
            )
            rows = list(resp.data or [])
        except Exception:
            resp = (
                _supabase_client.table("board_sessions")
                .select(
                    "id, title, active_lecture_id, created_at, updated_at, "
                    "messages, board_snapshot"
                )
                .eq("user_id", user_id)
                .order("updated_at", desc=True)
                .limit(safe_limit)
                .execute()
            )
            rows = list(resp.data or [])

        summaries: list[dict[str, Any]] = []
        for row in rows:
            raw_messages = row.get("messages")
            message_count = len(raw_messages) if isinstance(raw_messages, list) else 0

            if "plan_steps" in row:
                steps_val = row.get("plan_steps")
                step_count = len(steps_val) if isinstance(steps_val, list) else 0
            else:
                snap = row.get("board_snapshot")
                plan = snap.get("plan") if isinstance(snap, dict) else None
                steps_val = plan.get("steps") if isinstance(plan, dict) else None
                step_count = len(steps_val) if isinstance(steps_val, list) else 0

            summaries.append(
                {
                    "id": row["id"],
                    "title": row["title"],
                    "active_lecture_id": row.get("active_lecture_id"),
                    "message_count": message_count,
                    "step_count": step_count,
                    "created_at": row.get("created_at"),
                    "updated_at": row.get("updated_at"),
                }
            )
        return summaries

    try:
        return await asyncio.to_thread(_query)
    except Exception as exc:
        logger.warning("Supabase list_board_sessions failed: %s", exc)
        return []


async def upsert_board_session(
    user_id: str,
    title: str,
    messages: list[dict[str, Any]],
    board_snapshot: dict[str, Any],
    active_lecture_id: Optional[str] = None,
    session_id: Optional[str] = None,
) -> Optional[dict[str, Any]]:
    """
    Create or update a user-isolated saved whiteboard session.
    - Verifies `active_lecture_id` ownership (clears to None if unowned).
    - When `session_id` is provided, updates strictly `(id, user_id)` and returns None if unowned/missing.
    - When creating a new session, prunes oldest sessions for `user_id` if at/above `MAX_USER_SESSIONS`.
    """
    if _supabase_client is None or not user_id:
        return None

    clean_title = (title or "").strip()[:200] or "جلسة لَوح"
    clean_messages = messages if isinstance(messages, list) else []
    clean_snapshot = board_snapshot if isinstance(board_snapshot, dict) else {}

    verified_lecture_id: Optional[str] = None
    if active_lecture_id:
        owned_lecture = await get_lecture_by_id(active_lecture_id, user_id)
        if owned_lecture is not None:
            verified_lecture_id = str(owned_lecture["id"])

    now_iso = datetime.now(timezone.utc).isoformat()

    def _write() -> Optional[dict[str, Any]]:
        if session_id:
            resp = (
                _supabase_client.table("board_sessions")
                .update(
                    {
                        "title": clean_title,
                        "messages": clean_messages,
                        "board_snapshot": clean_snapshot,
                        "active_lecture_id": verified_lecture_id,
                        "updated_at": now_iso,
                    }
                )
                .eq("id", session_id)
                .eq("user_id", user_id)
                .execute()
            )
            rows = resp.data or []
            return _normalize_board_session_row(rows[0]) if rows else None

        # Enforce per-user cap by pruning oldest excess sessions before inserting
        existing_resp = (
            _supabase_client.table("board_sessions")
            .select("id")
            .eq("user_id", user_id)
            .order("updated_at", desc=True)
            .execute()
        )
        existing_rows = list(existing_resp.data or [])
        if len(existing_rows) >= MAX_USER_SESSIONS:
            keep_count = max(0, MAX_USER_SESSIONS - 1)
            stale_ids = [
                row["id"]
                for row in existing_rows[keep_count:]
                if row.get("id")
            ]
            if stale_ids:
                _supabase_client.table("board_sessions").delete().eq(
                    "user_id", user_id
                ).in_("id", stale_ids).execute()

        insert_resp = (
            _supabase_client.table("board_sessions")
            .insert(
                {
                    "user_id": user_id,
                    "title": clean_title,
                    "messages": clean_messages,
                    "board_snapshot": clean_snapshot,
                    "active_lecture_id": verified_lecture_id,
                    "created_at": now_iso,
                    "updated_at": now_iso,
                }
            )
            .execute()
        )
        rows = insert_resp.data or []
        return _normalize_board_session_row(rows[0]) if rows else None

    try:
        return await asyncio.to_thread(_write)
    except Exception as exc:
        logger.warning("Supabase upsert_board_session failed: %s", exc)
        return None


async def get_board_session(
    session_id: str,
    user_id: str,
) -> Optional[dict[str, Any]]:
    """Fetch a full saved whiteboard session strictly owned by user_id."""
    if _supabase_client is None or not session_id or not user_id:
        return None

    def _query() -> Optional[dict[str, Any]]:
        resp = (
            _supabase_client.table("board_sessions")
            .select(_BOARD_SESSION_SELECT_FULL)
            .eq("id", session_id)
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        )
        rows = resp.data or []
        return _normalize_board_session_row(rows[0]) if rows else None

    try:
        return await asyncio.to_thread(_query)
    except Exception as exc:
        logger.warning("Supabase get_board_session failed: %s", exc)
        return None


async def delete_board_session(
    session_id: str,
    user_id: str,
) -> bool:
    """Delete a saved whiteboard session strictly owned by user_id. Returns True if deleted."""
    if _supabase_client is None or not session_id or not user_id:
        return False

    def _delete() -> bool:
        resp = (
            _supabase_client.table("board_sessions")
            .delete()
            .eq("id", session_id)
            .eq("user_id", user_id)
            .execute()
        )
        return bool(resp.data)

    try:
        return await asyncio.to_thread(_delete)
    except Exception as exc:
        logger.warning("Supabase delete_board_session failed: %s", exc)
        return False
