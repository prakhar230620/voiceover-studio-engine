export const config = { api: { bodyParser: false } };

import { withNodeHandler } from '../lib/vercel-node.mjs';
import { verifyDownload } from '../lib/core.mjs';

async function handler(request) {
  if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
  try {
    const url = new URL(request.url);
    const file = await verifyDownload(url.searchParams.get('id'), url.searchParams.get('expires'), url.searchParams.get('sig'));
    if (!file) return new Response('Download link is invalid or expired.', { status: 403, headers: { 'Cache-Control': 'no-store' } });
    const ext = file.format || 'mp3';
    return new Response(file.buffer, { status: 200, headers: {
      'Content-Type': file.contentType,
      'Content-Disposition': `attachment; filename="voiceover-${url.searchParams.get('id')}.${ext}"`,
      'Content-Length': file.size ? String(file.size) : undefined,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    }});
  } catch {
    return new Response('Unable to retrieve this file.', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
}

export default withNodeHandler(handler);
