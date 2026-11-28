export const config = { api: { bodyParser: false } };

import { withNodeHandler } from '../lib/vercel-node.mjs';
import { verifyDownload } from '../lib/core.mjs';

export function audioContentDisposition({ inline = false, id, format = 'mp3' }) {
  const safeId = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const safeFormat = String(format || 'mp3').toLowerCase() === 'mp3' ? 'mp3' : 'mp3';
  const mode = inline ? 'inline' : 'attachment';
  return `${mode}; filename="voiceover-${safeId}.${safeFormat}"`;
}

async function handler(request) {
  if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
  try {
    const url = new URL(request.url);
    const id = url.searchParams.get('id');
    const file = await verifyDownload(id, url.searchParams.get('expires'), url.searchParams.get('sig'));
    if (!file) return new Response('Download link is invalid or expired.', { status: 403, headers: { 'Cache-Control': 'no-store' } });
    const ext = file.format || 'mp3';
    const inlinePlayback = url.searchParams.get('inline') === '1';
    return new Response(file.stream, { status: 200, headers: {
      'Content-Type': file.contentType || 'audio/mpeg',
      'Content-Disposition': audioContentDisposition({ inline: inlinePlayback, id, format: ext }),
      'Content-Length': file.size ? String(file.size) : undefined,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    }});
  } catch {
    return new Response('Unable to retrieve this file.', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
}

export default withNodeHandler(handler);
