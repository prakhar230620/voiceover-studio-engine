import { createHash } from 'node:crypto';

const MCP_URL = 'https://mcp.askeditor.com/mcp';
const TOOL_PREFIX = 'askeditor__';
const MCP_VERSION = '2025-11-25';
const MAX_TOOLS = 200;
const TIMEOUT_MS = 50000;

let lastDiscoveryError = null;
let lastDiscoveryAt = null;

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
  if (!trimmed) return {};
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

function makeHttpError(status, wwwAuthenticate) {
  let message;
  if (status === 401) {
    message = 'AskEditor rejected ASKEDITOR_API_KEY (HTTP 401). The key is invalid, revoked, expired, or not authorized for MCP. Create a fresh key under AskEditor Settings → API keys, then replace the Vercel sensitive environment variable. Never paste the replacement into chat.';
  } else if (status === 403) {
    message = 'AskEditor denied this key (HTTP 403). Check that it is enabled and has MCP access.';
  } else {
    message = `AskEditor MCP returned HTTP ${status}.`;
  }
  const error = new Error(message);
  error.httpStatus = status;
  error.wwwAuthenticate = typeof wwwAuthenticate === 'string' ? wwwAuthenticate : '';
  return error;
}

async function post(body, sessionId = '') {
  const key = apiKey();
  if (!key) {
    const error = new Error('AskEditor is not configured. Add ASKEDITOR_API_KEY as a sensitive server-side Vercel environment variable.');
    error.code = 'ASKEDITOR_KEY_MISSING';
    throw error;
  }
  const headers = {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  // MCP 2025-11-25 negotiates the version in initialize.params; the
  // MCP-Protocol-Version header is for requests after initialization.
  if (body?.method !== 'initialize') headers['MCP-Protocol-Version'] = MCP_VERSION;
  if (sessionId) headers['MCP-Session-Id'] = sessionId;

  const response = await fetch(MCP_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const nextSessionId = response.headers.get('mcp-session-id') || sessionId;
  const raw = await response.text();
  if (!response.ok) throw makeHttpError(response.status, response.headers.get('www-authenticate'));

  const message = parseMcpBody(raw);
  if (message.error) {
    const error = new Error(message.error.message || 'AskEditor MCP request failed.');
    error.remoteCode = message.error.code;
    throw error;
  }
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
  if (!initialized.sessionId) {
    throw new Error('AskEditor initialized without an MCP session ID; the current proxy expects the 2025-11-25 session transport.');
  }
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, initialized.sessionId);
  return initialized.sessionId;
}

async function closeSession(sessionId) {
  if (!sessionId) return;
  try {
    const response = await fetch(MCP_URL, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${apiKey()}`, 'MCP-Session-Id': sessionId },
      signal: AbortSignal.timeout(3000),
    });
    // MCP permits servers to reject explicit session deletion with HTTP 405.
    if (!response.ok && response.status !== 405 && response.status !== 404) return;
  } catch { /* Session cleanup is best-effort. */ }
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
          'AskEditor hosted MCP tool proxied through Voiceover Studio. Read the relevant guide with list_skills/load_skill before complex edits; call_tool invokes tools introduced by a loaded guide.',
        ].filter(Boolean).join('\n\n').slice(0, 12000),
        inputSchema: tool.inputSchema,
      }));
  } finally {
    await closeSession(sessionId);
  }
}

export async function getAskEditorTools() {
  if (!apiKey()) {
    lastDiscoveryError = 'ASKEDITOR_API_KEY is missing from the Vercel environment.';
    lastDiscoveryAt = new Date().toISOString();
    return [];
  }
  try {
    const discovered = await listRemoteTools();
    lastDiscoveryError = null;
    lastDiscoveryAt = new Date().toISOString();
    return discovered;
  } catch (error) {
    // Do not break Voiceover Studio's other MCP tools if AskEditor is down.
    // Keep the error so the static askeditor_status tool can report it.
    lastDiscoveryError = String(error?.message || error);
    lastDiscoveryAt = new Date().toISOString();
    return [];
  }
}

export function isAskEditorTool(name) {
  return typeof name === 'string' && name.startsWith(TOOL_PREFIX);
}

export async function callAskEditorTool(name, args) {
  if (!apiKey()) throw new Error('AskEditor is not configured. Add ASKEDITOR_API_KEY as a sensitive server-side Vercel environment variable.');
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
    await closeSession(sessionId);
  }
}

export async function getAskEditorStatus() {
  const configured = Boolean(apiKey());
  if (!configured) {
    return {
      configured: false,
      reachable: false,
      authenticated: false,
      service: 'AskEditor',
      endpoint: MCP_URL,
      available_tools: 0,
      required_environment_variable: 'ASKEDITOR_API_KEY',
      instruction: 'Create an API key in AskEditor Settings → API keys and add it as a sensitive Vercel environment variable. The native ChatGPT/Claude desktop plugin instead signs in with OAuth.',
      last_discovery_error: lastDiscoveryError,
      last_discovery_at: lastDiscoveryAt,
    };
  }
  try {
    const discovered = await listRemoteTools();
    lastDiscoveryError = null;
    lastDiscoveryAt = new Date().toISOString();
    return {
      configured: true,
      reachable: true,
      authenticated: true,
      service: 'AskEditor',
      endpoint: MCP_URL,
      available_tools: discovered.length,
      tool_names: discovered.map((tool) => tool.name.replace(TOOL_PREFIX, '')),
      authentication: 'Bearer API key',
      protocol_version: MCP_VERSION,
      connection: 'AskEditor hosted MCP authenticated and returned its tool catalog.',
      last_discovery_at: lastDiscoveryAt,
    };
  } catch (error) {
    lastDiscoveryError = String(error?.message || error);
    lastDiscoveryAt = new Date().toISOString();
    return {
      configured: true,
      reachable: Number.isInteger(error?.httpStatus) ? ![401, 403].includes(error.httpStatus) : false,
      authenticated: false,
      service: 'AskEditor',
      endpoint: MCP_URL,
      available_tools: 0,
      http_status: error?.httpStatus || null,
      oauth_challenge_present: Boolean(error?.wwwAuthenticate),
      error: lastDiscoveryError,
      last_discovery_at: lastDiscoveryAt,
    };
  }
}
