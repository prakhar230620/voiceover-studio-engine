export const config = { api: { bodyParser: false } };

import { withNodeHandler } from '../lib/vercel-node.mjs';
import { verifyDownload } from '../lib/core.mjs';

export function audioContentDisposition({ inline = false, id, format = 'mp3' }) {
  const safeId = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const mode = inline ? 'inline' : 'attachment';
  return `${mode}; filename="voiceover-${safeId}.mp3"`;
}

export function parseByteRange(header, size) {
  if (!header) return null;
  if (!Number.isSafeInteger(size) || size < 0) return { invalid: true };
  const match = /^bytes=(\\d*)-(\\d*)$/.exec(String(header).trim());
  if (!match || (!match[1] && !match[2]) || size === 0) return { invalid: true };
  let start;
  let end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) return { invalid: true };
    end = Math.min(end, size - 1);
  }
  return { start, end, length: end - start + 1 };
}

export function sliceReadableStream(source, start, end) {
  const reader = source.getReader();
  let position = 0;
  let finished = false;
  return new ReadableStream({
    async pull(controller) {
      try {
        while (!finished) {
          const { value, done } = await reader.read();
          if (done) {
            finished = true;
            controller.close();
            return;
          }
          const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
          const chunkStart = position;
          const chunkEnd = position + chunk.byteLength - 1;
          position += chunk.byteLength;
          if (chunkEnd < start) continue;
          if (chunkStart > end) {
            finished = true;
            await reader.cancel();
            controller.close();
            return;
          }
          const from = Math.max(0, start - chunkStart);
          const to = Math.min(chunk.byteLength, end - chunkStart + 1);
          if (to > from) controller.enqueue(chunk.slice(from, to));
          if (chunkEnd >= end) {
            finished = true;
            await reader.cancel();
            controller.close();
            return;
          }
        }
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      finished = true;
      await reader.cancel(reason);
    },
  });
}

async function handler(request) {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', { status: 405 });
  try {
    const url = new URL(request.url);
    const id = url.searchParams.get('id');
    const file = await verifyDownload(id, url.searchParams.get('expires'), url.searchParams.get('sig'));
    if (!file || !Number.isSafeInteger(file.size) || file.size < 1) {
      return new Response('Download link is invalid or expired.', { status: 403, headers: { 'Cache-Control': 'no-store' } });
    }

    const rangeHeader = request.headers.get('range');
    const range = parseByteRange(rangeHeader, file.size);
    if (range?.invalid) {
      return new Response(null, { status: 416, headers: {
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes */${file.size}`,
        'Cache-Control': 'private, no-store',
      }});
    }

    const inlinePlayback = url.searchParams.get('inline') === '1';
    const headers = {
      'Content-Type': file.contentType || 'audio/mpeg',
      'Content-Disposition': audioContentDisposition({ inline: inlinePlayback, id, format: file.format }),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    if (range) {
      headers['Content-Length'] = String(range.length);
      headers['Content-Range'] = `bytes ${range.start}-${range.end}/${file.size}`;
      return new Response(request.method === 'HEAD' ? null : sliceReadableStream(file.stream, range.start, range.end), {
        status: 206, headers,
      });
    }

    headers['Content-Length'] = String(file.size);
    return new Response(request.method === 'HEAD' ? null : file.stream, { status: 200, headers });
  } catch {
    return new Response('Unable to retrieve this file.', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
}

export default withNodeHandler(handler);
