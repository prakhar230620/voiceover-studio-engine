import test from 'node:test';
import assert from 'node:assert/strict';
import { audioResourceResult } from '../api/mcp.mjs';

test('completed audio is returned as a downloadable MP3 resource link', () => {
  const job = { id: '123e4567-e89b-42d3-a456-426614174000', downloadUrl: 'https://voiceover.example/audio.mp3?expires=1799999999&sig=abc123', outputBytes: 98765 };
  const result = audioResourceResult(job);
  assert.equal(result.content.length, 2); assert.equal(result.content[1].type, 'resource_link');
  assert.equal(result.content[1].uri, job.downloadUrl); assert.equal(result.content[1].mimeType, 'audio/mpeg');
  assert.equal(result.content[1].name, 'voiceover-123e4567-e89b-42d3-a456-426614174000.mp3');
  assert.equal(result.content[1].size, 98765);
  const details = JSON.parse(result.content[0].text); assert.equal(details.expires_in_seconds, 900);
  assert.match(details.instruction, /do not ask the user to download and re-upload/i);
});

test('audio resource omits an unknown size', () => {
  const result = audioResourceResult({ id: '123e4567-e89b-42d3-a456-426614174000', downloadUrl: 'https://voiceover.example/audio.mp3', outputBytes: null });
  assert.equal(Object.hasOwn(result.content[1], 'size'), false);
  assert.equal(Object.hasOwn(JSON.parse(result.content[0].text), 'size_bytes'), false);
});
