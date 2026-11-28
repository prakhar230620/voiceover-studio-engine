import test from 'node:test';
import assert from 'node:assert/strict';

import { isSupabaseOnlyPath } from '../lib/core.mjs';

test('new voiceover records use a Supabase-native namespace', () => {
  assert.equal(isSupabaseOnlyPath('voiceover/v2/metadata/voices.json'), true);
  assert.equal(isSupabaseOnlyPath('voiceover/v2/jobs/00000000-0000-4000-8000-000000000000.json'), true);
  assert.equal(isSupabaseOnlyPath('voiceover/v2/references/profile/sample.mp3'), true);
  assert.equal(isSupabaseOnlyPath('voiceover/v2/audio/job/part-001.mp3'), true);
});

test('legacy record paths remain eligible for read-through migration and are not treated as new paths', () => {
  assert.equal(isSupabaseOnlyPath('voiceover/metadata/voices.json'), false);
  assert.equal(isSupabaseOnlyPath('voiceover/metadata/jobs.json'), false);
  assert.equal(isSupabaseOnlyPath('voiceover/references/profile/sample.mp3'), false);
  assert.equal(isSupabaseOnlyPath('voiceover/audio/job/part-001.mp3'), false);
});
