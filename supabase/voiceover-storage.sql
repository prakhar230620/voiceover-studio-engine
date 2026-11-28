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
    'audio/mpeg',
    'audio/mp3',
    'audio/wav',
    'audio/x-wav',
    'audio/mp4',
    'audio/x-m4a',
    'audio/ogg',
    'audio/opus',
    'audio/flac',
    'audio/webm'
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
