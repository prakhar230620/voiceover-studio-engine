import test from 'node:test';
import assert from 'node:assert/strict';
import { stockAssetFilename, stockAssetContentDisposition, parseStockByteRange, createStockZipArchive, importStockAssetsBatch, createStockMediaBundle, isValidCanvaUploadUrl, searchStockMedia } from '../lib/stock-media.mjs';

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

test('stock media ZIP contains real file bytes plus valid ZIP directory records', () => {
  const zip = createStockZipArchive([
    { name: 'media/test-image.jpg', data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) },
    { name: 'ATTRIBUTION.txt', data: Buffer.from('Creator: Example', 'utf8') },
  ]);
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.equal(zip.includes(Buffer.from('media/test-image.jpg')), true);
  assert.equal(zip.includes(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), true);
  assert.equal(zip.includes(Buffer.from('ATTRIBUTION.txt')), true);
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
  assert.equal(zip.readUInt16LE(zip.length - 12), 2);
});
test('stock ZIP builder normalizes unsafe archive paths', () => {
  const zip = createStockZipArchive([{ name: '../../evil.mp4', data: Buffer.from('media') }]);
  assert.equal(zip.includes(Buffer.from('evil.mp4')), true);
  assert.equal(zip.includes(Buffer.from('../../evil.mp4')), false);
});

test('batch import requires between one and twelve selected assets', async () => {
  await assert.rejects(importStockAssetsBatch({ items: [] }), /between 1 and 12/);
  await assert.rejects(importStockAssetsBatch({ items: new Array(13).fill({ provider: 'pixabay', media_type: 'image', asset_id: '123' }) }), /between 1 and 12/);
});
test('media pack requires one to twelve saved asset IDs', async () => {
  await assert.rejects(createStockMediaBundle({ asset_ids: [] }), /between 1 and 12/);
  await assert.rejects(createStockMediaBundle({ asset_ids: ['a', 'a'] }), /not contain duplicates/);
});

test('Canva transfer only accepts secure one-time upload URLs from Canva', () => {
  assert.equal(isValidCanvaUploadUrl('https://www.canva.com/upload/one-time-token'), true);
  assert.equal(isValidCanvaUploadUrl('https://www.canva.com:443/upload/one-time-token'), true);
  assert.equal(isValidCanvaUploadUrl('http://www.canva.com/upload/token'), false);
  assert.equal(isValidCanvaUploadUrl('https://canva.com/upload/token'), false);
  assert.equal(isValidCanvaUploadUrl('https://evil.example/upload/token'), false);
  assert.equal(isValidCanvaUploadUrl('https://www.canva.com.evil.example/upload/token'), false);
  assert.equal(isValidCanvaUploadUrl('https://user@www.canva.com/upload/token'), false);
  assert.equal(isValidCanvaUploadUrl('https://www.canva.com/'), false);
});
test('Canva transfer batch requires between one and twelve upload URLs', async () => {
  const { transferStockAssetsToCanva } = await import('../lib/stock-media.mjs');
  await assert.rejects(transferStockAssetsToCanva({ items: [] }), /between 1 and 12/);
  await assert.rejects(transferStockAssetsToCanva({ items: new Array(13).fill({ asset_id: '123', upload_url: 'https://www.canva.com/upload/token' }) }), /between 1 and 12/);
});
