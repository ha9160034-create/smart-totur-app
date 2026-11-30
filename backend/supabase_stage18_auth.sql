-- =============================================================================
-- Lawh ("لَوح") — Stage 18/19 Supabase Auth, Security Hardening, Credits & RAG Schema
-- Idempotent migration: safe to run repeatedly in the Supabase SQL Editor.
-- =============================================================================

create extension if not exists vector;
create extension if not exists pgcrypto;

-- -----------------------------------------------------------------------------
-- 1. User Profiles & Daily Credit Metering (15 daily credits / 24h reset)
-- -----------------------------------------------------------------------------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  daily_credits integer not null default 15 constraint chk_profiles_daily_credits_bounds check (daily_credits >= 0 and daily_credits <= 15),
  credits_reset_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles add column if not exists email text;
alter table public.profiles add column if not exists daily_credits integer not null default 15;
alter table public.profiles add column if not exists credits_reset_at timestamptz not null default now();
alter table public.profiles add column if not exists created_at timestamptz not null default now();
alter table public.profiles add column if not exists updated_at timestamptz not null default now();

-- Stage 19: Clamp any legacy out-of-range credit values before enforcing 0..15 bounds
update public.profiles
  set daily_credits = least(15, greatest(0, daily_credits)),
      updated_at = now()
where daily_credits < 0 or daily_credits > 15;

alter table public.profiles drop constraint if exists profiles_daily_credits_check;
alter table public.profiles drop constraint if exists chk_profiles_daily_credits_bounds;
alter table public.profiles
  add constraint chk_profiles_daily_credits_bounds
  check (daily_credits >= 0 and daily_credits <= 15);

alter table public.profiles enable row level security;

drop policy if exists "Users can view own profile" on public.profiles;
create policy "Users can view own profile"
  on public.profiles for select
  using (auth.uid() = id);

-- Stage 19: Clients must never directly update their own profile/credits via PostgREST
drop policy if exists "Users can update own profile" on public.profiles;

-- Auto-create profile row with 15 daily credits whenever a user signs up
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, daily_credits, credits_reset_at)
  values (new.id, new.email, 15, now())
  on conflict (id) do update
    set email = coalesce(excluded.email, public.profiles.email),
        updated_at = now();
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- -----------------------------------------------------------------------------
-- 2. User-Isolated Lectures Table (Scoped by user_id + file_hash)
-- -----------------------------------------------------------------------------
create table if not exists public.lectures (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  file_hash text not null,
  title text not null,
  total_pages integer not null check (total_pages > 0),
  created_at timestamptz not null default now()
);

alter table public.lectures add column if not exists user_id uuid references auth.users(id) on delete cascade;

-- Drop legacy global file_hash unique constraint if upgrading from Stage 5
alter table public.lectures drop constraint if exists lectures_file_hash_key;

create unique index if not exists uq_lectures_user_file_hash
  on public.lectures (user_id, file_hash);

create index if not exists idx_lectures_user_created_at
  on public.lectures (user_id, created_at desc);

alter table public.lectures enable row level security;

drop policy if exists "Users can manage own lectures" on public.lectures;
drop policy if exists "Users can view own lectures" on public.lectures;
create policy "Users can view own lectures"
  on public.lectures for select
  using (auth.uid() = user_id);

-- -----------------------------------------------------------------------------
-- 3. Lecture Chunks (768-dim gemini-embedding-001 vectors for Full-PDF RAG)
-- -----------------------------------------------------------------------------
create table if not exists public.lecture_chunks (
  id uuid primary key default gen_random_uuid(),
  lecture_id uuid not null references public.lectures(id) on delete cascade,
  page_number integer not null check (page_number > 0),
  chunk_text text not null,
  embedding vector(768) not null
);

create index if not exists idx_lecture_chunks_lecture_page
  on public.lecture_chunks (lecture_id, page_number);

create index if not exists idx_lecture_chunks_embedding_hnsw
  on public.lecture_chunks
  using hnsw (embedding vector_cosine_ops);

alter table public.lecture_chunks enable row level security;

drop policy if exists "Users can access own lecture chunks" on public.lecture_chunks;
drop policy if exists "Users can view own lecture chunks" on public.lecture_chunks;
create policy "Users can view own lecture chunks"
  on public.lecture_chunks for select
  using (
    exists (
      select 1 from public.lectures l
      where l.id = lecture_chunks.lecture_id and l.user_id = auth.uid()
    )
  );

-- -----------------------------------------------------------------------------
-- 4. Explained Pages Cache Table (Inherits isolation via lectures.user_id)
-- -----------------------------------------------------------------------------
create table if not exists public.explained_pages (
  id uuid primary key default gen_random_uuid(),
  lecture_id uuid not null references public.lectures(id) on delete cascade,
  page_number integer not null check (page_number > 0),
  board_mode text not null check (board_mode in ('auto', 'whiteboard', 'pdf_overlay')),
  use_deep_model boolean not null default false,
  plan_json jsonb not null,
  page_image_base64 text not null,
  slide_width integer not null default 1280 check (slide_width > 0),
  slide_height integer not null default 720 check (slide_height > 0),
  step_audios_json jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  constraint uq_explained_pages_key unique (lecture_id, page_number, board_mode, use_deep_model)
);

create index if not exists idx_explained_pages_lecture_page
  on public.explained_pages (lecture_id, page_number);

alter table public.explained_pages enable row level security;

drop policy if exists "Users can access own explained pages" on public.explained_pages;
drop policy if exists "Users can view own explained pages" on public.explained_pages;
create policy "Users can view own explained pages"
  on public.explained_pages for select
  using (
    exists (
      select 1 from public.lectures l
      where l.id = explained_pages.lecture_id and l.user_id = auth.uid()
    )
  );

-- -----------------------------------------------------------------------------
-- 5. Guest Trial Tracking Table (3 free trial credits per guest device/IP)
-- -----------------------------------------------------------------------------
create table if not exists public.guest_trials (
  guest_id text primary key,
  credits_used integer not null default 0 check (credits_used >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.guest_trials enable row level security;

-- -----------------------------------------------------------------------------
-- 6. Similarity Search RPC: Top-K Related Chunks from OTHER Pages of Same PDF
-- -----------------------------------------------------------------------------
create or replace function public.match_lecture_chunks(
  query_embedding vector(768),
  target_lecture_id uuid,
  exclude_page_number integer,
  match_count integer default 3,
  match_threshold double precision default 0.25
)
returns table (
  id uuid,
  lecture_id uuid,
  page_number integer,
  chunk_text text,
  similarity double precision
)
language sql
stable
as $$
  select
    lc.id,
    lc.lecture_id,
    lc.page_number,
    lc.chunk_text,
    1 - (lc.embedding <=> query_embedding) as similarity
  from public.lecture_chunks lc
  where lc.lecture_id = target_lecture_id
    and lc.page_number <> exclude_page_number
    and 1 - (lc.embedding <=> query_embedding) >= match_threshold
  order by lc.embedding <=> query_embedding asc
  limit greatest(match_count, 1);
$$;

-- -----------------------------------------------------------------------------
-- 7. Stage 19 Atomic, Row-Locked Credit Metering RPCs (service_role only)
-- -----------------------------------------------------------------------------
create or replace function public.consume_user_credits(
  p_user_id uuid,
  p_cost integer,
  p_email text default null,
  p_max_credits integer default 15
)
returns table (
  allowed boolean,
  remaining_credits integer,
  credits_reset_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_max integer := least(15, greatest(0, coalesce(p_max_credits, 15)));
  v_cost integer := coalesce(p_cost, 0);
  v_now timestamptz := now();
  v_credits integer;
  v_reset_at timestamptz;
  v_email text;
begin
  insert into public.profiles (id, email, daily_credits, credits_reset_at, updated_at)
  values (p_user_id, p_email, v_max, v_now, v_now)
  on conflict (id) do nothing;

  select p.daily_credits, p.credits_reset_at, p.email
    into v_credits, v_reset_at, v_email
  from public.profiles p
  where p.id = p_user_id
  for update;

  if v_credits is null or v_reset_at is null or (v_now - v_reset_at) >= interval '24 hours' then
    v_credits := v_max;
    v_reset_at := v_now;
    update public.profiles
      set daily_credits = v_credits,
          credits_reset_at = v_reset_at,
          email = coalesce(nullif(p_email, ''), email),
          updated_at = v_now
    where id = p_user_id;
  else
    v_credits := least(v_max, greatest(0, v_credits));
    if p_email is not null and p_email <> '' and (v_email is null or v_email = '') then
      update public.profiles
        set email = p_email,
            daily_credits = v_credits,
            updated_at = v_now
      where id = p_user_id;
    end if;
  end if;

  if v_cost <= 0 then
    return query select true, v_credits, v_reset_at;
    return;
  end if;

  if v_credits < v_cost then
    return query select false, v_credits, v_reset_at;
    return;
  end if;

  v_credits := v_credits - v_cost;
  update public.profiles
    set daily_credits = v_credits,
        email = coalesce(nullif(p_email, ''), email),
        updated_at = v_now
  where id = p_user_id;

  return query select true, v_credits, v_reset_at;
end;
$$;

create or replace function public.refund_user_credits(
  p_user_id uuid,
  p_amount integer,
  p_max_credits integer default 15
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_max integer := least(15, greatest(0, coalesce(p_max_credits, 15)));
  v_amount integer := greatest(0, coalesce(p_amount, 0));
  v_updated integer;
begin
  update public.profiles
    set daily_credits = least(v_max, greatest(0, daily_credits + v_amount)),
        updated_at = now()
  where id = p_user_id
  returning daily_credits into v_updated;

  return coalesce(v_updated, 0);
end;
$$;

create or replace function public.consume_guest_credits(
  p_ip_key text,
  p_dev_key text default null,
  p_cost integer default 1,
  p_max_ip_credits integer default 3,
  p_max_dev_credits integer default 3
)
returns table (
  allowed boolean,
  remaining_credits integer
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_max_ip integer := greatest(0, coalesce(p_max_ip_credits, 3));
  v_max_dev integer := greatest(0, coalesce(p_max_dev_credits, 3));
  v_cost integer := coalesce(p_cost, 1);
  v_now timestamptz := now();
  v_has_dev boolean := (
    p_dev_key is not null
    and btrim(p_dev_key) <> ''
    and p_dev_key <> coalesce(p_ip_key, '')
  );
  v_ip_used integer := 0;
  v_dev_used integer := 0;
  v_ip_rem integer := 0;
  v_dev_rem integer := 0;
  v_new_ip_rem integer := 0;
  v_new_dev_rem integer := 0;
begin
  if p_ip_key is null or btrim(p_ip_key) = '' then
    return query select false, 0;
    return;
  end if;

  -- Lock and check p_ip_key FIRST (never insert p_dev_key if IP is exhausted)
  insert into public.guest_trials (guest_id, credits_used, created_at, updated_at)
  values (p_ip_key, 0, v_now, v_now)
  on conflict (guest_id) do nothing;

  select gt.credits_used
    into v_ip_used
  from public.guest_trials gt
  where gt.guest_id = p_ip_key
  for update;

  v_ip_used := greatest(0, coalesce(v_ip_used, 0));
  v_ip_rem := greatest(0, v_max_ip - v_ip_used);

  if (v_cost > 0 and v_ip_rem < v_cost) or (v_cost <= 0 and v_ip_rem <= 0) then
    return query select false, v_ip_rem;
    return;
  end if;

  if v_has_dev then
    if v_cost > 0 then
      insert into public.guest_trials (guest_id, credits_used, created_at, updated_at)
      values (p_dev_key, 0, v_now, v_now)
      on conflict (guest_id) do nothing;
    end if;

    select gt.credits_used
      into v_dev_used
    from public.guest_trials gt
    where gt.guest_id = p_dev_key
    for update;

    if not found then
      v_dev_used := 0;
    end if;

    v_dev_used := greatest(0, coalesce(v_dev_used, 0));
    v_dev_rem := greatest(0, v_max_dev - v_dev_used);

    if (v_cost > 0 and v_dev_rem < v_cost) or (v_cost <= 0 and v_dev_rem <= 0) then
      return query select false, least(v_ip_rem, v_dev_rem);
      return;
    end if;
  end if;

  if v_cost <= 0 then
    if v_has_dev then
      return query select true, least(v_ip_rem, v_dev_rem);
    else
      return query select true, v_ip_rem;
    end if;
    return;
  end if;

  update public.guest_trials
    set credits_used = v_ip_used + v_cost,
        updated_at = v_now
  where guest_id = p_ip_key;
  v_new_ip_rem := greatest(0, v_max_ip - (v_ip_used + v_cost));

  if v_has_dev then
    update public.guest_trials
      set credits_used = v_dev_used + v_cost,
          updated_at = v_now
    where guest_id = p_dev_key;
    v_new_dev_rem := greatest(0, v_max_dev - (v_dev_used + v_cost));
    return query select true, least(v_new_ip_rem, v_new_dev_rem);
    return;
  end if;

  return query select true, v_new_ip_rem;
end;
$$;

create or replace function public.refund_guest_credits(
  p_ip_key text,
  p_dev_key text default null,
  p_amount integer default 1,
  p_max_ip_credits integer default 3,
  p_max_dev_credits integer default 3
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_max_ip integer := greatest(0, coalesce(p_max_ip_credits, 3));
  v_max_dev integer := greatest(0, coalesce(p_max_dev_credits, 3));
  v_amount integer := greatest(0, coalesce(p_amount, 0));
  v_now timestamptz := now();
  v_has_dev boolean := (
    p_dev_key is not null
    and btrim(p_dev_key) <> ''
    and p_dev_key <> coalesce(p_ip_key, '')
  );
  v_ip_used integer := 0;
  v_dev_used integer := 0;
  v_ip_rem integer := v_max_ip;
  v_dev_rem integer := v_max_dev;
begin
  if p_ip_key is not null and btrim(p_ip_key) <> '' then
    update public.guest_trials
      set credits_used = greatest(0, credits_used - v_amount),
          updated_at = v_now
    where guest_id = p_ip_key
    returning credits_used into v_ip_used;

    if found then
      v_ip_rem := greatest(0, v_max_ip - coalesce(v_ip_used, 0));
    else
      v_ip_rem := v_max_ip;
    end if;
  end if;

  if v_has_dev then
    update public.guest_trials
      set credits_used = greatest(0, credits_used - v_amount),
          updated_at = v_now
    where guest_id = p_dev_key
    returning credits_used into v_dev_used;

    if found then
      v_dev_rem := greatest(0, v_max_dev - coalesce(v_dev_used, 0));
    else
      v_dev_rem := v_max_dev;
    end if;

    return least(v_ip_rem, v_dev_rem);
  end if;

  return v_ip_rem;
end;
$$;

-- -----------------------------------------------------------------------------
-- 8. Tightened Least-Privilege Grants (Backend writes via service_role only)
-- -----------------------------------------------------------------------------
grant usage on schema public to service_role, authenticated, anon;

grant all privileges on table public.profiles to service_role;
grant all privileges on table public.lectures to service_role;
grant all privileges on table public.lecture_chunks to service_role;
grant all privileges on table public.explained_pages to service_role;
grant all privileges on table public.guest_trials to service_role;

revoke all on table public.profiles from authenticated, anon;
grant select on table public.profiles to authenticated;

revoke all on table public.lectures, public.lecture_chunks, public.explained_pages from authenticated, anon;
grant select on table public.lectures, public.lecture_chunks, public.explained_pages to authenticated;

revoke all on table public.guest_trials from authenticated, anon;

revoke all on function public.match_lecture_chunks(vector, uuid, integer, integer, double precision) from public, anon, authenticated;
grant execute on function public.match_lecture_chunks(vector, uuid, integer, integer, double precision) to service_role;

revoke all on function public.consume_user_credits(uuid, integer, text, integer) from public, anon, authenticated;
grant execute on function public.consume_user_credits(uuid, integer, text, integer) to service_role;

revoke all on function public.refund_user_credits(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.refund_user_credits(uuid, integer, integer) to service_role;

revoke all on function public.consume_guest_credits(text, text, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.consume_guest_credits(text, text, integer, integer, integer) to service_role;

revoke all on function public.refund_guest_credits(text, text, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.refund_guest_credits(text, text, integer, integer, integer) to service_role;
