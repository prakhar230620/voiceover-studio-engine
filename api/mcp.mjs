export const config = { api: { bodyParser: false } };

import { withNodeHandler } from '../lib/vercel-node.mjs';
import {
  isAuthorized, listVoices, createVoiceProfile, createGeneration, processGeneration,
  getGeneration, testFishConnection,
} from '../lib/core.mjs';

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
        format: { type: 'string', enum: ['mp3', 'wav', 'opus'] },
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
    name: 'test_fish_connection',
    description: 'Test the server-side Fish Audio connector and read the connected account API credit status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

function response(id, result, status = 200) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'MCP-Protocol-Version': '2025-11-25', 'Access-Control-Allow-Origin': '*' },
  });
}
function rpcError(id, code, message, status = 400) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'MCP-Protocol-Version': '2025-11-25', 'Access-Control-Allow-Origin': '*' },
  });
}
function textResult(value, isError = false) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) };
}

async function callTool(name, args) {
  if (name === 'list_voices') return textResult({ voices: await listVoices() });
  if (name === 'create_voice_profile') {
    if (args.consent_confirmed !== true) throw new Error('The user must confirm ownership or permission before cloning this voice.');
    const raw = String(args.audio_base64 || '').replace(/^data:[^,]+,/, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw new Error('audio_base64 is not valid base64.');
    const audio = Buffer.from(raw, 'base64');
    if (audio.length > 3 * 1024 * 1024) throw new Error('Reference audio exceeds the 3 MB MCP upload limit.');
    const voice = await createVoiceProfile({
      title: args.title, description: args.description || '', audio,
      contentType: args.content_type, filename: args.filename || 'reference-audio', consentConfirmed: true,
    });
    return textResult({ voice });
  }
  if (name === 'generate_voiceover') {
    const job = await createGeneration({
      voiceId: args.voice_id, script: args.script, language: args.language, format: args.format,
      speed: args.speed, volume: args.volume, model: args.model,
    });
    return textResult({ job, next_step: `Call process_generation with job_id ${job.id} until status becomes completed, then call get_download_url.` });
  }
  if (name === 'process_generation') return textResult({ job: await processGeneration(args.job_id) });
  if (name === 'get_generation_status') {
    const job = await getGeneration(args.job_id);
    if (!job) throw new Error('Generation not found.');
    return textResult({ job });
  }
  if (name === 'get_download_url') {
    const job = await getGeneration(args.job_id);
    if (!job) throw new Error('Generation not found.');
    if (job.status !== 'completed' || !job.downloadUrl) throw new Error('This generation is not complete yet.');
    return textResult({ download_url: job.downloadUrl, expires_in_seconds: 900 });
  }
  if (name === 'test_fish_connection') return textResult(await testFishConnection());
  throw new Error(`Unknown tool: ${name}`);
}

async function handler(request) {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, MCP-Protocol-Version',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Expose-Headers': 'MCP-Protocol-Version',
  };
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return rpcError(null, -32600, 'Use POST for MCP Streamable HTTP requests.', 405);
  if (!isAuthorized(request, 'agent')) return rpcError(null, -32001, 'Unauthorized. Supply a Voiceover Studio agent token as a Bearer token.', 401);

  let body;
  try { body = await request.json(); } catch { return rpcError(null, -32700, 'Invalid JSON body.'); }
  const id = body?.id ?? null;
  const method = body?.method;
  try {
    if (method === 'initialize') {
      return response(id, {
        protocolVersion: body.params?.protocolVersion || '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'voiceover-studio-engine', version: '1.0.0' },
        instructions: 'Use list_voices to select a saved voice, generate_voiceover to create a job, process_generation repeatedly until completed, then get_download_url to retrieve the final audio. Only clone voices with the speaker\'s permission.',
      });
    }
    if (method === 'notifications/initialized') return new Response(null, { status: 202, headers: cors });
    if (method === 'ping') return response(id, {});
    if (method === 'tools/list') return response(id, { tools });
    if (method === 'tools/call') {
      const name = body.params?.name;
      const args = body.params?.arguments || {};
      try { return response(id, await callTool(name, args)); }
      catch (error) { return response(id, textResult({ error: String(error?.message || error) }, true)); }
    }
    if (method?.startsWith('notifications/')) return new Response(null, { status: 202, headers: cors });
    return rpcError(id, -32601, `Method not found: ${String(method)}`);
  } catch (error) {
    return rpcError(id, -32603, String(error?.message || error), 500);
  }
}

export default withNodeHandler(handler);
