import test from 'node:test';
import assert from 'node:assert/strict';

import { audioContentDisposition, parseByteRange, sliceReadableStream } from '../api/download.mjs';
import { resolvePublicDownloadBase } from '../lib/core.mjs';
import { resolvePublicDownloadBase } from '../lib/core.mjs';

test('generated MP3 defaults to attachment download', () => {
  assert.equal(
    audioContentDisposition({ id: '123e4567-e89b-42d3-a456-426614174000', format: 'mp3' }),
    'attachment; filename="voiceover-123e4567-e89b-42d3-a456-426614174000.mp3"',
  );
});

test('in-app audio playback uses inline content disposition', () => {
  assert.equal(
    audioContentDisposition({ inline: true, id: '123e4567-e89b-42d3-a456-426614174000', format: 'mp3' }),
    'inline; filename="voiceover-123e4567-e89b-42d3-a456-426614174000.mp3"',
  );
});

test('download filename strips unexpected characters', () => {
  assert.equal(
    audioContentDisposition({ inline: true, id: '../bad name?x', format: 'mp3' }),
    'inline; filename="voiceover-badnamex.mp3"',
  );
});

test('byte ranges support normal, open-ended and suffix requests', () => {
  assert.deepEqual(parseByteRange('bytes=0-99', 1000), { start: 0, end: 99, length: 100 });
  assert.deepEqual(parseByteRange('bytes=500-', 1000), { start: 500, end: 999, length: 500 });
  assert.deepEqual(parseByteRange('bytes=-100', 1000), { start: 900, end: 999, length: 100 });
});

test('byte ranges reject malformed, multi-range and unsatisfiable requests', () => {
  assert.deepEqual(parseByteRange('bytes=1000-', 1000), { invalid: true });
  assert.deepEqual(parseByteRange('bytes=10-2', 1000), { invalid: true });
  assert.deepEqual(parseByteRange('bytes=0-1,4-5', 1000), { invalid: true });
});

test('range stream returns only the requested bytes across chunk boundaries', async () => {
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([0, 1, 2]));
      controller.enqueue(new Uint8Array([3, 4, 5, 6]));
      controller.enqueue(new Uint8Array([7, 8]));
      controller.close();
    },
  });
  const result = new Uint8Array(await new Response(sliceReadableStream(source, 2, 6)).arrayBuffer());
  assert.deepEqual([...result], [2, 3, 4, 5, 6]);
});

test('MCP download links use the public production host from protected Preview deployments', () => {
  assert.equal(resolvePublicDownloadBase({
    VERCEL_ENV: 'preview',
    VERCEL_URL: 'voiceover-studio-engine-preview.vercel.app',
    VERCEL_PROJECT_PRODUCTION_URL: 'voiceover-studio-engine-lilac.vercel.app',
  }), 'https://voiceover-studio-engine-lilac.vercel.app');
});

test('MCP download links accept an explicit public base URL override', () => {
  assert.equal(resolvePublicDownloadBase({
    VERCEL_ENV: 'preview',
    VERCEL_URL: 'preview.vercel.app',
    VOICEOVER_PUBLIC_BASE_URL: 'https://media.example.com/path',
  }), 'https://media.example.com');
});

test('MCP download links use the public production host from protected Preview deployments', () => {
  assert.equal(resolvePublicDownloadBase({ VERCEL_ENV: 'preview', VERCEL_URL: 'preview.vercel.app', VERCEL_PROJECT_PRODUCTION_URL: 'voiceover-studio-engine-lilac.vercel.app' }), 'https://voiceover-studio-engine-lilac.vercel.app');
});

test('MCP download links accept an explicit public base URL override', () => {
  assert.equal(resolvePublicDownloadBase({ VERCEL_ENV: 'preview', VERCEL_URL: 'preview.vercel.app', VOICEOVER_PUBLIC_BASE_URL: 'https://media.example.com/path' }), 'https://media.example.com');
});
