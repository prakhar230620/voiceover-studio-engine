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
- Owner-only generated-storage cleanup removes generated MP3 chunks, generation job records, the jobs index and Pixabay/Freesound search cache through the Supabase Storage API. Saved voice profiles, reference recordings, OAuth credentials and imported Stock Library assets are preserved.
- Import directly downloadable public HTTPS video files into private Supabase Storage through the MCP agent, then return a short-lived signed media link/resource so an agent does not need the user to download and re-upload the file.
- Search Pixabay images/videos and Freesound sound effects from the authenticated dashboard, REST API and MCP tools; import selected media into private Supabase Storage with SHA-256 integrity metadata, license and creator attribution.
- Cache Pixabay and Freesound search responses for 24 hours, and issue signed 15-minute binary download links for imported assets so ChatGPT can retrieve the actual file rather than only a preview URL.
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
- `PIXABAY_API_KEY`: Pixabay API key for image and video search (server-only).
- `FREESOUND_API_KEY`: Freesound API key for sound search and HQ MP3/OGG previews (server-only).
- `VOICEOVER_PUBLIC_BASE_URL`: optional public Voiceover Studio origin used when generating signed stock-media download links.

Do not put a Fish Audio API key in `.env`, source files, browser code, or AI agent configuration. The server obtains the provider token at runtime using `@vercel/connect`.

## Stock media providers

The dashboard adds a Stock Library for Pixabay images/videos and Freesound audio. API keys are read only by server-side Vercel Functions and are never sent to browser JavaScript. Search results are cached in private Supabase Storage for 24 hours. Imported files are stored under the private `voiceover/v2/stock/assets/` namespace with a manifest containing source URL, creator, license, attribution, MIME type, byte size and SHA-256 checksum. Signed binary download links expire after 15 minutes.

Pixabay API search is available for images and videos. Image imports use the best returned rendition available to the account (full-HD only if returned by Pixabay; otherwise large/web format). Video imports use the 1080p medium rendition when available. Each imported file is capped at 45 MiB. Pixabay asks API users to show the source and cache search requests for 24 hours.

Freesound API access is free for non-commercial use only. This integration uses the API key for search and HQ previews; downloading an original uploaded sound requires Freesound OAuth2, so the current import stores the available preview rather than claiming it is the original file. Keep attribution and follow the individual sound license (for example CC0, CC BY or CC BY-NC). Stop using the Freesound API in a commercial/monetized workflow until Freesound/UPF has granted the relevant commercial API permission.

## Authentication

All `/api/v1` routes except the initial `auth.check` exchange require a Bearer token. Use the admin token for the browser owner session and the agent token for external clients. The MCP endpoint requires a Bearer token and exposes a constrained voiceover tool set. For MCP JSON/base64 uploads, the reference-audio limit is 3 MiB to keep the encoded request under the Vercel Function body limit; the browser multipart uploader allows up to 4 MiB.

### ChatGPT MCP OAuth (Supabase Auth)

The existing Claude connector continues to use its dedicated `VOICEOVER_STUDIO_AGENT_TOKEN`. ChatGPT uses Supabase Auth OAuth 2.1; no WorkOS account or WorkOS API key is required. Supabase documents OAuth 2.1 as having no separate charge (OAuth sign-ins count toward the project's MAU quota).

Required Vercel environment variables:

- `SUPABASE_URL`: existing Voiceover Studio Supabase project URL.
- `SUPABASE_PUBLISHABLE_KEY`: public/publishable key for the same project (or `SUPABASE_ANON_KEY` for the legacy anon key).
- `VOICEOVER_MCP_ALLOWED_EMAILS`: comma-separated owner email allowlist. Keep this restricted to the owner because this V1 backend uses one shared Voiceover Studio data store.
- `VOICEOVER_MCP_RESOURCE_URL`: optional exact public MCP URL. If omitted, the server derives it from the request URL.

No Supabase secret/service-role key is returned to the browser. The consent page only receives the public publishable key and the owner email allowlist. MCP access is denied unless the JWT email or subject matches the server-side owner allowlist. The existing Claude static Bearer token remains accepted.

Supabase Dashboard setup:

1. Open Authentication → OAuth Server and enable the OAuth 2.1 server.
2. Enable Dynamic Client Registration so ChatGPT can register its OAuth client.
3. Set the Authorization Path to `/oauth/consent`.
4. Under Authentication → URL Configuration, set the Site URL to the deployed Voiceover Studio origin and include `https://YOUR-VOICEOVER-STUDIO-DOMAIN/**` in allowed redirect URLs so the email magic link can return to `/oauth/consent?authorization_id=...`.
5. In Vercel Preview for branch `feat/chatgpt-mcp-oauth`, set `VOICEOVER_MCP_ALLOWED_EMAILS` to the owner's email address. The consent page can create the first Supabase Auth user and sends that address a magic sign-in link; enable Email sign-in in Supabase Auth.
6. In Authentication → JWT Signing Keys, use an asymmetric ES256 or RS256 signing key for user access tokens.
7. Check `https://YOUR-VOICEOVER-STUDIO-DOMAIN/.well-known/oauth-protected-resource`. Its `authorization_servers` value should be the project's `https://<project-ref>.supabase.co/auth/v1` issuer.
8. Add the MCP URL `https://YOUR-VOICEOVER-STUDIO-DOMAIN/api/mcp` in ChatGPT and choose OAuth. ChatGPT discovers the Supabase authorization server and opens `/oauth/consent` for owner sign-in and approval.

Supabase OAuth discovery is served by Supabase itself at `https://<project-ref>.supabase.co/.well-known/oauth-authorization-server/auth/v1`; this app only serves the protected-resource metadata. Dynamic registration and the OAuth server must be enabled in the Supabase dashboard before connecting ChatGPT. Do not add any Supabase secret key, admin token, agent token, or provider API key to browser configuration or the ChatGPT connector.

## REST API

Send JSON requests to `POST /api/v1` with an `action` field. Supported actions include:

- `auth.check` — validate a supplied token (token is in the JSON body only for this exchange).
- `system.health`, `system.test` — service and Fish Audio connection checks.
- `voices.list`, `voices.create`, `voices.delete` — private voice profile management. `voices.create` uses multipart form data with `audio`, `title`, `description`, and `consentConfirmed=true`.
- `jobs.create`, `jobs.process`, `jobs.get`, `jobs.list`, `jobs.retry`, `jobs.delete` — create, resume, inspect, list, retry, and owner-delete voiceover jobs. Deletion removes stored audio chunks and job metadata.
- `storage.generated.clear` — owner-only deletion of generated MP3 chunks, job records/index and stock search cache. Requires `confirmation: "DELETE_GENERATED_STORAGE"`; keeps voice profiles and reference recordings.

The job API deliberately returns a job ID and processes one section per `jobs.process` call. Keep calling until `status` is `completed`, then use `downloadUrl` from the returned job. This avoids relying on a single long-running HTTP function for a complete long-form script. The MCP `get_download_url` tool returns both the signed URL and a `resource_link` with MIME type `audio/mpeg`, filename, and file size so compatible agents can retrieve the MP3 directly.

## Claude remote MCP setup

Endpoint: `https://voiceover-studio-engine-lilac.vercel.app/api/mcp` (Streamable HTTP / JSON-RPC over HTTPS).

In Claude, open **Customize → Connectors → Add → Add custom connector**, choose **Web**, set the URL above, then add a fixed request header:

`Authorization: Bearer YOUR_VOICEOVER_STUDIO_AGENT_TOKEN`

Use the dedicated `VOICEOVER_STUDIO_AGENT_TOKEN` from Vercel. Do not use the admin token in external agents. After adding the connector, connect it and enable it in the conversation. The server is reachable on public HTTPS port 443 and accepts MCP Streamable HTTP POST requests.

## MCP

Endpoint: `/api/mcp` (Streamable HTTP / JSON-RPC).

Tools: `list_voices`, `create_voice_profile`, `generate_voiceover`, `process_generation`, `get_generation_status`, `get_download_url`, `download_video_from_url`, `get_video_download_url`, `test_fish_connection`, `test_storage_connection`, and the owner-OAuth-only `clear_generated_storage` tool. The storage check performs a private upload/readback/delete round trip and verifies SHA-256 integrity.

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


### Freesound OAuth2 connection

If Freesound rejects the API key with HTTP 401, the Stock Library can connect the user with Freesound OAuth2 instead. Set \`FREESOUND_CLIENT_ID\` and \`FREESOUND_REDIRECT_URI\` in server-only Preview environment variables. The user starts authorization from the dashboard, approves the app at Freesound, copies the one-time authorization code from the registered permission-granted page, and exchanges it through the authenticated dashboard. PKCE (S256) is used. Access and refresh tokens are encrypted with AES-256-GCM using a key derived from \`VOICEOVER_DOWNLOAD_SECRET\`, stored in the private Supabase bucket, and refreshed automatically before expiry. The raw tokens are never returned to the browser. Freesound access tokens expire after 24 hours; a refresh token is used to renew them.


## AI video-editing workflow (ChatGPT / Claude MCP)

Voiceover Studio exposes the same authenticated MCP server to compatible clients. The tool flow is:

1. \`search_stock_media\`: search Pixabay images/videos or Freesound audio. Use multiple focused queries (for example, an establishing shot, close-up, transition, ambience and impact sound).
2. Select the actual result IDs by inspecting title, creator, duration/resolution and license.
3. \`prepare_video_media_pack\`: pass 1–12 selected \`{provider, media_type, asset_id}\` items. The server imports each selected binary to private Supabase Storage, verifies SHA-256, and writes one ZIP containing \`media/\`, \`manifest.json\`, and \`ATTRIBUTION.txt\`.
4. The MCP result contains an \`application/zip\` \`resource_link\` with a short-lived signed URL. The MCP client/agent should retrieve that resource into its available execution or editing workspace and extract it. The returned manifest records source IDs, creators, licenses, dimensions/duration, MIME types, byte sizes and SHA-256 checksums.
5. Use the extracted files as local inputs to the connected video editor/rendering workflow. Do not pass only the remote preview URL to the editor. Keep \`ATTRIBUTION.txt\` with the project.

For individual files, \`import_stock_media_batch\` returns one downloadable resource link per selected file. \`get_stock_asset_download_url\` refreshes an expired link. \`list_stock_assets\` enumerates private files, and \`delete_stock_asset\` removes a saved asset or generated ZIP bundle.

Limits: at most 12 selected assets per batch/pack, 45 MiB per imported item, and 48 MiB per ZIP pack to stay within the configured private bucket limit. Split larger projects into multiple packs. Freesound API imports are currently preview-quality files; original sound uploads are not silently substituted. Freesound API usage and each individual sound license must be respected. Pixabay and Freesound API keys remain server-side only.

**Client workspace integration:** Voiceover Studio does not attempt to write to an AI's local filesystem. Instead, it returns direct signed file URLs. An editor connector such as InVideo can fetch those URLs into the project itself through its `add_media` action. For editors without URL-import support, the AI client must retrieve the returned resource link into its own execution environment and upload it using that editor's file-import action.


## Canva-first editing workflow (ChatGPT and Claude)

Voiceover Studio can transfer selected stock media directly into the connected user's Canva Uploads library. The AI does not need to download files to a laptop, phone, or local agent workspace.

1. Connect the official Canva AI Connector in ChatGPT or Claude, and connect the Voiceover Studio MCP server. Canva's connector is user-authorized; Voiceover Studio does not store Canva account credentials.
2. Search Pixabay/Freesound with \`search_stock_media\`, then import selected binaries with \`import_stock_media_batch\` (or \`prepare_video_media_pack\`). Every saved item gets an asset ID and SHA-256 manifest.
3. For each selected item, call the connected Canva MCP \`create_upload_url\` tool to get a fresh one-time \`uploadUrl\`.
4. Call Voiceover Studio MCP \`transfer_stock_assets_to_canva\` with matching \`{asset_id, upload_url}\` pairs. The server reads each verified file from private Supabase Storage and POSTs the raw bytes to Canva's one-time upload URL with \`Content-Type: application/octet-stream\`. The upload URL is accepted only over HTTPS from \`www.canva.com\`, DNS-checked, never logged, and never returned.
5. The response contains Canva's media/resource IDs, filename, MIME type, checksum and attribution. Images and videos can then be placed into a Canva design with the Canva connector's \`read_design\` / \`edit_design\` transaction and \`insert_fill\` operation. Review the draft thumbnail and obtain user approval before committing the design. Audio is uploaded into Canva Uploads; the current Canva connector's design-edit operations do not expose a direct audio-track insertion operation, so add the selected audio from Uploads in Canva's video timeline.
6. Keep source, creator, license and attribution metadata with the project. Freesound preview files are imported (not original uploads); Freesound API-use restrictions and each asset's own license remain applicable.

Canva's connector is available for ChatGPT and Claude. The connector must be connected separately in each assistant. The transfer tool uses Canva's one-time upload URL, so no Canva API key or OAuth secret is added to Voiceover Studio's Vercel environment.

Security/limits: transfer accepts 1–12 items per call; each Voiceover Studio stock item is capped at 45 MiB and SHA-256 is verified before transfer. The upload URL host must be exactly \`www.canva.com\`, HTTPS, and publicly resolved. Canva upload URLs are single-use and short-lived; request a fresh URL after any failed/expired attempt.


## Cuttingfloor bridge in the existing MCP connector

The existing `/api/mcp` endpoint can expose the complete current Cuttingfloor hosted tool catalog alongside Voiceover Studio's voiceover, stock-media and storage tools. Claude keeps using the same Voiceover Studio connector; no second Claude connector or extra server is required.

The bridge reads Cuttingfloor's public `/v1/tools` catalog and `/openapi.json` schemas, then proxies selected tool calls from the Vercel server to `https://api.cuttingfloor.ai/v1/<tool>`. Cuttingfloor tool names are prefixed with `cuttingfloor__` inside this MCP server to avoid collisions. Long-running operations return their normal Cuttingfloor job IDs; the agent should poll the exposed `job.get` tool until the operation finishes.

### Server-only configuration

- `CUTTINGFLOOR_API_KEY`: required for the bridge. Create a personal `cf_…` key in [Cuttingfloor account settings](https://cuttingfloor.ai/account), then add it as a server-only Vercel environment variable. Never put it in Claude's connector header, prompts, browser code or GitHub.
- `CUTTINGFLOOR_SYNC_API_KEY`: optional. Used only for Cuttingfloor tools that request the Sync provider key (for example, lip-sync). It is forwarded as `X-Cuttingfloor-Key-Sync` and remains server-side.

After configuring the Preview environment and deploying, Claude continues to authenticate to Voiceover Studio with the existing `VOICEOVER_STUDIO_AGENT_TOKEN`. Use the existing Voiceover Studio MCP URL and refresh/reconnect its tools; do not add the Cuttingfloor URL as a second Claude connector.

The `cuttingfloor_status` tool reports whether the bridge is configured and verifies account access via the read-only credits endpoint. It does not spend credits. Cuttingfloor's export watermark/credit rules remain in effect; the bridge does not remove or bypass them.
