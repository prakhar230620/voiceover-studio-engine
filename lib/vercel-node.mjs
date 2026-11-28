import { Readable } from 'node:stream';

/**
 * Adapt a Web Request/Response route to Vercel's Node.js (req, res) function API.
 * API routes in this project use the Web Fetch API internally, while Vercel's
 * Node runtime expects the response to be written to ServerResponse.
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
        init.body = Readable.toWeb(req);
        init.duplex = 'half';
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
      stream.on('error', (error) => {
        if (!res.headersSent) {
          res.statusCode = 500;
        }
        res.destroy(error);
      });
      stream.pipe(res);
    } catch (error) {
      if (res.headersSent) {
        res.destroy(error);
        return;
      }
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify({ error: 'Internal server error' }));
    }
  };
}
