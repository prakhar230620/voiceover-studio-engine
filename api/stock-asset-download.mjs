export const config = { api: { bodyParser: false } };

import { withNodeHandler } from '../lib/vercel-node.mjs';
import { verifyStockAssetDownload, stockAssetFilename, stockAssetContentDisposition } from '../lib/stock-media.mjs';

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
    const inline = url.searchParams.get('inline') === '1';
    return new Response(request.method === 'HEAD' ? null : file.buffer, {
      status: 200,
      headers: {
        'Content-Type': file.contentType,
        'Content-Length': String(file.buffer.length),
        'Content-Disposition': stockAssetContentDisposition(stockAssetFilename(file.asset), inline),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Accept-Ranges': 'none',
      },
    });
  } catch (error) {
    console.error('Stock asset download failed:', String(error && error.message || error).slice(0, 220));
    return new Response('Unable to retrieve this stock asset.', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
}
export default withNodeHandler(handler);
