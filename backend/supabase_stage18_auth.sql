-- =============================================================================
-- Lawh ("لَوح") — Stage 18 Supabase Auth, User Isolation, Credits & RAG Schema
-- Idempotent migration: run once in the Supabase SQL Editor.
-- =============================================================================

create extension if not exists vector;
create extension if not exists pgcrypto;

-- -----------------------------------------------------------------------------
-- 1. User Profiles & Daily Credit Metering (15 daily credits / 24h reset)
-- -----------------------------------------------------------------------------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  daily_credits integer not null default 15 check (daily_credits >= 0),
  credits_reset_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles add column if not exists email text;
alter table public.profiles add column if not exists daily_credits integer not null default 15;
alter table public.profiles add column if not exists credits_reset_at timestamptz not null default now();
alter table public.profiles add column if not exists created_at timestamptz not null default now();
alter table public.profiles add column if not exists updated_at timestamptz not null default now();

alter table public.profiles enable row level security;

drop policy if exists "Users can view own profile" on public.profiles;
create policy "Users can view own profile"
  on public.profiles for select
  using (auth.uid() = id);

drop policy if exists "Users can update own profile" on public.profiles;
create policy "Users can update own profile"
  on public.profiles for update
  using (auth.uid() = id);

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
create policy "Users can manage own lectures"
  on public.lectures for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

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
create policy "Users can access own lecture chunks"
  on public.lecture_chunks for all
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
create policy "Users can access own explained pages"
  on public.explained_pages for all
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
-- 7. Service Role Grants (Fixes PostgREST 42501 permission denied errors)
-- -----------------------------------------------------------------------------
grant usage on schema public to service_role, authenticated, anon;
grant all privileges on table public.profiles to service_role;
grant all privileges on table public.lectures to service_role;
grant all privileges on table public.lecture_chunks to service_role;
grant all privileges on table public.explained_pages to service_role;
grant all privileges on table public.guest_trials to service_role;
grant select, update on table public.profiles to authenticated;
grant all privileges on table public.lectures to authenticated;
grant all privileges on table public.lecture_chunks to authenticated;
grant all privileges on table public.explained_pages to authenticated;
grant execute on function public.match_lecture_chunks(vector, uuid, integer, integer, double precision) to service_role, authenticated;
