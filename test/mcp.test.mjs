import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';

process.env.VOICEOVER_STUDIO_ADMIN_TOKEN = 'owner-test-token-12345678901234567890';
process.env.VOICEOVER_STUDIO_AGENT_TOKEN = 'agent-test-token-12345678901234567890';
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SECRET_KEY;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.CUTTINGFLOOR_API_KEY;
delete process.env.CUTTINGFLOOR_SYNC_API_KEY;

const { default: handler } = await import('../api/mcp.mjs');

async function requestMcp({ body, token, origin = 'https://claude.ai', protocolVersion }) {
  const chunks = [];
  const headersOut = {};
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.method = 'POST';
  req.url = '/api/mcp';
  req.headers = {
    host: 'voiceover-test.local',
    authorization: `Bearer ${token}`,
    origin,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(protocolVersion ? { 'mcp-protocol-version': protocolVersion } : {}),
  };

  const res = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  res.statusCode = 200;
  res.setHeader = (name, value) => { headersOut[name.toLowerCase()] = String(value); };
  res.getHeader = (name) => headersOut[String(name).toLowerCase()];
  res.removeHeader = (name) => { delete headersOut[String(name).toLowerCase()]; };

  const finished = once(res, 'finish');
  await handler(req, res);
  await finished;
  const text = Buffer.concat(chunks).toString('utf8');
  return {
    status: res.statusCode,
    headers: headersOut,
    body: text ? JSON.parse(text) : null,
  };
}

test('MCP initialize negotiates and returns the selected protocol version', async () => {
  const result = await requestMcp({
    token: process.env.VOICEOVER_STUDIO_AGENT_TOKEN,
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'smoke-test', version: '1.0' } },
    },
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.result.protocolVersion, '2025-11-25');
  assert.equal(result.headers['mcp-protocol-version'], '2025-11-25');
  assert.equal(result.body.result.serverInfo.name, 'voiceover-studio-engine');
});

test('MCP rejects the owner token and only accepts the dedicated agent token', async () => {
  const result = await requestMcp({
    token: process.env.VOICEOVER_STUDIO_ADMIN_TOKEN,
    body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  });
  assert.equal(result.status, 401);
  assert.match(result.body.error.message, /Unauthorized/);
});

test('MCP blocks untrusted browser origins', async () => {
  const result = await requestMcp({
    token: process.env.VOICEOVER_STUDIO_AGENT_TOKEN,
    origin: 'https://attacker.example',
    body: { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
  });
  assert.equal(result.status, 403);
  assert.match(result.body.error.message, /Origin is not allowed/);
});

test('MCP lists voiceover and Supabase storage diagnostic tools for the agent', async () => {
  const result = await requestMcp({
    token: process.env.VOICEOVER_STUDIO_AGENT_TOKEN,
    body: { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} },
  });
  assert.equal(result.status, 200);
  const names = result.body.result.tools.map((item) => item.name);
  assert.ok(names.includes('list_voices'));
  assert.ok(names.includes('generate_voiceover'));
  assert.ok(names.includes('test_storage_connection'));
  assert.ok(names.includes('download_video_from_url'));
  assert.ok(names.includes('get_video_download_url'));
  assert.ok(names.includes('search_stock_media'));
  assert.ok(names.includes('import_stock_media'));
  assert.ok(names.includes('list_stock_assets'));
  assert.ok(names.includes('get_stock_asset_download_url'));
  assert.ok(names.includes('delete_stock_asset'));
  assert.ok(names.includes('import_stock_media_batch'));
  assert.ok(names.includes('prepare_video_media_pack'));
  assert.ok(names.includes('transfer_stock_assets_to_canva'));
  assert.ok(names.includes('cuttingfloor_status'));
});

test('MCP carries a previously negotiated protocol version into tool responses', async () => {
  const result = await requestMcp({
    token: process.env.VOICEOVER_STUDIO_AGENT_TOKEN,
    protocolVersion: '2025-06-18',
    body: { jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} },
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['mcp-protocol-version'], '2025-06-18');
});
