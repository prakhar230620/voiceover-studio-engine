export const config = { api: { bodyParser: false } };

import { withNodeHandler } from '../lib/vercel-node.mjs';
import { verifyVideoDownload } from '../lib/video.mjs';

function contentDisposition(filename) {
  const safe = String(filename || 'video.mp4').replace(/[^a-zA-Z0-9_.() -]/g, '_').slice(0, 120) || 'video.mp4';
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${safe}"; filename*=UTF-8''${encoded}`;
}

async function handler(request) {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', { status: 405 });
  const url = new URL(request.url);
  try {
    const file = await verifyVideoDownload(
      url.searchParams.get('id'),
      url.searchParams.get('expires'),
      url.searchParams.get('sig'),
    );
    if (!file || !Number.isSafeInteger(file.size) || file.size < 1) {
      return new Response('Video download link is invalid or expired.', {
        status: 403, headers: { 'Cache-Control': 'no-store' },
      });
    }
    return new Response(request.method === 'HEAD' ? null : file.bytes, {
      status: 200,
      headers: {
        'Content-Type': file.contentType,
        'Content-Length': String(file.size),
        'Content-Disposition': contentDisposition(file.filename),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Accept-Ranges': 'none',
      },
    });
  } catch (error) {
    console.error('Video download failed:', String(error?.message || error).slice(0, 220));
    return new Response('Unable to retrieve this video.', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
}

export default withNodeHandler(handler);
