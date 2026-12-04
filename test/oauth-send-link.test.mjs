import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';

process.env.SUPABASE_URL = 'https://voiceover-test.supabase.co';
process.env.SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_test_key';
process.env.VOICEOVER_MCP_ALLOWED_EMAILS = 'prakharbankhede15@gmail.com';

const { default: handler } = await import('../api/oauth-send-link.mjs');

async function postLink({email, authorization_id='authz_test_12345678'}) {
  const chunks = [];
  const headersOut = {};
  const req = Readable.from([Buffer.from(JSON.stringify({email, authorization_id}))]);
  req.method = 'POST';
  req.url = '/api/oauth-send-link';
  req.headers = {
    host: 'voiceover-preview.example',
    'x-forwarded-proto': 'https',
    origin: 'https://voiceover-preview.example',
    'content-type': 'application/json',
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

test('sign-in link endpoint refuses any email outside the owner allowlist', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = async () => { fetchCalled = true; return new Response('{}'); };
  try {
    const result = await postLink({email:'intruder@example.com'});
    assert.equal(result.status,403);
    assert.equal(fetchCalled,false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('owner sign-in link is sent only to the configured email and returns to the OAuth request', async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl;
  let requestInit;
  globalThis.fetch = async (url, init) => {
    requestedUrl = new URL(url);
    requestInit = init;
    return new Response('{}', {status:200});
  };
  try {
    const result = await postLink({email:'PrakharBankhede15@gmail.com'});
    assert.equal(result.status,200);
    assert.equal(result.body.ok,true);
    assert.equal(requestedUrl.pathname,'/auth/v1/otp');
    assert.equal(requestedUrl.searchParams.get('redirect_to'),'https://voiceover-preview.example/oauth/consent?authorization_id=authz_test_12345678');
    assert.deepEqual(JSON.parse(requestInit.body),{email:'prakharbankhede15@gmail.com',create_user:true});
    assert.equal(requestInit.headers.apikey,'sb_publishable_test_key');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
