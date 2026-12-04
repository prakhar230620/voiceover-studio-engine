import { createRemoteJWKSet, jwtVerify } from 'jose';

export const MCP_OAUTH_SCOPES = Object.freeze([
  'openid',
  'profile',
  'email',
  'offline_access',
]);

let cachedJwksIssuer = '';
let cachedJwks = null;

function readAuthKitIssuer() {
  const configured = String(process.env.WORKOS_AUTHKIT_DOMAIN || '').trim();
  if (!configured) return null;

  let parsed;
  try {
    parsed = new URL(configured.includes('://') ? configured : `https://${configured}`);
  } catch {
    return null;
  }

  // AuthKit issuer values are HTTPS origins, not arbitrary URLs.
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }

  return parsed.origin;
}

export function getWorkOSMcpConfig(requestUrl) {
  const issuer = readAuthKitIssuer();
  if (!issuer) return null;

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
      .map((value) => value.trim())
      .filter(Boolean),
  );

  return { issuer, resource, allowedSubjects };
}

export function getWorkOSProtectedResourceMetadata(requestUrl) {
  const config = getWorkOSMcpConfig(requestUrl);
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
  cachedJwks = createRemoteJWKSet(new URL('/oauth2/jwks', issuer));
  return cachedJwks;
}

/**
 * Verify an AuthKit-issued user access token for this exact MCP resource.
 * The subject allowlist is mandatory because this service uses one shared
 * Voiceover Studio account and must not be opened to arbitrary AuthKit users.
 */
export async function verifyWorkOSAccessToken(token, requestUrl) {
  const config = getWorkOSMcpConfig(requestUrl);
  if (!config) return { ok: false, reason: 'oauth_not_configured' };
  if (!config.allowedSubjects.size) return { ok: false, reason: 'subject_allowlist_not_configured' };
  if (typeof token !== 'string' || !token.trim()) return { ok: false, reason: 'missing_token' };

  let payload;
  try {
    ({ payload } = await jwtVerify(token, getJwks(config.issuer), {
      issuer: config.issuer,
      audience: config.resource,
      clockTolerance: 5,
    }));
  } catch {
    return { ok: false, reason: 'invalid_token' };
  }

  if (
    typeof payload.sub !== 'string' ||
    !payload.sub ||
    payload.sub_profile === 'ai_agent'
  ) {
    return { ok: false, reason: 'invalid_subject' };
  }

  if (!config.allowedSubjects.has(payload.sub)) {
    return { ok: false, reason: 'subject_not_allowed' };
  }

  return { ok: true, subject: payload.sub };
}
