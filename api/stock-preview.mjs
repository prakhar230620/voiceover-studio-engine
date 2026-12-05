export const config = { api: { bodyParser: false } };

import { withNodeHandler } from '../lib/vercel-node.mjs';
import { verifyStockPreview } from '../lib/stock-media.mjs';

async function handler(request) {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', { status: 405 });
  const url = new URL(request.url);
  try {
    const preview = await verifyStockPreview(
      url.searchParams.get('src'),
      url.searchParams.get('expires'),
      url.searchParams.get('sig'),
    );
    if (!preview || !preview.buffer?.length) {
      return new Response('Preview URL is invalid, unavailable or expired.', {
        status: 404, headers: { 'Cache-Control': 'no-store' },
      });
    }
    return new Response(request.method === 'HEAD' ? null : preview.buffer, {
      status: 200,
      headers: {
        'Content-Type': preview.contentType,
        'Content-Length': String(preview.buffer.length),
        'Content-Disposition': 'inline',
        'Cache-Control': 'private, max-age=300',
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin',
      },
    });
  } catch (error) {
    console.error('Stock preview failed:', String(error?.message || error).slice(0, 160));
    return new Response('Unable to load this stock preview.', { status: 502, headers: { 'Cache-Control': 'no-store' } });
  }
}
export default withNodeHandler(handler);
