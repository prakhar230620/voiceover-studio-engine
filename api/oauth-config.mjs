import { withNodeHandler } from '../lib/vercel-node.mjs';

export default withNodeHandler(async (request) => {
  if (request.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'Method not allowed.' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json; charset=utf-8', Allow: 'GET' },
    });
  }

  const supabaseUrl = String(process.env.SUPABASE_URL || '').trim().replace(/\/$/, '');
  const publishableKey = String(
    process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || ''
  ).trim();
  if (!supabaseUrl || !publishableKey) {
    return new Response(JSON.stringify({
      error: 'Supabase public Auth configuration is incomplete.',
      required_environment: ['SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY'],
    }), {
      status: 503,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  const allowedEmails = String(process.env.VOICEOVER_MCP_ALLOWED_EMAILS || '')
    .split(',')
    .map(value => value.trim().toLowerCase())
    .filter(Boolean);

  return new Response(JSON.stringify({ supabaseUrl, publishableKey, allowedEmails }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
});
