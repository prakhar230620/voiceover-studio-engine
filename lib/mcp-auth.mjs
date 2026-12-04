import { createRemoteJWKSet, jwtVerify } from 'jose';

export const MCP_OAUTH_SCOPES = Object.freeze([
  'openid',
  'email',
  'profile',
  'offline_access',
]);

let cachedJwksIssuer = '';
let cachedJwks = null;

function readSupabaseUrl() {
  const configured = String(process.env.SUPABASE_URL || '').trim();
  if (!configured) return null;
  try {
    const parsed = new URL(configured);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function getSupabaseMcpConfig(requestUrl) {
  const supabaseUrl = readSupabaseUrl();
  if (!supabaseUrl) return null;

  let resource;
  const configuredResource = String(process.env.VOICEOVER_MCP_RESOURCE_URL || '').trim();
  if (configuredResource) {
    try {
      const parsed = new URL(configuredResource);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) return null;
      resource = parsed.href;
    } catch {
      return null;
    }
  } else {
    try {
      resource = new URL('/api/mcp', requestUrl).href;
    } catch {
      return null;
    }
  }

  const allowedSubjects = new Set(
    String(process.env.VOICEOVER_MCP_ALLOWED_SUBJECTS || '')
      .split(',')
      .map(value => value.trim())
      .filter(Boolean),
  );
  const allowedEmails = new Set(
    String(process.env.VOICEOVER_MCP_ALLOWED_EMAILS || '')
      .split(',')
      .map(value => value.trim().toLowerCase())
      .filter(Boolean),
  );

  return {
    supabaseUrl,
    issuer: `${supabaseUrl}/auth/v1`,
    resource,
    allowedSubjects,
    allowedEmails,
  };
}

export function getSupabaseProtectedResourceMetadata(requestUrl) {
  const config = getSupabaseMcpConfig(requestUrl);
  if (!config) return null;
  return {
    resource: config.resource,
    authorization_servers: [config.issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: [...MCP_OAUTH_SCOPES],
  };
}

function getJwks(issuer) {
  if (cachedJwks && cachedJwksIssuer === issuer) return cachedJwks;
  cachedJwksIssuer = issuer;
  cachedJwks = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));
  return cachedJwks;
}

/**
 * Validate a Supabase Auth user access token.
 * The allowlist is mandatory because Voiceover Studio is currently a shared,
 * single-owner data store; OAuth must never grant access to arbitrary signups.
 */
export async function verifySupabaseAccessToken(token, requestUrl) {
  const config = getSupabaseMcpConfig(requestUrl);
  if (!config) return { ok: false, reason: 'oauth_not_configured' };
  if (!config.allowedSubjects.size && !config.allowedEmails.size) {
    return { ok: false, reason: 'allowlist_not_configured' };
  }
  if (typeof token !== 'string' || !token.trim()) return { ok: false, reason: 'missing_token' };

  let payload;
  try {
    ({ payload } = await jwtVerify(token, getJwks(config.issuer), {
      issuer: config.issuer,
      audience: 'authenticated',
      clockTolerance: 5,
    }));
  } catch {
    return { ok: false, reason: 'invalid_token' };
  }

  if (
    payload.role !== 'authenticated' ||
    typeof payload.sub !== 'string' ||
    !payload.sub ||
    payload.is_anonymous === true
  ) {
    return { ok: false, reason: 'invalid_subject' };
  }

  const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
  const subjectAllowed = config.allowedSubjects.has(payload.sub);
  const emailAllowed = email && config.allowedEmails.has(email);
  if (!subjectAllowed && !emailAllowed) {
    return { ok: false, reason: 'subject_not_allowed' };
  }

  return { ok: true, subject: payload.sub, email };
}
