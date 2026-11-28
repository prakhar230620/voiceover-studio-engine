import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MAX_REQUEST_BYTES = 50 * 1024 * 1024;

/**
 * Adapt a Web Request/Response route to Vercel's Node.js (req, res) function API.
 * Buffer the bounded incoming body before constructing the Fetch Request. This
 * avoids a hanging Web Readable adapter on Vercel's IncomingMessage stream.
 */
export function withNodeHandler(webHandler) {
  return async function vercelNodeHandler(req, res) {
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers || {})) {
        if (value === undefined) continue;
        headers.set(name, Array.isArray(value) ? value.join(', ') : String(value));
      }

      const method = String(req.method || 'GET').toUpperCase();
      const host = headers.get('x-forwarded-host') || headers.get('host') || 'localhost';
      const protocol = headers.get('x-forwarded-proto') || 'https';
      const url = new URL(req.url || '/', `${protocol}://${host}`);
      const init = { method, headers };

      if (method !== 'GET' && method !== 'HEAD') {
        const declaredLength = Number(headers.get('content-length') || 0);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
          res.statusCode = 413;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(JSON.stringify({ error: 'Request body exceeds the 50 MB limit.' }));
          return;
        }

        const chunks = [];
        let totalBytes = 0;
        for await (const chunk of req) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += bytes.length;
          if (totalBytes > MAX_REQUEST_BYTES) {
            res.statusCode = 413;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store');
            res.end(JSON.stringify({ error: 'Request body exceeds the 50 MB limit.' }));
            req.destroy?.();
            return;
          }
          chunks.push(bytes);
        }
        init.body = Buffer.concat(chunks, totalBytes);
      }

      const request = new Request(url, init);
      const response = await webHandler(request);

      res.statusCode = response.status;
      response.headers.forEach((value, name) => res.setHeader(name, value));

      if (!response.body) {
        res.end();
        return;
      }

      const stream = Readable.fromWeb(response.body);
      await pipeline(stream, res);
    } catch (error) {
      if (res.headersSent || res.writableEnded) {
        res.destroy(error);
        return;
      }
      res.statusCode = error?.status === 413 ? 413 : 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify({ error: error?.status === 413 ? 'Request body exceeds the 50 MB limit.' : 'Internal server error' }));
    }
  };
}
