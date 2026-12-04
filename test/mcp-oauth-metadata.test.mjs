import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';

process.env.WORKOS_AUTHKIT_DOMAIN = 'https://voiceover-test.authkit.app';
process.env.VOICEOVER_MCP_RESOURCE_URL = 'https://voiceover-test.example/api/mcp';
process.env.VOICEOVER_MCP_ALLOWED_SUBJECTS = 'user_owner_123';

const { default: handler } = await import('../api/oauth-protected-resource.mjs');

async function getMetadata() {
  const chunks = [];
  const headersOut = {};
  const req = Readable.from([]);
  req.method = 'GET';
  req.url = '/.well-known/oauth-protected-resource';
  req.headers = {
    host: 'voiceover-test.example',
    'x-forwarded-proto': 'https',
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
  return {
    status: res.statusCode,
    headers: headersOut,
    body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
  };
}

test('protected resource discovery advertises the exact MCP URL and AuthKit issuer', async () => {
  const result = await getMetadata();
  assert.equal(result.status, 200);
  assert.equal(result.body.resource, 'https://voiceover-test.example/api/mcp');
  assert.deepEqual(result.body.authorization_servers, ['https://voiceover-test.authkit.app']);
  assert.deepEqual(result.body.bearer_methods_supported, ['header']);
  assert.ok(result.body.scopes_supported.includes('offline_access'));
});
