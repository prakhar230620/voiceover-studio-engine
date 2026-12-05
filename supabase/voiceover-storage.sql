-- Voiceover Studio private object bucket.
-- Run this only in the dedicated voiceover-studio Supabase project.
-- Do not run this against ReportAndFix or another unrelated project.

insert into storage.buckets (
  id,
  name,
  public,
  file_size_limit,
  allowed_mime_types
)
values (
  'voiceover-private',
  'voiceover-private',
  false,
  52428800,
  array[
    'application/json',
    'application/gzip',
    'application/zip',
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
    'audio/mpeg',
    'audio/mp3',
    'audio/wav',
    'audio/x-wav',
    'audio/mp4',
    'audio/x-m4a',
    'audio/ogg',
    'audio/opus',
    'audio/flac',
    'audio/webm',
    'video/mp4',
    'video/webm',
    'video/quicktime',
    'video/x-matroska'
  ]::text[]
)
on conflict (id) do update
set
  name = excluded.name,
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- The bucket is deliberately private. The application accesses it only from
-- server-side Vercel Functions using SUPABASE_SECRET_KEY / service_role.
-- Do not add anon/authenticated read, write, or list policies for this bucket.

-- Durable job leases prevent two browser/agent calls from synthesizing the same
-- chunk concurrently. The functions are callable only by the server-side
-- service role key, never by anon/authenticated browser clients.
create schema if not exists voiceover_private;

create table if not exists voiceover_private.generation_locks (
  job_id text primary key,
  lock_token uuid not null,
  lease_expires_at timestamptz not null,
  updated_at timestamptz not null default pg_catalog.now()
);

revoke all on schema voiceover_private from public, anon, authenticated, service_role;
revoke all on table voiceover_private.generation_locks from public, anon, authenticated, service_role;

create or replace function public.voiceover_acquire_generation_lock(
  p_job_id text,
  p_lock_token uuid,
  p_lease_seconds integer default 180
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  acquired boolean := false;
begin
  if p_job_id is null or pg_catalog.length(p_job_id) < 1 or pg_catalog.length(p_job_id) > 80 then
    raise exception 'Invalid generation job ID';
  end if;
  if p_lease_seconds < 60 or p_lease_seconds > 300 then
    raise exception 'Lease duration must be between 60 and 300 seconds';
  end if;

  insert into voiceover_private.generation_locks as current_lock (
    job_id, lock_token, lease_expires_at, updated_at
  )
  values (
    p_job_id, p_lock_token,
    pg_catalog.now() + pg_catalog.make_interval(secs => p_lease_seconds),
    pg_catalog.now()
  )
  on conflict (job_id) do update
  set
    lock_token = excluded.lock_token,
    lease_expires_at = excluded.lease_expires_at,
    updated_at = pg_catalog.now()
  where current_lock.lease_expires_at <= pg_catalog.now()
  returning true into acquired;

  return coalesce(acquired, false);
end;
$$;

create or replace function public.voiceover_release_generation_lock(
  p_job_id text,
  p_lock_token uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  deleted_count integer := 0;
begin
  delete from voiceover_private.generation_locks
  where job_id = p_job_id and lock_token = p_lock_token;
  get diagnostics deleted_count = row_count;
  return deleted_count = 1;
end;
$$;

revoke all on function public.voiceover_acquire_generation_lock(text, uuid, integer) from public, anon, authenticated;
revoke all on function public.voiceover_release_generation_lock(text, uuid) from public, anon, authenticated;
grant execute on function public.voiceover_acquire_generation_lock(text, uuid, integer) to service_role;
grant execute on function public.voiceover_release_generation_lock(text, uuid) to service_role;
