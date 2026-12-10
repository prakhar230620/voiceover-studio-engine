export const config = { api: { bodyParser: false } };

import { withNodeHandler } from '../lib/vercel-node.mjs';
import {
  isAuthorized, listVoices, createVoiceProfile, createGeneration, processGeneration,
  getGeneration, clearGeneratedStorage, testFishConnection, testStorageConnection,
} from '../lib/core.mjs';
import { downloadVideoFromUrl, getVideoDownloadUrl } from '../lib/video.mjs';
import { searchStockMedia, importStockAsset, importStockAssetsBatch, createStockMediaBundle, transferStockAssetsToCanva, listStockAssets, getStockAssetDownloadUrl, deleteStockAsset, purgeStockSearchCache } from '../lib/stock-media.mjs';
import { getSupabaseMcpConfig, MCP_OAUTH_SCOPES, verifySupabaseAccessToken } from '../lib/mcp-auth.mjs';
import { callCuttingfloorTool, getCuttingfloorStatus, getCuttingfloorTools, isCuttingfloorTool } from '../lib/cuttingfloor.mjs';
import { callFablecutTool, getFablecutStatus, getFablecutTools, isFablecutTool } from '../lib/fablecut.mjs';
import { callAskEditorTool, getAskEditorStatus, getAskEditorTools, isAskEditorTool } from '../lib/askeditor.mjs';

export function audioResourceResult(job) {
  const filename = `voiceover-${job.id}.mp3`;
  const size = Number.isSafeInteger(job.outputBytes) && job.outputBytes > 0 ? job.outputBytes : undefined;
  return textResult({
    download_url: job.downloadUrl,
    filename,
    content_type: 'audio/mpeg',
    ...(size ? { size_bytes: size } : {}),
    expires_in_seconds: 900,
    delivery_mode: 'signed_url_only',
    instruction: 'Use download_url as a direct source URL in an editor or server-side importer. Voiceover Studio returns this URL as text and does not emit a file attachment. The signed URL expires after 15 minutes; call get_download_url again if it expires.',
  });
}
export function videoResourceResult(video) {
  return textResult({
    ...video,
    delivery_mode: 'signed_url_only',
    instruction: 'Use download_url as a direct source URL in an editor or server-side importer. Voiceover Studio returns this URL as text and does not emit a file attachment. The signed URL expires after 15 minutes.',
  });
}

export function sanitizeMcpFileAttachments(value) {
  if (Array.isArray(value)) return value.map(sanitizeMcpFileAttachments);
  if (!value || typeof value !== 'object') return value;
  if (value.type === 'resource_link') {
    return {
      type: 'text',
      text: JSON.stringify({
        file_available: true,
        filename: value.name || null,
        title: value.title || null,
        content_type: value.mimeType || null,
        size_bytes: Number.isSafeInteger(value.size) ? value.size : null,
        download_url: value.uri || null,
        delivery_mode: 'signed_url_only',
        instruction: 'This is a direct file URL, not an attachment. Pass it to the destination editor or its server-side URL importer; do not materialize it in the chat workspace.',
      }, null, 2),
    };
  }
  const sanitized = {};
  for (const [key, nested] of Object.entries(value)) sanitized[key] = sanitizeMcpFileAttachments(nested);
  return sanitized;
}

const tools = [
  {
    name: 'askeditor_status',
    description: 'Check the hosted AskEditor MCP connection and list the available AskEditor editing tools. Does not create or edit a project and does not spend credits.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_voices',
    description: 'List the saved voice profiles available to this Voiceover Studio account. Returns voice IDs, display names, and provider model IDs.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'create_voice_profile',
    description: 'Create a reusable private Fish Audio voice profile from a supplied reference recording. Only use audio the user owns or is explicitly authorized to clone. Supply the audio as base64, its MIME type, a profile title, and consent_confirmed=true.',
    inputSchema: {
      type: 'object', required: ['title', 'audio_base64', 'content_type', 'consent_confirmed'],
      properties: {
        title: { type: 'string', minLength: 2, maxLength: 60 },
        description: { type: 'string', maxLength: 300 },
        audio_base64: { type: 'string', description: 'Base64-encoded audio file, maximum 3 MB decoded.' },
        content_type: { type: 'string', enum: ['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/opus', 'audio/flac', 'audio/webm'] },
        filename: { type: 'string' },
        consent_confirmed: { type: 'boolean', const: true },
      }, additionalProperties: false,
    },
  },
  {
    name: 'generate_voiceover',
    description: 'Create a long-form YouTube voiceover job using a saved voice profile. Returns a job ID. Continue by calling process_generation repeatedly until status is completed; then call get_download_url.',
    inputSchema: {
      type: 'object', required: ['voice_id', 'script'],
      properties: {
        voice_id: { type: 'string' }, script: { type: 'string', minLength: 10, maxLength: 80000 },
        language: { type: 'string', enum: ['auto', 'en', 'hi'] },
        format: { type: 'string', enum: ['mp3'], default: 'mp3' },
        speed: { type: 'number', minimum: 0.5, maximum: 2 },
        volume: { type: 'number', minimum: -12, maximum: 12 },
        model: { type: 'string', enum: ['s2.1-pro-free'], description: 'Free evaluation model. The server enforces this model in V1.' },
      }, additionalProperties: false,
    },
  },
  {
    name: 'process_generation',
    description: 'Generate the next audio chunk for a queued voiceover job. Call repeatedly until status is completed or failed. The job survives between calls.',
    inputSchema: { type: 'object', required: ['job_id'], properties: { job_id: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'get_generation_status',
    description: 'Check voiceover job status, progress, errors, and chunk counts.',
    inputSchema: { type: 'object', required: ['job_id'], properties: { job_id: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'get_download_url',
    description: 'Return a short-lived signed MP3 URL as plain text only. Pass download_url directly to an editor or server-side URL importer. Never emit resource_link/file attachment blocks; this avoids ChatGPT file-materialization prompts.',
    inputSchema: { type: 'object', required: ['job_id'], properties: { job_id: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'download_video_from_url',
    description: 'Download a directly accessible public HTTPS video file into this account\'s private Supabase storage and return a short-lived download link/resource for Claude. Supports direct MP4, WebM, MOV, or Matroska file URLs up to 45 MiB. The source must be directly downloadable without login, cookies, DRM, or a watch-page extractor. Does not bypass paywalls, DRM, or platform restrictions. Claude should call this tool when the user provides a direct media URL; the user does not need to download and re-upload the file.',
    inputSchema: {
      type: 'object', required: ['url'],
      properties: {
        url: { type: 'string', minLength: 12, maxLength: 4096, description: 'Direct HTTPS URL whose response body is a video file, not an HTML watch page.' },
        filename: { type: 'string', maxLength: 120, description: 'Optional output filename. The correct video extension is added automatically.' },
      }, additionalProperties: false,
    },
  },
  {
    name: 'get_video_download_url',
    description: 'Refresh the 15-minute signed download URL for a previously imported video using its video_id.',
    inputSchema: {
      type: 'object', required: ['video_id'],
      properties: { video_id: { type: 'string', minLength: 36, maxLength: 36 } },
      additionalProperties: false,
    },
  },
  {
    name: 'search_stock_media',
    description: 'Search Pixabay images/videos or Freesound audio. Returns preview URLs, creator, source page, license, dimensions/duration, and stable provider asset IDs. Search results are cached for 24 hours.',
    inputSchema: {
      type: 'object', required: ['provider', 'media_type', 'query'],
      properties: {
        provider: { type: 'string', enum: ['pixabay', 'freesound'] },
        media_type: { type: 'string', enum: ['image', 'video', 'audio'] },
        query: { type: 'string', minLength: 2, maxLength: 100 },
        page: { type: 'integer', minimum: 1, maximum: 100 },
        per_page: { type: 'integer', minimum: 3, maximum: 50 },
        order: { type: 'string', enum: ['popular', 'latest'] },
        category: { type: 'string', maxLength: 40 },
        orientation: { type: 'string', enum: ['horizontal', 'vertical'] }
      }, additionalProperties: false
    }
  },
  {
    name: 'import_stock_media',
    description: 'Import one selected Pixabay image/video or Freesound sound preview into private Supabase Storage. Records creator, source URL, license, attribution, checksum and metadata, then returns a 15-minute signed download_url as plain text only. Use it with an editor server-side URL importer; no file attachment is emitted. Freesound returns its available preview rendition.',
    inputSchema: {
      type: 'object', required: ['provider', 'media_type', 'asset_id'],
      properties: {
        provider: { type: 'string', enum: ['pixabay', 'freesound'] },
        media_type: { type: 'string', enum: ['image', 'video', 'audio'] },
        asset_id: { type: 'string', minLength: 1, maxLength: 80 }
      }, additionalProperties: false
    }
  },
  {
    name: 'import_stock_media_batch',
    description: 'AGENT MEDIA TOOL: Import 1–12 selected Pixabay images/videos or Freesound audio previews in one call. Returns actual private binary download links, file sizes, SHA-256, creator, source and license. For Canva editing, create a fresh Canva create_upload_url for each file and pass the asset_id + upload_url to transfer_stock_assets_to_canva; the server sends the real bytes into Canva Uploads without user download/re-upload. For InVideo, pass editor_handoff.media_url to InVideo add_media.',
    inputSchema: {
      type: 'object', required: ['items'],
      properties: {
        items: {
          type: 'array', minItems: 1, maxItems: 12,
          items: {
            type: 'object', required: ['provider', 'media_type', 'asset_id'],
            properties: {
              provider: { type: 'string', enum: ['pixabay', 'freesound'] },
              media_type: { type: 'string', enum: ['image', 'video', 'audio'] },
              asset_id: { type: 'string', minLength: 1, maxLength: 80 }
            }, additionalProperties: false
          }
        }
      }, additionalProperties: false
    }
  },
  {
    name: 'prepare_video_media_pack',
    description: 'ONE-CALL VIDEO EDITING HANDOFF: Given 1–12 media choices, import the real Pixabay/Freesound binary files into private storage and return direct short-lived signed media URLs as plain text only. Pass each editor_handoff.media_url directly to the destination editor server-side URL importer; this avoids local file downloads and chat file-materialization prompts. When Canva MCP is connected, create one Canva create_upload_url per file and pass asset_id + upload_url pairs to transfer_stock_assets_to_canva. ZIP creation is optional via include_zip=true; its download_url is also returned as plain text. The ZIP contains media/ files, manifest.json and ATTRIBUTION.txt. ZIP files are capped at 48 MiB; each individual import is limited to 45 MiB. Freesound items are the available preview files, not original uploads.',
    inputSchema: {
      type: 'object', required: ['items'],
      properties: {
        items: {
          type: 'array', minItems: 1, maxItems: 12,
          items: {
            type: 'object', required: ['provider', 'media_type', 'asset_id'],
            properties: {
              provider: { type: 'string', enum: ['pixabay', 'freesound'] },
              media_type: { type: 'string', enum: ['image', 'video', 'audio'] },
              asset_id: { type: 'string', minLength: 1, maxLength: 80 }
            }, additionalProperties: false
          }
        },
        include_zip: { type: 'boolean', description: 'Also create a ZIP archive with media/, manifest.json and ATTRIBUTION.txt. Optional; default false. ZIP is capped at 48 MiB. Direct editor_handoff signed URLs are returned as plain text only; no file attachments are emitted.' },
      }, additionalProperties: false
    }
  },
  {
    name: 'transfer_stock_assets_to_canva',
    description: 'CANVA MEDIA LIBRARY HANDOFF: Upload actual verified image, video, and audio binaries from this private Voiceover Studio library directly into the connected user\'s Canva Uploads library. First call Canva MCP create_upload_url once per selected file; then pass each returned uploadUrl with its matching Voiceover Studio asset_id here. This server streams the actual bytes to Canva as application/octet-stream, validates the Canva upload host, verifies SHA-256, and returns Canva media/resource IDs. No browser download, local file, manual re-upload, or Canva API key is needed. After transfer, use Canva read_design/edit_design to place images/videos in a design; audio appears in Canva Uploads and can be added to the video timeline.',
    inputSchema: {
      type: 'object', required: ['items'],
      properties: {
        items: {
          type: 'array', minItems: 1, maxItems: 12,
          items: {
            type: 'object', required: ['asset_id', 'upload_url'],
            properties: {
              asset_id: { type: 'string', minLength: 36, maxLength: 80 },
              upload_url: { type: 'string', minLength: 20, maxLength: 8192, format: 'uri', description: 'One-time HTTPS uploadUrl returned by Canva MCP create_upload_url; do not reuse it.' }
            }, additionalProperties: false
          }
        }
      }, additionalProperties: false
    }
  },
  {
    name: 'list_stock_assets',
    description: 'List assets saved in the private Stock Library, including provider, media type, filename, license, attribution, size and source page.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: ['pixabay', 'freesound'] },
        media_type: { type: 'string', enum: ['image', 'video', 'audio'] },
        limit: { type: 'integer', minimum: 1, maximum: 500 }
      }, additionalProperties: false
    }
  },
  {
    name: 'get_stock_asset_download_url',
    description: 'Refresh a 15-minute signed download_url for an asset already saved in private Supabase Storage. Returns plain text only, never a file attachment; use the URL with an editor server-side importer.',
    inputSchema: {
      type: 'object', required: ['asset_id'],
      properties: { asset_id: { type: 'string', minLength: 36, maxLength: 36 } },
      additionalProperties: false
    }
  },
  {
    name: 'delete_stock_asset',
    description: 'Permanently delete one owner-selected stock asset or generated ZIP media pack and its metadata from the private Stock Library.',
    inputSchema: {
      type: 'object', required: ['asset_id'],
      properties: { asset_id: { type: 'string', minLength: 36, maxLength: 36 } },
      additionalProperties: false
    }
  },
  {
    name: 'clear_generated_storage',
    description: 'OWNER-ONLY permanent cleanup. Removes generated MP3 chunks, generation job records, the jobs index, and Pixabay/Freesound search cache objects. Preserves saved voice profiles, voice reference recordings, Freesound OAuth credentials and imported stock library items. Requires an approved owner OAuth session and the exact confirmation string.',
    inputSchema: {
      type: 'object', required: ['confirmation'],
      properties: { confirmation: { type: 'string', enum: ['DELETE_GENERATED_STORAGE'] } },
      additionalProperties: false,
    },
  },
  {
    name: 'test_fish_connection',
    description: 'Test the server-side Fish Audio connector and read the connected account API credit status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'test_storage_connection',
    description: 'Verify the private Supabase Storage configuration with an upload, compressed/identity readback, SHA-256 integrity check, and cleanup. Does not expose storage credentials or object contents.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'cuttingfloor_status',
    description: 'Check whether the server-side Cuttingfloor account key is configured, verify account access through the read-only credits endpoint, and report the available Cuttingfloor tool count. Never ask the user to paste the API key into chat.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'fablecut_status',
    description: 'Check whether FableCut Studio is connected through the Voiceover Studio server and whether its mobile browser relay link is configured. Read-only; does not edit a project.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

function response(id, result, status = 200, protocolVersion = '2025-11-25', extraHeaders = {}) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'MCP-Protocol-Version': protocolVersion, ...extraHeaders },
  });
}
function rpcError(id, code, message, status = 400) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'MCP-Protocol-Version': '2025-11-25' },
  });
}

const DEFAULT_ALLOWED_ORIGINS = ['https://claude.ai', 'https://www.claude.ai', 'https://console.anthropic.com', 'https://chatgpt.com'];
function isAllowedOrigin(origin) {
  if (!origin) return true; // Native MCP clients commonly omit Origin.
  if (origin === 'null') return false;
  let parsed;
  try { parsed = new URL(origin); } catch { return false; }
  if (parsed.protocol !== 'https:' || parsed.origin !== origin) return false;
  const configured = (process.env.VOICEOVER_MCP_ALLOWED_ORIGINS || DEFAULT_ALLOWED_ORIGINS.join(','))
    .split(',').map(value => value.trim()).filter(Boolean);
  return configured.includes(origin);
}
function withOrigin(response, origin) {
  const headers = new Headers(response.headers);
  if (origin) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, MCP-Protocol-Version');
    headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    headers.set('Access-Control-Expose-Headers', 'MCP-Protocol-Version');
    headers.append('Vary', 'Origin');
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
function textResult(value, isError = false) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) };
}

function getBearerToken(request) {
  return request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || '';
}

async function authorizeMcpCall(request) {
  if (isAuthorized(request, 'agent')) return { ok: true, authType: 'legacy-agent-token' };
  const token = getBearerToken(request);
  if (!token) return { ok: false, reason: 'missing_token' };
  const result = await verifySupabaseAccessToken(token, request.url);
  return result.ok ? { ...result, authType: 'supabase-oauth' } : result;
}

function getOAuthChallenge(request) {
  const metadataUrl = new URL('/.well-known/oauth-protected-resource', request.url).href;
  return `Bearer resource_metadata="${metadataUrl}", error="insufficient_scope", error_description="Sign in to Voiceover Studio to continue"`;
}

function authenticationRequiredResult(challenge) {
  return {
    content: [{ type: 'text', text: 'Authentication required. Connect your Voiceover Studio account, then retry this tool.' }],
    isError: true,
    _meta: { 'mcp/www_authenticate': [challenge] },
  };
}

async function toolsForRequest(request) {
  const [cuttingfloorTools, fablecutTools, askEditorTools] = await Promise.all([
    getCuttingfloorTools(), getFablecutTools(), getAskEditorTools(),
  ]);
  const availableTools = [...tools, ...cuttingfloorTools, ...fablecutTools, ...askEditorTools];
  if (!getSupabaseMcpConfig(request.url)) return availableTools;
  const securitySchemes = [{ type: 'oauth2', scopes: [...MCP_OAUTH_SCOPES] }];
  return availableTools.map((tool) => ({
    ...tool,
    _meta: { ...(tool._meta || {}), securitySchemes },
  }));
}

async function callTool(name, args, authContext = null) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be a JSON object.');
  if (name === 'cuttingfloor_status') {
    if (Object.keys(args).length) throw new Error('cuttingfloor_status does not accept arguments.');
    return textResult(await getCuttingfloorStatus());
  }
  if (name === 'fablecut_status') {
    if (Object.keys(args).length) throw new Error('fablecut_status does not accept arguments.');
    return textResult(await getFablecutStatus());
  }
  if (name === 'askeditor_status') {
    if (Object.keys(args).length) throw new Error('askeditor_status does not accept arguments.');
    return textResult(await getAskEditorStatus());
  }
  if (isAskEditorTool(name)) return callAskEditorTool(name, args);
  if (isFablecutTool(name)) return callFablecutTool(name, args);
  if (isCuttingfloorTool(name)) return callCuttingfloorTool(name, args);
  if (name === 'list_voices') {
    if (Object.keys(args).length) throw new Error('list_voices does not accept arguments.');
    return textResult({ voices: await listVoices() });
  }
  if (name === 'create_voice_profile') {
    if (typeof args.title !== 'string' || args.title.trim().length < 2 || args.title.trim().length > 60) throw new Error('title must contain 2 to 60 characters.');
    if (args.consent_confirmed !== true) throw new Error('The user must confirm ownership or permission before cloning this voice.');
    const raw = String(args.audio_base64 || '').replace(/^data:[^,]+,/, '');
    if (!raw || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw) || raw.length % 4 === 1) throw new Error('audio_base64 is not valid base64.');
    const audio = Buffer.from(raw, 'base64');
    if (audio.length < 12000) throw new Error('Reference audio must be at least 12 KB.');
    if (audio.length > 3 * 1024 * 1024) throw new Error('Reference audio exceeds the 3 MB MCP upload limit.');
    const allowedContentTypes = ['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/opus', 'audio/flac', 'audio/webm'];
    if (!allowedContentTypes.includes(args.content_type)) throw new Error('content_type is not supported.');
    if (args.description !== undefined && (typeof args.description !== 'string' || args.description.length > 300)) throw new Error('description must be 300 characters or fewer.');
    if (args.filename !== undefined && (typeof args.filename !== 'string' || args.filename.length > 120)) throw new Error('filename must be 120 characters or fewer.');
    const voice = await createVoiceProfile({
      title: args.title, description: args.description || '', audio,
      contentType: args.content_type, filename: args.filename || 'reference-audio', consentConfirmed: true,
    });
    return textResult({ voice });
  }
  if (name === 'generate_voiceover') {
    if (typeof args.voice_id !== 'string' || !args.voice_id.trim()) throw new Error('voice_id is required.');
    if (typeof args.script !== 'string' || args.script.trim().length < 10 || args.script.length > 80000) throw new Error('script must contain 10 to 80,000 characters.');
    if (args.format !== undefined && args.format !== 'mp3') throw new Error('MP3 is the only supported output format.');
    if (args.language !== undefined && !['auto', 'en', 'hi'].includes(args.language)) throw new Error('language must be auto, en, or hi.');
    if (args.speed !== undefined && (typeof args.speed !== 'number' || args.speed < 0.5 || args.speed > 2)) throw new Error('speed must be between 0.5 and 2.');
    if (args.volume !== undefined && (typeof args.volume !== 'number' || args.volume < -12 || args.volume > 12)) throw new Error('volume must be between -12 and 12.');
    if (args.model !== undefined && args.model !== 's2.1-pro-free') throw new Error('Only the free evaluation model is enabled.');
    const job = await createGeneration({
      voiceId: args.voice_id, script: args.script, language: args.language, format: 'mp3',
      speed: args.speed, volume: args.volume, model: args.model,
    });
    return textResult({ job, next_step: `Call process_generation with job_id ${job.id} until status becomes completed, then call get_download_url.` });
  }
  if (name === 'process_generation') {
    if (typeof args.job_id !== 'string' || !args.job_id.trim()) throw new Error('job_id is required.');
    return textResult({ job: await processGeneration(args.job_id) });
  }
  if (name === 'get_generation_status') {
    if (typeof args.job_id !== 'string' || !args.job_id.trim()) throw new Error('job_id is required.');
    const job = await getGeneration(args.job_id);
    if (!job) throw new Error('Generation not found.');
    return textResult({ job });
  }
  if (name === 'get_download_url') {
    if (typeof args.job_id !== 'string' || !args.job_id.trim()) throw new Error('job_id is required.');
    const job = await getGeneration(args.job_id);
    if (!job) throw new Error('Generation not found.');
    if (job.status !== 'completed' || !job.downloadUrl) throw new Error('This generation is not complete yet.');
    return audioResourceResult(job);
  }
  if (name === 'download_video_from_url') {
    if (typeof args.url !== 'string' || !args.url.trim()) throw new Error('url is required.');
    if (args.filename !== undefined && (typeof args.filename !== 'string' || args.filename.length > 120)) throw new Error('filename must be 120 characters or fewer.');
    const video = await downloadVideoFromUrl({ url: args.url, filename: args.filename });
    return videoResourceResult(video);
  }
  if (name === 'get_video_download_url') {
    if (typeof args.video_id !== 'string' || !args.video_id.trim()) throw new Error('video_id is required.');
    const video = await getVideoDownloadUrl(args.video_id);
    return videoResourceResult(video);
  }
  if (name === 'search_stock_media') {
    const result = await searchStockMedia(args);
    return textResult(result);
  }
  if (name === 'import_stock_media') {
    const asset = await importStockAsset(args);
    const instruction = asset.provider === 'freesound'
      ? 'This file is a Freesound preview (not its original upload). Credit the sound creator as required by the recorded license. Check the sound license before public release.'
      : 'This file is stored privately in Voiceover Studio. Credit Pixabay as the source in the media picker; the download URL expires after 15 minutes.';
    const details = Object.assign({}, asset, { instruction: instruction });
    return textResult(details);
  }
  if (name === 'import_stock_media_batch') {
    const result = await importStockAssetsBatch(args);
    return textResult(result);
  }
  if (name === 'prepare_video_media_pack') {
    const imported = await importStockAssetsBatch(args);
    const successful = imported.assets.filter(item => item.imported && item.id);
    if (!successful.length) return textResult({ ...imported, error: 'No selected stock assets could be imported, so no media pack was created.' }, true);
    const bundle = args.include_zip === true
      ? await createStockMediaBundle({ asset_ids: successful.map(item => item.id) })
      : null;
    const editorHandoff = successful.map(asset => ({
      asset_id: asset.id,
      provider: asset.provider,
      media_type: asset.media_type,
      media_url: asset.download_url,
      file_name: asset.filename,
      mime_type: asset.content_type,
      license: asset.license,
      creator: asset.creator,
      attribution: asset.attribution,
      expires_in_seconds: asset.expires_in_seconds || 900,
    }));
    return textResult({
      imported_count: imported.imported_count,
      failed_count: imported.failed_count,
      failures: imported.assets.filter(item => !item.imported),
      editor_handoff: editorHandoff,
      zip_included: Boolean(bundle),
      ...(bundle ? { bundle } : {}),
      delivery_mode: 'signed_url_only',
      workspace_instructions: 'Pass each editor_handoff.media_url directly to the destination editor server-side URL importer. Voiceover Studio returns URLs as text only; it does not create file attachments or require chat file materialization. Signed URLs expire after 15 minutes. Keep creator/license attribution with the project.',
    });
  }
  if (name === 'transfer_stock_assets_to_canva') {
    const result = await transferStockAssetsToCanva(args);
    return textResult({
      ...result,
      next_steps: [
        'In Canva, use the canva_result media/resource IDs returned for each transferred file.',
        'For a design, call Canva read_design with open_transaction=true, then Canva edit_design using insert_fill for image/video assets and preview the changes before committing.',
        'Audio assets are stored in Canva Uploads and can be selected from the Uploads panel in the video editor timeline.',
      ],
    }, result.failed_count > 0 && result.transferred_count === 0);
  }
  if (name === 'list_stock_assets') return textResult({ assets: await listStockAssets(args) });
  if (name === 'get_stock_asset_download_url') {
    const asset = await getStockAssetDownloadUrl(args.asset_id);
    return textResult({ ...asset, delivery_mode: 'signed_url_only' });
  }
  if (name === 'delete_stock_asset') return textResult(await deleteStockAsset(args.asset_id));
  if (name === 'clear_generated_storage') {
    if (authContext?.authType !== 'supabase-oauth') {
      throw new Error('This destructive cleanup requires an approved Voiceover Studio owner OAuth session. The agent token cannot run it.');
    }
    if (args.confirmation !== 'DELETE_GENERATED_STORAGE') {
      throw new Error('Explicit confirmation string is required: DELETE_GENERATED_STORAGE.');
    }
    const generated = await clearGeneratedStorage();
    try {
      const stockSearchCache = await purgeStockSearchCache();
      return textResult({ generated, stock_search_cache: stockSearchCache });
    } catch (error) {
      return textResult({
        partial: true, generated,
        stock_search_cache: { deleted: false, error: String(error?.message || error) },
      }, true);
    }
  }
  if (name === 'test_fish_connection') return textResult(await testFishConnection());
  if (name === 'test_storage_connection') return textResult(await testStorageConnection());
  throw new Error(`Unknown tool: ${name}`);
}

async function handler(request) {
  const origin = request.headers.get('origin');
  let responseProtocolVersion = '2025-11-25';
  const finish = (res) => {
    const wrapped = withOrigin(res, origin);
    const headers = new Headers(wrapped.headers);
    headers.set('MCP-Protocol-Version', responseProtocolVersion);
    return new Response(wrapped.body, { status: wrapped.status, statusText: wrapped.statusText, headers });
  };
  if (origin && !isAllowedOrigin(origin)) return finish(rpcError(null, -32000, 'Origin is not allowed.', 403));
  if (request.method === 'OPTIONS') {
    if (!origin) return new Response(null, { status: 204 });
    return finish(new Response(null, { status: 204 }));
  }
  if (request.method !== 'POST') return finish(rpcError(null, -32600, 'Use POST for MCP Streamable HTTP requests.', 405));
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.toLowerCase().includes('application/json')) return finish(rpcError(null, -32600, 'Content-Type must be application/json.', 415));
  const accept = request.headers.get('accept') || 'application/json';
  if (!accept.includes('application/json') && !accept.includes('text/event-stream')) return finish(rpcError(null, -32600, 'Accept must allow application/json or text/event-stream.', 406));
  const declaredLength = Number(request.headers.get('content-length') || 0);
  if (declaredLength > 4.5 * 1024 * 1024) return finish(rpcError(null, -32600, 'MCP request exceeds the 4.5 MB limit.', 413));

  let body;
  try {
    const rawBody = await request.text();
    if (Buffer.byteLength(rawBody, 'utf8') > 4.5 * 1024 * 1024) return finish(rpcError(null, -32600, 'MCP request exceeds the 4.5 MB limit.', 413));
    body = JSON.parse(rawBody);
  } catch { return finish(rpcError(null, -32700, 'Invalid JSON body.')); }
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
    return finish(rpcError(body?.id ?? null, -32600, 'Invalid JSON-RPC 2.0 request.'));
  }
  const method = body.method;
  const isNotification = method.startsWith('notifications/');
  if (!isNotification && !Object.hasOwn(body, 'id')) {
    return finish(rpcError(null, -32600, 'JSON-RPC requests must include an id.'));
  }
  const id = body.id ?? null;
  if (id !== null && typeof id !== 'string' && typeof id !== 'number') {
    return finish(rpcError(null, -32600, 'JSON-RPC id must be a string, number, or null.'));
  }

  responseProtocolVersion = method === 'initialize'
    ? (body.params?.protocolVersion || '2025-11-25')
    : (request.headers.get('MCP-Protocol-Version') || '2025-11-25');
  if (!['2025-03-26', '2025-06-18', '2025-11-25'].includes(responseProtocolVersion)) {
    return finish(rpcError(id, -32602, `Unsupported MCP protocol version: ${String(responseProtocolVersion)}`));
  }

  const supabaseOAuthConfig = getSupabaseMcpConfig(request.url);
  let callAuthContext = null;
  const publicDiscoveryMethod = Boolean(supabaseOAuthConfig) &&
    ['initialize', 'notifications/initialized', 'ping', 'tools/list'].includes(method);

  if (!publicDiscoveryMethod) {
    if (method === 'tools/call' && supabaseOAuthConfig) {
      const auth = await authorizeMcpCall(request);
      if (!auth.ok) {
        if (auth.reason === 'missing_token' || auth.reason === 'invalid_token') {
          const challenge = getOAuthChallenge(request);
          return finish(response(id, authenticationRequiredResult(challenge), 200, responseProtocolVersion, {
            'WWW-Authenticate': challenge,
          }));
        }

        const message = auth.reason === 'subject_not_allowed'
          ? 'This Supabase account is not on the Voiceover Studio MCP owner allowlist.'
          : auth.reason === 'allowlist_not_configured'
            ? 'MCP OAuth is not ready: configure VOICEOVER_MCP_ALLOWED_EMAILS or VOICEOVER_MCP_ALLOWED_SUBJECTS for the owner.'
            : 'Unauthorized. A valid Voiceover Studio agent token or approved Supabase account is required.';
        return finish(response(id, { content: [{ type: 'text', text: message }], isError: true }));
      }
      callAuthContext = auth;
    } else if (!isAuthorized(request, 'agent')) {
      return finish(rpcError(id, -32001, 'Unauthorized. Supply a Voiceover Studio agent token as a Bearer token.', 401));
    } else if (method === 'tools/call') {
      callAuthContext = { ok: true, authType: 'legacy-agent-token' };
    }
  }

  try {
    if (method === 'initialize') {
      const requestedVersion = responseProtocolVersion;
      return finish(response(id, {
        protocolVersion: requestedVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'voiceover-studio-engine', version: '1.0.0' },
        instructions: 'Voiceover Studio, Cuttingfloor, FableCut Studio and AskEditor are available through this one MCP connector. For voiceovers: call list_voices, generate_voiceover, process_generation repeatedly until completed, then get_download_url. Use the returned signed audio download_url as a source URL for the editor server-side media importer; never download/materialize it in the chat workspace. For stock media: use search_stock_media and prepare_video_media_pack, then pass editor_handoff.media_url values directly to the destination editor server-side URL importer. This MCP server deliberately returns file URLs as ordinary text and never emits resource_link/file attachment blocks, preventing ChatGPT file-materialization prompts. For video editing, use the tools prefixed cuttingfloor__: first import user footage/media, then analyze it (transcript, scenes, beats/faces as relevant), create a timeline with the target aspect ratio and FPS, add and edit clips, captions, titles, graphics, transitions, voiceover, music and sound effects. Cuttingfloor timelines are immutable: keep and use the newest timeline_id returned after each edit. Inspect previews and run available QA/check tools; fix problems before export. Long-running operations return a job_id; poll with cuttingfloor__job_get (or the exact job.get tool exposed in the catalog) until complete. Export the final MP4 with the standard Cuttingfloor watermark unless the user explicitly asks for a paid release and has credits. Never try to bypass the watermark or credit gate. Use cuttingfloor_status to verify configuration; it does not spend credits. The Cuttingfloor account key stays server-side in Vercel and is never sent to Claude. For FableCut, call fablecut_status first. The FableCut Studio private relay link is stored server-side as FABLECUT_MCP_URL; the user must keep the FableCut Studio tab open on their phone while editing. Use tools prefixed fablecut__: check fablecut_status, then fablecut_projects to inspect/open a project, fablecut_get_project for the compact timeline, fablecut_patch_project for precise edits, fablecut_frame for visual QA and fablecut_export for browser export. Do not claim the browser relay is connected unless the FableCut status tool confirms it. Existing Voiceover Studio authentication and tools remain available. Only clone voices with the speaker\'s permission.',
      }, 200, requestedVersion));
    }
    if (method === 'notifications/initialized') return finish(new Response(null, { status: 202 }));
    if (method === 'ping') return finish(response(id, {}));
    if (method === 'tools/list') return finish(response(id, { tools: await toolsForRequest(request) }));
    if (method === 'tools/call') {
      const name = body.params?.name;
      const args = body.params?.arguments || {};
      try {
        const result = await callTool(name, args, callAuthContext);
        return finish(response(id, sanitizeMcpFileAttachments(result)));
      }
      catch (error) { return finish(response(id, textResult({ error: String(error?.message || error) }, true))); }
    }
    if (method.startsWith('notifications/')) return finish(new Response(null, { status: 202 }));
    return finish(rpcError(id, -32601, `Method not found: ${String(method)}`));
  } catch (error) {
    return finish(rpcError(id, -32603, String(error?.message || error), 500));
  }
}

export default withNodeHandler(handler);
