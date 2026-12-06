import { createHash } from 'node:crypto';

const MCP_URL = 'https://mcp.askeditor.com/mcp';
const TOOL_PREFIX = 'askeditor__';
const MCP_VERSION = '2025-11-25';
const MAX_TOOLS = 200;
const TIMEOUT_MS = 50000;

function apiKey() {
  return String(process.env.ASKEDITOR_API_KEY || '').trim();
}

function safeName(name) {
  const raw = String(name || '');
  const normalized = raw.replace(/[^A-Za-z0-9_-]/g, '_');
  const max = 64 - TOOL_PREFIX.length;
  if (normalized.length <= max) return TOOL_PREFIX + normalized;
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 10);
  return TOOL_PREFIX + normalized.slice(0, max - digest.length - 1) + '_' + digest;
}

function parseMcpBody(raw) {
  if (!raw) return {};
  const trimmed = raw.trim();
  if (!trimmed.startsWith('data:')) {
    try { return JSON.parse(trimmed); }
    catch { throw new Error('AskEditor returned an unreadable MCP response.'); }
  }

  const messages = trimmed.split(/\r?\n/).filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim()).filter(Boolean);
  for (let i = messages.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(messages[i]);
      if (parsed && (parsed.result || parsed.error)) return parsed;
    } catch { /* Ignore non-JSON SSE event data. */ }
  }
  throw new Error('AskEditor returned an unreadable MCP event stream.');
}

async function post(body, sessionId = '') {
  const key = apiKey();
  if (!key) throw new Error('AskEditor is not connected. Add ASKEDITOR_API_KEY to the Voiceover Studio Vercel environment.');
  const headers = {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': MCP_VERSION,
  };
  if (sessionId) headers['MCP-Session-Id'] = sessionId;

  const response = await fetch(MCP_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const nextSessionId = response.headers.get('mcp-session-id') || sessionId;
  const raw = await response.text();

  if (!response.ok) {
    const detail = response.status === 401
      ? 'AskEditor rejected the API key. Create a new key in AskEditor Settings → API keys and update ASKEDITOR_API_KEY in Vercel.'
      : `AskEditor MCP returned HTTP ${response.status}.`;
    throw new Error(detail);
  }

  const message = parseMcpBody(raw);
  if (message.error) throw new Error(message.error.message || 'AskEditor MCP request failed.');
  return { result: message.result || {}, sessionId: nextSessionId };
}

async function openSession() {
  const initialized = await post({
    jsonrpc: '2.0',
    id: 'voiceover-studio-askeditor-init',
    method: 'initialize',
    params: {
      protocolVersion: MCP_VERSION,
      capabilities: {},
      clientInfo: { name: 'voiceover-studio', version: '1.0.0' },
    },
  });
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, initialized.sessionId);
  return initialized.sessionId;
}

async function listRemoteTools() {
  const sessionId = await openSession();
  try {
    const response = await post({
      jsonrpc: '2.0',
      id: 'voiceover-studio-askeditor-tools',
      method: 'tools/list',
      params: {},
    }, sessionId);
    const remote = Array.isArray(response.result.tools) ? response.result.tools.slice(0, MAX_TOOLS) : [];
    return remote
      .filter((tool) => typeof tool.name === 'string' && tool.inputSchema && typeof tool.inputSchema === 'object')
      .map((tool) => ({
        name: safeName(tool.name),
        description: [
          tool.description || '',
          'AskEditor hosted MCP tool proxied through Voiceover Studio. Use load_skill to retrieve the relevant workflow guide before complex edits; call_tool can invoke tools introduced by a loaded guide.',
        ].filter(Boolean).join('\n\n').slice(0, 12000),
        inputSchema: tool.inputSchema,
      }));
  } finally {
    if (sessionId) {
      try {
        await fetch(MCP_URL, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${apiKey()}`, 'MCP-Session-Id': sessionId },
          signal: AbortSignal.timeout(3000),
        });
      } catch { /* Session cleanup is best-effort. */ }
    }
  }
}

export async function getAskEditorTools() {
  if (!apiKey()) return [];
  try { return await listRemoteTools(); }
  catch { return []; }
}

export function isAskEditorTool(name) {
  return typeof name === 'string' && name.startsWith(TOOL_PREFIX);
}

export async function callAskEditorTool(name, args) {
  if (!apiKey()) throw new Error('AskEditor is not connected. Add ASKEDITOR_API_KEY to the Voiceover Studio Vercel environment.');
  const sessionId = await openSession();
  try {
    const catalog = await post({
      jsonrpc: '2.0',
      id: 'voiceover-studio-askeditor-find-tool',
      method: 'tools/list',
      params: {},
    }, sessionId);
    const remoteTools = Array.isArray(catalog.result.tools) ? catalog.result.tools : [];
    const remoteTool = remoteTools.find((tool) => safeName(tool.name) === name);
    if (!remoteTool) throw new Error('This AskEditor tool is not in the current tool catalog. Start a new MCP session and retry.');

    const called = await post({
      jsonrpc: '2.0',
      id: 'voiceover-studio-askeditor-call',
      method: 'tools/call',
      params: { name: remoteTool.name, arguments: args || {} },
    }, sessionId);
    return called.result;
  } finally {
    if (sessionId) {
      try {
        await fetch(MCP_URL, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${apiKey()}`, 'MCP-Session-Id': sessionId },
          signal: AbortSignal.timeout(3000),
        });
      } catch { /* Session cleanup is best-effort. */ }
    }
  }
}

export async function getAskEditorStatus() {
  if (!apiKey()) {
    return {
      configured: false,
      service: 'AskEditor',
      endpoint: MCP_URL,
      required_environment_variable: 'ASKEDITOR_API_KEY',
      instruction: 'Create an API key in AskEditor Settings → API keys and add it as a sensitive server-only Vercel environment variable.',
    };
  }

  try {
    const tools = await listRemoteTools();
    return {
      configured: true,
      reachable: true,
      service: 'AskEditor',
      endpoint: MCP_URL,
      available_tools: tools.length,
      tool_names: tools.map((tool) => tool.name.replace(TOOL_PREFIX, '')),
      authentication: 'Bearer API key',
      connection: 'AskEditor hosted MCP responded successfully.',
    };
  } catch (error) {
    return {
      configured: true,
      reachable: false,
      service: 'AskEditor',
      endpoint: MCP_URL,
      available_tools: 0,
      error: String(error?.message || error),
    };
  }
}
