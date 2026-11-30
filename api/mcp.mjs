export const config = { api: { bodyParser: false } };

import { withNodeHandler } from '../lib/vercel-node.mjs';
import {
  isAuthorized, listVoices, createVoiceProfile, createGeneration, processGeneration,
  getGeneration, testFishConnection, testStorageConnection,
} from '../lib/core.mjs';
import { downloadVideoFromUrl, getVideoDownloadUrl } from '../lib/video.mjs';

function videoResourceResult(video) {
  const details = {
    ...video,
    instruction: 'The video is stored privately. Use the signed download_url directly; it expires after 15 minutes. No manual upload by the user is needed.',
  };
  return {
    content: [
      { type: 'text', text: JSON.stringify(details, null, 2) },
      { type: 'resource_link', uri: video.download_url, name: video.filename, mimeType: video.content_type, size: video.size_bytes },
    ],
  };
}

const tools = [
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
    description: 'Return a short-lived, signed download URL for a completed voiceover. The link expires after 15 minutes.',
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
    name: 'test_fish_connection',
    description: 'Test the server-side Fish Audio connector and read the connected account API credit status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'test_storage_connection',
    description: 'Verify the private Supabase Storage configuration with an upload, compressed/identity readback, SHA-256 integrity check, and cleanup. Does not expose storage credentials or object contents.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

function response(id, result, status = 200, protocolVersion = '2025-11-25') {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'MCP-Protocol-Version': protocolVersion },
  });
}
function rpcError(id, code, message, status = 400) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'MCP-Protocol-Version': '2025-11-25' },
  });
}

const DEFAULT_ALLOWED_ORIGINS = ['https://claude.ai', 'https://www.claude.ai', 'https://console.anthropic.com'];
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

async function callTool(name, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be a JSON object.');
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
    return textResult({ download_url: job.downloadUrl, expires_in_seconds: 900 });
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
  if (!isAuthorized(request, 'agent')) return finish(rpcError(null, -32001, 'Unauthorized. Supply a Voiceover Studio agent token as a Bearer token.', 401));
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
  try {
    if (method === 'initialize') {
      const requestedVersion = responseProtocolVersion;
      return finish(response(id, {
        protocolVersion: requestedVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'voiceover-studio-engine', version: '1.0.0' },
        instructions: 'For voiceovers: list_voices, generate_voiceover, process_generation until completed, then get_download_url. For video files: when the user provides a direct public HTTPS video-file URL, call download_video_from_url; it stores the file privately and returns a short-lived signed URL/resource_link, so the user does not need to download and re-upload it. Use get_video_download_url to refresh an expired link. Supported direct files are MP4, WebM, MOV, or Matroska up to 45 MiB. Do not attempt login-only, DRM-protected, paywalled, or watch-page extraction. Only clone voices with the speaker\'s permission.',
      }, 200, requestedVersion));
    }
    if (method === 'notifications/initialized') return finish(new Response(null, { status: 202 }));
    if (method === 'ping') return finish(response(id, {}));
    if (method === 'tools/list') return finish(response(id, { tools }));
    if (method === 'tools/call') {
      const name = body.params?.name;
      const args = body.params?.arguments || {};
      try { return finish(response(id, await callTool(name, args))); }
      catch (error) { return finish(response(id, textResult({ error: String(error?.message || error) }, true))); }
    }
    if (method.startsWith('notifications/')) return finish(new Response(null, { status: 202 }));
    return finish(rpcError(id, -32601, `Method not found: ${String(method)}`));
  } catch (error) {
    return finish(rpcError(id, -32603, String(error?.message || error), 500));
  }
}

export default withNodeHandler(handler);
