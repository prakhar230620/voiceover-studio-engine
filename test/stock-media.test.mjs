import test from 'node:test';
import assert from 'node:assert/strict';
import { stockAssetFilename, stockAssetContentDisposition, parseStockByteRange, searchStockMedia } from '../lib/stock-media.mjs';

test('stock filenames are reduced to safe download names', () => {
  assert.equal(stockAssetFilename({ filename: '../../bad name.mp4' }), '.._.._bad_name.mp4');
});

test('stock content disposition is safe and supports inline preview', () => {
  assert.equal(stockAssetContentDisposition('clip one.mp4', false), 'attachment; filename="clip_one.mp4"');
  assert.equal(stockAssetContentDisposition('clip one.mp4', true), 'inline; filename="clip_one.mp4"');
});

test('Pixabay audio is rejected because the documented API has no audio search endpoint', async () => {
  await assert.rejects(
    searchStockMedia({ provider: 'pixabay', media_type: 'audio', query: 'cinematic ambience' }),
    /Use Freesound for audio/,
  );
});

test('Freesound rejects non-audio requests', async () => {
  await assert.rejects(
    searchStockMedia({ provider: 'freesound', media_type: 'video', query: 'rain' }),
    /Freesound provides audio only/,
  );
});

test('media byte ranges support explicit, open-ended and suffix ranges', () => {
  assert.deepEqual(parseStockByteRange('bytes=0-99', 1000), { start: 0, end: 99, length: 100 });
  assert.deepEqual(parseStockByteRange('bytes=100-', 1000), { start: 100, end: 999, length: 900 });
  assert.deepEqual(parseStockByteRange('bytes=-50', 1000), { start: 950, end: 999, length: 50 });
});
test('media byte ranges clamp the end and reject invalid or out-of-range requests', () => {
  assert.deepEqual(parseStockByteRange('bytes=900-1200', 1000), { start: 900, end: 999, length: 100 });
  assert.deepEqual(parseStockByteRange('bytes=1000-', 1000), { invalid: true });
  assert.deepEqual(parseStockByteRange('bytes=10-5', 1000), { invalid: true });
  assert.deepEqual(parseStockByteRange('bytes=0-1,4-5', 1000), { invalid: true });
  assert.equal(parseStockByteRange(null, 1000), null);
});
