import asyncio
import base64
from collections import OrderedDict, deque
from datetime import datetime, timezone
import hashlib
import hmac
import html
import io
import logging
import math
import os
import re
import secrets
import time
import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any, Literal, Optional
from urllib.parse import urlparse

import edge_tts
import fitz  # PyMuPDF
import httpx
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, File, Form, HTTPException, Query, Request, UploadFile, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from google import genai
from google.genai import errors as genai_errors
from google.genai import types as genai_types
from pydantic import BaseModel, Field, ValidationError, model_validator

import db
from prompts import (
    build_free_tutor_system_prompt,
    build_qa_system_prompt,
    build_quiz_system_prompt,
    build_tutor_system_prompt,
    build_vision_ocr_system_prompt,
)
from schema import (
    BoardSessionDetail,
    BoardSessionListResponse,
    BoardSessionSummary,
    BoundingBox,
    ExplainCloudLectureRequest,
    ExplainSlideResponse,
    ExportWhiteboardRequest,
    ExportWhiteboardResponse,
    FreeAskRequest,
    GenerateQuizRequest,
    GenerateQuizResponse,
    LecturePlan,
    QuizPlan,
    RedeemCodeRequest,
    RedeemCodeResponse,
    SaveBoardSessionRequest,
    StudentAnnotationFocus,
    TeachingStep,
    VisualAction,
)

load_dotenv()

logger = logging.getLogger("whiteboard_tutor.api")
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(name)s | %(message)s",
)

BoardMode = Literal["auto", "whiteboard", "pdf_overlay"]

# ---------------------------------------------------------------------------
# Runtime Configuration (100% env-driven, zero hardcoded keys or paid lock-in)
# ---------------------------------------------------------------------------
GEMINI_API_KEY: str = os.getenv("GEMINI_API_KEY", "").strip()
FAST_TUTOR_MODEL: str = os.getenv("FAST_TUTOR_MODEL", "gemini-3.5-flash-lite").strip()
DEEP_TUTOR_MODEL: str = os.getenv("DEEP_TUTOR_MODEL", "gemini-3.1-flash-lite").strip()
FALLBACK_TUTOR_MODEL: str = os.getenv("FALLBACK_TUTOR_MODEL", "gemini-3.1-flash-lite").strip()
GROUNDING_MODEL: str = os.getenv("GROUNDING_MODEL", FAST_TUTOR_MODEL).strip() or FAST_TUTOR_MODEL
EMBEDDING_MODEL: str = os.getenv("EMBEDDING_MODEL", "gemini-embedding-001").strip()
EMBEDDING_DIM: int = 768

# Clamp DPI strictly within the engineered 150-200 DPI window
PDF_RENDER_DPI: int = max(150, min(200, int(os.getenv("PDF_RENDER_DPI", "160"))))
MAX_PDF_SIZE_MB: int = max(1, int(os.getenv("MAX_PDF_SIZE_MB", "25")))
MAX_PDF_SIZE_BYTES: int = MAX_PDF_SIZE_MB * 1024 * 1024
MAX_IMAGE_SIZE_MB: int = 8
MAX_IMAGE_SIZE_BYTES: int = 8 * 1024 * 1024
MAX_RENDER_DIM_PX: int = max(1024, int(os.getenv("MAX_RENDER_DIM_PX", "2048")))
MAX_INDEXED_PAGES: int = max(1, int(os.getenv("MAX_INDEXED_PAGES", "200")))
MAX_CHUNKS_PER_LECTURE: int = max(10, int(os.getenv("MAX_CHUNKS_PER_LECTURE", "600")))
MAX_INDEXED_CHARS_PER_PAGE: int = 12_000

# Stage 19 Security Hardening: Proxy-Aware IP Attribution, Guest Caps & Sliding-Window Rate Limits
_raw_trusted_proxy_hops = os.getenv("TRUSTED_PROXY_HOPS")
if _raw_trusted_proxy_hops is None or not _raw_trusted_proxy_hops.strip():
    TRUSTED_PROXY_HOPS: int = (
        1
        if (
            os.getenv("RAILWAY_ENVIRONMENT", "").strip()
            or os.getenv("RAILWAY_PUBLIC_DOMAIN", "").strip()
        )
        else 0
    )
else:
    TRUSTED_PROXY_HOPS = max(0, int(_raw_trusted_proxy_hops.strip()))

GUEST_IP_MAX_CREDITS: int = max(
    db.DEFAULT_GUEST_CREDITS,
    int(os.getenv("GUEST_IP_MAX_CREDITS", str(db.DEFAULT_GUEST_CREDITS))),
)
PDF_INFO_RATE_LIMIT_PER_MIN: int = max(1, int(os.getenv("PDF_INFO_RATE_LIMIT_PER_MIN", "20")))
GUEST_RATE_LIMIT_PER_MIN: int = max(1, int(os.getenv("GUEST_RATE_LIMIT_PER_MIN", "15")))
LECTURE_UPLOAD_RATE_LIMIT_PER_MIN: int = max(1, int(os.getenv("LECTURE_UPLOAD_RATE_LIMIT_PER_MIN", "10")))
SESSION_WRITE_RATE_LIMIT_PER_MIN: int = max(1, int(os.getenv("SESSION_WRITE_RATE_LIMIT_PER_MIN", "30")))

# Stage 21: Developer Admin Accounts, BYOK & Lawh Pro Redemption Guardrails
_raw_admin_emails = os.getenv("ADMIN_EMAILS")
if _raw_admin_emails is None:
    ADMIN_EMAILS: set[str] = {"ha9160034@gmail.com"}
else:
    ADMIN_EMAILS = {
        entry.strip().lower()
        for entry in _raw_admin_emails.split(",")
        if entry.strip()
    }
BYOK_RATE_LIMIT_PER_MIN: int = max(1, int(os.getenv("BYOK_RATE_LIMIT_PER_MIN", "20")))
REDEEM_RATE_LIMIT_PER_MIN: int = max(1, int(os.getenv("REDEEM_RATE_LIMIT_PER_MIN", "5")))

# Stage 24: Export & Share Whiteboard Study Sheet Guardrails
MAX_EXPORT_PDF_BYTES: int = 8 * 1024 * 1024  # 8 MB per-entry cap
EXPORT_PDF_RATE_LIMIT_PER_MIN: int = max(1, int(os.getenv("EXPORT_PDF_RATE_LIMIT_PER_MIN", "10")))
EXPORT_PDF_MAX_DOWNLOADS: int = 5
_EXPORT_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{24,64}$")

# Bilingual TTS Configuration:
# Primary (optional): Google Cloud TTS Chirp 3 HD — disabled by default unless GOOGLE_TTS_API_KEY is explicitly set separately from GEMINI_API_KEY
# Default Free Engine: Bilingual edge-tts stitching Arabic ("ar-AE-HamdanNeural", +8%) + English ("en-US-AndrewNeural", +5%)
GOOGLE_TTS_API_KEY: str = os.getenv("GOOGLE_TTS_API_KEY", "").strip()
GOOGLE_TTS_ENABLED: bool = (
    os.getenv("GOOGLE_TTS_ENABLED", "true" if GOOGLE_TTS_API_KEY else "false")
    .strip()
    .lower()
    not in ("0", "false", "no")
) and bool(GOOGLE_TTS_API_KEY)
GOOGLE_TTS_ENDPOINT: str = "https://texttospeech.googleapis.com/v1/text:synthesize"
GOOGLE_TTS_VOICE: str = "ar-XA-Chirp3-HD-Charon"
GOOGLE_TTS_LANGUAGE: str = "ar-XA"
EDGE_TTS_VOICE: str = os.getenv("EDGE_TTS_VOICE", "ar-AE-HamdanNeural").strip() or "ar-AE-HamdanNeural"
EDGE_TTS_RATE: str = os.getenv("EDGE_TTS_RATE", "+8%").strip() or "+8%"
EDGE_TTS_EN_VOICE: str = os.getenv("EDGE_TTS_EN_VOICE", "en-US-AndrewNeural").strip() or "en-US-AndrewNeural"
EDGE_TTS_EN_RATE: str = os.getenv("EDGE_TTS_EN_RATE", "+5%").strip() or "+5%"
TTS_VOICE: str = EDGE_TTS_VOICE
TTS_TIMEOUT_SEC: float = max(5.0, float(os.getenv("TTS_TIMEOUT_SEC", "20.0")))

# Optional shared API key guard for cloud deployments (leave empty for local dev)
APP_API_KEY: str = os.getenv("APP_API_KEY", "").strip()

_raw_cors = os.getenv("CORS_ORIGINS", "*").strip()
CORS_ORIGINS: list[str] = (
    ["*"]
    if _raw_cors == "*"
    else [origin.strip() for origin in _raw_cors.split(",") if origin.strip()]
)

_genai_client: Optional[genai.Client] = None
_http_client: Optional[httpx.AsyncClient] = None


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Initialize shared google-genai, httpx, and Supabase clients for the FastAPI lifecycle."""
    global _genai_client, _http_client
    db.init_supabase()
    _http_client = httpx.AsyncClient(timeout=TTS_TIMEOUT_SEC)
    if GEMINI_API_KEY:
        _genai_client = genai.Client(api_key=GEMINI_API_KEY)
        logger.info(
            "Gemini client initialized | fast=%s | deep=%s | fallback=%s | embed=%s(%dd) | dpi=%d | tts_primary=%s(enabled=%s) | tts_fallback=%s+%s | supabase=%s | auth_required=%s",
            FAST_TUTOR_MODEL,
            DEEP_TUTOR_MODEL,
            FALLBACK_TUTOR_MODEL,
            EMBEDDING_MODEL,
            EMBEDDING_DIM,
            PDF_RENDER_DPI,
            GOOGLE_TTS_VOICE,
            GOOGLE_TTS_ENABLED,
            EDGE_TTS_VOICE,
            EDGE_TTS_EN_VOICE,
            db.is_configured(),
            bool(APP_API_KEY),
        )
    else:
        logger.warning("GEMINI_API_KEY is not set; /api/explain and /api/ask will fail until configured.")
    yield
    _genai_client = None
    if _http_client is not None:
        await _http_client.aclose()
        _http_client = None
    db.close_supabase()


app = FastAPI(
    title="AI Smart Whiteboard Tutor API",
    version="0.3.0",
    description="Contract-first FastAPI backend returning structured LecturePlan JSON for Intelligent Medical Systems slides.",
    lifespan=lifespan,
)


@app.middleware("http")
async def verify_app_api_key(request: Request, call_next):
    """
    Require matching X-App-Key header on /api/* endpoints when APP_API_KEY is set.
    Leaves /health, /docs, CORS preflight OPTIONS, and signed GET /api/export-pdf/{token}
    downloads open; passes freely when APP_API_KEY is unset.
    """
    if (
        APP_API_KEY
        and request.method != "OPTIONS"
        and request.url.path.startswith("/api/")
        and not (
            request.method == "GET"
            and request.url.path.startswith("/api/export-pdf/")
        )
    ):
        provided = request.headers.get("X-App-Key", "").strip()
        if not provided or not hmac.compare_digest(provided, APP_API_KEY):
            return JSONResponse(
                status_code=status.HTTP_401_UNAUTHORIZED,
                content={"detail": "Invalid or missing X-App-Key header."},
            )
    return await call_next(request)


# Per CORS spec, allow_credentials cannot be True when allow_origins=["*"]
app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_credentials=("*" not in CORS_ORIGINS),
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------------------------------------------------------------------------
# In-Memory PDF Processing (Zero Disk Writes)
# ---------------------------------------------------------------------------
async def _read_upload_bounded(file: UploadFile, max_bytes: int) -> bytes:
    """Read uploaded file in chunks and abort immediately if it exceeds max_bytes."""
    chunks: list[bytes] = []
    total = 0
    chunk_size = 1024 * 1024  # 1 MiB

    while True:
        chunk = await file.read(chunk_size)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail=f"PDF exceeds maximum allowed size of {MAX_PDF_SIZE_MB} MB.",
            )
        chunks.append(chunk)

    data = b"".join(chunks)
    if not data:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Uploaded file is empty.",
        )
    if not data.lstrip().startswith(b"%PDF-"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid file payload: uploaded file does not have a valid PDF header.",
        )
    return data


def _is_valid_uuid(val: Optional[str]) -> bool:
    """Return True if val is a syntactically valid UUID string."""
    if not val or not isinstance(val, str):
        return False
    try:
        uuid.UUID(val.strip())
        return True
    except (ValueError, AttributeError, TypeError):
        return False


async def _read_image_upload_bounded(
    file: UploadFile,
    max_bytes: int,
) -> tuple[bytes, str]:
    """
    Stream uploaded image in 512 KiB chunks, aborting immediately with 413 if > max_bytes,
    and verify real image magic bytes (JPEG, PNG, WebP). Returns (data, verified_mime_type).
    """
    chunks: list[bytes] = []
    total = 0
    chunk_size = 512 * 1024  # 512 KiB

    while True:
        chunk = await file.read(chunk_size)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail=f"Image exceeds maximum allowed size of {MAX_IMAGE_SIZE_MB} MB.",
            )
        chunks.append(chunk)

    data = b"".join(chunks)
    if not data:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Uploaded image file is empty.",
        )

    if data.startswith(b"\xff\xd8\xff"):
        return data, "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return data, "image/png"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return data, "image/webp"

    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail="Unsupported or invalid image file. Allowed formats: JPEG, PNG, WebP.",
    )


class PdfPageRangeError(ValueError):
    """Raised when the requested 1-based page_number is out of bounds."""


class PdfEncryptedError(ValueError):
    """Raised when the uploaded PDF requires a password."""


def _render_pdf_page_in_memory(
    pdf_bytes: bytes,
    page_number: int,
    dpi: int,
    max_dim_px: int,
) -> tuple[bytes, int, int, int, str]:
    """
    Render a single 1-based PDF page into in-memory JPEG bytes using PyMuPDF.
    Returns (jpeg_bytes, total_pages, width_px, height_px, page_text). Runs in a worker thread.
    """
    with fitz.open(stream=pdf_bytes, filetype="pdf") as doc:
        if doc.needs_pass:
            raise PdfEncryptedError("PDF is password-protected and cannot be read.")

        total_pages = doc.page_count
        if total_pages == 0:
            raise PdfPageRangeError("PDF contains zero pages.")

        if page_number < 1 or page_number > total_pages:
            raise PdfPageRangeError(
                f"page_number={page_number} is out of range (valid pages: 1..{total_pages})."
            )

        page = doc.load_page(page_number - 1)  # PyMuPDF is 0-indexed
        page_text = (page.get_text("text") or "").strip()

        # Start with target DPI zoom, then cap max pixel edge to prevent token/RAM spikes on poster slides
        scale = dpi / 72.0
        rect = page.rect  # CropBox-respecting dimensions in points
        longest_edge_px = max(rect.width, rect.height) * scale
        if longest_edge_px > max_dim_px and longest_edge_px > 0:
            scale = scale * (max_dim_px / longest_edge_px)

        matrix = fitz.Matrix(scale, scale)
        # alpha=False prevents transparent slide backgrounds from turning black in JPEG
        pix = page.get_pixmap(matrix=matrix, colorspace=fitz.csRGB, alpha=False)
        jpeg_bytes = pix.tobytes(output="jpeg", jpg_quality=88)
        width_px, height_px = pix.width, pix.height

    return jpeg_bytes, total_pages, width_px, height_px, page_text


def _crop_slide_region_in_memory(image_bytes: bytes, bbox: BoundingBox) -> Optional[bytes]:
    """
    Crop a normalized [0..1000] BoundingBox region from an in-memory slide image using PyMuPDF,
    with ~8% padding per side (clamped to page rect, minimum 96px width/height or full dimension).
    Never raises — returns None safely on any decoding or geometry error.
    """
    if not image_bytes or bbox is None:
        return None
    try:
        native_w: Optional[float] = None
        native_h: Optional[float] = None
        try:
            src_pix = fitz.Pixmap(image_bytes)
            if src_pix.width > 0 and src_pix.height > 0:
                native_w = float(src_pix.width)
                native_h = float(src_pix.height)
        except Exception:
            native_w = None
            native_h = None

        try:
            doc = fitz.open(stream=image_bytes, filetype="jpeg")
        except Exception:
            doc = fitz.open(stream=image_bytes)

        with doc:
            if doc.page_count < 1:
                return None
            page = doc.load_page(0)
            rect = page.rect
            img_w = float(rect.width)
            img_h = float(rect.height)
            if img_w <= 0.0 or img_h <= 0.0:
                return None

            scale_x = (native_w / img_w) if (native_w and img_w > 0.0) else 1.0
            scale_y = (native_h / img_h) if (native_h and img_h > 0.0) else 1.0

            ymin, ymax = sorted(
                (max(0, min(1000, int(bbox.ymin))), max(0, min(1000, int(bbox.ymax))))
            )
            xmin, xmax = sorted(
                (max(0, min(1000, int(bbox.xmin))), max(0, min(1000, int(bbox.xmax))))
            )

            x0 = (xmin / 1000.0) * img_w
            y0 = (ymin / 1000.0) * img_h
            x1 = (xmax / 1000.0) * img_w
            y1 = (ymax / 1000.0) * img_h

            cx = (x0 + x1) * 0.5
            cy = (y0 + y1) * 0.5
            min_w = min(96.0 / max(scale_x, 1e-3), img_w)
            min_h = min(96.0 / max(scale_y, 1e-3), img_h)
            target_w = min(img_w, max((x1 - x0) * 1.16, min_w))
            target_h = min(img_h, max((y1 - y0) * 1.16, min_h))

            crop_x0 = max(0.0, cx - target_w * 0.5)
            crop_y0 = max(0.0, cy - target_h * 0.5)
            crop_x1 = crop_x0 + target_w
            crop_y1 = crop_y0 + target_h

            if crop_x1 > img_w:
                crop_x1 = img_w
                crop_x0 = max(0.0, img_w - target_w)
            if crop_y1 > img_h:
                crop_y1 = img_h
                crop_y0 = max(0.0, img_h - target_h)

            clip_rect = fitz.Rect(crop_x0, crop_y0, crop_x1, crop_y1) & rect
            if clip_rect.is_empty or clip_rect.width <= 0.0 or clip_rect.height <= 0.0:
                return None

            matrix = fitz.Matrix(scale_x, scale_y)
            pix = page.get_pixmap(matrix=matrix, clip=clip_rect, colorspace=fitz.csRGB, alpha=False)
            return pix.tobytes(output="jpeg", jpg_quality=88)
    except Exception as exc:
        logger.warning("Failed to crop slide annotation region safely: %s", exc)
        return None


def _extract_all_pdf_pages_in_memory(
    pdf_bytes: bytes,
    fallback_title: str,
) -> tuple[str, int, dict[int, str]]:
    """
    Extract document title, total page count, and per-page text across pages in memory
    (bounded by MAX_INDEXED_PAGES and MAX_INDEXED_CHARS_PER_PAGE).
    Runs in a worker thread only when indexing a brand-new PDF.
    """
    with fitz.open(stream=pdf_bytes, filetype="pdf") as doc:
        if doc.needs_pass:
            raise PdfEncryptedError("PDF is password-protected and cannot be read.")
        total_pages = doc.page_count
        if total_pages == 0:
            raise PdfPageRangeError("PDF contains zero pages.")

        meta_title = ((doc.metadata or {}).get("title") or "").strip()
        clean_fallback = os.path.splitext(os.path.basename(fallback_title or "lecture.pdf"))[0].strip()
        title = meta_title if len(meta_title) >= 3 else (clean_fallback or "Untitled Lecture")

        pages_to_index = min(total_pages, MAX_INDEXED_PAGES)
        if total_pages > MAX_INDEXED_PAGES:
            logger.info(
                "PDF '%s' has %d pages; capping full-text extraction to first %d pages.",
                title,
                total_pages,
                MAX_INDEXED_PAGES,
            )

        page_texts: dict[int, str] = {}
        for idx in range(pages_to_index):
            txt = (doc.load_page(idx).get_text("text") or "").strip()
            if txt:
                if len(txt) > MAX_INDEXED_CHARS_PER_PAGE:
                    txt = txt[:MAX_INDEXED_CHARS_PER_PAGE]
                page_texts[idx + 1] = txt

    return title, total_pages, page_texts


def _chunk_page_text(
    page_number: int,
    text: str,
    max_chars: int = 800,
    overlap: int = 120,
) -> list[dict[str, Any]]:
    """Split a single page's extracted text into overlapping RAG chunks."""
    normalized = " ".join(text.split())
    if not normalized:
        return []
    if len(normalized) <= max_chars:
        return [{"page_number": page_number, "chunk_text": normalized}]

    chunks: list[dict[str, Any]] = []
    start = 0
    step = max(1, max_chars - overlap)
    while start < len(normalized):
        end = min(len(normalized), start + max_chars)
        piece = normalized[start:end].strip()
        if piece:
            chunks.append({"page_number": page_number, "chunk_text": piece})
        if end >= len(normalized):
            break
        start += step
    return chunks


# ---------------------------------------------------------------------------
# Math & LaTeX Symbol Sanitization (Fixes \times -> <TAB>imes, \approx, \sqrt, \vec)
# ---------------------------------------------------------------------------
_MATH_CONTROL_REPAIRS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\t\s*imes\b"), " × "),
    (re.compile(r"\t\s*heta\b"), "θ"),
    (re.compile(r"\t\s*au\b"), "τ"),
    (re.compile(r"\t\s*o\b"), " → "),
    (re.compile(r"\x08eta\b"), "β"),
    (re.compile(r"\x0crac\b"), "\\frac"),
    (re.compile(r"\x07pprox\b"), " ≈ "),
    (re.compile(r"\x07lpha\b"), "α"),
)

_MATH_LATEX_REPAIRS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\\frac\{([^{}]+)\}\{([^{}]+)\}"), r"(\1) / (\2)"),
    (re.compile(r"\\sqrt\{([^{}]+)\}"), r"√(\1)"),
    (re.compile(r"\\vec\{([^{}]+)\}"), r"\1⃗"),
    (re.compile(r"\\times\b"), "×"),
    (re.compile(r"\\cdot\b"), "·"),
    (re.compile(r"\\div\b"), "÷"),
    (re.compile(r"\\pm\b"), "±"),
    (re.compile(r"\\mp\b"), "∓"),
    (re.compile(r"\\neq\b|\\ne\b"), "≠"),
    (re.compile(r"\\leq\b|\\le\b"), "≤"),
    (re.compile(r"\\geq\b|\\ge\b"), "≥"),
    (re.compile(r"\\approx\b"), "≈"),
    (re.compile(r"\\equiv\b"), "≡"),
    (re.compile(r"\\propto\b"), "∝"),
    (re.compile(r"\\sqrt\b"), "√"),
    (re.compile(r"\\vec\b"), "→"),
    (re.compile(r"\\Rightarrow\b"), "⇒"),
    (re.compile(r"\\rightarrow\b|\\to\b"), "→"),
    (re.compile(r"\\leftarrow\b"), "←"),
    (re.compile(r"\\infty\b"), "∞"),
    (re.compile(r"\\degree\b|\^\{\\circ\}|\^\\circ"), "°"),
    (re.compile(r"\\Delta\b"), "Δ"),
    (re.compile(r"\\Omega\b"), "Ω"),
    (re.compile(r"\\alpha\b"), "α"),
    (re.compile(r"\\beta\b"), "β"),
    (re.compile(r"\\gamma\b"), "γ"),
    (re.compile(r"\\delta\b"), "δ"),
    (re.compile(r"\\theta\b"), "θ"),
    (re.compile(r"\\lambda\b"), "λ"),
    (re.compile(r"\\mu\b"), "μ"),
    (re.compile(r"\\pi\b"), "π"),
    (re.compile(r"\\rho\b"), "ρ"),
    (re.compile(r"\\sigma\b"), "σ"),
    (re.compile(r"\\tau\b"), "τ"),
    (re.compile(r"\\omega\b"), "ω"),
)


_BARE_EQ_MATH_REPAIRS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(?<=\b[A-Za-z0-9)\]])\s+times\s+(?=[A-Za-z0-9(\[]\b(?!\s+[A-Za-z]{2,}))"), " × "),
    (re.compile(r"(?<=\b[A-Za-z0-9)\]])\s+div\s+(?=[A-Za-z0-9(\[]\b)"), " ÷ "),
    (re.compile(r"(?<=\b[A-Za-z0-9)\]])\s+pm\s+(?=[A-Za-z0-9(\[]\b)"), " ± "),
    (re.compile(r"(?<=\b[A-Za-z0-9)\]])\s+neq\s+(?=[A-Za-z0-9(\[]\b)"), " ≠ "),
    (re.compile(r"(?<=\b[A-Za-z0-9)\]])\s+leq\s+(?=[A-Za-z0-9(\[]\b)"), " ≤ "),
    (re.compile(r"(?<=\b[A-Za-z0-9)\]])\s+geq\s+(?=[A-Za-z0-9(\[]\b)"), " ≥ "),
    (re.compile(r"(?<=\b[A-Za-z0-9)\]])\s+approx\s+(?=[A-Za-z0-9(\[]\b)"), " ≈ "),
)


def _sanitize_math_text(raw: Optional[str]) -> Optional[str]:
    """Repair JSON-corrupted LaTeX escapes (e.g. \\times -> <TAB>imes or bare 'times') into crisp Unicode math."""
    if raw is None:
        return None
    text = str(raw)
    if not text:
        return text
    for pattern, repl in _MATH_CONTROL_REPAIRS:
        text = pattern.sub(repl, text)
    for pattern, repl in _MATH_LATEX_REPAIRS:
        text = pattern.sub(repl, text)
    # Catch models that drop the backslash completely inside equations (e.g. "F = m times a")
    for pattern, repl in _BARE_EQ_MATH_REPAIRS:
        text = pattern.sub(repl, text)
    # Strip stray inline $ wrappers around LaTeX formulas without touching currency like $100
    text = re.sub(r"\$([^$\d][^$]*)\$", r"\1", text)
    # Collapse duplicate spaces on each line while preserving explicit newlines
    lines = [re.sub(r"[ \t]{2,}", " ", line).strip() for line in text.split("\n")]
    return "\n".join(lines).strip()


# ---------------------------------------------------------------------------
# Defensive Post-Sanitization (Preserves Exact LecturePlan Schema Contract)
# ---------------------------------------------------------------------------
def _sanitize_plan(
    plan: LecturePlan,
    board_mode: BoardMode,
    strip_clear_board: bool = True,
) -> LecturePlan:
    """
    Fix minor geometric/field slips from fast models without changing the schema:
    - Ensure bounding boxes satisfy ymin <= ymax and xmin <= xmax.
    - Strip mismatched bbox/slot fields so Skia renderer never receives conflicting hints.
    - Repair corrupted math/LaTeX escape sequences on all non-code whiteboard text.
    - Enforce Zero-Wipe Cumulative Whiteboard: strip stray clear_board actions in whiteboard/auto mode
      so earlier cards, diagrams, graphs, and tables never vanish mid-lecture.
    """
    pdf_action_types = {"pdf_highlight", "pdf_circle"}
    wb_action_types = {
        "wb_heading",
        "wb_bullet",
        "wb_text",
        "wb_highlight",
        "wb_equation",
        "wb_code",
        "wb_flow_card",
        "wb_table",
        "wb_note",
        "wb_diagram",
        "wb_plot",
    }

    enforce_zero_wipe = strip_clear_board or board_mode in ("whiteboard", "auto")

    if plan.title:
        plan.title = _sanitize_math_text(plan.title) or plan.title
    if plan.quiz_question_ar:
        plan.quiz_question_ar = (
            _sanitize_math_text(plan.quiz_question_ar) or plan.quiz_question_ar
        )

    for step in plan.steps:
        if board_mode in ("whiteboard", "pdf_overlay"):
            step.mode = board_mode

        if enforce_zero_wipe and step.mode == "whiteboard":
            non_clear = [a for a in step.actions if a.type != "clear_board"]
            if non_clear:
                step.actions = non_clear

        for action in step.actions:
            if action.type in pdf_action_types:
                action.slot = None
                action.connect_from_slot = None
                if action.bbox is not None:
                    if action.bbox.ymin > action.bbox.ymax:
                        action.bbox.ymin, action.bbox.ymax = action.bbox.ymax, action.bbox.ymin
                    if action.bbox.xmin > action.bbox.xmax:
                        action.bbox.xmin, action.bbox.xmax = action.bbox.xmax, action.bbox.xmin
            elif action.type in wb_action_types or action.type == "clear_board":
                action.bbox = None
                if action.type == "wb_code":
                    resolved_code = (action.code or action.text or "").strip()
                    if resolved_code:
                        action.code = resolved_code
                        action.text = resolved_code
                else:
                    if action.text:
                        action.text = _sanitize_math_text(action.text)
                    if action.headers:
                        action.headers = [_sanitize_math_text(h) or "" for h in action.headers]
                    if action.rows:
                        action.rows = [
                            [_sanitize_math_text(cell) or "" for cell in row]
                            for row in action.rows
                        ]
                    if action.diagram_title:
                        action.diagram_title = _sanitize_math_text(action.diagram_title)
                    if action.nodes:
                        for node in action.nodes:
                            node.label = _sanitize_math_text(node.label) or node.label
                            if node.sublabel:
                                node.sublabel = _sanitize_math_text(node.sublabel)
                    if action.edges:
                        for edge in action.edges:
                            if edge.label:
                                edge.label = _sanitize_math_text(edge.label)
                    if action.type == "wb_diagram" and action.slot is None:
                        action.slot = "main_top"
                    elif action.type == "wb_plot":
                        if action.slot is None:
                            action.slot = "main_top"
                        if action.x_label:
                            action.x_label = _sanitize_math_text(action.x_label)
                        if action.y_label:
                            action.y_label = _sanitize_math_text(action.y_label)
                        if action.curves:
                            for curve in action.curves:
                                if curve.label:
                                    curve.label = _sanitize_math_text(curve.label)
                        if action.markers:
                            for mk in action.markers:
                                if mk.label:
                                    mk.label = _sanitize_math_text(mk.label)

    return plan


def _sanitize_quiz_plan(quiz: QuizPlan) -> QuizPlan:
    """Repair JSON-corrupted LaTeX/math symbols across topic_title, questions, options, and explanations."""
    if quiz.topic_title:
        quiz.topic_title = _sanitize_math_text(quiz.topic_title) or quiz.topic_title

    for q in quiz.questions:
        if q.question:
            q.question = _sanitize_math_text(q.question) or q.question
        if q.options:
            q.options = [(_sanitize_math_text(opt) or opt) for opt in q.options]
        if q.explanation:
            q.explanation = _sanitize_math_text(q.explanation) or q.explanation

    return quiz


# ---------------------------------------------------------------------------
# Extended Response Envelope & Concurrent In-Memory Neural TTS (edge-tts)
# ---------------------------------------------------------------------------
class WordTiming(BaseModel):
    word: str
    start_ms: int = Field(..., ge=0)
    duration_ms: int = Field(..., ge=0)


class StepAudioPayload(BaseModel):
    step_id: int
    audio_base64: Optional[str] = Field(
        default=None,
        description="Base64-encoded MP3 audio synthesized for this step's speech_ar.",
    )
    word_timings: list[WordTiming] = Field(
        default_factory=list,
        description="Monotonically increasing word-level timing boundaries synced to the stitched MP3 audio.",
    )


class ExplainSlideWithAudioResponse(ExplainSlideResponse):
    """Extends ExplainSlideResponse cleanly with per-step Base64 MP3 audio, cache & credit metadata."""
    step_audio: list[StepAudioPayload] = Field(
        default_factory=list,
        description="Index-aligned per-step MP3 audio payloads matching plan.steps.",
    )
    cached: bool = Field(
        default=False,
        description="True when served directly from Supabase explained_pages cache.",
    )
    lecture_id: Optional[str] = Field(
        default=None,
        description="Supabase UUID of the indexed lecture, when persistence is enabled.",
    )
    remaining_credits: Optional[int] = Field(
        default=None,
        description="Remaining daily credits (authenticated user) or trial credits (guest) after this call.",
    )
    is_admin: bool = Field(
        default=False,
        description="True when the authenticated caller is a verified developer admin.",
    )
    byok_active: bool = Field(
        default=False,
        description="True when this request used a valid personal BYOK Gemini API key.",
    )
    user_plan: Literal["free", "pro"] = Field(
        default="free",
        description="Active subscription plan for the caller ('free' or 'pro').",
    )


class MeResponse(BaseModel):
    authenticated: bool
    user_id: Optional[str] = None
    email: Optional[str] = None
    remaining_credits: int
    max_credits: int
    credits_reset_at: Optional[str] = None
    is_admin: bool = False
    byok_active: bool = False
    plan: Literal["free", "pro"] = "free"
    pro_expires_at: Optional[str] = None


# ---------------------------------------------------------------------------
# Stage 18/19: Supabase Bearer JWT Verification, Hardened Credits, & Rate Limiting
# ---------------------------------------------------------------------------
CREDIT_COST_TEXT = 1
CREDIT_COST_PDF_EXPLAIN = 2
CREDIT_COST_IMAGE_OCR = 2


class _BoundedRateLimiter:
    """In-memory bounded sliding-window rate limiter backed by OrderedDict."""

    def __init__(
        self,
        max_requests: int,
        window_sec: float = 60.0,
        max_keys: int = 4096,
    ) -> None:
        self.max_requests = max(1, int(max_requests))
        self.window_sec = max(1.0, float(window_sec))
        self.max_keys = max(1, int(max_keys))
        self._buckets: OrderedDict[str, deque[float]] = OrderedDict()

    def check_and_record(self, key: str) -> tuple[bool, int]:
        """Return (allowed, retry_after_seconds) for the sliding window."""
        now = time.monotonic()
        cutoff = now - self.window_sec
        bucket = self._buckets.get(key)
        if bucket is not None:
            while bucket and bucket[0] <= cutoff:
                bucket.popleft()
            self._buckets.move_to_end(key)
        else:
            bucket = deque()
            self._buckets[key] = bucket
            while len(self._buckets) > self.max_keys:
                self._buckets.popitem(last=False)

        if len(bucket) >= self.max_requests:
            oldest = bucket[0]
            retry_after = max(1, int(math.ceil(self.window_sec - (now - oldest))))
            return False, retry_after

        bucket.append(now)
        return True, 0


_pdf_info_rate_limiter = _BoundedRateLimiter(
    max_requests=PDF_INFO_RATE_LIMIT_PER_MIN,
    window_sec=60.0,
    max_keys=4096,
)
_guest_rate_limiter = _BoundedRateLimiter(
    max_requests=GUEST_RATE_LIMIT_PER_MIN,
    window_sec=60.0,
    max_keys=4096,
)
_lecture_upload_rate_limiter = _BoundedRateLimiter(
    max_requests=LECTURE_UPLOAD_RATE_LIMIT_PER_MIN,
    window_sec=60.0,
    max_keys=4096,
)
_session_write_rate_limiter = _BoundedRateLimiter(
    max_requests=SESSION_WRITE_RATE_LIMIT_PER_MIN,
    window_sec=60.0,
    max_keys=4096,
)
_byok_rate_limiter = _BoundedRateLimiter(
    max_requests=BYOK_RATE_LIMIT_PER_MIN,
    window_sec=60.0,
    max_keys=4096,
)
_redeem_rate_limiter = _BoundedRateLimiter(
    max_requests=REDEEM_RATE_LIMIT_PER_MIN,
    window_sec=60.0,
    max_keys=4096,
)
_export_pdf_rate_limiter = _BoundedRateLimiter(
    max_requests=EXPORT_PDF_RATE_LIMIT_PER_MIN,
    window_sec=60.0,
    max_keys=4096,
)
_export_pdf_cache = db._BoundedTTLCache(max_size=128, ttl_seconds=600.0)
_export_pdf_lock = asyncio.Lock()


def _enforce_rate_limit(limiter: _BoundedRateLimiter, key: str, detail: str) -> None:
    allowed, retry_after = limiter.check_and_record(key)
    if not allowed:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=detail,
            headers={"Retry-After": str(retry_after)},
        )


@dataclass
class AuthContext:
    is_authenticated: bool
    user_id: Optional[str]
    email: Optional[str]
    guest_id: Optional[str]
    remaining_credits: int
    max_credits: int
    credits_reset_at: Optional[str] = None
    guest_ip_key: Optional[str] = None
    guest_dev_key: Optional[str] = None
    client_ip: str = "unknown"
    is_admin: bool = False
    plan: Literal["free", "pro"] = "free"
    pro_expires_at: Optional[str] = None
    byok_active: bool = False
    byok_key: Optional[str] = field(default=None, repr=False)


_BYOK_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")
_BYOK_KEY_PATTERN = re.compile(r"^[A-Za-z0-9_\-\.]+$")


def _extract_user_gemini_key(request: Request) -> Optional[str]:
    """
    Safely parse and validate an optional user-provided BYOK Gemini API key from X-User-Gemini-Key.
    Rejects control characters and keys outside 20..128 safe characters. Never logs the raw value.
    """
    raw = request.headers.get("X-User-Gemini-Key")
    if not raw:
        return None
    if _BYOK_CONTROL_CHARS_RE.search(raw):
        return None
    cleaned = raw.strip()
    if not (20 <= len(cleaned) <= 128):
        return None
    if not _BYOK_KEY_PATTERN.fullmatch(cleaned):
        return None
    return cleaned


def _resolve_genai_client(auth: AuthContext) -> tuple[genai.Client, bool]:
    """
    Return (genai_client, is_byok) for this request.
    Creates a request-scoped Gemini client when BYOK is active, otherwise uses the shared server client.
    """
    if auth.byok_active and auth.byok_key:
        return genai.Client(api_key=auth.byok_key), True
    if _genai_client is not None:
        return _genai_client, False
    raise HTTPException(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        detail="Server misconfiguration: GEMINI_API_KEY is missing.",
    )


def _require_authenticated(
    auth: AuthContext,
    message: str = "يرجى تسجيل الدخول لاستخدام هذه الميزة.",
) -> str:
    """Require a verified authenticated Supabase user; reject guests with structured 401 AUTH_REQUIRED."""
    if not auth.is_authenticated or not auth.user_id:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={
                "code": "AUTH_REQUIRED",
                "detail": message,
            },
        )
    return auth.user_id


async def _verify_supabase_jwt(token: str) -> Optional[dict[str, Any]]:
    """Verify a Supabase Auth Bearer JWT via GET {SUPABASE_URL}/auth/v1/user."""
    supa_url, supa_key = db.get_supabase_credentials()
    if not supa_url or not supa_key or not token:
        return None

    headers = {
        "apikey": supa_key,
        "Authorization": f"Bearer {token}",
    }
    try:
        if _http_client is not None:
            resp = await _http_client.get(
                f"{supa_url}/auth/v1/user",
                headers=headers,
                timeout=8.0,
            )
        else:
            async with httpx.AsyncClient(timeout=8.0) as tmp_client:
                resp = await tmp_client.get(
                    f"{supa_url}/auth/v1/user",
                    headers=headers,
                )
        if resp.status_code == 200:
            data = resp.json()
            if isinstance(data, dict) and data.get("id"):
                return data
        return None
    except Exception as exc:
        logger.warning("Supabase JWT verification failed: %s", exc)
        return None


def _extract_verified_client_ip(request: Request) -> str:
    """
    Extract verified client IP respecting TRUSTED_PROXY_HOPS.
    When TRUSTED_PROXY_HOPS > 0, takes the rightmost proxy-appended entry
    `parts[-TRUSTED_PROXY_HOPS]` (never client-spoofable `parts[0]`).
    """
    if TRUSTED_PROXY_HOPS > 0:
        raw_xff = request.headers.get("X-Forwarded-For") or ""
        parts = [entry.strip() for entry in raw_xff.split(",") if entry.strip()]
        if len(parts) >= TRUSTED_PROXY_HOPS:
            return parts[-TRUSTED_PROXY_HOPS]
    return request.client.host if request.client and request.client.host else "unknown"


def _extract_guest_keys(request: Request) -> tuple[str, Optional[str], str]:
    """
    Derive mandatory server-verified IP attribution key plus optional validated X-Guest-Id key.
    Returns (ip_key, dev_key, client_ip).
    """
    client_ip = _extract_verified_client_ip(request)
    ip_hash = hashlib.sha256(f"lawh-guest:{client_ip}".encode("utf-8")).hexdigest()[:24]
    ip_key = f"ip:{ip_hash}"

    dev_key: Optional[str] = None
    raw_guest = (request.headers.get("X-Guest-Id") or "").strip()
    if raw_guest:
        cleaned = re.sub(r"[^A-Za-z0-9_\-:.]", "", raw_guest)[:64]
        if len(cleaned) >= 8:
            dev_key = f"dev:{cleaned}"

    return ip_key, dev_key, client_ip


async def resolve_auth_context(request: Request) -> AuthContext:
    """
    Resolve caller identity from Authorization: Bearer <jwt> (authenticated user)
    or verified client IP + optional X-Guest-Id (guest trial mode with 3 free credits),
    plus optional validated BYOK header (X-User-Gemini-Key).
    """
    byok_key = _extract_user_gemini_key(request)
    byok_active = bool(byok_key)

    auth_header = (request.headers.get("Authorization") or "").strip()
    if auth_header.lower().startswith("bearer "):
        client_ip = _extract_verified_client_ip(request)
        token = auth_header[7:].strip()
        user_info = await _verify_supabase_jwt(token)
        if user_info is None:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail={
                    "code": "INVALID_TOKEN",
                    "detail": "انتهت جلستك أو رمز الدخول غير صالح. يرجى تسجيل الدخول مرة أخرى.",
                },
            )
        user_id = str(user_info["id"])
        email = str(user_info.get("email") or "").strip() or None
        is_admin = bool(email and email.strip().lower() in ADMIN_EMAILS)
        profile = await db.get_or_reset_user_profile(
            user_id=user_id,
            email=email,
            max_daily_credits=db.DEFAULT_DAILY_CREDITS,
        )
        raw_plan = str(profile.get("plan") or "free").strip().lower()
        plan: Literal["free", "pro"] = "pro" if raw_plan == "pro" else "free"
        pro_expires_at = profile.get("pro_expires_at") or None
        return AuthContext(
            is_authenticated=True,
            user_id=user_id,
            email=profile.get("email") or email,
            guest_id=None,
            remaining_credits=int(profile.get("daily_credits") or 0),
            max_credits=db.DEFAULT_DAILY_CREDITS,
            credits_reset_at=profile.get("credits_reset_at"),
            guest_ip_key=None,
            guest_dev_key=None,
            client_ip=client_ip,
            is_admin=is_admin,
            plan=plan,
            pro_expires_at=pro_expires_at,
            byok_active=byok_active,
            byok_key=byok_key,
        )

    ip_key, dev_key, client_ip = _extract_guest_keys(request)
    remaining = await db.get_guest_trial_remaining(
        ip_key=ip_key,
        dev_key=dev_key,
        max_ip_credits=GUEST_IP_MAX_CREDITS,
        max_dev_credits=db.DEFAULT_GUEST_CREDITS,
    )
    return AuthContext(
        is_authenticated=False,
        user_id=None,
        email=None,
        guest_id=ip_key,
        remaining_credits=remaining,
        max_credits=db.DEFAULT_GUEST_CREDITS,
        credits_reset_at=None,
        guest_ip_key=ip_key,
        guest_dev_key=dev_key,
        client_ip=client_ip,
        is_admin=False,
        plan="free",
        pro_expires_at=None,
        byok_active=byok_active,
        byok_key=byok_key,
    )


async def _consume_credits_or_raise(auth: AuthContext, cost: int) -> tuple[int, int]:
    """
    Atomically validate and deduct credits for authenticated users (15/day) or guests (3 trial),
    with Stage 21 bypasses for verified developer admins, BYOK callers, and active Lawh Pro users.
    Raises structured AUTH_REQUIRED (401) for exhausted guests or INSUFFICIENT_CREDITS (402)
    for signed-in users without enough daily credits.
    Returns (new_remaining_credits, deducted_cost).
    """
    if auth.is_admin:
        return auth.remaining_credits, 0

    if auth.byok_active:
        if cost > 0:
            _enforce_rate_limit(
                _byok_rate_limiter,
                f"ip:{auth.client_ip}",
                "Too many BYOK requests. Please wait a moment and try again.",
            )
        return auth.remaining_credits, 0

    if auth.is_authenticated and auth.plan == "pro":
        if cost > 0:
            _enforce_rate_limit(
                _byok_rate_limiter,
                f"pro:{auth.user_id}",
                "Too many requests. Please wait a moment and try again.",
            )
        return auth.remaining_credits, 0

    if cost <= 0:
        if not auth.is_authenticated and auth.remaining_credits <= 0:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail={
                    "code": "AUTH_REQUIRED",
                    "detail": "انتهت محاولات التجربة المجانية (3 رصيد). سجّل دخولك مجاناً لفتح 15 رصيد يومي وحفظ محاضراتك.",
                    "remaining_credits": 0,
                },
            )
        return auth.remaining_credits, 0

    if auth.is_authenticated and auth.user_id:
        allowed, new_rem, reset_at = await db.consume_user_credits(
            user_id=auth.user_id,
            cost=cost,
            email=auth.email,
            max_daily_credits=auth.max_credits,
        )
        auth.remaining_credits = new_rem
        if reset_at is not None:
            auth.credits_reset_at = reset_at
        if not allowed:
            raise HTTPException(
                status_code=status.HTTP_402_PAYMENT_REQUIRED,
                detail={
                    "code": "INSUFFICIENT_CREDITS",
                    "detail": f"رصيدك اليومي المتبقي ({new_rem}) لا يكفي لهذه العملية ({cost} رصيد). يتجدد رصيدك تلقائياً إلى 15 رصيد كل 24 ساعة.",
                    "remaining_credits": new_rem,
                    "required_credits": cost,
                    "credits_reset_at": auth.credits_reset_at,
                },
            )
        return new_rem, cost

    # Guest mode: enforce per-IP sliding-window rate limit before atomic dual-key trial deduction
    _enforce_rate_limit(
        _guest_rate_limiter,
        auth.client_ip,
        "Too many guest requests. Please wait a moment or sign in for 15 daily credits.",
    )
    ip_key = auth.guest_ip_key or auth.guest_id or "ip:unknown"
    allowed, new_rem = await db.consume_guest_credits(
        ip_key=ip_key,
        dev_key=auth.guest_dev_key,
        cost=cost,
        max_ip_credits=GUEST_IP_MAX_CREDITS,
        max_dev_credits=db.DEFAULT_GUEST_CREDITS,
    )
    auth.remaining_credits = new_rem
    if not allowed:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={
                "code": "AUTH_REQUIRED",
                "detail": "انتهت محاولات التجربة المجانية (3 رصيد). سجّل دخولك مجاناً لفتح 15 رصيد يومي وحفظ ملفاتك السحابية.",
                "remaining_credits": new_rem,
                "required_credits": cost,
            },
        )
    return new_rem, cost if cost > 0 else 0


async def _refund_credits_safe(auth: AuthContext, amount: int) -> None:
    """Atomically refund deducted credits if an upstream PDF or Gemini generation error occurs."""
    if amount <= 0:
        return
    try:
        if auth.is_authenticated and auth.user_id:
            restored = await db.refund_user_credits(
                user_id=auth.user_id,
                amount=amount,
                max_daily_credits=auth.max_credits,
            )
            auth.remaining_credits = restored
        else:
            ip_key = auth.guest_ip_key or auth.guest_id
            if ip_key:
                restored = await db.refund_guest_credits(
                    ip_key=ip_key,
                    dev_key=auth.guest_dev_key,
                    amount=amount,
                    max_ip_credits=GUEST_IP_MAX_CREDITS,
                    max_dev_credits=db.DEFAULT_GUEST_CREDITS,
                )
                auth.remaining_credits = restored
    except Exception as exc:
        logger.warning("Credit refund failed safely: %s", exc)


class CachedPageSummary(BaseModel):
    page_number: int
    board_mode: BoardMode
    use_deep_model: bool = False
    title: Optional[str] = None
    created_at: Optional[str] = None


class LectureSummary(BaseModel):
    id: str
    title: str
    total_pages: int
    created_at: Optional[str] = None
    cached_page_numbers: list[int] = Field(default_factory=list)
    cached_pages: list[CachedPageSummary] = Field(default_factory=list)
    has_cloud_pdf: bool = False
    storage_path: Optional[str] = None
    file_size_bytes: Optional[int] = None

    @model_validator(mode="after")
    def _sync_has_cloud_pdf(self) -> "LectureSummary":
        if self.storage_path and not self.has_cloud_pdf:
            self.has_cloud_pdf = True
        return self


class RecentLecturesResponse(BaseModel):
    lectures: list[LectureSummary] = Field(default_factory=list)
    supabase_configured: bool = False


class AskSlideRequest(BaseModel):
    lecture_id: Optional[str] = Field(
        default=None,
        max_length=64,
        description="Supabase UUID of the indexed lecture (for cached slide image + full-document RAG).",
    )
    page_number: int = Field(..., ge=1, description="Active 1-based page number.")
    question: str = Field(..., min_length=1, max_length=1000, description="Student's follow-up question.")
    board_mode: BoardMode = Field(
        default="auto",
        description="Requested board mode: auto, whiteboard, or pdf_overlay.",
    )
    current_plan_context: Optional[str] = Field(
        default=None,
        max_length=2500,
        description="Optional summary of the active slide's explanation for conversational continuity.",
    )
    annotation_focus: Optional[StudentAnnotationFocus] = Field(
        default=None,
        description="Optional student pointer/highlight focus on the active slide or whiteboard.",
    )


async def _embed_texts(
    texts: list[str],
    task_type: Literal["RETRIEVAL_DOCUMENT", "RETRIEVAL_QUERY"],
    batch_size: int = 50,
    genai_client: Optional[genai.Client] = None,
    is_byok: bool = False,
) -> list[list[float]]:
    """Generate 768-dim embeddings via gemini-embedding-001 in batches."""
    active_client = genai_client or _genai_client
    if active_client is None or not texts:
        return []

    vectors: list[list[float]] = []
    config = genai_types.EmbedContentConfig(
        task_type=task_type,
        output_dimensionality=EMBEDDING_DIM,
    )

    for start in range(0, len(texts), batch_size):
        batch = texts[start : start + batch_size]
        try:
            resp = await active_client.aio.models.embed_content(
                model=EMBEDDING_MODEL,
                contents=batch,
                config=config,
            )
        except Exception as exc:
            if is_byok:
                logger.warning(
                    "BYOK embedding batch failed (%s)",
                    type(exc).__name__,
                )
            raise
        embeddings = getattr(resp, "embeddings", None) or []
        for emb in embeddings:
            values = list(getattr(emb, "values", None) or [])
            if len(values) == EMBEDDING_DIM:
                vectors.append(values)

    return vectors


async def _ensure_lecture_indexed(
    file_hash: str,
    pdf_bytes: bytes,
    filename: str,
    user_id: Optional[str] = None,
    existing_lecture: Optional[dict[str, Any]] = None,
    storage_path: Optional[str] = None,
    file_size_bytes: Optional[int] = None,
    genai_client: Optional[genai.Client] = None,
    is_byok: bool = False,
) -> Optional[dict[str, Any]]:
    """
    Ensure the PDF exists in `lectures` (isolated to user_id) and has its full-document
    chunks indexed in `lecture_chunks`. Guests skip cloud DB persistence cleanly.
    """
    if not db.is_configured() or not user_id:
        return None

    lecture = existing_lecture or await db.get_lecture_by_hash(file_hash, user_id=user_id)
    if lecture is not None:
        if storage_path and not lecture.get("storage_path"):
            updated = await db.update_lecture_storage_path(
                str(lecture["id"]),
                user_id,
                storage_path,
                file_size_bytes=file_size_bytes,
            )
            if updated:
                lecture["storage_path"] = storage_path
                if file_size_bytes is not None:
                    lecture["file_size_bytes"] = file_size_bytes
        if await db.has_lecture_chunks(lecture["id"]):
            return lecture

    try:
        title, total_pages, page_texts = await asyncio.to_thread(
            _extract_all_pdf_pages_in_memory,
            pdf_bytes,
            filename,
        )
    except Exception as exc:
        logger.warning("Full-PDF text extraction skipped: %s", exc)
        return lecture

    if lecture is None:
        lecture = await db.create_or_get_lecture(
            file_hash=file_hash,
            title=title,
            total_pages=total_pages,
            user_id=user_id,
            storage_path=storage_path,
            file_size_bytes=file_size_bytes,
        )
    if lecture is None:
        return None

    # Build chunks across indexed pages with extractable text (capped at MAX_CHUNKS_PER_LECTURE)
    raw_chunks: list[dict[str, Any]] = []
    truncated_chunks = False
    for p_num in sorted(page_texts.keys()):
        page_chunks = _chunk_page_text(p_num, page_texts[p_num])
        remaining_slots = MAX_CHUNKS_PER_LECTURE - len(raw_chunks)
        if remaining_slots <= 0:
            truncated_chunks = True
            break
        if len(page_chunks) > remaining_slots:
            raw_chunks.extend(page_chunks[:remaining_slots])
            truncated_chunks = True
            break
        raw_chunks.extend(page_chunks)

    if truncated_chunks:
        logger.info(
            "Capped lecture '%s' (%d pages) RAG chunks to MAX_CHUNKS_PER_LECTURE=%d.",
            lecture["title"],
            total_pages,
            MAX_CHUNKS_PER_LECTURE,
        )

    if not raw_chunks:
        logger.info(
            "Indexed lecture '%s' (%d pages) with 0 text chunks (likely scanned PDF).",
            lecture["title"],
            total_pages,
        )
        return lecture

    try:
        vectors = await _embed_texts(
            [c["chunk_text"] for c in raw_chunks],
            task_type="RETRIEVAL_DOCUMENT",
            genai_client=genai_client,
            is_byok=is_byok,
        )
        if len(vectors) == len(raw_chunks):
            for chunk_item, vec in zip(raw_chunks, vectors):
                chunk_item["embedding"] = vec
            inserted = await db.insert_lecture_chunks(lecture["id"], raw_chunks)
            logger.info(
                "Indexed lecture '%s' (%d pages) | chunks_stored=%d | embed_model=%s(%dd)",
                lecture["title"],
                total_pages,
                inserted,
                EMBEDDING_MODEL,
                EMBEDDING_DIM,
            )
        else:
            logger.warning(
                "Embedding count mismatch (%d != %d); skipping chunk storage for lecture %s.",
                len(vectors),
                len(raw_chunks),
                lecture["id"],
            )
    except Exception as exc:
        logger.warning(
            "Full-PDF embedding/indexing failed (continuing without RAG): %s",
            type(exc).__name__ if is_byok else exc,
        )

    return lecture


async def _retrieve_rag_context(
    lecture_id: Optional[str],
    exclude_page_number: int,
    query_source_text: str,
    match_count: int = 3,
    genai_client: Optional[genai.Client] = None,
    is_byok: bool = False,
) -> Optional[str]:
    """
    Fetch top related chunks from a lecture via pgvector similarity search.
    Pass exclude_page_number=0 to search across ALL pages (used by /api/ask).
    """
    if not lecture_id or not db.is_configured():
        return None

    query_text = " ".join((query_source_text or "").split())[:1500]
    if not query_text:
        return None

    try:
        query_vecs = await _embed_texts(
            [query_text],
            task_type="RETRIEVAL_QUERY",
            genai_client=genai_client,
            is_byok=is_byok,
        )
        if not query_vecs:
            return None
        matches = await db.match_lecture_chunks(
            lecture_id=lecture_id,
            exclude_page_number=exclude_page_number,
            query_embedding=query_vecs[0],
            match_count=match_count,
        )
        if not matches:
            return None

        formatted_lines: list[str] = []
        for idx, item in enumerate(matches, start=1):
            p_num = item.get("page_number")
            snippet = " ".join(str(item.get("chunk_text", "")).split())[:500]
            if snippet:
                formatted_lines.append(f"[{idx}] (Page {p_num}): {snippet}")
        if not formatted_lines:
            return None

        logger.info(
            "RAG retrieved %d related chunks for lecture=%s exclude_page=%d from pages=%s",
            len(formatted_lines),
            lecture_id,
            exclude_page_number,
            [m.get("page_number") for m in matches],
        )
        return "\n".join(formatted_lines)
    except Exception as exc:
        logger.warning(
            "RAG retrieval failed (continuing without RAG context): %s",
            type(exc).__name__ if is_byok else exc,
        )
        return None


def _build_response_from_cache(
    lecture: dict[str, Any],
    cached_row: dict[str, Any],
    auth: Optional[AuthContext] = None,
) -> ExplainSlideWithAudioResponse:
    """Reconstruct ExplainSlideWithAudioResponse from a Supabase explained_pages row."""
    plan = LecturePlan.model_validate(cached_row["plan_json"])
    raw_img = str(cached_row["page_image_base64"])
    slide_uri = (
        raw_img
        if raw_img.startswith("data:image/")
        else f"data:image/jpeg;base64,{raw_img}"
    )

    raw_audios = cached_row.get("step_audios_json") or []
    step_audio = [StepAudioPayload.model_validate(item) for item in raw_audios]

    return ExplainSlideWithAudioResponse(
        plan=plan,
        slide_image_data_uri=slide_uri,
        slide_width=int(cached_row.get("slide_width") or 1280),
        slide_height=int(cached_row.get("slide_height") or 720),
        page_number=int(cached_row["page_number"]),
        total_pages=int(lecture["total_pages"]),
        step_audio=step_audio,
        cached=True,
        lecture_id=str(lecture["id"]),
        remaining_credits=auth.remaining_credits if auth is not None else None,
        is_admin=auth.is_admin if auth is not None else False,
        byok_active=auth.byok_active if auth is not None else False,
        user_plan=auth.plan if auth is not None else "free",
    )


async def _synthesize_google_chirp_b64(text: str) -> Optional[str]:
    """Synthesize crisp Arabic-English MP3 via Google Cloud TTS Chirp 3 HD REST API."""
    if not GOOGLE_TTS_ENABLED or not GOOGLE_TTS_API_KEY:
        return None

    payload = {
        "input": {"text": text},
        "voice": {
            "languageCode": GOOGLE_TTS_LANGUAGE,
            "name": GOOGLE_TTS_VOICE,
        },
        "audioConfig": {
            "audioEncoding": "MP3",
        },
    }

    try:
        tts_headers = {"X-Goog-Api-Key": GOOGLE_TTS_API_KEY}
        if _http_client is not None:
            resp = await _http_client.post(
                GOOGLE_TTS_ENDPOINT,
                headers=tts_headers,
                json=payload,
            )
        else:
            async with httpx.AsyncClient(timeout=TTS_TIMEOUT_SEC) as client:
                resp = await client.post(
                    GOOGLE_TTS_ENDPOINT,
                    headers=tts_headers,
                    json=payload,
                )

        if resp.status_code != 200:
            logger.warning(
                "Google Cloud TTS Chirp 3 HD returned HTTP %d (falling back to edge-tts %s): %s",
                resp.status_code,
                TTS_VOICE,
                resp.text[:200],
            )
            return None

        data = resp.json()
        audio_b64 = data.get("audioContent")
        if isinstance(audio_b64, str) and audio_b64.strip():
            return audio_b64.strip()
        return None
    except Exception as exc:
        logger.warning(
            "Google Cloud TTS Chirp 3 HD request failed (falling back to edge-tts %s): %s",
            TTS_VOICE,
            type(exc).__name__,
        )
        return None


_ARABIC_HARAKAT_RE = re.compile(r"[\u064B-\u065F\u0670\u0640]")
_RAW_CODE_PUNCT_RE = re.compile(r'"""|\'\'\'|[#{}\[\];`]')
_EN_PHRASE_RE = re.compile(
    r"[A-Za-z][A-Za-z0-9_/\-+.]*(?:\s+[A-Za-z0-9][A-Za-z0-9_/\-+.]*)*"
)
_SPEAKABLE_RE = re.compile(r"[A-Za-z0-9\u0600-\u06FF]")


def _clean_speech_for_tts(text: str) -> str:
    """
    Normalize speech_ar for crisp Arabic-English TTS synthesis:
    - Strip Arabic harakat/diacritics and tatweel.
    - Expand awkward Python tokens (__init__, elif, str, int) into natural spoken words.
    - Remove raw code punctuation (#, \"\"\", {}, [], ;, backticks).
    """
    cleaned = (text or "").strip()
    if not cleaned:
        return ""

    # 1. Strip Arabic harakat ([\u064B-\u065F\u0670]) and tatweel (\u0640)
    cleaned = _ARABIC_HARAKAT_RE.sub("", cleaned)

    # 2. Normalize English possessives (e.g. "Newton's" -> "Newtons", "Ohm's" -> "Ohms")
    # so the bilingual segment splitter never detaches "'s" as an isolated letter.
    cleaned = re.sub(r"\b([A-Za-z]{2,})['’]s\b", r"\1s", cleaned)

    # 3. Normalize common Python code tokens into natural spoken English
    cleaned = re.sub(r"__init__", "init", cleaned)
    cleaned = re.sub(r"\belif\b", "else if", cleaned)
    cleaned = re.sub(r"\bstr\b", "string", cleaned)
    cleaned = re.sub(r"\bint\b", "integer", cleaned)

    # 4. Strip raw code punctuation that causes robotic pauses or spoken symbol names
    cleaned = _RAW_CODE_PUNCT_RE.sub(" ", cleaned)

    # 5. Collapse redundant whitespace
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def _split_bilingual_segments(text: str) -> list[tuple[Literal["ar", "en"], str]]:
    """
    Split a bilingual sentence into sequential Arabic and English runs so multi-word English
    technical phrases (e.g. 'Iteration Control Structure', 'for loop', 'Exception Handling')
    are spoken by a native English neural voice inside the Arabic narration.
    """
    segments: list[tuple[Literal["ar", "en"], str]] = []
    pos = 0
    for match in _EN_PHRASE_RE.finditer(text):
        start, end = match.span()
        if start > pos:
            ar_part = text[pos:start].strip()
            if ar_part and _SPEAKABLE_RE.search(ar_part):
                segments.append(("ar", ar_part))
        en_part = match.group(0).strip(".,:;!?() ")
        if en_part and _SPEAKABLE_RE.search(en_part):
            segments.append(("en", en_part))
        pos = end

    if pos < len(text):
        tail = text[pos:].strip()
        if tail and _SPEAKABLE_RE.search(tail):
            segments.append(("ar", tail))

    return segments


def _strip_id3v2(mp3_bytes: bytes) -> bytes:
    """Strip any leading ID3v2 header so concatenated MPEG-2 CBR frames play seamlessly on iOS."""
    if len(mp3_bytes) >= 10 and mp3_bytes[:3] == b"ID3":
        tag_size = (
            ((mp3_bytes[6] & 0x7F) << 21)
            | ((mp3_bytes[7] & 0x7F) << 14)
            | ((mp3_bytes[8] & 0x7F) << 7)
            | (mp3_bytes[9] & 0x7F)
        )
        offset = 10 + tag_size
        if offset < len(mp3_bytes):
            return mp3_bytes[offset:]
    return mp3_bytes


async def _synthesize_edge_segment(
    lang: Literal["ar", "en"],
    segment_text: str,
) -> tuple[bytes, list[tuple[str, int, int]]]:
    """
    Synthesize a single Arabic or English segment into raw headerless CBR MP3 bytes
    alongside raw WordBoundary events as (word_text, offset_100ns, duration_100ns).
    """
    voice = EDGE_TTS_EN_VOICE if lang == "en" else EDGE_TTS_VOICE
    rate = EDGE_TTS_EN_RATE if lang == "en" else EDGE_TTS_RATE
    communicate = edge_tts.Communicate(
        segment_text,
        voice,
        rate=rate,
        boundary="WordBoundary",
    )
    chunks: list[bytes] = []
    boundaries: list[tuple[str, int, int]] = []
    async for chunk in communicate.stream():
        chunk_type = chunk.get("type")
        if chunk_type == "audio" and chunk.get("data"):
            chunks.append(chunk["data"])
        elif chunk_type == "WordBoundary":
            word_text = str(chunk.get("text") or "").strip()
            if word_text:
                offset_ticks = int(chunk.get("offset") or 0)
                duration_ticks = int(chunk.get("duration") or 0)
                boundaries.append((word_text, offset_ticks, duration_ticks))
    audio_bytes = _strip_id3v2(b"".join(chunks)) if chunks else b""
    return audio_bytes, boundaries


_CBR_MP3_FRAME_BYTES: int = 144   # 24kHz / 48kbps mono MPEG-2 Layer III = 144 bytes per 24ms frame
_CBR_MP3_FRAME_MS: float = 24.0   # 576 samples / 24,000 Hz = exactly 24.0ms per frame
_SPLICE_TRIM_FRAMES: int = 7      # ~168ms (1008 bytes) trimmed at internal splice boundaries
_MIN_RETAINED_FRAMES: int = 6     # Always retain at least ~144ms so short words never vanish


def _trim_cbr_mp3_splice(
    mp3_bytes: bytes,
    trim_lead: bool,
    trim_tail: bool,
    frames: int = _SPLICE_TRIM_FRAMES,
) -> tuple[bytes, int]:
    """
    Trim leading/trailing silence padding on 144-byte CBR MPEG-2 Layer III frame boundaries
    at internal splice points when concatenating multiple edge-tts segments.
    Returns (trimmed_bytes, lead_frames_trimmed).
    """
    if not mp3_bytes or (not trim_lead and not trim_tail):
        return mp3_bytes, 0
    # Verify MPEG-2 Layer III header sync (0xFF 0xF2 / 0xFF 0xF3) before frame-aligned slicing
    if len(mp3_bytes) < _CBR_MP3_FRAME_BYTES * (_MIN_RETAINED_FRAMES + 2):
        return mp3_bytes, 0
    if mp3_bytes[0] != 0xFF or (mp3_bytes[1] & 0xFE) != 0xF2:
        return mp3_bytes, 0

    total_frames = len(mp3_bytes) // _CBR_MP3_FRAME_BYTES
    max_trimmable = max(0, total_frames - _MIN_RETAINED_FRAMES)
    if max_trimmable == 0:
        return mp3_bytes, 0

    lead_frames = 0
    tail_frames = 0
    if trim_lead and trim_tail:
        per_side = min(frames, max_trimmable // 2)
        lead_frames = per_side
        tail_frames = per_side
    elif trim_lead:
        lead_frames = min(frames, max_trimmable)
    elif trim_tail:
        tail_frames = min(frames, max_trimmable)

    start_byte = lead_frames * _CBR_MP3_FRAME_BYTES
    end_byte = len(mp3_bytes) - (tail_frames * _CBR_MP3_FRAME_BYTES)
    if start_byte >= end_byte:
        return mp3_bytes, 0
    return mp3_bytes[start_byte:end_byte], lead_frames


async def _synthesize_edge_tts_b64(text: str) -> tuple[Optional[str], list[WordTiming]]:
    """
    Free bilingual MP3 synthesis via edge-tts:
    Synthesizes Arabic runs (ar-AE-HamdanNeural, +8%) and English runs (en-US-AndrewNeural, +5%)
    concurrently, trims ~7 leading/trailing silence frames (1008 bytes) at internal splice
    boundaries, concatenates raw 24kHz/48kbps mono CBR MP3 frames with zero external deps,
    and returns (audio_base64, splice_adjusted_word_timings).
    """
    segments = _split_bilingual_segments(text)
    if not segments:
        return None, []

    try:
        tasks = [
            _synthesize_edge_segment(lang, seg_text)
            for lang, seg_text in segments
        ]
        results = await asyncio.gather(*tasks, return_exceptions=True)

        raw_parts: list[tuple[bytes, list[tuple[str, int, int]]]] = []
        for (lang, seg_text), res in zip(segments, results):
            if isinstance(res, tuple) and len(res) == 2 and isinstance(res[0], bytes) and res[0]:
                raw_parts.append((res[0], res[1]))
            elif isinstance(res, Exception):
                logger.warning(
                    "Bilingual edge-tts segment failed (lang=%s, text=%r): %s",
                    lang,
                    seg_text[:40],
                    res,
                )

        if raw_parts:
            stitched_parts: list[bytes] = []
            word_timings: list[WordTiming] = []
            cumulative_ms = 0.0
            multi_segment = len(raw_parts) > 1
            last_idx = len(raw_parts) - 1

            for idx, (part_bytes, boundaries) in enumerate(raw_parts):
                if multi_segment:
                    trimmed_part, lead_frames = _trim_cbr_mp3_splice(
                        part_bytes,
                        trim_lead=(idx > 0),
                        trim_tail=(idx < last_idx),
                    )
                else:
                    trimmed_part, lead_frames = part_bytes, 0

                lead_trim_ms = lead_frames * _CBR_MP3_FRAME_MS
                for word_text, offset_ticks, duration_ticks in boundaries:
                    abs_start_ms = max(
                        0,
                        round(cumulative_ms + max(0.0, (offset_ticks / 10_000.0) - lead_trim_ms)),
                    )
                    dur_ms = max(0, round(duration_ticks / 10_000.0))
                    word_timings.append(
                        WordTiming(
                            word=word_text,
                            start_ms=abs_start_ms,
                            duration_ms=dur_ms,
                        )
                    )

                stitched_parts.append(trimmed_part)
                cumulative_ms += (len(trimmed_part) / _CBR_MP3_FRAME_BYTES) * _CBR_MP3_FRAME_MS

            word_timings.sort(key=lambda item: item.start_ms)
            return base64.b64encode(b"".join(stitched_parts)).decode("ascii"), word_timings

        # Fallback to single-voice synthesis if segmented stitching produced no audio
        single_bytes, single_boundaries = await _synthesize_edge_segment("ar", text)
        if single_bytes:
            fallback_timings = [
                WordTiming(
                    word=word_text,
                    start_ms=max(0, round(offset_ticks / 10_000.0)),
                    duration_ms=max(0, round(duration_ticks / 10_000.0)),
                )
                for word_text, offset_ticks, duration_ticks in single_boundaries
            ]
            fallback_timings.sort(key=lambda item: item.start_ms)
            return base64.b64encode(single_bytes).decode("ascii"), fallback_timings
        return None, []
    except Exception as exc:
        logger.warning("edge-tts synthesis failed (ar=%s, en=%s): %s", EDGE_TTS_VOICE, EDGE_TTS_EN_VOICE, exc)
        return None, []


async def _synthesize_step_audio_b64(text: str) -> tuple[Optional[str], list[WordTiming]]:
    """Generate MP3 speech + WordBoundary timings: optional Google Cloud TTS Chirp 3 HD if explicitly configured, else bilingual edge-tts."""
    cleaned = _clean_speech_for_tts(text)
    if not cleaned:
        return None, []

    if GOOGLE_TTS_ENABLED and GOOGLE_TTS_API_KEY:
        chirp_b64 = await _synthesize_google_chirp_b64(cleaned)
        if chirp_b64:
            return chirp_b64, []

    return await _synthesize_edge_tts_b64(cleaned)


async def _synthesize_plan_audio(plan: LecturePlan) -> list[StepAudioPayload]:
    """Synthesize all TeachingStep narrations concurrently using asyncio.gather."""
    tasks = [
        asyncio.wait_for(
            _synthesize_step_audio_b64(step.speech_ar),
            timeout=TTS_TIMEOUT_SEC,
        )
        for step in plan.steps
    ]
    results = await asyncio.gather(*tasks, return_exceptions=True)

    payloads: list[StepAudioPayload] = []
    for step, result in zip(plan.steps, results):
        if isinstance(result, tuple) and len(result) == 2 and isinstance(result[0], str) and result[0]:
            audio_b64: Optional[str] = result[0]
            word_timings: list[WordTiming] = list(result[1] or [])
        else:
            if isinstance(result, Exception):
                logger.warning("TTS failed/timed out for step %d: %s", step.step_id, result)
            audio_b64 = None
            word_timings = []
        payloads.append(
            StepAudioPayload(
                step_id=step.step_id,
                audio_base64=audio_b64,
                word_timings=word_timings,
            )
        )
    return payloads


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------
@app.get("/health")
async def health_check() -> dict[str, str]:
    return {"status": "ok"}


@app.get(
    "/api/me",
    response_model=MeResponse,
    summary="Return current authenticated user profile & remaining daily credits, or guest trial credits",
)
async def get_current_account(
    auth: AuthContext = Depends(resolve_auth_context),
) -> MeResponse:
    return MeResponse(
        authenticated=auth.is_authenticated,
        user_id=auth.user_id,
        email=auth.email,
        remaining_credits=auth.remaining_credits,
        max_credits=auth.max_credits,
        credits_reset_at=auth.credits_reset_at,
        is_admin=auth.is_admin,
        byok_active=auth.byok_active,
        plan=auth.plan,
        pro_expires_at=auth.pro_expires_at,
    )


_REDEEM_ERROR_MESSAGES: dict[str, str] = {
    "INVALID_CODE": (
        "كود التفعيل غير صحيح. تأكد من كتابة الكود بدقة وحاول مرة أخرى. • "
        "Invalid activation code. Please check the code and try again."
    ),
    "ALREADY_REDEEMED": (
        "تم استخدام كود التفعيل هذا مسبقاً. • "
        "This activation code has already been redeemed."
    ),
    "CODE_EXPIRED": (
        "انتهت صلاحية كود التفعيل هذا. • "
        "This activation code has expired."
    ),
}


@app.post(
    "/api/subscription/redeem",
    response_model=RedeemCodeResponse,
    summary="Redeem a Lawh Pro activation code for the authenticated user",
)
async def redeem_subscription_code(
    payload: RedeemCodeRequest,
    auth: AuthContext = Depends(resolve_auth_context),
) -> RedeemCodeResponse:
    user_id = _require_authenticated(
        auth,
        "يرجى تسجيل الدخول لتفعيل اشتراك لَوح برو.",
    )
    if not db.is_configured():
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Supabase subscription service is not configured on the server.",
        )

    _enforce_rate_limit(
        _redeem_rate_limiter,
        f"user:{user_id}",
        "محاولات تفعيل كثيرة جداً. يرجى الانتظار دقيقة ثم المحاولة مجدداً. • Too many redemption attempts. Please wait a minute and try again.",
    )
    _enforce_rate_limit(
        _redeem_rate_limiter,
        f"ip:{auth.client_ip}",
        "محاولات تفعيل كثيرة جداً. يرجى الانتظار دقيقة ثم المحاولة مجدداً. • Too many redemption attempts. Please wait a minute and try again.",
    )

    result = await db.redeem_activation_code(
        payload.code,
        user_id=user_id,
        email=auth.email,
    )

    if not result.get("success"):
        status_code = str(result.get("status_code") or "INVALID_CODE").strip().upper()
        if status_code == "SERVICE_UNAVAILABLE":
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail={
                    "code": "SERVICE_UNAVAILABLE",
                    "detail": (
                        "خدمة التفعيل غير متاحة مؤقتاً. يرجى المحاولة بعد قليل. • "
                        "Subscription activation service is temporarily unavailable."
                    ),
                },
            )
        err_msg = _REDEEM_ERROR_MESSAGES.get(
            status_code,
            _REDEEM_ERROR_MESSAGES["INVALID_CODE"],
        )
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "code": status_code,
                "detail": err_msg,
            },
        )

    pro_expires_at = result.get("pro_expires_at")
    logger.info(
        "Lawh Pro redeemed | user=%s | plan=%s | expires=%s",
        user_id,
        result.get("plan"),
        pro_expires_at,
    )
    return RedeemCodeResponse(
        success=True,
        plan="pro",
        pro_expires_at=pro_expires_at,
        message="تم تفعيل اشتراك لَوح برو بنجاح! • Lawh Pro activated successfully!",
    )


@app.get(
    "/api/lectures",
    response_model=RecentLecturesResponse,
    summary="List the authenticated user's indexed lectures and cached pages from Supabase",
)
async def list_lectures(
    auth: AuthContext = Depends(resolve_auth_context),
) -> RecentLecturesResponse:
    if not db.is_configured():
        return RecentLecturesResponse(lectures=[], supabase_configured=False)
    if not auth.is_authenticated or not auth.user_id:
        return RecentLecturesResponse(lectures=[], supabase_configured=True)

    rows = await db.list_lectures_with_cached_pages(user_id=auth.user_id)
    return RecentLecturesResponse(
        lectures=[LectureSummary.model_validate(row) for row in rows],
        supabase_configured=True,
    )


@app.post(
    "/api/lectures/upload",
    response_model=LectureSummary,
    summary="Upload and index a PDF (<= 25 MB) into the authenticated user's Cloud PDF Library",
)
async def upload_cloud_lecture(
    file: UploadFile = File(..., description="Lecture PDF file (max 25 MB)"),
    auth: AuthContext = Depends(resolve_auth_context),
) -> LectureSummary:
    user_id = _require_authenticated(
        auth,
        "يرجى تسجيل الدخول لرفع ملفات PDF إلى مكتبتك السحابية.",
    )
    if not db.is_configured():
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Supabase cloud library is not configured on the server.",
        )

    _enforce_rate_limit(
        _lecture_upload_rate_limiter,
        f"user:{user_id}",
        "Too many lecture uploads. Please wait a minute and try again.",
    )

    if file.content_type and file.content_type not in (
        "application/pdf",
        "application/octet-stream",
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Unsupported content type '{file.content_type}'. Please upload a PDF file.",
        )

    pdf_bytes = await _read_upload_bounded(file, MAX_PDF_SIZE_BYTES)
    file_size_bytes = len(pdf_bytes)

    def _validate_pdf(raw: bytes) -> int:
        with fitz.open(stream=raw, filetype="pdf") as doc:
            if doc.needs_pass:
                raise PdfEncryptedError("PDF is password-protected and cannot be read.")
            if doc.page_count == 0:
                raise PdfPageRangeError("PDF contains zero pages.")
            return int(doc.page_count)

    try:
        validated_pages = await asyncio.to_thread(_validate_pdf, pdf_bytes)
    except PdfEncryptedError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc),
        ) from exc
    except PdfPageRangeError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
    except Exception as exc:
        logger.warning("Failed to validate uploaded cloud PDF: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Corrupted or unreadable PDF document.",
        ) from exc

    file_hash = hashlib.sha256(pdf_bytes).hexdigest()
    existing_lecture = await db.get_lecture_by_hash(file_hash, user_id=user_id)
    if existing_lecture is None:
        current_count = await db.count_user_lectures(user_id)
        if current_count >= db.MAX_USER_LECTURES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    f"Cloud PDF library limit reached (maximum {db.MAX_USER_LECTURES} lectures). "
                    "Please delete an older lecture before uploading a new one."
                ),
            )

    storage_path = await db.upload_user_pdf(user_id, file_hash, pdf_bytes)
    if not storage_path:
        if existing_lecture and existing_lecture.get("storage_path"):
            storage_path = str(existing_lecture["storage_path"])
        else:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Failed to store PDF in cloud storage. Please try again later.",
            )

    upload_genai_client = (
        genai.Client(api_key=auth.byok_key)
        if (auth.byok_active and auth.byok_key)
        else _genai_client
    )
    lecture_row = await _ensure_lecture_indexed(
        file_hash=file_hash,
        pdf_bytes=pdf_bytes,
        filename=file.filename or "lecture.pdf",
        user_id=user_id,
        existing_lecture=existing_lecture,
        storage_path=storage_path,
        file_size_bytes=file_size_bytes,
        genai_client=upload_genai_client,
        is_byok=auth.byok_active,
    )
    if lecture_row is None:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Failed to create lecture record in database.",
        )

    lecture_id = str(lecture_row["id"])
    if (
        lecture_row.get("storage_path") != storage_path
        or lecture_row.get("file_size_bytes") != file_size_bytes
    ):
        await db.update_lecture_storage_path(
            lecture_id,
            user_id,
            storage_path,
            file_size_bytes=file_size_bytes,
        )
        lecture_row["storage_path"] = storage_path
        lecture_row["file_size_bytes"] = file_size_bytes

    cached_page_numbers: list[int] = []
    cached_pages: list[CachedPageSummary] = []
    if existing_lecture is not None:
        all_rows = await db.list_lectures_with_cached_pages(
            user_id=user_id,
            limit=db.MAX_USER_LECTURES,
        )
        for item in all_rows:
            if str(item.get("id")) == lecture_id:
                cached_page_numbers = list(item.get("cached_page_numbers") or [])
                cached_pages = [
                    CachedPageSummary.model_validate(cp)
                    for cp in (item.get("cached_pages") or [])
                ]
                break

    logger.info(
        "Uploaded cloud PDF | user=%s | lecture=%s | pages=%d | size_kb=%.1f",
        user_id,
        lecture_id,
        int(lecture_row.get("total_pages") or validated_pages),
        file_size_bytes / 1024.0,
    )

    return LectureSummary(
        id=lecture_id,
        title=str(lecture_row.get("title") or file.filename or "Untitled Lecture"),
        total_pages=int(lecture_row.get("total_pages") or validated_pages),
        created_at=lecture_row.get("created_at"),
        cached_page_numbers=cached_page_numbers,
        cached_pages=cached_pages,
        has_cloud_pdf=bool(storage_path),
        storage_path=storage_path,
        file_size_bytes=file_size_bytes,
    )


@app.get(
    "/api/lectures/{lecture_id}/pages/{page_number}",
    response_model=ExplainSlideWithAudioResponse,
    summary="Load a user-isolated cached explained slide directly by lecture_id without re-uploading the PDF",
)
async def get_cached_lecture_page(
    lecture_id: str,
    page_number: int,
    board_mode: Optional[BoardMode] = Query(default=None),
    use_deep_model: Optional[bool] = Query(default=None),
    auth: AuthContext = Depends(resolve_auth_context),
) -> ExplainSlideWithAudioResponse:
    if not db.is_configured():
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Supabase caching is not configured on the server.",
        )
    if not auth.is_authenticated or not auth.user_id:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={
                "code": "AUTH_REQUIRED",
                "detail": "يرجى تسجيل الدخول للوصول إلى محاضراتك المحفوظة.",
            },
        )

    found = await db.get_cached_page_by_lecture_id(
        lecture_id=lecture_id,
        page_number=page_number,
        board_mode=board_mode,
        use_deep_model=use_deep_model,
        user_id=auth.user_id,
    )
    if found is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Cached explanation not found for lecture '{lecture_id}' page {page_number}.",
        )

    lecture, cached_row = found
    try:
        cached_resp = _build_response_from_cache(lecture, cached_row, auth=auth)
        return cached_resp
    except (ValidationError, KeyError, ValueError) as exc:
        logger.error("Corrupted cached explained_pages row: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Cached slide payload failed schema validation.",
        ) from exc


@app.post(
    "/api/lectures/{lecture_id}/explain",
    response_model=ExplainSlideWithAudioResponse,
    summary="Explain any page of a cloud-stored lecture PDF directly without re-uploading from mobile",
)
async def explain_cloud_lecture_page(
    lecture_id: str,
    payload: ExplainCloudLectureRequest,
    auth: AuthContext = Depends(resolve_auth_context),
) -> ExplainSlideWithAudioResponse:
    user_id = _require_authenticated(
        auth,
        "يرجى تسجيل الدخول لشرح المحاضرات من مكتبتك السحابية.",
    )
    if not _is_valid_uuid(lecture_id):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid lecture_id format.",
        )
    if not db.is_configured():
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Supabase cloud library is not configured on the server.",
        )
    active_genai_client, is_byok = _resolve_genai_client(auth)

    req_started = time.perf_counter()
    lecture = await db.get_lecture_by_id(lecture_id, user_id)
    if lecture is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Lecture '{lecture_id}' not found.",
        )

    stored_total_pages = int(lecture.get("total_pages") or 0)
    if stored_total_pages > 0 and payload.page_number > stored_total_pages:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"page_number={payload.page_number} is out of range (valid pages: 1..{stored_total_pages}).",
        )

    # 1. Fast cache hit path (0 credits!)
    cached_row = await db.get_cached_explained_page(
        lecture_id=lecture_id,
        page_number=payload.page_number,
        board_mode=payload.board_mode,
        use_deep_model=payload.use_deep_model,
    )
    if cached_row is not None:
        try:
            cached_response = _build_response_from_cache(lecture, cached_row, auth=auth)
            elapsed_ms = (time.perf_counter() - req_started) * 1000.0
            logger.info(
                "CLOUD CACHE HIT | user=%s | lecture=%s | page=%d/%d | mode=%s | deep=%s | %.1fms",
                user_id,
                lecture_id,
                payload.page_number,
                int(lecture.get("total_pages") or payload.page_number),
                payload.board_mode,
                payload.use_deep_model,
                elapsed_ms,
            )
            return cached_response
        except (ValidationError, KeyError, ValueError) as exc:
            logger.warning(
                "Cached cloud page invalid; regenerating lecture=%s page=%d: %s",
                lecture_id,
                payload.page_number,
                exc,
            )

    # 2. Cache miss: verify cloud storage_path & download original PDF bytes
    storage_path = str(lecture.get("storage_path") or "").strip()
    if not storage_path:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No cloud PDF is stored for this lecture. Please re-upload the PDF.",
        )

    pdf_bytes = await db.download_user_pdf(storage_path, user_id)
    if not pdf_bytes:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Stored cloud PDF file could not be downloaded or is no longer available.",
        )

    # 3. Consume 2 credits atomically with automatic refund on upstream error
    remaining_credits, deducted = await _consume_credits_or_raise(
        auth, cost=CREDIT_COST_PDF_EXPLAIN
    )

    try:
        try:
            image_bytes, total_pages, slide_width, slide_height, current_page_text = (
                await asyncio.to_thread(
                    _render_pdf_page_in_memory,
                    pdf_bytes,
                    payload.page_number,
                    PDF_RENDER_DPI,
                    MAX_RENDER_DIM_PX,
                )
            )
        except PdfEncryptedError as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=str(exc),
            ) from exc
        except PdfPageRangeError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=str(exc),
            ) from exc
        except (fitz.FileDataError, RuntimeError) as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Corrupted or unreadable PDF document.",
            ) from exc

        rag_context = await _retrieve_rag_context(
            lecture_id=lecture_id,
            exclude_page_number=payload.page_number,
            query_source_text=current_page_text,
            match_count=3,
            genai_client=active_genai_client,
            is_byok=is_byok,
        )

        effective_prev_summary: Optional[str] = (payload.prev_page_summary or "").strip() or None
        if payload.page_number > 1 and not effective_prev_summary:
            try:
                prev_cached = await db.get_cached_page_by_lecture_id(
                    lecture_id=lecture_id,
                    page_number=payload.page_number - 1,
                    user_id=user_id,
                )
                if prev_cached is not None:
                    _, prev_row = prev_cached
                    effective_prev_summary = _summarize_cached_plan(prev_row.get("plan_json"))
            except Exception as exc:
                logger.warning(
                    "Cross-page summary lookup for cloud lecture=%s page=%d failed safely: %s",
                    lecture_id,
                    payload.page_number - 1,
                    exc,
                )
                effective_prev_summary = None

        model_chain = _build_model_fallback_chain(payload.use_deep_model)
        system_prompt = build_tutor_system_prompt(
            payload.board_mode,
            rag_context=rag_context,
            page_number=payload.page_number,
            prev_page_summary=effective_prev_summary,
        )
        continuity_hint = (
            "You may open Step 1 with a brief 1-clause welcome since this is Page 1."
            if payload.page_number == 1
            else (
                f"This is Page {payload.page_number} (mid-lecture): DO NOT greet or re-introduce the lecture—open Step 1 "
                "with a natural 1-sentence transition continuing directly from the previous slide."
            )
        )
        user_instruction = (
            f"Explain slide page {payload.page_number} of {total_pages} from this lecture PDF deeply and thoroughly. "
            f"Do NOT summarize briefly: unpack every concept, diagram component, equation, or code line into "
            f"6 to 8 detailed steps, including concrete mental analogies, worked examples, and an exam takeaway wb_note. "
            f"Keep each step's speech_ar strictly 22 to 42 words in warm, clear White Saudi Educational Arabic "
            f"(عربية سعودية بيضاء تعليمية قريبة من الفصحى المبسطة) WITHOUT Arabic harakat or raw code symbols "
            f"(#, {{}}, [], ;) inside speech_ar, placing a natural Arabic classifier noun right before every English "
            f"technical term. {continuity_hint} For EVERY wb_code action, you MUST populate the `code` field with "
            f"3 to 8 lines of real runnable code separated by real newlines (never empty). "
            f"Follow board_mode='{payload.board_mode}' strictly and return a valid LecturePlan JSON."
        )

        logger.info(
            "Cloud explaining page %d/%d | user=%s | lecture=%s | mode=%s | chain=%s | img_kb=%.1f | rem_credits=%d",
            payload.page_number,
            total_pages,
            user_id,
            lecture_id,
            payload.board_mode,
            " -> ".join(model_chain),
            len(image_bytes) / 1024.0,
            remaining_credits,
        )

        plan, used_model = await _generate_plan_with_fallback(
            image_bytes=image_bytes,
            system_prompt=system_prompt,
            user_instruction=user_instruction,
            model_chain=model_chain,
            genai_client=active_genai_client,
            is_byok=is_byok,
        )
    except Exception:
        await _refund_credits_safe(auth, deducted)
        raise

    sanitized_plan = _sanitize_plan(plan, payload.board_mode)
    encoded_b64 = base64.b64encode(image_bytes).decode("ascii")
    step_audio = await _synthesize_plan_audio(sanitized_plan)

    await db.save_explained_page(
        lecture_id=lecture_id,
        page_number=payload.page_number,
        board_mode=payload.board_mode,
        use_deep_model=payload.use_deep_model,
        plan_json=sanitized_plan.model_dump(mode="json"),
        page_image_base64=encoded_b64,
        slide_width=slide_width,
        slide_height=slide_height,
        step_audios_json=[item.model_dump(mode="json") for item in step_audio],
    )

    logger.info(
        "Completed cloud page %d/%d | lecture=%s | used_model=%s | steps=%d | audio_ready=%d/%d | rag=%s | rem_credits=%d",
        payload.page_number,
        total_pages,
        lecture_id,
        used_model,
        len(sanitized_plan.steps),
        sum(1 for a in step_audio if a.audio_base64),
        len(step_audio),
        bool(rag_context),
        remaining_credits,
    )

    return ExplainSlideWithAudioResponse(
        plan=sanitized_plan,
        slide_image_data_uri=f"data:image/jpeg;base64,{encoded_b64}",
        slide_width=slide_width,
        slide_height=slide_height,
        page_number=payload.page_number,
        total_pages=total_pages,
        step_audio=step_audio,
        cached=False,
        lecture_id=lecture_id,
        remaining_credits=remaining_credits,
        is_admin=auth.is_admin,
        byok_active=auth.byok_active,
        user_plan=auth.plan,
    )


@app.delete(
    "/api/lectures/{lecture_id}",
    summary="Delete an owned lecture, its cached pages/chunks, and its cloud PDF file",
)
async def delete_cloud_lecture(
    lecture_id: str,
    auth: AuthContext = Depends(resolve_auth_context),
) -> dict[str, Any]:
    user_id = _require_authenticated(
        auth,
        "يرجى تسجيل الدخول لإدارة مكتبتك السحابية.",
    )
    if not _is_valid_uuid(lecture_id):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid lecture_id format.",
        )
    if not db.is_configured():
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Supabase cloud library is not configured on the server.",
        )

    deleted = await db.delete_lecture(lecture_id, user_id)
    if not deleted:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Lecture '{lecture_id}' not found.",
        )

    return {"deleted": True, "lecture_id": lecture_id}


def _build_model_fallback_chain(use_deep_model: bool) -> list[str]:
    """Build a deduplicated ordered fallback chain of Gemini models."""
    candidates = (
        [DEEP_TUTOR_MODEL, FAST_TUTOR_MODEL, FALLBACK_TUTOR_MODEL]
        if use_deep_model
        else [FAST_TUTOR_MODEL, FALLBACK_TUTOR_MODEL]
    )
    chain: list[str] = []
    for name in candidates:
        cleaned = name.strip()
        if cleaned and cleaned not in chain:
            chain.append(cleaned)
    return chain


async def _generate_plan_with_fallback(
    image_bytes: Optional[bytes],
    system_prompt: str,
    user_instruction: str,
    model_chain: list[str],
    image_mime_type: str = "image/jpeg",
    genai_client: Optional[genai.Client] = None,
    is_byok: bool = False,
    extra_image_bytes: Optional[bytes] = None,
    extra_image_mime_type: str = "image/jpeg",
) -> tuple[LecturePlan, str]:
    """
    Call official google-genai SDK asynchronously across model_chain with transient 503/429
    retries and schema-validation retries, returning (validated_plan, used_model).
    """
    active_client = genai_client or _genai_client
    if active_client is None:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Server misconfiguration: GEMINI_API_KEY is missing.",
        )

    plan: Optional[LecturePlan] = None
    used_model: Optional[str] = None
    last_api_error: Optional[genai_errors.APIError] = None
    last_validation_error: Optional[Exception] = None
    last_error_code: Optional[int] = None
    last_failed_model: str = model_chain[0] if model_chain else FAST_TUTOR_MODEL
    max_attempts_per_model = 2

    contents: list[object] = []
    if image_bytes:
        contents.append(
            genai_types.Part.from_bytes(
                data=image_bytes,
                mime_type=image_mime_type,
            )
        )
    if extra_image_bytes:
        contents.append(
            genai_types.Part.from_bytes(
                data=extra_image_bytes,
                mime_type=extra_image_mime_type,
            )
        )
    contents.append(user_instruction)

    for model_idx, candidate_model in enumerate(model_chain):
        has_next_model = model_idx < len(model_chain) - 1
        config_kwargs: dict[str, object] = {
            "system_instruction": system_prompt,
            "response_mime_type": "application/json",
            "response_schema": LecturePlan,
            "temperature": 0.3,
            "max_output_tokens": 8192,
        }
        if candidate_model == "gemini-3.5-flash-lite":
            config_kwargs["thinking_config"] = genai_types.ThinkingConfig(
                thinking_level=genai_types.ThinkingLevel.MINIMAL
            )
        gen_config = genai_types.GenerateContentConfig(**config_kwargs)

        for attempt in range(1, max_attempts_per_model + 1):
            try:
                response = await active_client.aio.models.generate_content(
                    model=candidate_model,
                    contents=contents,
                    config=gen_config,
                )

                if isinstance(response.parsed, LecturePlan):
                    plan = response.parsed
                elif response.text:
                    plan = LecturePlan.model_validate_json(response.text)
                else:
                    raise ValueError("Model returned an empty response payload.")

                used_model = candidate_model
                break
            except (ValidationError, ValueError) as exc:
                last_validation_error = exc
                last_failed_model = candidate_model
                logger.warning(
                    "Structured output failed LecturePlan validation on model=%s (attempt %d/%d): %s",
                    candidate_model,
                    attempt,
                    max_attempts_per_model,
                    str(exc)[:300],
                )
                if attempt < max_attempts_per_model:
                    await asyncio.sleep(0.5)
                    continue
                if has_next_model:
                    logger.warning(
                        "Model '%s' failed schema validation after %d attempts; falling back to '%s'.",
                        candidate_model,
                        max_attempts_per_model,
                        model_chain[model_idx + 1],
                    )
                break
            except genai_errors.APIError as exc:
                code = getattr(exc, "code", None)
                err_str = str(exc)
                err_lower = err_str.lower()
                is_transient = (
                    code in (503, 429)
                    or "503" in err_str
                    or "429" in err_str
                )
                last_api_error = exc
                last_error_code = (
                    code
                    if isinstance(code, int)
                    else (503 if "503" in err_str else (429 if "429" in err_str else None))
                )
                last_failed_model = candidate_model

                if is_byok and (
                    code in (400, 401, 403)
                    or "api key" in err_lower
                    or "api_key_invalid" in err_lower
                    or "permission" in err_lower
                ):
                    logger.warning(
                        "BYOK Gemini key rejected (code=%s) on model=%s",
                        code,
                        candidate_model,
                    )
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail={
                            "code": "INVALID_USER_API_KEY",
                            "detail": (
                                "مفتاح Gemini API الشخصي غير صالح أو لا يملك الصلاحيات المطلوبة. "
                                "تحقق من المفتاح في إعدادات BYOK. • "
                                "Your personal Gemini API key is invalid or lacks permissions."
                            ),
                        },
                    ) from exc

                if code in (401, 403):
                    logger.error(
                        "Gemini auth error (%s) on model=%s: %s",
                        code,
                        candidate_model,
                        exc,
                    )
                    raise HTTPException(
                        status_code=status.HTTP_502_BAD_GATEWAY,
                        detail="Gemini API authentication failed. Verify GEMINI_API_KEY permissions.",
                    ) from exc

                if is_transient:
                    if attempt < max_attempts_per_model:
                        wait_sec = 1.5 * attempt
                        logger.warning(
                            "Gemini transient error (%s) on model=%s; retrying in %.1fs (attempt %d/%d)...",
                            last_error_code,
                            candidate_model,
                            wait_sec,
                            attempt,
                            max_attempts_per_model,
                        )
                        await asyncio.sleep(wait_sec)
                        continue

                    if has_next_model:
                        logger.warning(
                            "Model '%s' exhausted %d attempts (%s); falling back to '%s'.",
                            candidate_model,
                            max_attempts_per_model,
                            last_error_code,
                            model_chain[model_idx + 1],
                        )
                        break

                if code == 404 and has_next_model:
                    logger.warning(
                        "Model '%s' not found (404); falling back to '%s'.",
                        candidate_model,
                        model_chain[model_idx + 1],
                    )
                    break

                if is_byok:
                    logger.error(
                        "BYOK Gemini API error (%s) on model=%s (%s)",
                        code,
                        candidate_model,
                        type(exc).__name__,
                    )
                else:
                    logger.error(
                        "Gemini API error (%s) on model=%s: %s",
                        code,
                        candidate_model,
                        exc,
                    )
                break
            except Exception as exc:
                if is_byok:
                    logger.error(
                        "Unexpected error while calling BYOK Gemini API on model=%s (%s)",
                        candidate_model,
                        type(exc).__name__,
                    )
                else:
                    logger.exception(
                        "Unexpected error while calling Gemini API on model=%s",
                        candidate_model,
                    )
                raise HTTPException(
                    status_code=status.HTTP_502_BAD_GATEWAY,
                    detail="Unexpected error communicating with the AI model.",
                ) from exc

        if plan is not None:
            break

    if plan is None or used_model is None:
        if last_validation_error is not None and last_api_error is None:
            logger.error(
                "All models failed LecturePlan schema validation (%s) | last_model=%s | error=%s",
                " -> ".join(model_chain),
                last_failed_model,
                last_validation_error,
            )
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="AI response failed LecturePlan schema validation across all configured models.",
            ) from last_validation_error

        if is_byok:
            logger.error(
                "All BYOK models in fallback chain failed (%s) | last_model=%s | last_code=%s | err_type=%s",
                " -> ".join(model_chain),
                last_failed_model,
                last_error_code,
                type(last_api_error).__name__,
            )
        else:
            logger.error(
                "All models in fallback chain failed (%s) | last_model=%s | last_code=%s | error=%s",
                " -> ".join(model_chain),
                last_failed_model,
                last_error_code,
                last_api_error,
            )
        if last_error_code == 404:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail=f"Configured Gemini model '{last_failed_model}' was not found.",
            ) from last_api_error
        if last_error_code == 429:
            if is_byok:
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail={
                        "code": "USER_API_KEY_QUOTA",
                        "detail": (
                            "مفتاح Gemini API الشخصي وصل إلى حد الاستخدام المؤقت في Google AI Studio. "
                            "جرّب لاحقاً أو أوقف وضع BYOK. • "
                            "Your personal Gemini API key hit its Google AI Studio quota."
                        ),
                    },
                ) from last_api_error
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Gemini API rate limit or quota exceeded across all configured models. Please retry shortly.",
            ) from last_api_error
        if last_error_code == 503:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Google Gemini servers are currently experiencing high global demand across all fallback models. Please retry in a few moments.",
            ) from last_api_error
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Upstream Gemini API error (status={last_error_code}).",
        ) from last_api_error

    return plan, used_model


async def _generate_quiz_with_fallback(
    image_bytes: Optional[bytes],
    system_prompt: str,
    user_instruction: str,
    model_chain: list[str],
    image_mime_type: str = "image/jpeg",
    genai_client: Optional[genai.Client] = None,
    is_byok: bool = False,
) -> tuple[QuizPlan, str]:
    """
    Call official google-genai SDK asynchronously across model_chain with transient 503/429
    retries, QuizPlan schema-validation retries, and full Stage 21 BYOK error handling.
    """
    active_client = genai_client or _genai_client
    if active_client is None:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Server misconfiguration: GEMINI_API_KEY is missing.",
        )

    quiz: Optional[QuizPlan] = None
    used_model: Optional[str] = None
    last_api_error: Optional[genai_errors.APIError] = None
    last_validation_error: Optional[Exception] = None
    last_error_code: Optional[int] = None
    last_failed_model: str = model_chain[0] if model_chain else FAST_TUTOR_MODEL
    max_attempts_per_model = 2

    contents: list[object] = []
    if image_bytes:
        contents.append(
            genai_types.Part.from_bytes(
                data=image_bytes,
                mime_type=image_mime_type,
            )
        )
    contents.append(user_instruction)

    for model_idx, candidate_model in enumerate(model_chain):
        has_next_model = model_idx < len(model_chain) - 1
        config_kwargs: dict[str, object] = {
            "system_instruction": system_prompt,
            "response_mime_type": "application/json",
            "response_schema": QuizPlan,
            "temperature": 0.35,
            "max_output_tokens": 4096,
        }
        if candidate_model == "gemini-3.5-flash-lite":
            config_kwargs["thinking_config"] = genai_types.ThinkingConfig(
                thinking_level=genai_types.ThinkingLevel.MINIMAL
            )
        gen_config = genai_types.GenerateContentConfig(**config_kwargs)

        for attempt in range(1, max_attempts_per_model + 1):
            try:
                response = await active_client.aio.models.generate_content(
                    model=candidate_model,
                    contents=contents,
                    config=gen_config,
                )

                if isinstance(response.parsed, QuizPlan):
                    quiz = response.parsed
                elif response.text:
                    quiz = QuizPlan.model_validate_json(response.text)
                else:
                    raise ValueError("Model returned an empty quiz response payload.")

                used_model = candidate_model
                break
            except (ValidationError, ValueError) as exc:
                last_validation_error = exc
                last_failed_model = candidate_model
                logger.warning(
                    "Structured output failed QuizPlan validation on model=%s (attempt %d/%d): %s",
                    candidate_model,
                    attempt,
                    max_attempts_per_model,
                    str(exc)[:300],
                )
                if attempt < max_attempts_per_model:
                    await asyncio.sleep(0.5)
                    continue
                if has_next_model:
                    logger.warning(
                        "Model '%s' failed QuizPlan schema validation after %d attempts; falling back to '%s'.",
                        candidate_model,
                        max_attempts_per_model,
                        model_chain[model_idx + 1],
                    )
                break
            except genai_errors.APIError as exc:
                code = getattr(exc, "code", None)
                err_str = str(exc)
                err_lower = err_str.lower()
                is_transient = (
                    code in (503, 429)
                    or "503" in err_str
                    or "429" in err_str
                )
                last_api_error = exc
                last_error_code = (
                    code
                    if isinstance(code, int)
                    else (503 if "503" in err_str else (429 if "429" in err_str else None))
                )
                last_failed_model = candidate_model

                if is_byok and (
                    code in (400, 401, 403)
                    or "api key" in err_lower
                    or "api_key_invalid" in err_lower
                    or "permission" in err_lower
                ):
                    logger.warning(
                        "BYOK Gemini key rejected during quiz generation (code=%s) on model=%s",
                        code,
                        candidate_model,
                    )
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail={
                            "code": "INVALID_USER_API_KEY",
                            "detail": (
                                "مفتاح Gemini API الشخصي غير صالح أو لا يملك الصلاحيات المطلوبة. "
                                "تحقق من المفتاح في إعدادات BYOK. • "
                                "Your personal Gemini API key is invalid or lacks permissions."
                            ),
                        },
                    ) from exc

                if code in (401, 403):
                    logger.error(
                        "Gemini auth error during quiz generation (%s) on model=%s: %s",
                        code,
                        candidate_model,
                        exc,
                    )
                    raise HTTPException(
                        status_code=status.HTTP_502_BAD_GATEWAY,
                        detail="Gemini API authentication failed. Verify GEMINI_API_KEY permissions.",
                    ) from exc

                if is_transient:
                    if attempt < max_attempts_per_model:
                        wait_sec = 1.5 * attempt
                        logger.warning(
                            "Gemini transient error during quiz generation (%s) on model=%s; retrying in %.1fs (attempt %d/%d)...",
                            last_error_code,
                            candidate_model,
                            wait_sec,
                            attempt,
                            max_attempts_per_model,
                        )
                        await asyncio.sleep(wait_sec)
                        continue

                    if has_next_model:
                        logger.warning(
                            "Model '%s' exhausted %d quiz attempts (%s); falling back to '%s'.",
                            candidate_model,
                            max_attempts_per_model,
                            last_error_code,
                            model_chain[model_idx + 1],
                        )
                        break

                if code == 404 and has_next_model:
                    logger.warning(
                        "Model '%s' not found (404) during quiz generation; falling back to '%s'.",
                        candidate_model,
                        model_chain[model_idx + 1],
                    )
                    break

                if is_byok:
                    logger.error(
                        "BYOK Gemini API error during quiz generation (%s) on model=%s (%s)",
                        code,
                        candidate_model,
                        type(exc).__name__,
                    )
                else:
                    logger.error(
                        "Gemini API error during quiz generation (%s) on model=%s: %s",
                        code,
                        candidate_model,
                        exc,
                    )
                break
            except Exception as exc:
                if is_byok:
                    logger.error(
                        "Unexpected error while calling BYOK Gemini API for quiz on model=%s (%s)",
                        candidate_model,
                        type(exc).__name__,
                    )
                else:
                    logger.exception(
                        "Unexpected error while calling Gemini API for quiz on model=%s",
                        candidate_model,
                    )
                raise HTTPException(
                    status_code=status.HTTP_502_BAD_GATEWAY,
                    detail="Unexpected error communicating with the AI model.",
                ) from exc

        if quiz is not None:
            break

    if quiz is None or used_model is None:
        if last_validation_error is not None and last_api_error is None:
            logger.error(
                "All models failed QuizPlan schema validation (%s) | last_model=%s | error=%s",
                " -> ".join(model_chain),
                last_failed_model,
                last_validation_error,
            )
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="AI response failed QuizPlan schema validation across all configured models.",
            ) from last_validation_error

        if is_byok:
            logger.error(
                "All BYOK models in quiz fallback chain failed (%s) | last_model=%s | last_code=%s | err_type=%s",
                " -> ".join(model_chain),
                last_failed_model,
                last_error_code,
                type(last_api_error).__name__,
            )
        else:
            logger.error(
                "All models in quiz fallback chain failed (%s) | last_model=%s | last_code=%s | error=%s",
                " -> ".join(model_chain),
                last_failed_model,
                last_error_code,
                last_api_error,
            )
        if last_error_code == 404:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail=f"Configured Gemini model '{last_failed_model}' was not found.",
            ) from last_api_error
        if last_error_code == 429:
            if is_byok:
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail={
                        "code": "USER_API_KEY_QUOTA",
                        "detail": (
                            "مفتاح Gemini API الشخصي وصل إلى حد الاستخدام المؤقت في Google AI Studio. "
                            "جرّب لاحقاً أو أوقف وضع BYOK. • "
                            "Your personal Gemini API key hit its Google AI Studio quota."
                        ),
                    },
                ) from last_api_error
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Gemini API rate limit or quota exceeded across all configured models. Please retry shortly.",
            ) from last_api_error
        if last_error_code == 503:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Google Gemini servers are currently experiencing high global demand across all fallback models. Please retry in a few moments.",
            ) from last_api_error
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Upstream Gemini API error (status={last_error_code}).",
        ) from last_api_error

    return quiz, used_model


def _summarize_cached_plan(plan_json: Any) -> Optional[str]:
    """Extract a concise, safe text summary from a cached LecturePlan dict for page N-1 continuity."""
    if not isinstance(plan_json, dict):
        return None
    parts: list[str] = []
    title = str(plan_json.get("title") or "").strip()
    if title:
        parts.append(f"Title: {title}")

    raw_steps = plan_json.get("steps")
    if isinstance(raw_steps, list):
        key_points: list[str] = []
        for step in raw_steps[:5]:
            if not isinstance(step, dict):
                continue
            speech = str(step.get("speech_ar") or "").strip()
            if speech:
                key_points.append(speech[:110].rstrip(" ,،."))
        if key_points:
            parts.append("Covered points: " + " | ".join(key_points))

    summary = "\n".join(parts).strip()
    return summary[:650] if summary else None


class PdfInfoResponse(BaseModel):
    total_pages: int
    title: str


@app.post(
    "/api/pdf-info",
    response_model=PdfInfoResponse,
    summary="Inspect uploaded PDF in memory with PyMuPDF and return exact total_pages and title (<20ms)",
)
async def inspect_pdf_info(
    file: UploadFile = File(..., description="Lecture PDF file"),
    auth: AuthContext = Depends(resolve_auth_context),
) -> PdfInfoResponse:
    _enforce_rate_limit(
        _pdf_info_rate_limiter,
        auth.client_ip,
        "Too many PDF inspection requests. Please wait a moment and try again.",
    )

    # Gate exhausted guests cleanly (0 credit cost) so mobile opens AuthModal immediately
    await _consume_credits_or_raise(auth, cost=0)

    if file.content_type and file.content_type not in (
        "application/pdf",
        "application/octet-stream",
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Unsupported file type '{file.content_type}'. Please upload a PDF file.",
        )

    pdf_bytes = await _read_upload_bounded(file, MAX_PDF_SIZE_BYTES)

    def _read_meta(raw: bytes, fname: str) -> tuple[int, str]:
        with fitz.open(stream=raw, filetype="pdf") as doc:
            if doc.needs_pass:
                raise PdfEncryptedError("PDF is password-protected and cannot be read.")
            count = max(1, int(len(doc)))
            meta_title = str((doc.metadata or {}).get("title") or "").strip()
            clean_title = meta_title or fname or "Lecture.pdf"
            return count, clean_title

    try:
        total_pages, title = await asyncio.to_thread(
            _read_meta, pdf_bytes, file.filename or "Lecture.pdf"
        )
    except PdfEncryptedError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc),
        ) from exc
    except Exception as exc:
        logger.warning("Failed to inspect uploaded PDF metadata: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Corrupted or unreadable PDF document.",
        ) from exc

    return PdfInfoResponse(total_pages=total_pages, title=title)


@app.post(
    "/api/explain",
    response_model=ExplainSlideWithAudioResponse,
    summary="Generate a deep 6-8 step LecturePlan + aligned slide image + synchronized bilingual TTS audio",
)
async def explain_slide(
    file: UploadFile = File(..., description="Lecture PDF file"),
    page_number: int = Form(..., ge=1, description="1-based page number to explain"),
    board_mode: BoardMode = Form(
        "auto",
        description="Visual explanation mode: auto, whiteboard, or pdf_overlay",
    ),
    use_deep_model: bool = Form(
        False,
        description="False -> FAST_TUTOR_MODEL (default 85%), True -> DEEP_TUTOR_MODEL (complex 15%)",
    ),
    prev_page_summary: Optional[str] = Form(
        default=None,
        max_length=1200,
        description="Optional brief summary of page N-1 for seamless cross-page transitions",
    ),
    auth: AuthContext = Depends(resolve_auth_context),
) -> ExplainSlideWithAudioResponse:
    active_genai_client, is_byok = _resolve_genai_client(auth)

    # 1. Validate & read uploaded PDF in memory with size limit
    if file.content_type and file.content_type not in (
        "application/pdf",
        "application/octet-stream",
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Unsupported content type '{file.content_type}'. Please upload a PDF file.",
        )

    req_started = time.perf_counter()
    pdf_bytes = await _read_upload_bounded(file, MAX_PDF_SIZE_BYTES)
    file_hash = hashlib.sha256(pdf_bytes).hexdigest()

    # 1b. User-Isolated Fast Cache Hit Path (< 0.5s, 0 extra credits for authenticated owner)
    existing_lecture: Optional[dict[str, Any]] = None
    if db.is_configured() and auth.is_authenticated and auth.user_id:
        existing_lecture = await db.get_lecture_by_hash(file_hash, user_id=auth.user_id)
        if existing_lecture is not None:
            cached_row = await db.get_cached_explained_page(
                lecture_id=existing_lecture["id"],
                page_number=page_number,
                board_mode=board_mode,
                use_deep_model=use_deep_model,
            )
            if cached_row is not None:
                try:
                    cached_response = _build_response_from_cache(
                        existing_lecture,
                        cached_row,
                        auth=auth,
                    )
                    elapsed_ms = (time.perf_counter() - req_started) * 1000.0
                    logger.info(
                        "CACHE HIT | user=%s | lecture=%s | page=%d/%d | mode=%s | deep=%s | %.1fms",
                        auth.user_id,
                        existing_lecture["id"],
                        page_number,
                        existing_lecture["total_pages"],
                        board_mode,
                        use_deep_model,
                        elapsed_ms,
                    )
                    return cached_response
                except (ValidationError, KeyError, ValueError) as exc:
                    logger.warning("Cached row invalid; regenerating page %d: %s", page_number, exc)

    # 1c. Enforce credit balance (2 credits for PDF page explanation) before expensive work
    remaining_credits, deducted = await _consume_credits_or_raise(
        auth, cost=CREDIT_COST_PDF_EXPLAIN
    )

    try:
        # 2. Convert requested PDF page to in-memory JPEG bytes (offloaded from event loop)
        try:
            image_bytes, total_pages, slide_width, slide_height, current_page_text = (
                await asyncio.to_thread(
                    _render_pdf_page_in_memory,
                    pdf_bytes,
                    page_number,
                    PDF_RENDER_DPI,
                    MAX_RENDER_DIM_PX,
                )
            )
        except PdfEncryptedError as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=str(exc),
            ) from exc
        except PdfPageRangeError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=str(exc),
            ) from exc
        except (fitz.FileDataError, RuntimeError) as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Corrupted or unreadable PDF document.",
            ) from exc

        # 2b. First-Time Full-Document Indexing & Cross-Page RAG Retrieval (Authenticated Users Only)
        lecture_row = await _ensure_lecture_indexed(
            file_hash=file_hash,
            pdf_bytes=pdf_bytes,
            filename=file.filename or "lecture.pdf",
            user_id=auth.user_id,
            existing_lecture=existing_lecture,
            genai_client=active_genai_client,
            is_byok=is_byok,
        )
        # Stage 20: Best-effort cloud PDF storage sync for authenticated users (non-fatal)
        if (
            lecture_row is not None
            and auth.is_authenticated
            and auth.user_id
            and db.is_configured()
            and not lecture_row.get("storage_path")
        ):
            try:
                uploaded_path = await db.upload_user_pdf(
                    auth.user_id,
                    file_hash,
                    pdf_bytes,
                )
                if uploaded_path:
                    await db.update_lecture_storage_path(
                        str(lecture_row["id"]),
                        auth.user_id,
                        uploaded_path,
                        file_size_bytes=len(pdf_bytes),
                    )
                    lecture_row["storage_path"] = uploaded_path
                    lecture_row["file_size_bytes"] = len(pdf_bytes)
            except Exception as exc:
                logger.warning(
                    "Non-fatal cloud PDF storage sync failed for lecture=%s: %s",
                    lecture_row.get("id"),
                    exc,
                )

        lecture_id: Optional[str] = str(lecture_row["id"]) if lecture_row else None
        rag_context = await _retrieve_rag_context(
            lecture_id=lecture_id,
            exclude_page_number=page_number,
            query_source_text=current_page_text,
            match_count=3,
            genai_client=active_genai_client,
            is_byok=is_byok,
        )

        # 2c. Resolve previous slide summary safely for cross-page continuity (Page > 1)
        effective_prev_summary: Optional[str] = (prev_page_summary or "").strip() or None
        if (
            page_number > 1
            and not effective_prev_summary
            and lecture_id is not None
            and auth.user_id
            and db.is_configured()
        ):
            try:
                prev_cached = await db.get_cached_page_by_lecture_id(
                    lecture_id=lecture_id,
                    page_number=page_number - 1,
                    user_id=auth.user_id,
                )
                if prev_cached is not None:
                    _, prev_row = prev_cached
                    effective_prev_summary = _summarize_cached_plan(prev_row.get("plan_json"))
            except Exception as exc:
                logger.warning(
                    "Cross-page summary lookup for lecture=%s page=%d failed safely: %s",
                    lecture_id,
                    page_number - 1,
                    exc,
                )
                effective_prev_summary = None

        # 3. Build deduplicated model fallback chain & assemble locked system prompt (with continuity + RAG)
        model_chain = _build_model_fallback_chain(use_deep_model)
        system_prompt = build_tutor_system_prompt(
            board_mode,
            rag_context=rag_context,
            page_number=page_number,
            prev_page_summary=effective_prev_summary,
        )
        continuity_hint = (
            "You may open Step 1 with a brief 1-clause welcome since this is Page 1."
            if page_number == 1
            else (
                f"This is Page {page_number} (mid-lecture): DO NOT greet or re-introduce the lecture—open Step 1 "
                "with a natural 1-sentence transition continuing directly from the previous slide."
            )
        )
        user_instruction = (
            f"Explain slide page {page_number} of {total_pages} from this lecture PDF deeply and thoroughly. "
            f"Do NOT summarize briefly: unpack every concept, diagram component, equation, or code line into "
            f"6 to 8 detailed steps, including concrete mental analogies, worked examples, and an exam takeaway wb_note. "
            f"Keep each step's speech_ar strictly 22 to 42 words in warm, clear White Saudi Educational Arabic "
            f"(عربية سعودية بيضاء تعليمية قريبة من الفصحى المبسطة) WITHOUT Arabic harakat or raw code symbols "
            f"(#, {{}}, [], ;) inside speech_ar, placing a natural Arabic classifier noun right before every English "
            f"technical term. {continuity_hint} For EVERY wb_code action, you MUST populate the `code` field with "
            f"3 to 8 lines of real runnable code separated by real newlines (never empty). "
            f"Follow board_mode='{board_mode}' strictly and return a valid LecturePlan JSON."
        )

        logger.info(
            "Explaining page %d/%d | auth=%s | mode=%s | chain=%s | img_kb=%.1f | rem_credits=%d",
            page_number,
            total_pages,
            auth.user_id or auth.guest_id,
            board_mode,
            " -> ".join(model_chain),
            len(image_bytes) / 1024.0,
            remaining_credits,
        )

        # 4. Call official google-genai SDK asynchronously across fallback chain
        plan, used_model = await _generate_plan_with_fallback(
            image_bytes=image_bytes,
            system_prompt=system_prompt,
            user_instruction=user_instruction,
            model_chain=model_chain,
            genai_client=active_genai_client,
            is_byok=is_byok,
        )
    except Exception:
        # Automatic refund if PDF validation or upstream Gemini generation fails
        await _refund_credits_safe(auth, deducted)
        raise

    sanitized_plan = _sanitize_plan(plan, board_mode)
    encoded_b64 = base64.b64encode(image_bytes).decode("ascii")

    # 6. Synthesize bilingual neural MP3 audio for every step concurrently in memory
    step_audio = await _synthesize_plan_audio(sanitized_plan)

    # 7. Persist generated LecturePlan, rendered JPEG, and Base64 MP3s into Supabase cache (Auth Users Only)
    if lecture_id is not None and auth.is_authenticated and db.is_configured():
        await db.save_explained_page(
            lecture_id=lecture_id,
            page_number=page_number,
            board_mode=board_mode,
            use_deep_model=use_deep_model,
            plan_json=sanitized_plan.model_dump(mode="json"),
            page_image_base64=encoded_b64,
            slide_width=slide_width,
            slide_height=slide_height,
            step_audios_json=[item.model_dump(mode="json") for item in step_audio],
        )

    logger.info(
        "Completed page %d/%d | used_model=%s | steps=%d | audio_ready=%d/%d | voice=%s | rag=%s | cached=False | rem_credits=%d",
        page_number,
        total_pages,
        used_model,
        len(sanitized_plan.steps),
        sum(1 for a in step_audio if a.audio_base64),
        len(step_audio),
        TTS_VOICE,
        bool(rag_context),
        remaining_credits,
    )

    return ExplainSlideWithAudioResponse(
        plan=sanitized_plan,
        slide_image_data_uri=f"data:image/jpeg;base64,{encoded_b64}",
        slide_width=slide_width,
        slide_height=slide_height,
        page_number=page_number,
        total_pages=total_pages,
        step_audio=step_audio,
        cached=False,
        lecture_id=lecture_id,
        remaining_credits=remaining_credits,
        is_admin=auth.is_admin,
        byok_active=auth.byok_active,
        user_plan=auth.plan,
    )


@app.post(
    "/api/ask",
    response_model=ExplainSlideWithAudioResponse,
    summary="Interactive Slide Q&A: answer a student's follow-up question in 1-3 live whiteboard steps + bilingual audio",
)
async def ask_slide_question(
    payload: AskSlideRequest,
    auth: AuthContext = Depends(resolve_auth_context),
) -> ExplainSlideWithAudioResponse:
    active_genai_client, is_byok = _resolve_genai_client(auth)

    cleaned_question = payload.question.strip()
    if not cleaned_question:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Question cannot be empty.",
        )

    remaining_credits, deducted = await _consume_credits_or_raise(
        auth, cost=CREDIT_COST_TEXT
    )

    try:
        # 1. Retrieve user-isolated cached slide JPEG + full-lecture RAG chunks
        image_bytes: Optional[bytes] = None
        slide_image_data_uri = ""
        slide_width = 1280
        slide_height = 720
        total_pages = max(1, payload.page_number)
        rag_context: Optional[str] = None

        if payload.lecture_id and auth.is_authenticated and auth.user_id and db.is_configured():
            found_page = await db.get_cached_page_by_lecture_id(
                lecture_id=payload.lecture_id,
                page_number=payload.page_number,
                user_id=auth.user_id,
            )
            if found_page is not None:
                lecture_row, cached_row = found_page
                total_pages = max(1, int(lecture_row.get("total_pages") or payload.page_number))
                slide_width = max(1, int(cached_row.get("slide_width") or 1280))
                slide_height = max(1, int(cached_row.get("slide_height") or 720))
                raw_img = str(cached_row.get("page_image_base64") or "")
                if raw_img:
                    raw_b64 = raw_img.split("base64,", 1)[1] if "base64," in raw_img else raw_img
                    try:
                        image_bytes = base64.b64decode(raw_b64)
                        slide_image_data_uri = (
                            raw_img
                            if raw_img.startswith("data:image/")
                            else f"data:image/jpeg;base64,{raw_b64}"
                        )
                    except Exception as exc:
                        logger.warning("Failed to decode cached slide image for /api/ask: %s", exc)

                rag_context = await _retrieve_rag_context(
                    lecture_id=payload.lecture_id,
                    exclude_page_number=0,  # Search across ALL pages of the lecture
                    query_source_text=cleaned_question,
                    match_count=4,
                    genai_client=active_genai_client,
                    is_byok=is_byok,
                )

        # Without an image, force whiteboard mode so Gemini never emits pdf_highlight coordinates
        effective_board_mode: BoardMode = (
            payload.board_mode
            if (image_bytes is not None or payload.board_mode == "whiteboard")
            else "whiteboard"
        )

        # 2. Build focused 1-3 step Q&A prompt & run Gemini fallback chain
        focused_crop_bytes: Optional[bytes] = None
        if (
            image_bytes is not None
            and payload.annotation_focus is not None
            and payload.annotation_focus.mode == "pdf_overlay"
            and payload.annotation_focus.bbox is not None
        ):
            focused_crop_bytes = await asyncio.to_thread(
                _crop_slide_region_in_memory,
                image_bytes,
                payload.annotation_focus.bbox,
            )

        model_chain = _build_model_fallback_chain(use_deep_model=False)
        system_prompt = build_qa_system_prompt(
            board_mode=effective_board_mode,
            current_plan_context=payload.current_plan_context,
            rag_context=rag_context,
            annotation_focus=payload.annotation_focus,
        )
        user_instruction = (
            f"Student question about slide page {payload.page_number}: \"{cleaned_question}\"\n"
            f"Answer ONLY this question directly in 1 to 3 focused teaching steps using warm White Saudi Educational Arabic "
            f"with natural Arabic classifier nouns right before English technical terms (no harakat or raw symbols in speech_ar). "
            f"Follow board_mode='{effective_board_mode}' strictly, NEVER emit clear_board when using whiteboard/auto mode, "
            f"and populate real multi-line `code` for any wb_code action."
        )
        if payload.annotation_focus is not None:
            if focused_crop_bytes is not None:
                user_instruction += (
                    "\nANNOTATION FOCUS: A zoomed-in crop of the exact PDF slide region the student circled/highlighted "
                    "is attached as the second image. Inspect it carefully and explain that exact circled region directly "
                    "in 1 to 3 focused steps without wiping the whiteboard (strictly zero-wipe; NEVER emit clear_board in whiteboard/auto mode)."
                )
            elif payload.annotation_focus.mode == "pdf_overlay":
                user_instruction += (
                    "\nANNOTATION FOCUS: The student highlighted a specific region on the PDF slide (see the STUDENT ANNOTATION / HIGHLIGHT FOCUS section). "
                    "Address that exact highlighted region directly in 1 to 3 focused steps without wiping the whiteboard (strictly zero-wipe; NEVER emit clear_board in whiteboard/auto mode)."
                )
            else:
                user_instruction += (
                    "\nANNOTATION FOCUS: The student highlighted specific whiteboard element(s) (see the STUDENT ANNOTATION / HIGHLIGHT FOCUS section). "
                    "Point directly at and clarify those exact highlighted elements in 1 to 3 focused steps without wiping the board (strictly zero-wipe; NEVER emit clear_board)."
                )

        logger.info(
            "Answering Q&A | auth=%s | lecture=%s | page=%d | mode=%s | has_img=%s | has_crop=%s | has_focus=%s | has_rag=%s | rem_credits=%d | q=%r",
            auth.user_id or auth.guest_id,
            payload.lecture_id,
            payload.page_number,
            effective_board_mode,
            image_bytes is not None,
            focused_crop_bytes is not None,
            payload.annotation_focus is not None,
            bool(rag_context),
            remaining_credits,
            cleaned_question[:80],
        )

        plan, used_model = await _generate_plan_with_fallback(
            image_bytes=image_bytes,
            extra_image_bytes=focused_crop_bytes,
            system_prompt=system_prompt,
            user_instruction=user_instruction,
            model_chain=model_chain,
            genai_client=active_genai_client,
            is_byok=is_byok,
        )
    except Exception:
        await _refund_credits_safe(auth, deducted)
        raise

    # Belt-and-suspenders no-wipe guardrail: strip clear_board for auto/whiteboard Q&A steps
    sanitized_plan = _sanitize_plan(
        plan,
        effective_board_mode,
        strip_clear_board=(effective_board_mode in ("auto", "whiteboard")),
    )

    # 3. Synthesize bilingual Arabic + English MP3 audio concurrently
    step_audio = await _synthesize_plan_audio(sanitized_plan)

    logger.info(
        "Completed Q&A | lecture=%s | page=%d | used_model=%s | steps=%d | audio_ready=%d/%d | rem_credits=%d",
        payload.lecture_id,
        payload.page_number,
        used_model,
        len(sanitized_plan.steps),
        sum(1 for a in step_audio if a.audio_base64),
        len(step_audio),
        remaining_credits,
    )

    return ExplainSlideWithAudioResponse(
        plan=sanitized_plan,
        slide_image_data_uri=slide_image_data_uri,
        slide_width=slide_width,
        slide_height=slide_height,
        page_number=payload.page_number,
        total_pages=total_pages,
        step_audio=step_audio,
        cached=False,
        lecture_id=payload.lecture_id if auth.is_authenticated else None,
        remaining_credits=remaining_credits,
        is_admin=auth.is_admin,
        byok_active=auth.byok_active,
        user_plan=auth.plan,
    )


def _extract_grounding_sources(response: Any, max_sources: int = 5) -> list[str]:
    """Extract clean, deduplicated source titles/domains from Gemini grounding_metadata.grounding_chunks."""
    candidates = getattr(response, "candidates", None) or []
    if not candidates:
        return []
    gm = getattr(candidates[0], "grounding_metadata", None)
    if gm is None:
        return []
    chunks = getattr(gm, "grounding_chunks", None) or []

    sources: list[str] = []
    seen: set[str] = set()
    for chunk in chunks:
        web = getattr(chunk, "web", None)
        if web is None:
            continue
        title = str(getattr(web, "title", None) or "").strip()
        uri = str(getattr(web, "uri", None) or "").strip()

        label = ""
        if title and not title.lower().startswith("http"):
            label = title[:70]
        elif uri:
            host = (urlparse(uri).netloc or "").lower().removeprefix("www.")
            label = host[:70]

        if not label:
            continue
        norm = label.lower()
        if norm in seen:
            continue
        seen.add(norm)
        sources.append(label)
        if len(sources) >= max_sources:
            break
    return sources


async def _ground_question_with_search(
    question: str,
    genai_client: Optional[genai.Client] = None,
    is_byok: bool = False,
) -> tuple[str, list[str]]:
    """
    Stage 1 Web Source Grounding using active Gemini 3.x models with GoogleSearch().
    Fails open gracefully to ('', []) on 429 quota limits, timeouts, or upstream errors
    so /api/ask-free always completes cleanly.
    """
    active_client = genai_client or _genai_client
    if active_client is None:
        return "", []

    search_chain: list[str] = []
    for m in (GROUNDING_MODEL, FALLBACK_TUTOR_MODEL):
        if m and m not in search_chain:
            search_chain.append(m)

    grounding_prompt = (
        "Provide concise, verified factual notes, exact formulas/units, dates, or key definitions "
        "needed to accurately teach a student the following question. Keep the summary concise "
        "(under 220 words) and strictly factual.\n\n"
        f"Question: {question}"
    )
    gen_config = genai_types.GenerateContentConfig(
        tools=[genai_types.Tool(google_search=genai_types.GoogleSearch())],
        temperature=0.2,
        max_output_tokens=768,
    )

    for model_name in search_chain:
        try:
            resp = await asyncio.wait_for(
                active_client.aio.models.generate_content(
                    model=model_name,
                    contents=[grounding_prompt],
                    config=gen_config,
                ),
                timeout=12.0,
            )
            facts = (getattr(resp, "text", None) or "").strip()
            sources = _extract_grounding_sources(resp)
            if facts or sources:
                logger.info(
                    "Search grounding succeeded | model=%s | facts_chars=%d | sources=%d",
                    model_name,
                    len(facts),
                    len(sources),
                )
                return facts, sources
        except Exception as exc:
            logger.warning(
                "Search grounding skipped on model=%s (failing open gracefully): %s",
                model_name,
                type(exc).__name__ if is_byok else str(exc)[:180],
            )
            continue

    return "", []


@app.post(
    "/api/ask-free",
    response_model=ExplainSlideWithAudioResponse,
    summary="Standalone Free-Form AI Tutor (No-PDF Mode) with two-stage web source grounding & bilingual audio",
)
async def ask_free_question(
    payload: FreeAskRequest,
    auth: AuthContext = Depends(resolve_auth_context),
) -> ExplainSlideWithAudioResponse:
    active_genai_client, is_byok = _resolve_genai_client(auth)

    cleaned_question = payload.question.strip()
    if not cleaned_question:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Question cannot be empty.",
        )

    remaining_credits, deducted = await _consume_credits_or_raise(
        auth, cost=CREDIT_COST_TEXT
    )

    try:
        # Stage 1: Optional Google Search Grounding (fails open safely to ("", []))
        grounded_facts = ""
        sources: list[str] = []
        if payload.search_sources:
            grounded_facts, sources = await _ground_question_with_search(
                cleaned_question,
                genai_client=active_genai_client,
                is_byok=is_byok,
            )

        # Stage 2: Structured LecturePlan generation in strict whiteboard-only zero-wipe mode
        is_followup = bool(payload.history or payload.annotation_focus)
        model_chain = _build_model_fallback_chain(use_deep_model=False)
        system_prompt = build_free_tutor_system_prompt(
            grounded_facts=grounded_facts,
            sources=sources,
            history=payload.history,
            annotation_focus=payload.annotation_focus,
        )
        step_target = "1 to 3 focused follow-up steps" if is_followup else "4 to 6 rich teaching steps"
        user_instruction = (
            f"Student question: \"{cleaned_question}\"\n"
            f"Teach this clearly on the whiteboard in {step_target} using warm White Saudi Educational Arabic "
            f"(no harakat or raw symbols in speech_ar, Arabic classifier nouns before English terms). "
            f"Use mode='whiteboard' for every step, NEVER emit clear_board or bbox, choose subject-appropriate visual tools "
            f"(wb_equation, wb_diagram, wb_table, wb_flow_card, wb_note; use wb_code ONLY for programming topics), "
            f"and return a valid LecturePlan JSON."
        )
        if payload.annotation_focus is not None:
            user_instruction += (
                "\nANNOTATION FOCUS: The student highlighted specific element(s) on the whiteboard "
                "(see the STUDENT ANNOTATION / HIGHLIGHT FOCUS section). Address those exact highlighted "
                "whiteboard elements directly in 1 to 3 focused steps without wiping the board (strictly zero-wipe; NEVER emit clear_board)."
            )

        logger.info(
            "Free Q&A | auth=%s | followup=%s | has_focus=%s | search=%s | grounded_sources=%d | rem_credits=%d | q=%r",
            auth.user_id or auth.guest_id,
            is_followup,
            payload.annotation_focus is not None,
            payload.search_sources,
            len(sources),
            remaining_credits,
            cleaned_question[:80],
        )

        plan, used_model = await _generate_plan_with_fallback(
            image_bytes=None,
            system_prompt=system_prompt,
            user_instruction=user_instruction,
            model_chain=model_chain,
            genai_client=active_genai_client,
            is_byok=is_byok,
        )
    except Exception:
        await _refund_credits_safe(auth, deducted)
        raise

    sanitized_plan = _sanitize_plan(
        plan,
        "whiteboard",
        strip_clear_board=True,
    )

    # Attach verified grounding sources and guarantee a clean closing citation wb_note when sources exist
    if sources:
        sanitized_plan.sources = sources
        if sanitized_plan.steps:
            last_step = sanitized_plan.steps[-1]
            has_source_note = any(
                a.type == "wb_note"
                and a.text
                and ("source" in a.text.lower() or "مصادر" in a.text or "مصدر" in a.text)
                for a in last_step.actions
            )
            if not has_source_note:
                last_step.actions.append(
                    VisualAction(
                        type="wb_note",
                        color="blue",
                        slot="bottom_summary",
                        text=f"Sources: {' • '.join(sources[:4])}",
                    )
                )

    # Stage 3: Synthesize bilingual Arabic + English WordBoundary-synced MP3 audio concurrently
    step_audio = await _synthesize_plan_audio(sanitized_plan)

    logger.info(
        "Completed Free Q&A | used_model=%s | steps=%d | sources=%d | audio_ready=%d/%d | rem_credits=%d",
        used_model,
        len(sanitized_plan.steps),
        len(sanitized_plan.sources or []),
        sum(1 for a in step_audio if a.audio_base64),
        len(step_audio),
        remaining_credits,
    )

    return ExplainSlideWithAudioResponse(
        plan=sanitized_plan,
        slide_image_data_uri="",
        slide_width=1280,
        slide_height=720,
        page_number=1,
        total_pages=1,
        step_audio=step_audio,
        cached=False,
        lecture_id=None,
        remaining_credits=remaining_credits,
        is_admin=auth.is_admin,
        byok_active=auth.byok_active,
        user_plan=auth.plan,
    )


# ---------------------------------------------------------------------------
# Stage 20: Camera / Gallery Vision OCR Tutor Route
# ---------------------------------------------------------------------------
_ALLOWED_IMAGE_CONTENT_TYPES: set[str] = {
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/webp",
    "application/octet-stream",
}


@app.post(
    "/api/ask-image",
    response_model=ExplainSlideWithAudioResponse,
    summary="Camera/Gallery Vision OCR Tutor: transcribe & solve a photographed problem in 4-6 whiteboard steps + audio",
)
async def ask_image_question(
    file: UploadFile = File(..., description="Photo of a problem, homework, equation, diagram, or code (JPEG/PNG/WebP, max 8 MB)"),
    question: Optional[str] = Form(default=None, max_length=1000),
    language: Literal["ar", "en", "auto"] = Form(default="ar"),
    auth: AuthContext = Depends(resolve_auth_context),
) -> ExplainSlideWithAudioResponse:
    active_genai_client, is_byok = _resolve_genai_client(auth)

    if file.content_type:
        norm_ct = file.content_type.lower().split(";")[0].strip()
        if norm_ct not in _ALLOWED_IMAGE_CONTENT_TYPES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Unsupported content type '{file.content_type}'. Allowed formats: JPEG, PNG, WebP.",
            )

    image_bytes, verified_mime = await _read_image_upload_bounded(file, MAX_IMAGE_SIZE_BYTES)
    cleaned_question = (question or "").strip()

    # Enforce credit balance (2 credits) + guest IP rate limit atomically with refund-on-error
    remaining_credits, deducted = await _consume_credits_or_raise(
        auth, cost=CREDIT_COST_IMAGE_OCR
    )

    try:
        model_chain = _build_model_fallback_chain(False)
        system_prompt = build_vision_ocr_system_prompt(language)
        if cleaned_question:
            user_instruction = (
                f"The student uploaded this image and asked: \"{cleaned_question}\"\n"
                f"Carefully read/transcribe all handwritten or printed math, physics, engineering, medical, "
                f"chemistry, or code details in the image, then answer and solve step-by-step in 4 to 6 "
                f"whiteboard steps (mode='whiteboard' for every step, NEVER emit clear_board or bbox). "
                f"Use clean Unicode math symbols (× ÷ ± √ → ²), choose subject-appropriate visual tools "
                f"(wb_equation, wb_plot, wb_diagram, wb_table, wb_flow_card, wb_note; use wb_code ONLY for "
                f"programming topics), keep each step's speech_ar 22 to 42 words, and return a valid LecturePlan JSON."
            )
        else:
            user_instruction = (
                "Carefully read/transcribe the handwritten or printed problem, equation, diagram, or code in this "
                "uploaded image, then teach and solve it step-by-step in 4 to 6 whiteboard steps "
                "(mode='whiteboard' for every step, NEVER emit clear_board or bbox). "
                "Use clean Unicode math symbols (× ÷ ± √ → ²), choose subject-appropriate visual tools "
                "(wb_equation, wb_plot, wb_diagram, wb_table, wb_flow_card, wb_note; use wb_code ONLY for "
                "programming topics), keep each step's speech_ar 22 to 42 words, and return a valid LecturePlan JSON."
            )

        logger.info(
            "Vision OCR Q&A | auth=%s | mime=%s | img_kb=%.1f | lang=%s | has_q=%s | rem_credits=%d",
            auth.user_id or auth.guest_id,
            verified_mime,
            len(image_bytes) / 1024.0,
            language,
            bool(cleaned_question),
            remaining_credits,
        )

        plan, used_model = await _generate_plan_with_fallback(
            image_bytes=image_bytes,
            image_mime_type=verified_mime,
            system_prompt=system_prompt,
            user_instruction=user_instruction,
            model_chain=model_chain,
            genai_client=active_genai_client,
            is_byok=is_byok,
        )
    except Exception:
        await _refund_credits_safe(auth, deducted)
        raise

    sanitized_plan = _sanitize_plan(
        plan,
        "whiteboard",
        strip_clear_board=True,
    )
    step_audio = await _synthesize_plan_audio(sanitized_plan)

    logger.info(
        "Completed Vision OCR Q&A | used_model=%s | steps=%d | audio_ready=%d/%d | rem_credits=%d",
        used_model,
        len(sanitized_plan.steps),
        sum(1 for a in step_audio if a.audio_base64),
        len(step_audio),
        remaining_credits,
    )

    return ExplainSlideWithAudioResponse(
        plan=sanitized_plan,
        slide_image_data_uri="",
        slide_width=1280,
        slide_height=720,
        page_number=1,
        total_pages=1,
        step_audio=step_audio,
        cached=False,
        lecture_id=None,
        remaining_credits=remaining_credits,
        is_admin=auth.is_admin,
        byok_active=auth.byok_active,
        user_plan=auth.plan,
    )


# ---------------------------------------------------------------------------
# Stage 20: Saved Whiteboard Sessions CRUD Routes (Authenticated Users Only)
# ---------------------------------------------------------------------------
@app.get(
    "/api/sessions",
    response_model=BoardSessionListResponse,
    summary="List the authenticated user's saved whiteboard sessions",
)
async def list_board_sessions(
    auth: AuthContext = Depends(resolve_auth_context),
) -> BoardSessionListResponse:
    user_id = _require_authenticated(
        auth,
        "يرجى تسجيل الدخول لعرض جلسات السبورة المحفوظة.",
    )
    if not db.is_configured():
        return BoardSessionListResponse(sessions=[], supabase_configured=False)

    rows = await db.list_board_sessions(user_id)
    return BoardSessionListResponse(
        sessions=[BoardSessionSummary.model_validate(row) for row in rows],
        supabase_configured=True,
    )


@app.post(
    "/api/sessions",
    response_model=BoardSessionDetail,
    summary="Create or update a saved whiteboard + chat session for the authenticated user",
)
async def save_board_session(
    payload: SaveBoardSessionRequest,
    auth: AuthContext = Depends(resolve_auth_context),
) -> BoardSessionDetail:
    user_id = _require_authenticated(
        auth,
        "يرجى تسجيل الدخول لحفظ جلسات السبورة الخاصة بك.",
    )
    if not db.is_configured():
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Supabase session storage is not configured on the server.",
        )

    _enforce_rate_limit(
        _session_write_rate_limiter,
        f"user:{user_id}",
        "Too many session save requests. Please wait a moment and try again.",
    )

    if payload.session_id is not None and not _is_valid_uuid(payload.session_id):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid session_id format.",
        )
    if payload.active_lecture_id is not None and not _is_valid_uuid(payload.active_lecture_id):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid active_lecture_id format.",
        )

    try:
        saved = await db.upsert_board_session(
            user_id=user_id,
            title=payload.title,
            messages=payload.messages,
            board_snapshot=payload.board_snapshot,
            active_lecture_id=payload.active_lecture_id,
            session_id=payload.session_id,
        )
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc

    if saved is None:
        if payload.session_id is not None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Board session '{payload.session_id}' not found.",
            )
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Failed to save session (maximum {db.MAX_USER_SESSIONS} sessions allowed or storage unavailable).",
        )

    return BoardSessionDetail.model_validate(saved)


@app.get(
    "/api/sessions/{session_id}",
    response_model=BoardSessionDetail,
    summary="Load a full saved whiteboard session owned by the authenticated user",
)
async def get_board_session_detail(
    session_id: str,
    auth: AuthContext = Depends(resolve_auth_context),
) -> BoardSessionDetail:
    user_id = _require_authenticated(
        auth,
        "يرجى تسجيل الدخول للوصول إلى جلسات السبورة المحفوظة.",
    )
    if not _is_valid_uuid(session_id):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid session_id format.",
        )
    if not db.is_configured():
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Supabase session storage is not configured on the server.",
        )

    row = await db.get_board_session(session_id, user_id)
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Board session '{session_id}' not found.",
        )

    return BoardSessionDetail.model_validate(row)


@app.delete(
    "/api/sessions/{session_id}",
    summary="Delete a saved whiteboard session owned by the authenticated user",
)
async def delete_board_session_route(
    session_id: str,
    auth: AuthContext = Depends(resolve_auth_context),
) -> dict[str, Any]:
    user_id = _require_authenticated(
        auth,
        "يرجى تسجيل الدخول لإدارة جلسات السبورة المحفوظة.",
    )
    if not _is_valid_uuid(session_id):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid session_id format.",
        )
    if not db.is_configured():
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Supabase session storage is not configured on the server.",
        )

    deleted = await db.delete_board_session(session_id, user_id)
    if not deleted:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Board session '{session_id}' not found.",
        )

    return {"deleted": True, "session_id": session_id}


# ---------------------------------------------------------------------------
# Stage 23: Interactive "Test Me" Quiz Mode Route
# ---------------------------------------------------------------------------
@app.post(
    "/api/quiz",
    response_model=GenerateQuizResponse,
    summary="Interactive Test Me Quiz Mode: generate 3-5 exam-style MCQs from active slide or whiteboard",
)
async def generate_quiz(
    payload: GenerateQuizRequest,
    auth: AuthContext = Depends(resolve_auth_context),
) -> GenerateQuizResponse:
    # 1. STRICT GUARDRAIL #1: Strict tenant isolation whenever lecture_id is supplied
    lecture_row: Optional[dict[str, Any]] = None
    cached_plan_summary: Optional[str] = None
    image_bytes: Optional[bytes] = None

    if payload.lecture_id is not None:
        if not _is_valid_uuid(payload.lecture_id):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid lecture_id format.",
            )
        if not auth.is_authenticated or not auth.user_id:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Lecture not found.",
            )
        if not db.is_configured():
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Lecture '{payload.lecture_id}' not found.",
            )

        lecture_row = await db.get_lecture_by_id(payload.lecture_id, auth.user_id)
        if lecture_row is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Lecture '{payload.lecture_id}' not found.",
            )

        if payload.page_number is not None:
            found_page = await db.get_cached_page_by_lecture_id(
                lecture_id=payload.lecture_id,
                page_number=payload.page_number,
                user_id=auth.user_id,
            )
            if found_page is not None:
                _, cached_row = found_page
                cached_plan_summary = _summarize_cached_plan(cached_row.get("plan_json"))
                raw_img = str(cached_row.get("page_image_base64") or "")
                if raw_img:
                    raw_b64 = raw_img.split("base64,", 1)[1] if "base64," in raw_img else raw_img
                    try:
                        image_bytes = base64.b64decode(raw_b64)
                    except Exception as exc:
                        logger.warning("Failed to decode cached slide image for /api/quiz: %s", exc)

    board_summary = payload.board_summary

    # 2. Ensure we have actual slide or whiteboard context BEFORE deducting credits
    if not cached_plan_summary and image_bytes is None and not board_summary:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Please provide slide context or a whiteboard summary before generating a quiz.",
        )

    active_genai_client, is_byok = _resolve_genai_client(auth)

    # 3. Deduct 1 credit atomically (0 for Admin / BYOK / active Pro) with refund on upstream error
    remaining_credits, deducted = await _consume_credits_or_raise(
        auth, cost=CREDIT_COST_TEXT
    )

    try:
        rag_context: Optional[str] = None
        if lecture_row is not None and payload.lecture_id is not None:
            rag_query = (
                cached_plan_summary
                or board_summary
                or str(lecture_row.get("title") or "").strip()
            )
            if rag_query:
                rag_context = await _retrieve_rag_context(
                    lecture_id=payload.lecture_id,
                    exclude_page_number=0,
                    query_source_text=rag_query,
                    match_count=3,
                    genai_client=active_genai_client,
                    is_byok=is_byok,
                )

        context_sections: list[str] = [f"Study mode: {payload.mode}"]
        if lecture_row is not None:
            lec_title = str(lecture_row.get("title") or "").strip()
            if lec_title:
                context_sections.append(f"Lecture title: {lec_title}")
        if payload.page_number is not None:
            context_sections.append(f"Active slide page: {payload.page_number}")
        if cached_plan_summary:
            context_sections.append(f"Cached Slide Explanation:\n{cached_plan_summary}")
        if board_summary:
            context_sections.append(f"Active Whiteboard / Study Summary:\n{board_summary}")
        if rag_context:
            context_sections.append(f"Related Lecture Excerpts (Full-Document RAG):\n{rag_context}")

        context_block = "\n\n".join(context_sections)
        image_hint = (
            "An image of the active lecture slide is attached—inspect every diagram, equation, label, and table on it carefully. "
            if image_bytes is not None
            else ""
        )
        user_instruction = (
            f"{image_hint}"
            f"Generate EXACTLY {payload.question_count} sharp, conceptual exam-style multiple-choice questions "
            f"strictly grounded in the study material below. Use natural White Saudi Educational Arabic while keeping "
            f"scientific/medical/programming terms in English, clean Unicode math symbols (× ÷ ± ≠ ≤ ≥ ≈ √ → ² ³) "
            f"with ZERO raw LaTeX backslashes, strictly 4 plausible non-filler options per question, accurate 0-based "
            f"`correct_index`, varied `difficulty` (easy/medium/hard), and crisp 1-2 sentence explanations.\n\n"
            f"--- STUDY CONTEXT ---\n{context_block}"
        )

        model_chain = _build_model_fallback_chain(use_deep_model=False)
        system_prompt = build_quiz_system_prompt(question_count=payload.question_count)

        logger.info(
            "Generating quiz | auth=%s | mode=%s | lecture=%s | page=%s | count=%d | has_img=%s | has_rag=%s | rem_credits=%d",
            auth.user_id or auth.guest_id,
            payload.mode,
            payload.lecture_id,
            payload.page_number,
            payload.question_count,
            image_bytes is not None,
            bool(rag_context),
            remaining_credits,
        )

        quiz, used_model = await _generate_quiz_with_fallback(
            image_bytes=image_bytes,
            system_prompt=system_prompt,
            user_instruction=user_instruction,
            model_chain=model_chain,
            genai_client=active_genai_client,
            is_byok=is_byok,
        )
    except Exception:
        await _refund_credits_safe(auth, deducted)
        raise

    sanitized_quiz = _sanitize_quiz_plan(quiz)

    logger.info(
        "Completed quiz | used_model=%s | mode=%s | lecture=%s | questions=%d | rem_credits=%d",
        used_model,
        payload.mode,
        payload.lecture_id,
        len(sanitized_quiz.questions),
        remaining_credits,
    )

    return GenerateQuizResponse(
        quiz=sanitized_quiz,
        credits_remaining=remaining_credits,
        plan=auth.plan,
        is_admin=auth.is_admin,
        byok_active=auth.byok_active,
    )


# ---------------------------------------------------------------------------
# Stage 24: Export & Share Whiteboard Study Sheet (In-Memory A4 PDF Renderer)
# ---------------------------------------------------------------------------
_ARABIC_SCRIPT_RE = re.compile(r"[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]")
_SAFE_FILENAME_SLUG_RE = re.compile(r"[^A-Za-z0-9]+")


def _build_safe_pdf_filename(title: str) -> str:
    """
    Build an ASCII-safe .pdf filename strictly matching [A-Za-z0-9._-]+ (max 64 chars)
    to prevent CRLF/quote/header injection in Content-Disposition.
    """
    prefix = "Lawh_Study_Sheet"
    suffix = ".pdf"
    raw = str(title or "")
    slug = _SAFE_FILENAME_SLUG_RE.sub("_", raw).strip("_")
    max_slug_len = 64 - len(prefix) - 1 - len(suffix)
    if slug:
        slug = slug[:max_slug_len].strip("_")
    if slug:
        return f"{prefix}_{slug}{suffix}"
    return f"{prefix}{suffix}"


def _pdf_text_dir(text: str) -> str:
    """Return 'rtl' when text contains Arabic script, otherwise 'ltr'."""
    return "rtl" if _ARABIC_SCRIPT_RE.search(text or "") else "ltr"


def _pdf_escape_text(raw: Optional[str], sanitize_math: bool = True) -> str:
    """Sanitize optional math symbols and strictly HTML-escape dynamic text."""
    text = str(raw or "")
    if sanitize_math and text:
        text = _sanitize_math_text(text) or text
    return html.escape(text, quote=True)


def _pdf_escape_multiline(raw: Optional[str], sanitize_math: bool = True) -> str:
    """HTML-escape text and convert explicit newlines into <br/> tags."""
    return _pdf_escape_text(raw, sanitize_math=sanitize_math).replace("\n", "<br/>")


def _format_plot_curve_summary(expr_type: str, params: list[float], label: Optional[str]) -> str:
    """Build a concise mathematical summary string for a PlotCurve."""
    def _fmt_num(v: float) -> str:
        return f"{v:.3g}"

    formula = ""
    if expr_type == "linear" and len(params) >= 2:
        formula = f"y = {_fmt_num(params[0])}x + {_fmt_num(params[1])}"
    elif expr_type == "quadratic" and len(params) >= 3:
        formula = f"y = {_fmt_num(params[0])}x² + {_fmt_num(params[1])}x + {_fmt_num(params[2])}"
    elif expr_type == "exponential" and len(params) >= 3:
        formula = f"y = {_fmt_num(params[0])} · e^({_fmt_num(params[1])}x) + {_fmt_num(params[2])}"
    elif expr_type == "sine" and len(params) >= 4:
        formula = (
            f"y = {_fmt_num(params[0])} · sin({_fmt_num(params[1])}x + "
            f"{_fmt_num(params[2])}) + {_fmt_num(params[3])}"
        )
    elif expr_type == "points" and len(params) >= 2:
        pts = [
            f"({_fmt_num(params[i])}, {_fmt_num(params[i + 1])})"
            for i in range(0, len(params) - 1, 2)
        ][:8]
        formula = "Points: " + ", ".join(pts)
        if len(params) // 2 > 8:
            formula += " …"
    else:
        formula = f"{expr_type}({', '.join(_fmt_num(p) for p in params[:6])})"

    clean_label = (_sanitize_math_text(label) or "").strip() if label else ""
    if clean_label:
        return f"{clean_label} — {formula}"
    return f"{expr_type}: {formula}"


def _render_action_to_html(action: VisualAction) -> str:
    """Render a single whiteboard VisualAction to safe, HTML-escaped markup."""
    atype = action.type
    if atype in ("clear_board", "pdf_highlight", "pdf_circle"):
        return ""

    if atype == "wb_heading":
        raw = (_sanitize_math_text(action.text) or "").strip()
        if not raw:
            return ""
        direction = _pdf_text_dir(raw)
        cls = "wb-heading wb-heading-hl" if action.highlight else "wb-heading"
        return f'<div class="{cls}" dir="{direction}">{_pdf_escape_multiline(raw, sanitize_math=False)}</div>'

    if atype == "wb_text":
        raw = (_sanitize_math_text(action.text) or "").strip()
        if not raw:
            return ""
        direction = _pdf_text_dir(raw)
        cls = "wb-text wb-highlight" if action.highlight else "wb-text"
        return f'<div class="{cls}" dir="{direction}">{_pdf_escape_multiline(raw, sanitize_math=False)}</div>'

    if atype == "wb_bullet":
        raw = (_sanitize_math_text(action.text) or "").strip()
        if not raw:
            return ""
        direction = _pdf_text_dir(raw)
        return (
            f'<div class="wb-bullet" dir="{direction}">'
            f'<span class="bullet-dot">•</span> {_pdf_escape_multiline(raw, sanitize_math=False)}'
            f"</div>"
        )

    if atype == "wb_equation":
        raw = (_sanitize_math_text(action.text) or "").strip()
        if not raw:
            return ""
        cls = "wb-equation wb-equation-hl" if action.highlight else "wb-equation"
        return f'<div class="{cls}" dir="ltr">{_pdf_escape_multiline(raw, sanitize_math=False)}</div>'

    if atype == "wb_highlight":
        raw = (_sanitize_math_text(action.text) or "").strip()
        if not raw:
            return ""
        direction = _pdf_text_dir(raw)
        return f'<div class="wb-highlight" dir="{direction}">{_pdf_escape_multiline(raw, sanitize_math=False)}</div>'

    if atype == "wb_note":
        raw = (_sanitize_math_text(action.text) or "").strip()
        if not raw:
            return ""
        direction = _pdf_text_dir(raw)
        return (
            f'<div class="wb-note" dir="{direction}">'
            f'<div class="wb-note-label">ملاحظة • Note</div>'
            f'<div>{_pdf_escape_multiline(raw, sanitize_math=False)}</div>'
            f"</div>"
        )

    if atype == "wb_flow_card":
        raw = (_sanitize_math_text(action.text) or "").strip()
        if not raw:
            return ""
        direction = _pdf_text_dir(raw)
        meta_parts: list[str] = []
        if action.icon:
            meta_parts.append(str(action.icon).upper())
        if action.connect_from_slot:
            meta_parts.append(f"← {action.connect_from_slot}")
        meta_html = (
            f'<div class="wb-card-meta" dir="ltr">{_pdf_escape_text(" • ".join(meta_parts), sanitize_math=False)}</div>'
            if meta_parts
            else ""
        )
        return (
            f'<div class="wb-flow-card" dir="{direction}">'
            f"{meta_html}"
            f'<div>{_pdf_escape_multiline(raw, sanitize_math=False)}</div>'
            f"</div>"
        )

    if atype == "wb_code":
        raw_code = (action.code or action.text or "").strip()
        if not raw_code:
            return ""
        lang = str(action.code_lang or "code").upper()
        hl_lines = set(action.highlight_lines or [])
        if hl_lines:
            rendered_lines: list[str] = []
            for idx, line in enumerate(raw_code.splitlines(), start=1):
                esc_line = html.escape(line, quote=True)
                if idx in hl_lines:
                    rendered_lines.append(f'<span class="code-hl">▸ {esc_line}</span>')
                else:
                    rendered_lines.append(f"  {esc_line}")
            code_body = "\n".join(rendered_lines)
        else:
            code_body = html.escape(raw_code, quote=True)
        return (
            f'<div class="wb-code-wrap" dir="ltr">'
            f'<div class="wb-code-lang">{html.escape(lang, quote=True)}</div>'
            f'<pre class="wb-code" dir="ltr">{code_body}</pre>'
            f"</div>"
        )

    if atype == "wb_table":
        headers = action.headers or []
        rows = action.rows or []
        if not headers or not rows:
            return ""
        th_cells = "".join(
            f'<th dir="{_pdf_text_dir(h)}">{_pdf_escape_text(h)}</th>'
            for h in headers
        )
        tr_rows: list[str] = []
        for r_idx, row in enumerate(rows):
            row_cls = ' class="alt-row"' if r_idx % 2 == 1 else ""
            td_cells = "".join(
                f'<td dir="{_pdf_text_dir(cell)}">{_pdf_escape_multiline(cell)}</td>'
                for cell in row
            )
            tr_rows.append(f"<tr{row_cls}>{td_cells}</tr>")
        return (
            f'<table class="wb-table" dir="ltr">'
            f"<thead><tr>{th_cells}</tr></thead>"
            f"<tbody>{''.join(tr_rows)}</tbody>"
            f"</table>"
        )

    if atype == "wb_diagram":
        nodes = action.nodes or []
        edges = action.edges or []
        if not nodes:
            return ""
        title_raw = (_sanitize_math_text(action.diagram_title) or "").strip()
        title_html = (
            f'<div class="wb-box-title" dir="{_pdf_text_dir(title_raw)}">'
            f"{_pdf_escape_text(title_raw, sanitize_math=False)}</div>"
            if title_raw
            else '<div class="wb-box-title" dir="ltr">Diagram</div>'
        )
        label_by_id: dict[str, str] = {}
        node_items: list[str] = []
        for node in nodes:
            n_label = (_sanitize_math_text(node.label) or node.label).strip()
            label_by_id[node.id] = n_label
            sub_raw = (_sanitize_math_text(node.sublabel) or "").strip() if node.sublabel else ""
            badges: list[str] = []
            if node.kind and node.kind != "box":
                badges.append(node.kind)
            if node.stencil:
                badges.append(node.stencil)
            badge_str = f" [{', '.join(badges)}]" if badges else ""
            sub_html = (
                f' — <span class="muted">{_pdf_escape_text(sub_raw, sanitize_math=False)}</span>'
                if sub_raw
                else ""
            )
            node_dir = _pdf_text_dir(n_label + " " + sub_raw)
            node_items.append(
                f'<div class="wb-struct-item" dir="{node_dir}">'
                f'<b>{_pdf_escape_text(n_label, sanitize_math=False)}</b>'
                f'<span class="tag">{_pdf_escape_text(badge_str, sanitize_math=False)}</span>'
                f"{sub_html}</div>"
            )

        edge_items: list[str] = []
        for edge in edges:
            src = label_by_id.get(edge.from_id, edge.from_id)
            dst = label_by_id.get(edge.to_id, edge.to_id)
            arrow = "⇢" if edge.dashed else "→"
            elabel = (_sanitize_math_text(edge.label) or "").strip() if edge.label else ""
            elabel_html = (
                f' <span class="muted">({_pdf_escape_text(elabel, sanitize_math=False)})</span>'
                if elabel
                else ""
            )
            edge_items.append(
                f'<div class="wb-struct-item" dir="ltr">'
                f"{_pdf_escape_text(src, sanitize_math=False)} "
                f"<b>{arrow}</b> "
                f"{_pdf_escape_text(dst, sanitize_math=False)}{elabel_html}</div>"
            )

        edges_block = (
            f'<div class="wb-sub-section"><div class="wb-sub-label" dir="ltr">Connections</div>'
            f"{''.join(edge_items)}</div>"
            if edge_items
            else ""
        )
        return (
            f'<div class="wb-struct-box">'
            f"{title_html}"
            f'<div class="wb-sub-label" dir="ltr">Nodes</div>'
            f"{''.join(node_items)}"
            f"{edges_block}"
            f"</div>"
        )

    if atype == "wb_plot":
        curves = action.curves or []
        markers = action.markers or []
        title_raw = (_sanitize_math_text(action.diagram_title or action.text) or "").strip()
        title_html = (
            f'<div class="wb-box-title" dir="{_pdf_text_dir(title_raw)}">'
            f"{_pdf_escape_text(title_raw, sanitize_math=False)}</div>"
            if title_raw
            else '<div class="wb-box-title" dir="ltr">Mathematical Plot</div>'
        )
        x_lbl = (_sanitize_math_text(action.x_label) or "x").strip()
        y_lbl = (_sanitize_math_text(action.y_label) or "y").strip()
        x_rng = action.x_range if (action.x_range and len(action.x_range) >= 2) else [-5.0, 5.0]
        y_rng = action.y_range if (action.y_range and len(action.y_range) >= 2) else [-5.0, 5.0]
        axes_line = (
            f"X: {x_lbl} [{x_rng[0]:g}, {x_rng[1]:g}]   |   "
            f"Y: {y_lbl} [{y_rng[0]:g}, {y_rng[1]:g}]"
        )

        curve_items = [
            f'<div class="wb-struct-item" dir="ltr">• '
            f"{_pdf_escape_text(_format_plot_curve_summary(c.expr_type, c.params, c.label), sanitize_math=False)}"
            f"</div>"
            for c in curves
        ]
        marker_items: list[str] = []
        for mk in markers:
            mk_lbl = (_sanitize_math_text(mk.label) or "").strip() if mk.label else ""
            coord = f"({mk.x:g}, {mk.y:g})"
            desc = f"{mk_lbl} {coord}".strip() if mk_lbl else coord
            marker_items.append(
                f'<div class="wb-struct-item" dir="ltr">◆ {_pdf_escape_text(desc, sanitize_math=False)}</div>'
            )

        markers_block = (
            f'<div class="wb-sub-section"><div class="wb-sub-label" dir="ltr">Key Points</div>'
            f"{''.join(marker_items)}</div>"
            if marker_items
            else ""
        )
        return (
            f'<div class="wb-struct-box">'
            f"{title_html}"
            f'<div class="wb-plot-axes" dir="ltr">{_pdf_escape_text(axes_line, sanitize_math=False)}</div>'
            f'<div class="wb-sub-label" dir="ltr">Curves</div>'
            f"{''.join(curve_items)}"
            f"{markers_block}"
            f"</div>"
        )

    return ""


_STUDY_SHEET_CSS = """
body {
    font-family: sans-serif;
    font-size: 10.5pt;
    line-height: 1.55;
    color: #1E293B;
    margin: 0;
    padding: 0;
}
.sheet-header {
    border-bottom: 2px solid #2563EB;
    padding-bottom: 10px;
    margin-bottom: 14px;
}
.brand-bar {
    color: #2563EB;
    font-size: 10pt;
    font-weight: bold;
    margin-bottom: 4px;
}
.topic-title {
    color: #0F172A;
    font-size: 16pt;
    font-weight: bold;
    margin: 2px 0 6px 0;
}
.meta-row {
    color: #64748B;
    font-size: 8.5pt;
}
.step-section {
    margin-bottom: 14px;
    padding-bottom: 8px;
    border-bottom: 1px solid #E2E8F0;
}
.step-badge {
    display: inline-block;
    background-color: #EFF6FF;
    color: #1D4ED8;
    border: 1px solid #BFDBFE;
    font-size: 8.5pt;
    font-weight: bold;
    padding: 2px 8px;
    margin-bottom: 6px;
}
.wb-heading {
    color: #1D4ED8;
    font-size: 13pt;
    font-weight: bold;
    border-bottom: 1.5px solid #93C5FD;
    padding-bottom: 3px;
    margin: 8px 0 6px 0;
}
.wb-heading-hl {
    background-color: #FEF3C7;
    padding: 3px 6px;
}
.wb-text {
    margin: 5px 0;
    color: #1E293B;
}
.wb-bullet {
    margin: 4px 0;
    padding-left: 6px;
    padding-right: 6px;
    color: #1E293B;
}
.bullet-dot {
    color: #2563EB;
    font-weight: bold;
}
.wb-equation {
    text-align: center;
    font-size: 12pt;
    font-weight: bold;
    color: #0F172A;
    background-color: #F1F5F9;
    border: 1px solid #CBD5E1;
    padding: 8px 10px;
    margin: 8px 0;
}
.wb-equation-hl {
    background-color: #FEF3C7;
    border: 1.5px solid #F59E0B;
}
.wb-highlight {
    background-color: #FEF3C7;
    border-left: 3.5px solid #F59E0B;
    border-right: 3.5px solid #F59E0B;
    padding: 7px 10px;
    margin: 7px 0;
    font-weight: bold;
    color: #78350F;
}
.wb-note {
    background-color: #FFFBEB;
    border: 1px solid #FDE68A;
    padding: 8px 10px;
    margin: 7px 0;
    color: #78350F;
}
.wb-note-label {
    font-size: 8.5pt;
    font-weight: bold;
    color: #B45309;
    margin-bottom: 3px;
}
.wb-flow-card {
    background-color: #EFF6FF;
    border: 1.2px solid #93C5FD;
    padding: 8px 10px;
    margin: 7px 0;
    color: #1E3A8A;
}
.wb-card-meta {
    font-size: 8pt;
    font-weight: bold;
    color: #2563EB;
    margin-bottom: 3px;
}
.wb-code-wrap {
    margin: 8px 0;
    background-color: #0F172A;
    border: 1px solid #1E293B;
}
.wb-code-lang {
    background-color: #1E293B;
    color: #93C5FD;
    font-size: 8pt;
    font-weight: bold;
    padding: 3px 8px;
}
.wb-code {
    font-family: monospace;
    font-size: 9pt;
    line-height: 1.45;
    color: #F8FAFC;
    background-color: #0F172A;
    padding: 8px 10px;
    margin: 0;
    white-space: pre-wrap;
    word-wrap: break-word;
}
.code-hl {
    color: #FDE68A;
    font-weight: bold;
}
.wb-table {
    width: 100%;
    border-collapse: collapse;
    margin: 8px 0;
    font-size: 9.5pt;
}
.wb-table th {
    background-color: #2563EB;
    color: #FFFFFF;
    font-weight: bold;
    padding: 6px 8px;
    border: 1px solid #1D4ED8;
    text-align: left;
}
.wb-table td {
    padding: 6px 8px;
    border: 1px solid #CBD5E1;
    background-color: #FFFFFF;
    color: #1E293B;
}
.wb-table tr.alt-row td {
    background-color: #F8FAFC;
}
.wb-struct-box {
    background-color: #F8FAFC;
    border: 1px solid #CBD5E1;
    padding: 8px 10px;
    margin: 8px 0;
}
.wb-box-title {
    font-size: 11pt;
    font-weight: bold;
    color: #1D4ED8;
    margin-bottom: 4px;
}
.wb-plot-axes {
    font-size: 9pt;
    color: #334155;
    background-color: #EFF6FF;
    padding: 4px 6px;
    margin-bottom: 6px;
}
.wb-sub-section {
    margin-top: 6px;
}
.wb-sub-label {
    font-size: 8.5pt;
    font-weight: bold;
    color: #475569;
    margin-bottom: 2px;
}
.wb-struct-item {
    font-size: 9.5pt;
    margin: 2px 0;
    color: #1E293B;
}
.tag {
    color: #2563EB;
    font-size: 8.5pt;
}
.muted {
    color: #64748B;
}
.narration-box {
    background-color: #F8FAFC;
    border: 1px solid #E2E8F0;
    padding: 6px 9px;
    margin-top: 7px;
    font-size: 9.5pt;
    color: #475569;
}
.narration-label {
    font-size: 8pt;
    font-weight: bold;
    color: #2563EB;
    margin-bottom: 2px;
}
"""


def _build_whiteboard_pdf_bytes(
    title: str,
    steps: list[TeachingStep],
    include_narrations: bool = True,
) -> tuple[bytes, int]:
    """
    Render a warm-paper A4 Arabic/English Study Sheet PDF completely in memory
    using PyMuPDF fitz.Story + fitz.DocumentWriter(io.BytesIO()) with zero disk writes.
    Returns (pdf_bytes, page_count).
    """
    clean_title = (_sanitize_math_text(title) or title or "Study Sheet").strip()
    title_dir = _pdf_text_dir(clean_title)
    utc_date = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")

    step_blocks: list[str] = []
    for idx, step in enumerate(steps, start=1):
        action_html_parts = [
            part for action in step.actions if (part := _render_action_to_html(action))
        ]
        narration_html = ""
        if include_narrations:
            speech_raw = (_sanitize_math_text(step.speech_ar) or "").strip()
            if speech_raw:
                speech_dir = _pdf_text_dir(speech_raw)
                narration_html = (
                    f'<div class="narration-box" dir="{speech_dir}">'
                    f'<div class="narration-label">شرح الأستاذ • Tutor Notes</div>'
                    f'<div>{_pdf_escape_multiline(speech_raw, sanitize_math=False)}</div>'
                    f"</div>"
                )

        if not action_html_parts and not narration_html:
            continue

        step_num = step.step_id if step.step_id >= 1 else idx
        step_blocks.append(
            f'<div class="step-section">'
            f'<div class="step-badge" dir="ltr">Step {step_num}</div>'
            f"{''.join(action_html_parts)}"
            f"{narration_html}"
            f"</div>"
        )

    if not step_blocks:
        step_blocks.append(
            '<div class="wb-text" dir="rtl">لا توجد عناصر سبورة قابلة للتصدير في هذه الجلسة.</div>'
        )

    # Note: Use bare "لوح" (no fatha diacritic) so Noto Naskh Arabic ligatures map cleanly.
    full_html = (
        "<!DOCTYPE html><html><head><meta charset=\"utf-8\"></head><body>"
        '<div class="sheet-header">'
        '<div class="brand-bar" dir="rtl">لوح | Lawh AI — ملخص السبورة</div>'
        f'<div class="topic-title" dir="{title_dir}">{_pdf_escape_text(clean_title, sanitize_math=False)}</div>'
        f'<div class="meta-row" dir="ltr">Generated: {html.escape(utc_date, quote=True)} • {len(steps)} step(s)</div>'
        "</div>"
        f"{''.join(step_blocks)}"
        "</body></html>"
    )

    # Pass 1: Layout HTML with HarfBuzz Arabic/RTL shaping into an in-memory PDF buffer
    raw_buf = io.BytesIO()
    mediabox = fitz.paper_rect("a4")
    content_rect = fitz.Rect(38, 34, mediabox.width - 38, mediabox.height - 46)

    story = fitz.Story(html=full_html, user_css=_STUDY_SHEET_CSS)
    writer = fitz.DocumentWriter(raw_buf)
    more = 1
    max_pages = 120
    pages_written = 0
    try:
        while more and pages_written < max_pages:
            dev = writer.begin_page(mediabox)
            more, _ = story.place(content_rect)
            story.draw(dev)
            writer.end_page()
            pages_written += 1
    finally:
        writer.close()

    raw_pdf_bytes = raw_buf.getvalue()

    # Pass 2: Paint warm-paper #FAF8F5 background, 4pt royal-blue top bar, and page footers
    warm_paper_rgb = (0.980, 0.973, 0.961)
    royal_blue_rgb = (0.145, 0.388, 0.922)
    divider_rgb = (0.820, 0.851, 0.898)
    footer_text_rgb = (0.420, 0.455, 0.502)

    with fitz.open(stream=raw_pdf_bytes, filetype="pdf") as doc:
        page_count = doc.page_count
        if page_count == 0:
            doc.new_page(width=mediabox.width, height=mediabox.height)
            page_count = 1

        for idx in range(page_count):
            page = doc.load_page(idx)
            rect = page.rect
            page.draw_rect(rect, color=None, fill=warm_paper_rgb, overlay=False)
            page.draw_rect(
                fitz.Rect(0, 0, rect.width, 4),
                color=None,
                fill=royal_blue_rgb,
                overlay=True,
            )
            sep_y = rect.height - 32
            page.draw_line(
                fitz.Point(38, sep_y),
                fitz.Point(rect.width - 38, sep_y),
                color=divider_rgb,
                width=0.6,
            )
            footer_y = rect.height - 18
            page.insert_text(
                fitz.Point(38, footer_y),
                "Lawh AI \u2022 Study Sheet",
                fontsize=8.5,
                fontname="helv",
                color=footer_text_rgb,
            )
            page_label = f"{idx + 1} / {page_count}"
            label_w = fitz.get_text_length(page_label, fontname="helv", fontsize=8.5)
            page.insert_text(
                fitz.Point(rect.width - 38 - label_w, footer_y),
                page_label,
                fontsize=8.5,
                fontname="helv",
                color=footer_text_rgb,
            )

        try:
            doc.subset_fonts()
        except Exception:
            pass
        final_bytes = doc.tobytes(deflate=True, garbage=3)

    return final_bytes, page_count


@app.post(
    "/api/export-pdf",
    response_model=ExportWhiteboardResponse,
    summary="Export active whiteboard steps into a warm-paper A4 Study Sheet PDF (0 credits)",
)
async def export_whiteboard_pdf(
    payload: ExportWhiteboardRequest,
    auth: AuthContext = Depends(resolve_auth_context),
) -> ExportWhiteboardResponse:
    rate_key = (
        f"user:{auth.user_id}"
        if (auth.is_authenticated and auth.user_id)
        else f"ip:{auth.client_ip}"
    )
    _enforce_rate_limit(
        _export_pdf_rate_limiter,
        rate_key,
        "Too many PDF export requests. Please wait a minute and try again.",
    )

    try:
        pdf_bytes, page_count = await asyncio.to_thread(
            _build_whiteboard_pdf_bytes,
            payload.title,
            payload.steps,
            payload.include_narrations,
        )
    except Exception as exc:
        logger.exception("Failed to render whiteboard study sheet PDF: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to generate Study Sheet PDF.",
        ) from exc

    # STRICT REQUIREMENT #1: Enforce 8 MB cap BEFORE caching
    if len(pdf_bytes) > MAX_EXPORT_PDF_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail="Exported PDF exceeds maximum size limit of 8 MB.",
        )

    safe_filename = _build_safe_pdf_filename(payload.title)
    token = secrets.token_urlsafe(24)

    async with _export_pdf_lock:
        _export_pdf_cache.set(
            token,
            {
                "pdf_bytes": pdf_bytes,
                "filename": safe_filename,
                "downloads_left": EXPORT_PDF_MAX_DOWNLOADS,
            },
        )

    logger.info(
        "Exported whiteboard PDF | caller=%s | pages=%d | bytes=%d | filename=%s",
        rate_key,
        page_count,
        len(pdf_bytes),
        safe_filename,
    )

    return ExportWhiteboardResponse(
        filename=safe_filename,
        pdf_base64=base64.b64encode(pdf_bytes).decode("ascii"),
        download_path=f"/api/export-pdf/{token}",
        page_count=page_count,
    )


@app.get(
    "/api/export-pdf/{export_token}",
    summary="Download a generated Study Sheet PDF via short-lived signed export token",
)
async def download_exported_pdf(export_token: str) -> Response:
    if not _EXPORT_TOKEN_RE.fullmatch(export_token):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Exported PDF link is invalid or has expired.",
        )

    async with _export_pdf_lock:
        entry = _export_pdf_cache.get(export_token)
        if not isinstance(entry, dict):
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Exported PDF link is invalid or has expired.",
            )

        pdf_bytes = entry["pdf_bytes"]
        filename = entry["filename"]
        remaining = int(entry.get("downloads_left", 1)) - 1
        if remaining <= 0:
            _export_pdf_cache.delete(export_token)
        else:
            updated_entry = dict(entry)
            updated_entry["downloads_left"] = remaining
            _export_pdf_cache.set(export_token, updated_entry)

    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )
