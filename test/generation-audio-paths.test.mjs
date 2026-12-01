import test from 'node:test';
import assert from 'node:assert/strict';
import { generationAudioPaths } from '../lib/core.mjs';
const id = '123e4567-e89b-42d3-a456-426614174000';

test('cleanup includes all chunk keys, including chunks not yet recorded in parts', () => {
  assert.deepEqual(generationAudioPaths(id, { totalChunks: 3, parts: ['foreign/path.mp3'] }), [
    `voiceover/v2/audio/${id}/part-001.mp3`, `voiceover/v2/audio/${id}/part-002.mp3`, `voiceover/v2/audio/${id}/part-003.mp3`,
  ]);
});

test('cleanup includes a safe legacy assembled MP3', () => {
  assert.deepEqual(generationAudioPaths(id, { totalChunks: 1, finalPath: `voiceover/final/${id}.mp3` }), [
    `voiceover/v2/audio/${id}/part-001.mp3`, `voiceover/final/${id}.mp3`,
  ]);
});

test('cleanup rejects invalid IDs and excessive chunk counts', () => {
  assert.throws(() => generationAudioPaths('not-a-uuid', { totalChunks: 1 }), /Invalid generation ID/);
  assert.throws(() => generationAudioPaths(id, { totalChunks: 181 }), /chunk metadata is invalid/);
});

test('cleanup ignores unsafe legacy object paths', () => {
  assert.deepEqual(generationAudioPaths(id, { totalChunks: 0, finalPath: `voiceover/../foreign/${id}.mp3` }), []);
});
