-- =============================================================================
-- Lawh ("لَوح") — Stage 20 Cloud PDF Library & Saved Whiteboard Sessions Schema
-- Idempotent migration: safe to run repeatedly in the Supabase SQL Editor.
-- Preserves Stage 18/19 RLS, least-privilege grants, and strict user isolation.
-- =============================================================================

create extension if not exists pgcrypto;

-- -----------------------------------------------------------------------------
-- 1. Extend public.lectures with Private Cloud PDF Storage Metadata
-- -----------------------------------------------------------------------------
alter table public.lectures add column if not exists storage_path text null;
alter table public.lectures add column if not exists file_size_bytes bigint null;

-- -----------------------------------------------------------------------------
-- 2. Saved Whiteboard Sessions Table (Strictly Isolated per user_id)
-- -----------------------------------------------------------------------------
create table if not exists public.board_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  messages jsonb not null default '[]'::jsonb,
  board_snapshot jsonb not null default '{}'::jsonb,
  active_lecture_id uuid null references public.lectures(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.board_sessions add column if not exists user_id uuid references auth.users(id) on delete cascade;
alter table public.board_sessions add column if not exists title text not null default '';
alter table public.board_sessions add column if not exists messages jsonb not null default '[]'::jsonb;
alter table public.board_sessions add column if not exists board_snapshot jsonb not null default '{}'::jsonb;
alter table public.board_sessions add column if not exists active_lecture_id uuid null references public.lectures(id) on delete set null;
alter table public.board_sessions add column if not exists created_at timestamptz not null default now();
alter table public.board_sessions add column if not exists updated_at timestamptz not null default now();

create index if not exists idx_board_sessions_user_updated_at
  on public.board_sessions (user_id, updated_at desc);

create index if not exists idx_board_sessions_active_lecture
  on public.board_sessions (active_lecture_id);

alter table public.board_sessions enable row level security;

drop policy if exists "Users can view own board sessions" on public.board_sessions;
create policy "Users can view own board sessions"
  on public.board_sessions for select
  using (auth.uid() = user_id);

-- Stage 19/20 strict least-privilege grants (writes via backend service_role only)
grant usage on schema public to service_role, authenticated, anon;

revoke all on table public.board_sessions from authenticated, anon;
grant select on table public.board_sessions to authenticated;
grant all privileges on table public.board_sessions to service_role;

-- -----------------------------------------------------------------------------
-- 3. Private Storage Bucket `user-pdfs` (25 MB limit, application/pdf only)
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('user-pdfs', 'user-pdfs', false, 26214400, array['application/pdf'])
on conflict (id) do update
  set public = false,
      file_size_limit = 26214400,
      allowed_mime_types = array['application/pdf'];

-- Authenticated users may only read objects inside their own `<auth.uid()>/...` prefix.
-- All uploads, overwrites, and deletes are performed by the backend service_role
-- after 25 MB size + `%PDF-` magic-byte validation.
drop policy if exists "Users can read own pdfs in user-pdfs" on storage.objects;
create policy "Users can read own pdfs in user-pdfs"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'user-pdfs'
    and auth.uid()::text = (storage.foldername(name))[1]
  );
