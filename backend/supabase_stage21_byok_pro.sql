-- =============================================================================
-- Lawh ("لَوح") — Stage 21 BYOK & Pro Plan Activation Code Redemption Schema
-- Idempotent migration: safe to run repeatedly in the Supabase SQL Editor.
-- Preserves Stage 18/19/20 RLS, least-privilege grants, and strict user isolation.
-- =============================================================================

create extension if not exists pgcrypto;

-- -----------------------------------------------------------------------------
-- 1. Extend public.profiles with Subscription Plan & Pro Expiration Timestamp
-- -----------------------------------------------------------------------------
alter table public.profiles add column if not exists plan text not null default 'free';
alter table public.profiles add column if not exists pro_expires_at timestamptz null;

-- Normalize any legacy or invalid plan values to 'free' before adding check constraint
update public.profiles
  set plan = 'free',
      updated_at = now()
where plan is null or plan not in ('free', 'pro');

alter table public.profiles drop constraint if exists chk_profiles_plan_tier;
alter table public.profiles
  add constraint chk_profiles_plan_tier
  check (plan in ('free', 'pro'));

alter table public.profiles enable row level security;

-- Keep Stage 19 strict grants intact (clients may only SELECT own profile via RLS;
-- all writes happen exclusively through backend service_role)
grant usage on schema public to service_role, authenticated, anon;

revoke all on table public.profiles from authenticated, anon;
grant select on table public.profiles to authenticated;
grant all privileges on table public.profiles to service_role;

-- -----------------------------------------------------------------------------
-- 2. Activation Codes Table (Hashed Codes Only — Zero Client PostgREST Access)
-- -----------------------------------------------------------------------------
create table if not exists public.activation_codes (
  code_hash text primary key,
  plan_tier text not null default 'pro' check (plan_tier in ('pro')),
  duration_days integer not null default 30 check (duration_days > 0),
  is_redeemed boolean not null default false,
  redeemed_by uuid null references auth.users(id) on delete set null,
  redeemed_at timestamptz null,
  expires_at timestamptz null,
  created_at timestamptz not null default now()
);

alter table public.activation_codes add column if not exists plan_tier text not null default 'pro';
alter table public.activation_codes add column if not exists duration_days integer not null default 30;
alter table public.activation_codes add column if not exists is_redeemed boolean not null default false;
alter table public.activation_codes add column if not exists redeemed_by uuid null references auth.users(id) on delete set null;
alter table public.activation_codes add column if not exists redeemed_at timestamptz null;
alter table public.activation_codes add column if not exists expires_at timestamptz null;
alter table public.activation_codes add column if not exists created_at timestamptz not null default now();

create index if not exists idx_activation_codes_redeemed_by
  on public.activation_codes (redeemed_by)
  where redeemed_by is not null;

alter table public.activation_codes enable row level security;

revoke all on table public.activation_codes from public, anon, authenticated;
grant all privileges on table public.activation_codes to service_role;

-- -----------------------------------------------------------------------------
-- 3. Atomic Row-Locked Activation Code Redemption RPC (service_role only)
-- -----------------------------------------------------------------------------
create or replace function public.redeem_activation_code(
  p_code_hash text,
  p_user_id uuid,
  p_email text default null
)
returns table (
  success boolean,
  status_code text,
  plan text,
  pro_expires_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
  v_plan_tier text;
  v_duration_days integer;
  v_is_redeemed boolean;
  v_code_expires_at timestamptz;
  v_current_expires timestamptz;
  v_new_expires timestamptz;
begin
  if p_code_hash is null or btrim(p_code_hash) = '' then
    return query select false, 'INVALID_CODE'::text, 'free'::text, null::timestamptz;
    return;
  end if;

  if p_user_id is null then
    return query select false, 'INVALID_USER'::text, 'free'::text, null::timestamptz;
    return;
  end if;

  -- Lock the activation code row first to prevent concurrent double-redemption
  select ac.plan_tier, ac.duration_days, ac.is_redeemed, ac.expires_at
    into v_plan_tier, v_duration_days, v_is_redeemed, v_code_expires_at
  from public.activation_codes ac
  where ac.code_hash = p_code_hash
  for update;

  if not found then
    return query select false, 'INVALID_CODE'::text, 'free'::text, null::timestamptz;
    return;
  end if;

  if v_is_redeemed then
    return query select false, 'ALREADY_REDEEMED'::text, 'free'::text, null::timestamptz;
    return;
  end if;

  if v_code_expires_at is not null and v_code_expires_at <= v_now then
    return query select false, 'CODE_EXPIRED'::text, 'free'::text, null::timestamptz;
    return;
  end if;

  -- Ensure profile row exists and lock it before extending pro_expires_at
  insert into public.profiles (id, email, daily_credits, credits_reset_at, plan, updated_at)
  values (p_user_id, p_email, 15, v_now, 'free', v_now)
  on conflict (id) do nothing;

  select p.pro_expires_at
    into v_current_expires
  from public.profiles p
  where p.id = p_user_id
  for update;

  v_new_expires := greatest(coalesce(v_current_expires, v_now), v_now) + make_interval(days => v_duration_days);

  update public.activation_codes
    set is_redeemed = true,
        redeemed_by = p_user_id,
        redeemed_at = v_now
  where code_hash = p_code_hash;

  update public.profiles
    set plan = v_plan_tier,
        pro_expires_at = v_new_expires,
        email = coalesce(nullif(p_email, ''), public.profiles.email),
        updated_at = v_now
  where id = p_user_id;

  return query select true, 'OK'::text, v_plan_tier, v_new_expires;
end;
$$;

revoke all on function public.redeem_activation_code(text, uuid, text) from public, anon, authenticated;
grant execute on function public.redeem_activation_code(text, uuid, text) to service_role;

-- -----------------------------------------------------------------------------
-- 4. Developer Helper Example: Minting a SHA-256 Hashed Pro Activation Code
--    (Matches backend/db.py hash_activation_code: strip + upper + SHA-256 hex)
-- -----------------------------------------------------------------------------
-- insert into public.activation_codes (code_hash, plan_tier, duration_days, expires_at)
-- values (
--   encode(digest(upper(trim('LAWH-PRO-2026-XXXX')), 'sha256'), 'hex'),
--   'pro',
--   30,
--   now() + interval '90 days'
-- );
