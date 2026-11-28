import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { withNodeHandler } from '../lib/vercel-node.mjs';

function mockResponse() {
  const chunks = [];
  const headers = {};
  const res = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  res.statusCode = 200;
  res.headersSent = false;
  res.setHeader = (name, value) => { headers[name.toLowerCase()] = String(value); };
  res.getHeader = (name) => headers[String(name).toLowerCase()];
  res.removeHeader = (name) => { delete headers[String(name).toLowerCase()]; };
  res.on('pipe', () => { res.headersSent = true; });
  return { res, chunks, headers };
}

function mockRequest(body, extraHeaders = {}) {
  const req = Readable.from(body === null ? [] : [Buffer.from(body)]);
  req.method = 'POST';
  req.url = '/api/mcp';
  req.headers = { host: 'voiceover-test.local', ...extraHeaders };
  return req;
}

test('Vercel Node adapter consumes POST bodies and completes the response', async () => {
  const handler = withNodeHandler(async (request) => {
    const body = await request.text();
    return new Response(JSON.stringify({ body }), {
      headers: { 'Content-Type': 'application/json' },
    });
  });
  const { res, chunks, headers } = mockResponse();
  await handler(mockRequest('{"jsonrpc":"2.0","method":"initialize"}', {
    'content-type': 'application/json',
    'content-length': '38',
  }), res);

  assert.equal(res.statusCode, 200);
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  assert.equal(payload.body, '{"jsonrpc":"2.0","method":"initialize"}');
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(res.writableEnded, true);
});

test('Vercel Node adapter rejects oversized declared request bodies before reading', async () => {
  const handler = withNodeHandler(async () => new Response('should not run'));
  const { res, chunks } = mockResponse();
  await handler(mockRequest('', { 'content-length': String(51 * 1024 * 1024) }), res);

  assert.equal(res.statusCode, 413);
  assert.match(Buffer.concat(chunks).toString('utf8'), /50 MB limit/);
});
