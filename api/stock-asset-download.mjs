export const config = { api: { bodyParser: false } };

import { withNodeHandler } from '../lib/vercel-node.mjs';
import { verifyStockAssetDownload, stockAssetFilename, stockAssetContentDisposition } from '../lib/stock-media.mjs';

function parseByteRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(size) || size < 1) return { invalid: true };
  let start, end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix < 1) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) return { invalid: true };
    end = Math.min(end, size - 1);
  }
  return { start, end, length: end - start + 1 };
}

async function handler(request) {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', { status: 405 });
  const url = new URL(request.url);
  try {
    const file = await verifyStockAssetDownload(
      url.searchParams.get('id'),
      url.searchParams.get('expires'),
      url.searchParams.get('sig'),
    );
    if (!file || !file.buffer || !Number.isSafeInteger(file.buffer.length) || file.buffer.length < 1) {
      return new Response('Stock media link is invalid or expired.', { status: 403, headers: { 'Cache-Control': 'no-store' } });
    }
    const range = parseByteRange(request.headers.get('range'), file.buffer.length);
    if (range?.invalid) {
      return new Response(null, {
        status: 416,
        headers: {
          'Content-Range': 'bytes */' + file.buffer.length,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'private, no-store',
        },
      });
    }
    const inline = url.searchParams.get('inline') === '1';
    const headers = {
      'Content-Type': file.contentType,
      'Content-Disposition': stockAssetContentDisposition(stockAssetFilename(file.asset), inline),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes',
    };
    if (range) {
      const body = file.buffer.subarray(range.start, range.end + 1);
      headers['Content-Length'] = String(range.length);
      headers['Content-Range'] = 'bytes ' + range.start + '-' + range.end + '/' + file.buffer.length;
      return new Response(request.method === 'HEAD' ? null : body, { status: 206, headers });
    }
    headers['Content-Length'] = String(file.buffer.length);
    return new Response(request.method === 'HEAD' ? null : file.buffer, { status: 200, headers });
  } catch (error) {
    console.error('Stock asset download failed:', String(error && error.message || error).slice(0, 220));
    return new Response('Unable to retrieve this stock asset.', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
}
export default withNodeHandler(handler);
