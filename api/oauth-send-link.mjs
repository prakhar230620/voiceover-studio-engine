import { withNodeHandler } from '../lib/vercel-node.mjs';

export default withNodeHandler(async (request) => {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed.' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json; charset=utf-8', Allow: 'POST' },
    });
  }

  const requestUrl = new URL(request.url);
  const origin = request.headers.get('origin');
  if (origin && origin !== requestUrl.origin) {
    return new Response(JSON.stringify({ error: 'Request origin is not allowed.' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body.' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const authorizationId = typeof body?.authorization_id === 'string'
    ? body.authorization_id.trim()
    : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || authorizationId.length < 8 || authorizationId.length > 512) {
    return new Response(JSON.stringify({ error: 'A valid email and authorization request are required.' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  const allowedEmails = new Set(
    String(process.env.VOICEOVER_MCP_ALLOWED_EMAILS || '')
      .split(',')
      .map(value => value.trim().toLowerCase())
      .filter(Boolean),
  );
  if (!allowedEmails.has(email)) {
    return new Response(JSON.stringify({ error: 'This email is not authorized for Voiceover Studio.' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  const supabaseUrl = String(process.env.SUPABASE_URL || '').trim().replace(/\/$/, '');
  const publishableKey = String(
    process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || ''
  ).trim();
  if (!supabaseUrl || !publishableKey) {
    return new Response(JSON.stringify({ error: 'Supabase public Auth configuration is incomplete.' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  const redirectTo = new URL('/oauth/consent', requestUrl.origin);
  redirectTo.searchParams.set('authorization_id', authorizationId);
  const otpUrl = new URL('/auth/v1/otp', supabaseUrl);
  otpUrl.searchParams.set('redirect_to', redirectTo.href);

  try {
    const response = await fetch(otpUrl, {
      method: 'POST',
      headers: {
        apikey: publishableKey,
        Authorization: `Bearer ${publishableKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email, create_user: true }),
    });
    if (!response.ok) {
      return new Response(JSON.stringify({ error: 'Supabase could not send the sign-in link. Check the Email provider and Auth email limits.' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  } catch {
    return new Response(JSON.stringify({ error: 'Could not contact Supabase Auth.' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
});
