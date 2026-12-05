import { withNodeHandler } from '../lib/vercel-node.mjs';
import { getSupabaseProtectedResourceMetadata } from '../lib/mcp-auth.mjs';

export default withNodeHandler(async (request) => {
  if (request.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'Method not allowed.' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json; charset=utf-8', Allow: 'GET' },
    });
  }

  const metadata = getSupabaseProtectedResourceMetadata(request.url);
  if (!metadata) {
    return new Response(JSON.stringify({
      error: 'MCP OAuth is not configured.',
      required_environment: ['SUPABASE_URL'],
    }), {
      status: 503,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  return new Response(JSON.stringify(metadata), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
      'Access-Control-Allow-Origin': '*',
    },
  });
});
