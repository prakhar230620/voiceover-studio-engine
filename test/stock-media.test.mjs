import test from 'node:test';
import assert from 'node:assert/strict';
import { stockAssetFilename, stockAssetContentDisposition, searchStockMedia } from '../lib/stock-media.mjs';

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
