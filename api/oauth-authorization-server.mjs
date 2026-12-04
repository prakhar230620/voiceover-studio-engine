import { withNodeHandler } from '../lib/vercel-node.mjs';
import { getWorkOSMcpConfig } from '../lib/mcp-auth.mjs';

export default withNodeHandler(async (request) => {
  if (request.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'Method not allowed.' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json; charset=utf-8', Allow: 'GET' },
    });
  }

  const config = getWorkOSMcpConfig(request.url);
  if (!config) {
    return new Response(JSON.stringify({ error: 'MCP OAuth is not configured.' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  try {
    const upstream = await fetch(new URL('/.well-known/oauth-authorization-server', config.issuer), {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });

    if (!upstream.ok) {
      return new Response(JSON.stringify({ error: 'AuthKit authorization metadata is temporarily unavailable.' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    const metadata = await upstream.json();
    return new Response(JSON.stringify(metadata), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
        'Access-Control-Allow-Origin': '*',
      },
    });
  } catch {
    return new Response(JSON.stringify({ error: 'Could not retrieve AuthKit authorization metadata.' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
});
