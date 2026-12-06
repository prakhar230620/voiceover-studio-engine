import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  getAskEditorStatus,
  getAskEditorTools,
  callAskEditorTool,
} from '../lib/askeditor.mjs';

const originalFetch = globalThis.fetch;
const originalKey = process.env.ASKEDITOR_API_KEY;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.ASKEDITOR_API_KEY;
  else process.env.ASKEDITOR_API_KEY = originalKey;
});

function jsonResponse(payload, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function mockAskEditor(responses, seen) {
  globalThis.fetch = async (url, init = {}) => {
    seen.push({
      url: String(url),
      method: init.method || 'GET',
      headers: new Headers(init.headers || {}),
      body: init.body || '',
    });
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    const body = init.body ? JSON.parse(init.body) : {};
    const next = responses.shift();
    assert.ok(next, `Unexpected AskEditor request: ${body.method}`);
    return next(body);
  };
}

const tools = [
  { name: 'list_projects', description: 'List projects', inputSchema: { type: 'object', properties: {} } },
  { name: 'load_skill', description: 'Load a guide', inputSchema: { type: 'object', properties: { name: { type: 'string' } } } },
];

function discoveryResponses() {
  return [
    () => jsonResponse({ jsonrpc: '2.0', id: 'init', result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'AskEditor', version: 'test' } } }, { 'MCP-Session-Id': 'ask-session' }),
    () => new Response(null, { status: 202 }),
    () => jsonResponse({ jsonrpc: '2.0', id: 'list', result: { tools } }, { 'MCP-Session-Id': 'ask-session' }),
  ];
}

function sseResponse(payload) {
  return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

test('AskEditor status discovers tools from event-prefixed, sessionless SSE responses', async () => {
  process.env.ASKEDITOR_API_KEY = 'test-askeditor-key';
  const seen = [];
  const responses = [
    () => sseResponse({ jsonrpc: '2.0', id: 'init', result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'AskEditor', version: 'test' } } }),
    () => new Response(null, { status: 202 }),
    () => sseResponse({ jsonrpc: '2.0', id: 'list', result: { tools } }),
  ];
  mockAskEditor(responses, seen);

  const status = await getAskEditorStatus();

  assert.equal(status.reachable, true);
  assert.equal(status.authenticated, true);
  assert.equal(status.available_tools, 2);
  assert.deepEqual(status.tool_names, ['list_projects', 'load_skill']);
  assert.ok(seen.every((request) => request.headers.get('mcp-session-id') === null));
});

test('AskEditor status discovers hosted MCP tools without leaking the API key', async () => {
  process.env.ASKEDITOR_API_KEY = 'test-askeditor-key';
  const seen = [];
  mockAskEditor(discoveryResponses(), seen);

  const status = await getAskEditorStatus();

  assert.equal(status.configured, true);
  assert.equal(status.reachable, true);
  assert.equal(status.authenticated, true);
  assert.equal(status.available_tools, 2);
  assert.deepEqual(status.tool_names, ['list_projects', 'load_skill']);
  assert.ok(!JSON.stringify(status).includes('test-askeditor-key'));
  assert.ok(seen.length >= 4);
  assert.ok(seen.every((request) => request.headers.get('authorization') === 'Bearer test-askeditor-key'));

  const initRequest = seen.find((request) => JSON.parse(request.body || '{}').method === 'initialize');
  const notificationRequest = seen.find((request) => JSON.parse(request.body || '{}').method === 'notifications/initialized');
  const listRequest = seen.find((request) => JSON.parse(request.body || '{}').method === 'tools/list');
  assert.equal(initRequest.headers.get('mcp-protocol-version'), null);
  assert.equal(notificationRequest.headers.get('mcp-protocol-version'), '2025-11-25');
  assert.equal(listRequest.headers.get('mcp-protocol-version'), '2025-11-25');
});

test('AskEditor tools are exposed under a namespaced prefix', async () => {
  process.env.ASKEDITOR_API_KEY = 'test-askeditor-key';
  const seen = [];
  mockAskEditor(discoveryResponses(), seen);

  const discovered = await getAskEditorTools();

  assert.deepEqual(discovered.map((tool) => tool.name), ['askeditor__list_projects', 'askeditor__load_skill']);
  assert.ok(discovered.every((tool) => tool.inputSchema && typeof tool.inputSchema === 'object'));
});

test('AskEditor tool calls forward arguments to the matching remote MCP tool', async () => {
  process.env.ASKEDITOR_API_KEY = 'test-askeditor-key';
  const seen = [];
  const responses = [
    () => jsonResponse({ jsonrpc: '2.0', id: 'init', result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'AskEditor', version: 'test' } } }, { 'MCP-Session-Id': 'ask-session' }),
    () => new Response(null, { status: 202 }),
    () => jsonResponse({ jsonrpc: '2.0', id: 'list', result: { tools } }, { 'MCP-Session-Id': 'ask-session' }),
    (body) => {
      assert.equal(body.method, 'tools/call');
      assert.equal(body.params.name, 'list_projects');
      assert.deepEqual(body.params.arguments, { workspace_id: 'workspace-123' });
      return jsonResponse({ jsonrpc: '2.0', id: 'call', result: { content: [{ type: 'text', text: 'Project list' }] } }, { 'MCP-Session-Id': 'ask-session' });
    },
  ];
  mockAskEditor(responses, seen);

  const result = await callAskEditorTool('askeditor__list_projects', { workspace_id: 'workspace-123' });

  assert.equal(result.content[0].text, 'Project list');
});

test('AskEditor HTTP 401 is reported as an authentication failure instead of a generic empty catalog', async () => {
  process.env.ASKEDITOR_API_KEY = 'invalid-test-key';
  const seen = [];
  globalThis.fetch = async (url, init = {}) => {
    seen.push({ url: String(url), headers: new Headers(init.headers || {}), body: init.body || '' });
    return new Response(JSON.stringify({ error: 'Send an AskEditor API key as Authorization: Bearer ake_live_…' }), {
      status: 401,
      headers: {
        'Content-Type': 'application/json',
        'WWW-Authenticate': 'Bearer realm="askeditor", resource_metadata="https://mcp.askeditor.com/.well-known/oauth-protected-resource"',
      },
    });
  };

  const status = await getAskEditorStatus();

  assert.equal(status.configured, true);
  assert.equal(status.reachable, false);
  assert.equal(status.authenticated, false);
  assert.equal(status.http_status, 401);
  assert.match(status.error, /rejected ASKEDITOR_API_KEY/);
  assert.ok(!JSON.stringify(status).includes('invalid-test-key'));
});

test('AskEditor tools remain hidden when the API key is absent', async () => {
  delete process.env.ASKEDITOR_API_KEY;
  let called = false;
  globalThis.fetch = async () => { called = true; throw new Error('fetch should not run'); };

  const discovered = await getAskEditorTools();
  const status = await getAskEditorStatus();

  assert.deepEqual(discovered, []);
  assert.equal(status.configured, false);
  assert.equal(status.authenticated, false);
  assert.equal(called, false);
});


test('AskEditor Streamable HTTP works when the server does not issue a session ID', async () => {
  process.env.ASKEDITOR_API_KEY = 'test-askeditor-key';
  const seen = [];
  const responses = [
    () => jsonResponse({ jsonrpc: '2.0', id: 'init', result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'AskEditor', version: 'test' } } }),
    () => new Response(null, { status: 202 }),
    () => jsonResponse({ jsonrpc: '2.0', id: 'list', result: { tools } }),
  ];
  mockAskEditor(responses, seen);

  const status = await getAskEditorStatus();

  assert.equal(status.reachable, true);
  assert.equal(status.authenticated, true);
  assert.equal(status.available_tools, 2);
  assert.ok(seen.every((request) => request.headers.get('mcp-session-id') === null));
});
