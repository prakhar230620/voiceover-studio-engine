import test from 'node:test';
import assert from 'node:assert/strict';
import { audioResourceResult, videoResourceResult, sanitizeMcpFileAttachments } from '../api/mcp.mjs';

test('completed audio returns a signed URL as text, not a file attachment', () => {
  const job = {
    id: '123e4567-e89b-42d3-a456-426614174000',
    downloadUrl: 'https://voiceover.example/audio.mp3?expires=1799999999&sig=abc123',
    outputBytes: 98765,
  };
  const result = audioResourceResult(job);
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  const details = JSON.parse(result.content[0].text);
  assert.equal(details.download_url, job.downloadUrl);
  assert.equal(details.content_type, 'audio/mpeg');
  assert.equal(details.filename, 'voiceover-123e4567-e89b-42d3-a456-426614174000.mp3');
  assert.equal(details.size_bytes, 98765);
  assert.equal(details.expires_in_seconds, 900);
  assert.equal(details.delivery_mode, 'signed_url_only');
  assert.match(details.instruction, /does not emit a file attachment/i);
  assert.equal(result.content.some(item => item.type === 'resource_link'), false);
});

test('audio result omits an unknown size', () => {
  const result = audioResourceResult({
    id: '123e4567-e89b-42d3-a456-426614174000',
    downloadUrl: 'https://voiceover.example/audio.mp3',
    outputBytes: null,
  });
  const details = JSON.parse(result.content[0].text);
  assert.equal(Object.hasOwn(details, 'size_bytes'), false);
  assert.equal(result.content.some(item => item.type === 'resource_link'), false);
});

test('video result returns its signed URL as text only', () => {
  const result = videoResourceResult({
    download_url: 'https://voiceover.example/video.mp4?sig=abc',
    filename: 'clip.mp4',
    content_type: 'video/mp4',
    size_bytes: 321,
  });
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  const details = JSON.parse(result.content[0].text);
  assert.equal(details.download_url, 'https://voiceover.example/video.mp4?sig=abc');
  assert.equal(details.delivery_mode, 'signed_url_only');
  assert.equal(result.content.some(item => item.type === 'resource_link'), false);
});

test('resource links returned by remote editor tools are downgraded to URL text', () => {
  const result = sanitizeMcpFileAttachments({
    content: [
      { type: 'text', text: 'Imported media' },
      {
        type: 'resource_link',
        uri: 'https://media.example/asset.mp4?sig=secret',
        name: 'asset.mp4',
        mimeType: 'video/mp4',
        size: 42,
      },
    ],
  });
  assert.equal(result.content.length, 2);
  assert.equal(result.content.some(item => item.type === 'resource_link'), false);
  const converted = JSON.parse(result.content[1].text);
  assert.equal(converted.download_url, 'https://media.example/asset.mp4?sig=secret');
  assert.equal(converted.filename, 'asset.mp4');
  assert.equal(converted.delivery_mode, 'signed_url_only');
});

test('resource-link sanitizer recursively catches nested attachments', () => {
  const result = sanitizeMcpFileAttachments({
    nested: [{ type: 'resource_link', uri: 'https://media.example/a.wav', name: 'a.wav' }],
  });
  assert.equal(result.nested[0].type, 'text');
  assert.match(result.nested[0].text, /https:\/\/media\.example\/a\.wav/);
});
