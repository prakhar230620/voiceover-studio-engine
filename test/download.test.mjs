import test from 'node:test';
import assert from 'node:assert/strict';

import { audioContentDisposition } from '../api/download.mjs';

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
