import { randomUUID } from 'node:crypto';

const TOOL_PREFIX = 'fablecut__';
const MCP_VERSION = '2025-11-25';
const MAX_TOOLS = 100;
// The FableCut browser relay may need extra time to wake the mobile Studio tab.
// Keep this below the Vercel Function's 60-second maximum duration.
const TIMEOUT_MS = 50000;

function endpoint() {
  const raw = String(process.env.FABLECUT_MCP_URL || '').trim();
  if (!raw) return '';
  let url;
  try { url = new URL(raw); } catch { throw new Error('FABLECUT_MCP_URL is not a valid URL.'); }
  if (url.protocol !== 'https:' || url.hostname !== 'studio.fablecut.space' || url.username || url.password) {
    throw new Error('FABLECUT_MCP_URL must be the private HTTPS connection link copied from FableCut Studio.');
  }
  return url.href;
}

function safeName(name) {
  const clean = String(name || '').replace(/[^A-Za-z0-9_-]/g, '_');
  return (TOOL_PREFIX + clean).slice(0, 64);
}

async function post(url, body, sessionId = '') {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': MCP_VERSION,
  };
  if (sessionId) headers['MCP-Session-Id'] = sessionId;
  const response = await fetch(url, {
    method: 'POST', headers, body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const nextSession = response.headers.get('mcp-session-id') || sessionId;
  const raw = await response.text();
  if (!response.ok) throw new Error(`FableCut relay returned HTTP ${response.status}.`);
  if (!raw) return { result: {}, sessionId: nextSession };
  let message;
  try {
    if (raw.trimStart().startsWith('data:')) {
      const data = raw.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).filter(Boolean).at(-1);
      message = JSON.parse(data || '{}');
    } else {
      message = JSON.parse(raw);
    }
  } catch {
    throw new Error('FableCut relay returned an unreadable MCP response.');
  }
  if (message.error) throw new Error(message.error.message || 'FableCut MCP request failed.');
  return { result: message.result || {}, sessionId: nextSession };
}

async function openSession(url) {
  const init = await post(url, {
    jsonrpc: '2.0', id: randomUUID(), method: 'initialize',
    params: { protocolVersion: MCP_VERSION, capabilities: {}, clientInfo: { name: 'voiceover-studio', version: '1.0.0' } },
  });
  await post(url, { jsonrpc: '2.0', method: 'notifications/initialized' }, init.sessionId);
  return init.sessionId;
}

async function listRemoteTools(url) {
  const sessionId = await openSession(url);
  try {
    const listed = await post(url, { jsonrpc: '2.0', id: randomUUID(), method: 'tools/list', params: {} }, sessionId);
    const remote = Array.isArray(listed.result.tools) ? listed.result.tools.slice(0, MAX_TOOLS) : [];
    return remote.filter(t => typeof t.name === 'string' && t.inputSchema && typeof t.inputSchema === 'object')
      .map(t => ({
        name: safeName(t.name),
        description: [t.description || '', 'FableCut Studio tool proxied through Voiceover Studio. Keep the FableCut Studio browser tab open while editing.'].filter(Boolean).join('\n\n').slice(0, 12000),
        inputSchema: t.inputSchema,
      }));
  } finally {
    if (sessionId) {
      try { await fetch(url, { method: 'DELETE', headers: { 'MCP-Session-Id': sessionId }, signal: AbortSignal.timeout(3000) }); } catch {}
    }
  }
}

export async function getFablecutTools() {
  const url = endpoint();
  if (!url) return [];
  try { return await listRemoteTools(url); } catch { return []; }
}

export function isFablecutTool(name) {
  return typeof name === 'string' && name.startsWith(TOOL_PREFIX);
}

export async function callFablecutTool(name, args) {
  const url = endpoint();
  if (!url) throw new Error('FableCut is not connected. Set FABLECUT_MCP_URL in the Voiceover Studio Vercel environment using the private connection link from FableCut Studio.');
  const sessionId = await openSession(url);
  try {
    const listed = await post(url, { jsonrpc: '2.0', id: randomUUID(), method: 'tools/list', params: {} }, sessionId);
    const tools = Array.isArray(listed.result.tools) ? listed.result.tools : [];
    const remote = tools.find(t => safeName(t.name) === name);
    if (!remote) throw new Error('FableCut tool is not in the current catalog. Refresh the Voiceover Studio MCP tools and retry.');
    const called = await post(url, {
      jsonrpc: '2.0', id: randomUUID(), method: 'tools/call',
      params: { name: remote.name, arguments: args || {} },
    }, sessionId);
    return called.result;
  } finally {
    if (sessionId) {
      try { await fetch(url, { method: 'DELETE', headers: { 'MCP-Session-Id': sessionId }, signal: AbortSignal.timeout(3000) }); } catch {}
    }
  }
}

export async function getFablecutStatus() {
  const configured = Boolean(String(process.env.FABLECUT_MCP_URL || '').trim());
  let reachable = false;
  let availableTools = 0;
  let error = null;
  if (configured) {
    try {
      const tools = await listRemoteTools(endpoint());
      reachable = true;
      availableTools = tools.length;
    } catch (cause) {
      error = String(cause?.message || cause);
    }
  }
  return {
    configured,
    reachable,
    available_tools: availableTools,
    ...(error ? { error } : {}),
    service: 'FableCut Studio',
    connection: reachable ? 'FableCut Studio browser relay responded successfully.' : configured ? 'Relay link is configured but the Studio tab did not respond.' : 'Not connected.',
    required_environment_variable: 'FABLECUT_MCP_URL',
    setup_url: 'https://studio.fablecut.space',
    browser_requirement: 'Keep the FableCut Studio tab open on the phone while the agent edits. Calls are relayed to that tab.',
    security: 'The private connection link stays in the Voiceover Studio server environment and is not exposed to AI clients.',
  };
}
