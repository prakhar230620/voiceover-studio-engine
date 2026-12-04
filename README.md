# Voiceover Studio Engine

A private, Fish Audio-powered voiceover service with a browser studio, an authenticated REST API, and a remote MCP endpoint for compatible AI agents.

## Current V1 capabilities

- Create reusable private Fish Audio voice profiles from uploaded reference recordings.
- Require the operator to confirm that the speaker owns the voice or has authorized cloning.
- Generate English, Hindi, or auto-detected script narration with a saved voice profile.
- Split long scripts into durable, resumable generation jobs and process one synthesis section per request.
- Store source recordings, metadata, generated sections, and final audio in a private Supabase Storage bucket. Existing Vercel Blob objects are read as a migration fallback and copied into Supabase on first read when both providers are configured.
- Issue short-lived signed download URLs for completed MP3 files and return them to MCP clients as downloadable audio resource links.
- Delete generated jobs from the owner dashboard, including their stored MP3 chunks and generation metadata.
- Import directly downloadable public HTTPS video files into private Supabase Storage through the MCP agent, then return a short-lived signed media link/resource so Claude does not need the user to download and re-upload the file.
- Provide an authenticated browser dashboard, REST endpoint (`/api/v1`), and MCP Streamable HTTP endpoint (`/api/mcp`).

## Providers and deployment

- Runtime: Vercel Node.js Functions on Node.js 22.x LTS.
- Region: `bom1`.
- Speech: Fish Audio (`s2.1-pro-free` by default for evaluation; production paid model is not enabled in this V1 deployment).
- Provider authentication: Vercel Connect connector `fish-audio/lime-park`. The Fish Audio key is never sent to the browser or to an agent.
- Storage: private Supabase Storage bucket (`voiceover-private`); Vercel Blob is retained for legacy read/migration fallback only.

## Required environment variables

Configure these app variables in all required Vercel environments. Supabase credentials are server-only and must not use a `NEXT_PUBLIC_` prefix:

- `VOICEOVER_STUDIO_ADMIN_TOKEN`: browser-owner token.
- `VOICEOVER_STUDIO_AGENT_TOKEN`: separate token for MCP / agent use.
- `VOICEOVER_DOWNLOAD_SECRET`: HMAC signing secret for temporary download links.
- `FISH_CONNECTOR_REF`: the Vercel Connect Fish Audio connector ID configured on the Vercel project.
- `FISH_AUDIO_MODEL`: `s2.1-pro-free` for evaluation. The current server forces this model for preview and generation so browser or agent parameters cannot accidentally select a paid model.
- `VOICEOVER_MAX_UPLOAD_BYTES`: `4194304` (4 MiB; Vercel Function request-size constraint).
- `SUPABASE_URL`: URL of the dedicated `Voiceover Studio` project in the `Loryxi` Supabase organization (`fnnoefcdfkyumbmubfwx`).
- `SUPABASE_SECRET_KEY`: Supabase server secret key (preferred), or `SUPABASE_SERVICE_ROLE_KEY` for legacy service-role keys. Never expose this value to browser code or Claude configuration.
- `SUPABASE_STORAGE_BUCKET`: `voiceover-private` (optional; this is the default).

Do not put a Fish Audio API key in `.env`, source files, browser code, or AI agent configuration. The server obtains the provider token at runtime using `@vercel/connect`.

## Authentication

All `/api/v1` routes except the initial `auth.check` exchange require a Bearer token. Use the admin token for the browser owner session and the agent token for external clients. The MCP endpoint requires a Bearer token and exposes a constrained voiceover tool set. For MCP JSON/base64 uploads, the reference-audio limit is 3 MiB to keep the encoded request under the Vercel Function body limit; the browser multipart uploader allows up to 4 MiB.

### Optional ChatGPT MCP OAuth (WorkOS AuthKit)

The existing Claude connector remains on its dedicated static agent Bearer token. ChatGPT can use OAuth without changing that Claude configuration. OAuth support is opt-in and only becomes active when `WORKOS_AUTHKIT_DOMAIN` is configured.

This service stores voice profiles and generated jobs in one private Voiceover Studio account. For that reason, OAuth access is fail-closed: `VOICEOVER_MCP_ALLOWED_SUBJECTS` must contain the exact WorkOS user ID(s) allowed to operate the MCP tools. Do not leave this variable empty when enabling OAuth.

Optional Vercel environment variables:

- `WORKOS_AUTHKIT_DOMAIN`: the HTTPS AuthKit issuer domain shown in the WorkOS dashboard (for example, `https://your-project.authkit.app`).
- `VOICEOVER_MCP_RESOURCE_URL`: exact registered MCP resource indicator: `https://voiceover-studio-engine-lilac.vercel.app/api/mcp`.
- `VOICEOVER_MCP_ALLOWED_SUBJECTS`: comma-separated WorkOS user IDs (the `sub` claim) authorized to use this single-account service.

After adding those variables and deploying the feature branch:

1. In WorkOS, open Connect → Configuration and enable Client ID Metadata Documents (CIMD). Enable Dynamic Client Registration only as a compatibility fallback if needed.
2. In WorkOS Connect, add the exact `VOICEOVER_MCP_RESOURCE_URL` above as a Resource Indicator.
3. Create or identify the owner user in the WorkOS environment and copy that user's WorkOS ID into `VOICEOVER_MCP_ALLOWED_SUBJECTS`. Keep the allowlist restricted to the owner.
4. Check `https://voiceover-studio-engine-lilac.vercel.app/.well-known/oauth-protected-resource`. It should return the MCP resource URL and the AuthKit issuer. The companion `/.well-known/oauth-authorization-server` endpoint proxies AuthKit discovery metadata.
5. In ChatGPT Plugins → Add custom MCP server, use the existing `/api/mcp` URL and select OAuth authentication. Complete the WorkOS authorization prompt and install the plugin.

The MCP endpoint accepts either the legacy `VOICEOVER_STUDIO_AGENT_TOKEN` (for Claude) or an AuthKit JWT whose signature, issuer, audience, expiry, and allowed subject are verified. Missing/invalid OAuth credentials return the MCP `mcp/www_authenticate` challenge needed to launch ChatGPT's account-linking UI.

If `VOICEOVER_MCP_ALLOWED_ORIGINS` is explicitly set, include `https://chatgpt.com` alongside the existing Claude origins. The default origin list includes ChatGPT and Claude. Never add the WorkOS API key, AuthKit client secret, admin token, or agent token to source control or the ChatGPT description field.

## REST API

Send JSON requests to `POST /api/v1` with an `action` field. Supported actions include:

- `auth.check` — validate a supplied token (token is in the JSON body only for this exchange).
- `system.health`, `system.test` — service and Fish Audio connection checks.
- `voices.list`, `voices.create`, `voices.delete` — private voice profile management. `voices.create` uses multipart form data with `audio`, `title`, `description`, and `consentConfirmed=true`.
- `jobs.create`, `jobs.process`, `jobs.get`, `jobs.list`, `jobs.retry`, `jobs.delete` — create, resume, inspect, list, retry, and owner-delete voiceover jobs. Deletion removes stored audio chunks and job metadata.

The job API deliberately returns a job ID and processes one section per `jobs.process` call. Keep calling until `status` is `completed`, then use `downloadUrl` from the returned job. This avoids relying on a single long-running HTTP function for a complete long-form script. The MCP `get_download_url` tool returns both the signed URL and a `resource_link` with MIME type `audio/mpeg`, filename, and file size so compatible agents can retrieve the MP3 directly.

## Claude remote MCP setup

Endpoint: `https://voiceover-studio-engine-lilac.vercel.app/api/mcp` (Streamable HTTP / JSON-RPC over HTTPS).

In Claude, open **Customize → Connectors → Add → Add custom connector**, choose **Web**, set the URL above, then add a fixed request header:

`Authorization: Bearer YOUR_VOICEOVER_STUDIO_AGENT_TOKEN`

Use the dedicated `VOICEOVER_STUDIO_AGENT_TOKEN` from Vercel. Do not use the admin token in external agents. After adding the connector, connect it and enable it in the conversation. The server is reachable on public HTTPS port 443 and accepts MCP Streamable HTTP POST requests.

## MCP

Endpoint: `/api/mcp` (Streamable HTTP / JSON-RPC).

Tools: `list_voices`, `create_voice_profile`, `generate_voiceover`, `process_generation`, `get_generation_status`, `get_download_url`, `download_video_from_url`, `get_video_download_url`, `test_fish_connection`, and `test_storage_connection`. The storage check performs a private upload/readback/delete round trip and verifies SHA-256 integrity.

### Importing a video for Claude

Call `download_video_from_url` with a direct public HTTPS URL whose response is an MP4, WebM, MOV, or Matroska video file. The server validates the source host, follows only a small number of safe HTTPS redirects, blocks private/reserved network addresses, limits files to 45 MiB, downloads the file server-side, validates its video signature, and stores it in the existing private `voiceover-private` Supabase bucket. The MCP result includes a `resource_link` and a signed download URL that expires after 15 minutes. Call `get_video_download_url` with the returned `video_id` to refresh the URL.

This is a direct-file importer, not a YouTube/social-platform extractor. HTML watch pages, login-only URLs, cookies, DRM-protected streams, and paywalled content are not supported. The source must be directly downloadable without authentication. Files larger than 45 MiB are rejected in this V1 implementation.

For long scripts, an agent should call `generate_voiceover`, repeatedly call `process_generation`, inspect status, then call `get_download_url` when finished.

## Supabase Storage setup

1. Use the dedicated **Voiceover Studio** Supabase project in the Mumbai (`ap-south-1`) region.
2. Run [`supabase/voiceover-storage.sql`](supabase/voiceover-storage.sql) in that project's SQL Editor. It creates/updates a private bucket and intentionally creates no public Storage policies.
3. Add `SUPABASE_URL`, `SUPABASE_SECRET_KEY` (or `SUPABASE_SERVICE_ROLE_KEY`), and `SUPABASE_STORAGE_BUCKET=voiceover-private` to Vercel Production, Preview, and Development environments. Keep the secret key server-side only.
4. Redeploy, then call the MCP tool `test_storage_connection` or REST action `system.storage`. A successful result reports private upload/read/delete, size/SHA-256 verification, and the Postgres generation-lock round trip. The SQL script also installs atomic lease-lock RPCs so concurrent Claude/UI requests cannot synthesize the same chunk simultaneously; expired invocations can resume and reuse an already saved chunk.

New data uses the versioned `voiceover/v2/` namespace in Supabase for voice indexes, reference audio, jobs, and generated chunks. The previous `voiceover/` paths remain read-through migration sources only; a failed legacy Blob read is never treated as an empty index, and old metadata is not overwritten when the legacy store is unavailable.

JSON/text and WAV objects are gzip-compressed only when compression saves at least 5%; MP3 and other already-compressed audio formats are not recompressed. Every Supabase object has a sidecar manifest recording original MIME type, encoding, original/stored byte counts, and SHA-256. Reads automatically decompress and verify size/checksum before returning bytes. Existing Vercel Blob objects are copied on first read when the legacy store is still readable. New writes go to Supabase once its server credentials are configured. Completed MP3s are streamed from their ordered, checksum-verified chunks at download time instead of writing a second large concatenated object.

## Local checks

```bash
node --check api/v1.mjs
node --check api/mcp.mjs
node --check api/download.mjs
node --check lib/core.mjs
node --check app.js
```

## V1 limitations

- The voiceover V1 export format is MP3 only. The separate video importer accepts MP4, WebM, MOV, and Matroska direct files up to 45 MiB. Audio chunks are assembled without transcoding; WAV/Opus concatenation is rejected rather than generating an invalid file.
- Each reference upload is limited to 4 MiB to stay below the Vercel Function request body limit.
- The browser keeps an active tab open while processing the job. An MCP client can process the same job in separate tool calls and resume later.
- Authentication tokens are single-account credentials for this first release; multi-user accounts, per-user storage isolation, quotas, and billing are future work.
- Long-running audio generation is resumable but not yet driven by a scheduled background queue. It advances when the browser or agent calls the processing endpoint.

## Voice rights

Only create profiles from your own voice or recordings for which the speaker has given permission. Keep voice profiles private and delete them when no longer needed.
