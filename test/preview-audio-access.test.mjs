import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');

test('Preview share token is forwarded only to same-origin audio/API URLs', () => {
  assert.match(app, /target\.origin === location\.origin/);
  assert.match(app, /searchParams\.get\('_vercel_share'\)/);
  assert.match(app, /target\.searchParams\.set\('_vercel_share', shareToken\)/);
});

test('result player, result download and history download use Preview-authorized URLs', () => {
  assert.match(app, /link\.href = withPreviewAccess\(job\.downloadUrl\)/);
  assert.match(app, /result-download'\)\.href = withPreviewAccess\(job\.downloadUrl\)/);
  assert.match(app, /new URL\(withPreviewAccess\(job\.downloadUrl\)\)/);
});
