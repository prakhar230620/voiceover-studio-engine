import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';

process.env.VOICEOVER_STUDIO_AGENT_TOKEN = 'agent-test-token-12345678901234567890';
process.env.WORKOS_AUTHKIT_DOMAIN = 'https://voiceover-test.authkit.app';
process.env.VOICEOVER_MCP_RESOURCE_URL = 'https://voiceover-test.example/api/mcp';
process.env.VOICEOVER_MCP_ALLOWED_SUBJECTS = 'user_owner_123';
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SECRET_KEY;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

const { default: handler } = await import('../api/mcp.mjs');

async function requestMcp({ body, token }) {
  const chunks = [];
  const headersOut = {};
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.method = 'POST';
  req.url = '/api/mcp';
  req.headers = {
    host: 'voiceover-test.example',
    'x-forwarded-proto': 'https',
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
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
  const raw = Buffer.concat(chunks).toString('utf8');
  return {
    status: res.statusCode,
    headers: headersOut,
    body: raw ? JSON.parse(raw) : null,
  };
}

test('OAuth-enabled MCP allows unauthenticated protocol initialization', async () => {
  const result = await requestMcp({
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'chatgpt-test', version: '1.0' } },
    },
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.result.serverInfo.name, 'voiceover-studio-engine');
});

test('OAuth-enabled MCP advertises OAuth security schemes on every tool', async () => {
  const result = await requestMcp({
    body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  });
  assert.equal(result.status, 200);
  assert.ok(result.body.result.tools.length > 0);
  for (const tool of result.body.result.tools) {
    assert.deepEqual(tool._meta.securitySchemes, [{
      type: 'oauth2',
      scopes: ['openid', 'profile', 'email', 'offline_access'],
    }]);
  }
});

test('unauthenticated tool calls return the ChatGPT OAuth linking challenge', async () => {
  const result = await requestMcp({
    body: {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_voices', arguments: {} },
    },
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.result.isError, true);
  const challenges = result.body.result._meta['mcp/www_authenticate'];
  assert.equal(challenges.length, 1);
  assert.match(challenges[0], /resource_metadata="https:\/\/voiceover-test\.example\/.well-known\/oauth-protected-resource"/);
  assert.match(result.headers['www-authenticate'], /resource_metadata=/);
});

test('legacy Claude agent token still reaches the MCP tool handler with OAuth enabled', async () => {
  const result = await requestMcp({
    token: process.env.VOICEOVER_STUDIO_AGENT_TOKEN,
    body: {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'not_a_real_tool', arguments: {} },
    },
  });
  assert.equal(result.status, 200);
  assert.match(result.body.result.content[0].text, /Unknown tool/);
  assert.doesNotMatch(result.body.result.content[0].text, /Unauthorized/);
});
