import test from 'node:test';
import assert from 'node:assert/strict';
import { generationAudioPaths, isGeneratedStorageCleanupPath } from '../lib/core.mjs';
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


test('bulk generated-storage cleanup allowlist includes only generated audio, job records and jobs index', () => {
  assert.equal(isGeneratedStorageCleanupPath(`voiceover/v2/audio/${id}/part-001.mp3`), true);
  assert.equal(isGeneratedStorageCleanupPath(`voiceover/v2/audio/${id}/part-001.mp3.meta.json`), true);
  assert.equal(isGeneratedStorageCleanupPath(`voiceover/v2/jobs/${id}.json`), true);
  assert.equal(isGeneratedStorageCleanupPath(`voiceover/v2/jobs/${id}.json.meta.json`), true);
  assert.equal(isGeneratedStorageCleanupPath('voiceover/v2/metadata/jobs.json'), true);
  assert.equal(isGeneratedStorageCleanupPath('voiceover/v2/metadata/jobs.json.meta.json'), true);
  assert.equal(isGeneratedStorageCleanupPath(`voiceover/final/${id}.mp3`), true);
  assert.equal(isGeneratedStorageCleanupPath('voiceover/v2/metadata/voices.json'), false);
  assert.equal(isGeneratedStorageCleanupPath('voiceover/v2/references/' + id + '/sample.wav'), false);
  assert.equal(isGeneratedStorageCleanupPath('voiceover/v2/stock/cache/' + 'a'.repeat(64) + '.json'), false);
  assert.equal(isGeneratedStorageCleanupPath('voiceover/v2/stock/assets/' + id + '/manifest.json'), false);
  assert.equal(isGeneratedStorageCleanupPath('voiceover/v2/audio/not-a-uuid/part-001.mp3'), false);
});
