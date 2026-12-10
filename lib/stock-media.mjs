import { createHash, createHmac, randomUUID, randomBytes, createCipheriv, createDecipheriv, timingSafeEqual } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { lookup } from 'node:dns/promises';
import { isPublicAddress } from './video.mjs';

const ROOT = 'voiceover/v2/stock';
const MAX_BYTES = 45 * 1024 * 1024;
const CACHE_MS = 24 * 60 * 60 * 1000;
const HOSTS = new Set(['pixabay.com', 'cdn.pixabay.com', 'freesound.org', 'cdn.freesound.org']);
let client;

function error(message, status = 400) { const e = new Error(message); e.status = status; throw e; }
function storage() {
  const url = process.env.SUPABASE_URL || '';
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !key) error('Supabase private storage is not configured.', 503);
  if (!client) client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  return client.storage.from(process.env.SUPABASE_STORAGE_BUCKET || 'voiceover-private');
}
function sha(data) { return createHash('sha256').update(data).digest('hex'); }
function safeId(value) {
  const id = String(value || '').trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) error('Invalid stock asset ID.');
  return id;
}
function validate(provider, type) {
  if (!['pixabay', 'freesound'].includes(provider)) error('Provider must be pixabay or freesound.');
  if (!['image', 'video', 'audio'].includes(type)) error('Media type must be image, video, or audio.');
  if (provider === 'pixabay' && type === 'audio') error('Use Freesound for audio; Pixabay has no documented audio API endpoint.');
  if (provider === 'freesound' && type !== 'audio') error('Freesound provides audio only.');
}
function apiKey(name, message) {
  const value = process.env[name] || '';
  if (!value) error(message, 503);
  return value;
}
async function getJson(url, headers = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    let detail = body;
    try { detail = JSON.parse(body).detail || JSON.parse(body).message || body; } catch {}
    if (response.status === 401 && new URL(url).hostname === 'freesound.org') error('Freesound rejected the current credential (401 Invalid token). Connect your Freesound account using the OAuth2 panel below; it stores an encrypted refresh token and renews access automatically. A browser change will not fix this provider-side authentication error.', 401);
    if (response.status === 429) error('Provider API rate limit reached (429). Search is cached for 24 hours; wait for the provider limit window to reset before retrying.', 429);
    error('Provider API ' + response.status + ': ' + String(detail).slice(0, 300), 502);
  }
  return response.json();
}
async function readJson(path) {
  const { data, error: err } = await storage().download(path);
  if (err || !data) return null;
  try { return JSON.parse(await data.text()); } catch { error('Stored stock metadata is corrupt.', 500); }
}
async function write(path, value, type) {
  const { error: err } = await storage().upload(path, value, { contentType: type, cacheControl: '0', upsert: true });
  if (err) error('Supabase Storage upload failed: ' + err.message, 502);
}
async function privateStorageUrl(path, ttlSeconds = 900, filename = null) {
  const options = filename ? { download: filename } : undefined;
  const { data, error: err } = await storage().createSignedUrl(path, ttlSeconds, options);
  if (err || !data?.signedUrl) error('Could not create a private Supabase download link: ' + (err?.message || 'unknown storage error'), 502);
  return data.signedUrl;
}

async function readBinary(path) {
  const { data, error: err } = await storage().download(path);
  if (err || !data) return null;
  return { buffer: Buffer.from(await data.arrayBuffer()), contentType: data.type || 'application/octet-stream' };
}
async function remove(paths) {
  const { error: err } = await storage().remove(paths);
  if (err && Number(err.statusCode || err.status) !== 404) error('Supabase Storage delete failed: ' + err.message, 502);
}


async function listStorageFiles(prefix) {
  const bucket = storage();
  const files = [];
  async function visit(folder, depth = 0) {
    if (depth > 4) error('Stock cache cleanup stopped: unexpected folder nesting.', 500);
    for (let offset = 0; ; offset += 100) {
      const { data, error: err } = await bucket.list(folder, {
        limit: 100, offset, sortBy: { column: 'name', order: 'asc' },
      });
      if (err) error('Could not list stock cache objects: ' + err.message, 502);
      const entries = Array.isArray(data) ? data : [];
      for (const item of entries) {
        const path = folder + '/' + item.name;
        if (item.id === null) await visit(path, depth + 1);
        else {
          files.push({ path, size: Number(item.metadata?.size ?? item.size ?? 0) || 0 });
          if (files.length > 10000) error('Stock cache cleanup stopped: more than 10,000 files were found.', 413);
        }
      }
      if (entries.length < 100) break;
    }
  }
  await visit(prefix);
  return files;
}

/** Delete only cached provider search JSON; never touch imported assets or OAuth credentials. */
export async function purgeStockSearchCache() {
  const prefix = ROOT + '/cache';
  const objects = (await listStorageFiles(prefix)).filter(({ path }) =>
    /^voiceover\\/v2\\/stock\\/cache\\/[a-f0-9]{64}\\.json$/i.test(path)
  );
  const paths = objects.map(item => item.path);
  for (let offset = 0; offset < paths.length; offset += 1000) {
    const { error: err } = await storage().remove(paths.slice(offset, offset + 1000));
    if (err && Number(err.statusCode || err.status) !== 404) {
      error('Supabase Storage stock cache deletion failed: ' + err.message, 502);
    }
  }
  return { deleted: true, objects_deleted: objects.length, bytes_deleted: objects.reduce((sum, item) => sum + item.size, 0) };
}
function baseUrl() {
  const custom = process.env.VOICEOVER_PUBLIC_BASE_URL || '';
  if (custom) return custom.replace(/\/+$/, '');
  const host = process.env.VERCEL_URL || process.env.VERCEL_PROJECT_PRODUCTION_URL || '';
  return host ? 'https://' + host : '';
}
function signedUrl(id, ttl = 900) {
  const secret = process.env.VOICEOVER_DOWNLOAD_SECRET || '';
  if (secret.length < 32) error('VOICEOVER_DOWNLOAD_SECRET must contain at least 32 characters.', 503);
  const expires = Math.floor(Date.now() / 1000) + ttl;
  const sig = createHmac('sha256', secret).update('stock.' + id + '.' + expires).digest('hex');
  return baseUrl() + '/api/stock-asset-download?id=' + encodeURIComponent(id) + '&expires=' + expires + '&sig=' + sig;
}
function signedPreviewUrl(sourceUrl, ttl = 3600) {
  const secret = process.env.VOICEOVER_DOWNLOAD_SECRET || '';
  if (secret.length < 32) error('VOICEOVER_DOWNLOAD_SECRET must contain at least 32 characters.', 503);
  const encoded = Buffer.from(sourceUrl, 'utf8').toString('base64url');
  const expires = Math.floor(Date.now() / 1000) + ttl;
  const sig = createHmac('sha256', secret).update('stock-preview.' + encoded + '.' + expires).digest('hex');
  return baseUrl() + '/api/stock-preview?src=' + encodeURIComponent(encoded) + '&expires=' + expires + '&sig=' + sig;
}
function proxiedPayload(payload) {
  // Provider preview URLs are intentionally returned unchanged for temporary search previews.
  // Pixabay permits temporary result hotlinks; Freesound preview files are public preview renditions.
  return payload;
}


const FREESOUND_OAUTH_PATH = ROOT + '/oauth/token.enc.json';
function freesoundClientId() {
  return apiKey('FREESOUND_CLIENT_ID', 'FREESOUND_CLIENT_ID is not configured in Vercel Preview.');
}
function freesoundRedirectUri() {
  return apiKey('FREESOUND_REDIRECT_URI', 'FREESOUND_REDIRECT_URI is not configured in Vercel Preview.');
}
function oauthEncryptionKey() {
  const secret = process.env.VOICEOVER_DOWNLOAD_SECRET || '';
  if (secret.length < 32) error('VOICEOVER_DOWNLOAD_SECRET must contain at least 32 characters.', 503);
  return createHash('sha256').update('voiceover-freesound-oauth-v1|' + secret).digest();
}
function encryptOAuthToken(token) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', oauthEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(token), 'utf8'), cipher.final()]);
  return {
    version: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: encrypted.toString('base64'),
  };
}
function decryptOAuthToken(envelope) {
  try {
    if (!envelope || envelope.version !== 1) return null;
    const decipher = createDecipheriv('aes-256-gcm', oauthEncryptionKey(), Buffer.from(envelope.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    const raw = Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]).toString('utf8');
    return JSON.parse(raw);
  } catch {
    error('Stored Freesound OAuth credential could not be decrypted. Reconnect Freesound.', 500);
  }
}
async function readFreesoundOAuthToken() {
  const envelope = await readJson(FREESOUND_OAUTH_PATH);
  return decryptOAuthToken(envelope);
}
async function saveFreesoundOAuthToken(token) {
  const envelope = encryptOAuthToken(token);
  await write(FREESOUND_OAUTH_PATH, Buffer.from(JSON.stringify(envelope)), 'application/json');
}
export async function getFreesoundOAuthStatus() {
  const token = await readFreesoundOAuthToken();
  const connected = Boolean(token && token.accessToken && token.refreshToken && token.expiresAt > Date.now());
  return {
    connected,
    auth_method: connected ? 'oauth2' : 'api_key_or_not_connected',
    expires_at: connected ? new Date(token.expiresAt).toISOString() : null,
    auto_refresh: connected,
    api_key_configured: Boolean(process.env.FREESOUND_API_KEY),
  };
}
export async function startFreesoundOAuth() {
  const clientId = freesoundClientId();
  const redirectUri = freesoundRedirectUri();
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  await write(ROOT + '/oauth/pending/' + state + '.json', Buffer.from(JSON.stringify({
    verifier,
    redirectUri,
    createdAt: Date.now(),
    expiresAt: Date.now() + 10 * 60 * 1000,
  })), 'application/json');
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  });
  return {
    authorization_url: 'https://freesound.org/apiv2/oauth2/authorize/?' + params.toString(),
    state,
    expires_in_seconds: 600,
    redirect_uri: redirectUri,
    instructions: 'Open Freesound, authorize Voiceover Studio, copy the authorization code shown on the Freesound permission-granted page, then paste it into this dashboard.',
  };
}
export async function exchangeFreesoundOAuthCode(input = {}) {
  const state = safeId(input.state);
  const code = String(input.code || '').trim();
  if (!/^[A-Za-z0-9._~-]{8,500}$/.test(code)) error('Paste the authorization code shown by Freesound.', 400);
  const pendingPath = ROOT + '/oauth/pending/' + state + '.json';
  const pending = await readJson(pendingPath);
  if (!pending || !pending.verifier || Number(pending.expiresAt) < Date.now()) {
    error('Freesound authorization session expired. Tap Connect Freesound and authorize again.', 400);
  }
  const body = new URLSearchParams({
    client_id: freesoundClientId(),
    grant_type: 'authorization_code',
    code,
    redirect_uri: pending.redirectUri || freesoundRedirectUri(),
    code_verifier: pending.verifier,
  });
  const response = await fetch('https://freesound.org/apiv2/oauth2/access_token/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(20000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token || !payload.refresh_token) {
    const detail = String(payload.detail || payload.error_description || payload.error || 'Freesound did not issue an access token.').slice(0, 240);
    error('Freesound OAuth exchange failed: ' + detail + '. Start a new authorization and check that the registered callback URL matches.', response.status === 401 ? 401 : 400);
  }
  const expiresIn = Math.max(60, Number(payload.expires_in) || 86400);
  await saveFreesoundOAuthToken({
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expiresAt: Date.now() + expiresIn * 1000,
    scope: payload.scope || 'read',
    updatedAt: new Date().toISOString(),
  });
  await remove([pendingPath]).catch(() => {});
  return {
    connected: true,
    auth_method: 'oauth2',
    expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
    auto_refresh: true,
    message: 'Freesound connected. The server will refresh its access token automatically.',
  };
}
async function getFreesoundAccessToken() {
  let token = await readFreesoundOAuthToken();
  if (!token || !token.accessToken || !token.refreshToken) return null;
  if (Number(token.expiresAt) > Date.now() + 90_000) return token.accessToken;
  const body = new URLSearchParams({
    client_id: freesoundClientId(),
    grant_type: 'refresh_token',
    refresh_token: token.refreshToken,
  });
  const response = await fetch('https://freesound.org/apiv2/oauth2/access_token/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(20000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token || !payload.refresh_token) {
    await remove([FREESOUND_OAUTH_PATH]).catch(() => {});
    error('Freesound authorization expired or was revoked. Tap Connect Freesound and authorize again.', 401);
  }
  const expiresIn = Math.max(60, Number(payload.expires_in) || 86400);
  token = {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expiresAt: Date.now() + expiresIn * 1000,
    scope: payload.scope || token.scope || 'read',
    updatedAt: new Date().toISOString(),
  };
  await saveFreesoundOAuthToken(token);
  return token.accessToken;
}
async function freesoundRequest(url) {
  const accessToken = await getFreesoundAccessToken();
  if (accessToken) return getJson(url, { Authorization: 'Bearer ' + accessToken });
  const apiToken = apiKey('FREESOUND_API_KEY', 'Connect Freesound with OAuth2 or configure FREESOUND_API_KEY.');
  const requestUrl = new URL(url);
  requestUrl.searchParams.set('token', apiToken);
  return getJson(requestUrl.toString());
}

function equal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const aa = Buffer.from(a), bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
function normalizePixabay(hit, type) {
  if (type === 'image') return {
    asset_id: String(hit.id), provider: 'pixabay', media_type: type,
    title: String(hit.tags || 'Pixabay image').slice(0, 180), tags: hit.tags || '',
    creator: hit.user || 'Pixabay contributor', license: 'Pixabay Content License',
    source_url: hit.pageURL, preview_url: hit.webformatURL || hit.previewURL,
    preview_fallback_urls: [hit.previewURL, hit.webformatURL].filter(Boolean),
    download_url: hit.largeImageURL || hit.webformatURL,
    download_candidates: [hit.largeImageURL, hit.webformatURL].filter(Boolean),
    width: hit.imageWidth || hit.webformatWidth, height: hit.imageHeight || hit.webformatHeight,
    size_bytes: hit.imageSize || null, downloads: hit.downloads || 0,
  };
  const v = hit.videos || {};
  const rendition = v.medium && v.medium.url ? v.medium : (v.small && v.small.url ? v.small : (v.tiny && v.tiny.url ? v.tiny : v.large));
  return {
    asset_id: String(hit.id), provider: 'pixabay', media_type: type,
    title: String(hit.tags || 'Pixabay video').slice(0, 180), tags: hit.tags || '',
    creator: hit.user || 'Pixabay contributor', license: 'Pixabay Content License',
    source_url: hit.pageURL, preview_url: rendition && rendition.thumbnail,
    preview_fallback_urls: [v.medium && v.medium.thumbnail, v.small && v.small.thumbnail, v.tiny && v.tiny.thumbnail, v.large && v.large.thumbnail].filter(Boolean),
    download_url: rendition && rendition.url,
    download_candidates: [v.medium && v.medium.url, v.small && v.small.url, v.tiny && v.tiny.url].filter(Boolean),
    width: rendition && rendition.width,
    height: rendition && rendition.height, duration_seconds: Number(hit.duration) || null,
    size_bytes: rendition && rendition.size, downloads: hit.downloads || 0,
  };
}
function normalizeFreesound(hit) {
  const p = hit.previews || {};
  const previewUrls = [p['preview-hq-mp3'], p['preview-lq-mp3'], p['preview-hq-ogg'], p['preview-lq-ogg']].filter((value, index, all) => typeof value === 'string' && value.startsWith('https://') && all.indexOf(value) === index);
  const url = previewUrls[0] || null;
  return {
    asset_id: String(hit.id), provider: 'freesound', media_type: 'audio',
    title: String(hit.name || ('Freesound ' + hit.id)).slice(0, 180),
    tags: Array.isArray(hit.tags) ? hit.tags.join(', ') : '',
    creator: hit.username || 'Freesound contributor', license: hit.license || 'See source page',
    source_url: hit.url || ('https://freesound.org/s/' + hit.id + '/'),
    preview_url: url, preview_fallback_urls: previewUrls.slice(1), download_url: url, duration_seconds: Number(hit.duration) || null,
    size_bytes: Number(hit.filesize) || null, samplerate: Number(hit.samplerate) || null,
    channels: Number(hit.channels) || null,
    attribution: String(hit.name || ('Sound ' + hit.id)) + ' by ' + String(hit.username || 'Freesound contributor') + ' (' + String(hit.license || 'license shown on source page') + ')',
  };
}
async function providerSearch(input) {
  const provider = input.provider, type = input.mediaType;
  if (provider === 'pixabay') {
    const endpoint = type === 'video' ? 'https://pixabay.com/api/videos/' : 'https://pixabay.com/api/';
    const params = new URLSearchParams({
      key: apiKey('PIXABAY_API_KEY', 'PIXABAY_API_KEY is missing in Vercel.'),
      q: input.query, page: String(input.page), per_page: String(input.perPage),
      safesearch: 'true', order: input.order, ...(type === 'image' ? { image_type: 'photo' } : {}),
    });
    if (input.category) params.set('category', input.category);
    if (type === 'image' && ['horizontal', 'vertical'].includes(input.orientation)) params.set('orientation', input.orientation);
    const data = await getJson(endpoint + '?' + params);
    return {
      items: (data.hits || []).map(hit => normalizePixabay(hit, type)).filter(item => item.download_url).map(item => { const mediaUrls = item.download_candidates && item.download_candidates.length ? item.download_candidates : [item.download_url]; const safe = Object.assign({}, item); delete safe.download_url; delete safe.download_candidates; if (type === 'video') { safe.preview_media_url = mediaUrls[0] || item.download_url; safe.preview_media_fallback_urls = mediaUrls.slice(1); } return safe; }),
      total: Number(data.totalHits || data.total || 0), page: input.page, per_page: input.perPage,
      provider: provider, media_type: type,
    };
  }
  const params = new URLSearchParams({
    query: input.query,
    page: String(input.page), page_size: String(input.perPage),
    fields: 'id,name,username,license,url,previews,duration,filesize,samplerate,channels,tags',
    sort: input.order === 'latest' ? 'created_desc' : 'score',
  });
  const data = await freesoundRequest('https://freesound.org/apiv2/search/?' + params);
  return {
    items: (data.results || []).map(normalizeFreesound).filter(item => item.download_url).map(item => { const safe = Object.assign({}, item); delete safe.download_url; delete safe.download_candidates; return safe; }),
    total: Number(data.count || 0), page: input.page, per_page: input.perPage,
    provider: provider, media_type: type,
  };
}
export async function searchStockMedia(input = {}) {
  const provider = String(input.provider || '').toLowerCase();
  const mediaType = String(input.media_type || '').toLowerCase();
  validate(provider, mediaType);
  const query = String(input.query || '').trim().slice(0, 100);
  if (query.length < 2) error('Enter at least 2 characters to search stock media.');
  const page = Math.max(1, Math.min(100, Number.parseInt(input.page, 10) || 1));
  const perPage = Math.max(3, Math.min(50, Number.parseInt(input.per_page, 10) || 20));
  const order = input.order === 'latest' ? 'latest' : 'popular';
  const category = String(input.category || '').trim().toLowerCase();
  const orientation = String(input.orientation || '').trim().toLowerCase();
  const key = sha(JSON.stringify({ version: 3, provider, mediaType, query: query.toLowerCase(), page, perPage, order, category, orientation }));
  const cachePath = ROOT + '/cache/' + key + '.json';
  const cached = await readJson(cachePath);
  if (cached && cached.expiresAt > Date.now()) return Object.assign({}, proxiedPayload(cached.payload), { cached: true });
  const payload = await providerSearch({ provider, mediaType, query, page, perPage, order, category, orientation });
  await write(cachePath, Buffer.from(JSON.stringify({ expiresAt: Date.now() + CACHE_MS, payload })), 'application/json');
  return Object.assign({}, proxiedPayload(payload), { cached: false });
}
async function getProviderAsset(provider, type, assetId) {
  if (provider === 'pixabay') {
    const params = new URLSearchParams({ key: apiKey('PIXABAY_API_KEY', 'PIXABAY_API_KEY is missing in Vercel.'), id: assetId, safesearch: 'true', ...(type === 'image' ? { image_type: 'photo' } : {}) });
    const endpoint = type === 'video' ? 'https://pixabay.com/api/videos/' : 'https://pixabay.com/api/';
    const data = await getJson(endpoint + '?' + params);
    if (!data.hits || !data.hits[0]) error('Pixabay asset was not found.', 404);
    return normalizePixabay(data.hits[0], type);
  }
  const params = new URLSearchParams({
    fields: 'id,name,username,license,url,previews,duration,filesize,samplerate,channels,tags',
  });
  return normalizeFreesound(await freesoundRequest('https://freesound.org/apiv2/sounds/' + encodeURIComponent(assetId) + '/?' + params));
}
function inferMimeFromUrl(url, mediaType) {
  const ext = new URL(url).pathname.split('.').pop().toLowerCase();
  const map = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
    mp4: 'video/mp4', webm: mediaType === 'video' ? 'video/webm' : 'audio/webm',
    mov: 'video/quicktime', mkv: 'video/x-matroska',
    mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac',
    m4a: 'audio/mp4', opus: 'audio/opus',
  };
  return map[ext] || '';
}
async function fetchMedia(url, mediaType) {
  let current = new URL(url);
  for (let n = 0; n <= 3; n += 1) {
    if (current.protocol !== 'https:' || current.username || current.password ||
        (current.port && current.port !== '443') || !HOSTS.has(current.hostname)) {
      error('Provider returned a media URL on an untrusted host.', 502);
    }
    const addresses = await lookup(current.hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some((record) => !isPublicAddress(record.address))) {
      error('Provider media host resolved to a private or reserved network address.', 502);
    }
    let response;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      response = await fetch(current, { redirect: 'manual', headers: { Accept: 'image/*, video/*, audio/*, application/octet-stream' }, signal: AbortSignal.timeout(30000) });
      if (response.status !== 429 || attempt === 2) break;
      const retryAfter = Number(response.headers.get('retry-after') || 0);
      await response.body?.cancel().catch(() => {});
      await new Promise(resolve => setTimeout(resolve, Math.min(4000, retryAfter > 0 ? retryAfter * 1000 : 900 * (attempt + 1))));
    }
    if ([301,302,303,307,308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location || n === 3) error('Provider download redirected too many times.', 502);
      current = new URL(location, current); continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const failure = new Error('Provider media download failed with HTTP ' + response.status + '.');
      failure.status = response.status;
      throw failure;
    }
    if (Number(response.headers.get('content-length') || 0) > MAX_BYTES) {
      await response.body?.cancel().catch(() => {});
      error('Selected media exceeds 45 MB.', 413);
    }
    const rawType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    let contentType = rawType || inferMimeFromUrl(current.toString(), mediaType);
    if (contentType === 'application/octet-stream' || contentType === 'binary/octet-stream') {
      contentType = inferMimeFromUrl(current.toString(), mediaType);
    }
    const allowed = {
      image: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
      video: ['video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska'],
      audio: ['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/mp4', 'audio/x-m4a', 'audio/ogg', 'audio/opus', 'audio/flac', 'audio/webm'],
    }[mediaType] || [];
    if (!allowed.includes(contentType)) {
      await response.body?.cancel().catch(() => {});
      error('Provider returned an unsupported ' + mediaType + ' content type: ' + (rawType || 'unknown') + '.', 502);
    }
    const reader = response.body?.getReader();
    if (!reader) error('Provider returned an empty media response.', 502);
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        const chunk = Buffer.from(part.value);
        total += chunk.length;
        if (total > MAX_BYTES) {
          await reader.cancel().catch(() => {});
          error('Selected media exceeds 45 MB.', 413);
        }
        chunks.push(chunk);
      }
    } catch (e) {
      await reader.cancel().catch(() => {});
      throw e;
    }
    const buffer = Buffer.concat(chunks, total);
    if (!buffer.length) error('Provider returned an empty media file.', 502);
    return { buffer: buffer, contentType: contentType };
  }
  error('Media download failed.', 502);
}
async function fetchBestMedia(source, mediaType) {
  const candidates = [...new Set([...(source.download_candidates || []), source.download_url].filter(Boolean))];
  if (!candidates.length) error('No downloadable rendition is available for this result.', 422);
  let lastError;
  for (const candidate of candidates) {
    try {
      const media = await fetchMedia(candidate, mediaType);
      return Object.assign({}, media, { sourceUrl: candidate });
    } catch (e) {
      lastError = e;
      if (e.status === 401 || e.status === 403) throw e;
    }
  }
  if (lastError && lastError.status === 429) {
    const failure = new Error('The provider CDN is still rate-limiting this file after retries. Try importing again in about one minute; smaller renditions were also attempted.');
    failure.status = 429;
    throw failure;
  }
  throw lastError || new Error('Provider media download failed.');
}

function extension(type, url, mediaType) {
  const ext = new URL(url).pathname.split('.').pop().toLowerCase();
  if (/^(jpg|jpeg|png|webp|gif|mp4|webm|mov|mp3|ogg|wav|flac|m4a|opus)$/.test(ext)) return ext === 'jpeg' ? 'jpg' : ext;
  const map = { 'image/jpeg':'jpg', 'image/png':'png', 'image/webp':'webp', 'video/mp4':'mp4', 'video/webm':'webm', 'video/quicktime':'mov', 'audio/mpeg':'mp3', 'audio/ogg':'ogg', 'audio/wav':'wav', 'audio/flac':'flac', 'audio/mp4':'m4a' };
  return map[type] || ({ image:'jpg', video:'mp4', audio:'mp3' })[mediaType];
}
async function findAsset(provider, type, providerId) {
  const items = await listStockAssets({ provider: provider, media_type: type, limit: 500 });
  return items.find(item => item.provider_asset_id === String(providerId)) || null;
}
export async function importStockAsset(input = {}) {
  const provider = String(input.provider || '').toLowerCase();
  const type = String(input.media_type || '').toLowerCase();
  validate(provider, type);
  const providerId = safeId(input.asset_id);
  const previous = await findAsset(provider, type, providerId);
  if (previous) return Object.assign({}, previous, { already_saved: true, download_url: await privateStorageUrl(previous.storage_path, 900, previous.filename), preview_url: await privateStorageUrl(previous.storage_path, 3600) });
  const source = await getProviderAsset(provider, type, providerId);
  if (!source.download_url && !(source.download_candidates || []).length) error('No downloadable rendition is available for this result.', 422);
  const media = await fetchBestMedia(source, type);
  const ext = extension(media.contentType, media.sourceUrl, type);
  const id = randomUUID(), folder = ROOT + '/assets/' + id;
  const filename = provider + '-' + providerId + '.' + ext;
  const filePath = folder + '/' + filename;
  const manifest = {
    id: id, provider: provider, media_type: type, provider_asset_id: providerId,
    title: source.title, creator: source.creator, license: source.license,
    attribution: source.attribution || (source.title + ' by ' + source.creator + ' — ' + source.license),
    source_url: source.source_url, filename: filename, content_type: media.contentType,
    size_bytes: media.buffer.length, sha256: sha(media.buffer), storage_path: filePath,
    imported_at: new Date().toISOString(),
    quality: provider === 'freesound' ? 'preview (original requires Freesound OAuth2)' : (type === 'video' ? (media.sourceUrl.includes('/medium/') ? 'medium 1080p rendition' : 'fallback lower-resolution rendition') : 'Pixabay large image rendition'),
    duration_seconds: source.duration_seconds || null, width: source.width || null, height: source.height || null,
  };
  await write(filePath, media.buffer, media.contentType);
  try { await write(folder + '/manifest.json', Buffer.from(JSON.stringify(manifest)), 'application/json'); }
  catch (e) { await remove([filePath]).catch(() => {}); throw e; }
  return Object.assign({}, manifest, { already_saved: false, download_url: await privateStorageUrl(filePath, 900, filename), preview_url: await privateStorageUrl(filePath, 3600), expires_in_seconds: 900 });
}
export async function listStockAssets(input = {}) {
  const provider = input.provider ? String(input.provider).toLowerCase() : '';
  const type = input.media_type ? String(input.media_type).toLowerCase() : '';
  const limit = Math.max(1, Math.min(500, Number.parseInt(input.limit, 10) || 100));
  const bucket = storage(), rows = [];
  for (let offset = 0; offset < 500 && rows.length < limit; offset += 100) {
    const result = await bucket.list(ROOT + '/assets', { limit: 100, offset: offset, sortBy: { column: 'name', order: 'desc' } });
    if (result.error) error('Could not list private stock assets: ' + result.error.message, 502);
    const folders = (result.data || []).filter(item => item.id === null);
    for (const folder of folders) {
      const manifest = await readJson(ROOT + '/assets/' + folder.name + '/manifest.json');
      if (manifest && (!provider || manifest.provider === provider) && (!type || manifest.media_type === type)) rows.push(manifest);
      if (rows.length >= limit) break;
    }
    if (!result.data || result.data.length < 100) break;
  }
  return await Promise.all(rows.sort((a,b) => String(b.imported_at).localeCompare(String(a.imported_at))).map(async asset => Object.assign({}, asset, { preview_url: await privateStorageUrl(asset.storage_path, 3600) })));
}
export async function getStockAssetDownloadUrl(id) {
  const assetId = safeId(id);
  const asset = await readJson(ROOT + '/assets/' + assetId + '/manifest.json')
    || await readJson(ROOT + '/bundles/' + assetId + '/manifest.json');
  if (!asset) error('Stock asset or media bundle not found.', 404);
  const result = Object.assign({}, asset, {
    download_url: await privateStorageUrl(asset.storage_path, 900, asset.filename),
    expires_in_seconds: 900,
  });
  if (asset.media_type !== 'bundle') result.preview_url = await privateStorageUrl(asset.storage_path, 3600);
  return result;
}
export async function verifyStockAssetDownload(id, expires, signature) {
  const assetId = safeId(id), now = Math.floor(Date.now() / 1000);
  if (!/^\d+$/.test(String(expires)) || Number(expires) < now || Number(expires) > now + 3600) return null;
  const secret = process.env.VOICEOVER_DOWNLOAD_SECRET || '';
  if (secret.length < 32) return null;
  const expected = createHmac('sha256', secret).update('stock.' + assetId + '.' + expires).digest('hex');
  if (!equal(expected, signature)) return null;
  const asset = await readJson(ROOT + '/assets/' + assetId + '/manifest.json')
    || await readJson(ROOT + '/bundles/' + assetId + '/manifest.json');
  const allowedRoots = [
    ROOT + '/assets/' + assetId + '/',
    ROOT + '/bundles/' + assetId + '/',
  ];
  if (!asset || typeof asset.storage_path !== 'string' || !allowedRoots.some(root => asset.storage_path.startsWith(root))) return null;
  const file = await readBinary(asset.storage_path);
  if (!file || sha(file.buffer) !== asset.sha256 || file.buffer.length !== asset.size_bytes) return null;
  return Object.assign({}, file, { asset: asset });
}
export async function verifyStockPreview(encodedUrl, expires, signature) {
  const now = Math.floor(Date.now() / 1000);
  if (!/^\d+$/.test(String(expires)) || Number(expires) < now || Number(expires) > now + 3700) return null;
  const secret = process.env.VOICEOVER_DOWNLOAD_SECRET || '';
  if (secret.length < 32) return null;
  const expected = createHmac('sha256', secret).update('stock-preview.' + encodedUrl + '.' + expires).digest('hex');
  if (!equal(expected, signature)) return null;
  let current;
  try { current = new URL(Buffer.from(encodedUrl, 'base64url').toString('utf8')); } catch { return null; }
  let response = null;
  for (let redirect = 0; redirect <= 3; redirect += 1) {
    if (current.protocol !== 'https:' || current.username || current.password ||
        (current.port && current.port !== '443') || !HOSTS.has(current.hostname)) return null;
    const addresses = await lookup(current.hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(record => !isPublicAddress(record.address))) return null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const previewHeaders = { Accept: 'image/*, audio/*' };
      if (current.hostname === 'freesound.org' || current.hostname.endsWith('.freesound.org')) {
        const accessToken = await getFreesoundAccessToken();
        if (accessToken) previewHeaders.Authorization = 'Bearer ' + accessToken;
      }
      response = await fetch(current, { redirect: 'manual', headers: previewHeaders, signal: AbortSignal.timeout(12000) });
      if (response.status !== 429 || attempt === 2) break;
      await response.body?.cancel().catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
    }
    if ([301,302,303,307,308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location || redirect === 3) return null;
      try { current = new URL(location, current); } catch { return null; }
      continue;
    }
    break;
  }
  if (!response || !response.ok) { await response?.body?.cancel().catch(() => {}); return null; }
  const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const allowed = ['image/jpeg','image/png','image/webp','image/gif','audio/mpeg','audio/mp3','audio/ogg','audio/wav','audio/x-wav','audio/wave','audio/vnd.wave','application/ogg'];
  if (!allowed.includes(type)) { await response.body?.cancel().catch(() => {}); return null; }
  const maximum = type.startsWith('image/') ? 6 * 1024 * 1024 : 10 * 1024 * 1024;
  if (Number(response.headers.get('content-length') || 0) > maximum) { await response.body?.cancel().catch(() => {}); return null; }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks = []; let total = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    total += part.value.byteLength;
    if (total > maximum) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(Buffer.from(part.value));
  }
  return { buffer: Buffer.concat(chunks, total), contentType: type };
}

export function isValidCanvaUploadUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && url.hostname === 'www.canva.com' &&
      !url.username && !url.password && (!url.port || url.port === '443') &&
      !url.hash && url.pathname && url.pathname !== '/';
  } catch { return false; }
}
async function validateCanvaUploadUrl(value) {
  let url;
  try { url = new URL(String(value || '')); } catch { error('Canva upload_url is missing or invalid.', 400); }
  if (url.protocol !== 'https:' || url.hostname !== 'www.canva.com' ||
      url.username || url.password || (url.port && url.port !== '443') ||
      url.hash || !url.pathname || url.pathname === '/') {
    error('Only a fresh HTTPS upload URL returned by Canva create_upload_url is accepted.', 400);
  }
  const addresses = await lookup(url.hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(record => !isPublicAddress(record.address))) {
    error('Canva upload host resolved to a private or reserved network address.', 400);
  }
  return url;
}
async function transferOneStockAssetToCanva(item) {
  const assetId = safeId(item.asset_id);
  const uploadUrl = await validateCanvaUploadUrl(item.upload_url);
  const manifest = await readJson(ROOT + '/assets/' + assetId + '/manifest.json');
  if (!manifest || !manifest.storage_path?.startsWith(ROOT + '/assets/' + assetId + '/')) {
    error('Stock asset not found in the private library: ' + assetId, 404);
  }
  const file = await readBinary(manifest.storage_path);
  if (!file || file.buffer.length < 1 || file.buffer.length > MAX_BYTES ||
      sha(file.buffer) !== manifest.sha256 || file.buffer.length !== manifest.size_bytes) {
    error('Stock asset is empty, too large, or failed SHA-256 integrity verification.', 422);
  }
  const response = await fetch(uploadUrl.toString(), {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file.buffer,
    signal: AbortSignal.timeout(45_000),
  });
  if ([301,302,303,307,308].includes(response.status)) {
    await response.body?.cancel().catch(() => {});
    error('Canva upload URL redirected. Request a fresh URL from Canva and retry; redirecting a one-time upload is not safe.', 502);
  }
  const body = await response.text().catch(() => '');
  if (!response.ok) {
    error('Canva rejected the binary upload (HTTP ' + response.status + '). Create a fresh Canva upload URL and retry. ' + body.slice(0, 220), 502);
  }
  let result;
  try { result = body ? JSON.parse(body) : {}; } catch { result = { response_text: body.slice(0, 1000) }; }
  return {
    transferred: true,
    asset_id: manifest.id,
    provider: manifest.provider,
    media_type: manifest.media_type,
    filename: manifest.filename,
    content_type: manifest.content_type,
    size_bytes: manifest.size_bytes,
    sha256: manifest.sha256,
    creator: manifest.creator,
    license: manifest.license,
    attribution: manifest.attribution,
    source_url: manifest.source_url,
    canva_result: result,
    next_step: 'Use the returned Canva media/resource ID in Canva tools. Images and videos can be inserted into a design with Canva edit_design insert_fill; audio is now in the Canva Uploads library and can be added to the video timeline.',
  };
}
export async function transferStockAssetsToCanva(input = {}) {
  const items = input.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 12) {
    error('items must contain between 1 and 12 { asset_id, upload_url } entries.');
  }
  const seen = new Set();
  const results = [];
  for (const item of items) {
    const assetId = safeId(item?.asset_id);
    if (seen.has(assetId)) {
      results.push({ asset_id: assetId, transferred: false, error: 'Duplicate asset selection.' });
      continue;
    }
    seen.add(assetId);
    try {
      results.push(await transferOneStockAssetToCanva(item));
    } catch (e) {
      results.push({
        asset_id: assetId,
        transferred: false,
        error: String(e?.message || e).slice(0, 320),
      });
    }
  }
  return {
    requested: items.length,
    transferred_count: results.filter(item => item.transferred).length,
    failed_count: results.filter(item => !item.transferred).length,
    assets: results,
  };
}

export async function deleteStockAsset(id) {
  const assetId = safeId(id);
  const assetPath = ROOT + '/assets/' + assetId + '/manifest.json';
  const bundlePath = ROOT + '/bundles/' + assetId + '/manifest.json';
  const isAsset = await readJson(assetPath);
  const manifestPath = isAsset ? assetPath : bundlePath;
  const manifest = isAsset || await readJson(bundlePath);
  if (!manifest) error('Stock asset or media bundle not found.', 404);
  await remove([manifest.storage_path, manifestPath]);
  return { deleted: true, id: assetId, filename: manifest.filename, media_type: manifest.media_type };
}


const ZIP_LIMIT_BYTES = 48 * 1024 * 1024;
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const time = ((date.getHours() & 31) << 11) | ((date.getMinutes() & 63) << 5) | (Math.floor(date.getSeconds() / 2) & 31);
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, date: day };
}
export function createStockZipArchive(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const stamp = dosDateTime();
  for (const entry of entries) {
    const name = Buffer.from(String(entry.name).replace(/\\/g, '/').replace(/^\/+/, '').replace(/\.\./g, '_'), 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    if (name.length > 65535 || data.length > 0xffffffff) error('Bundle entry exceeds ZIP format limits.', 413);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(stamp.time, 12);
    central.writeUInt16LE(stamp.date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralSize = centrals.reduce((sum, item) => sum + item.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, end]);
}
function bundleFilename(id) {
  return 'voiceover-stock-media-' + id + '.zip';
}
function safeArchiveFilename(name) {
  const cleaned = String(name || 'media.bin').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  return cleaned.slice(0, 140) || 'media.bin';
}
export async function importStockAssetsBatch(input = {}) {
  const items = input.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 12) {
    error('items must contain between 1 and 12 selected stock assets.');
  }
  const seen = new Set();
  const results = [];
  for (const item of items) {
    const provider = String(item?.provider || '').toLowerCase();
    const mediaType = String(item?.media_type || '').toLowerCase();
    const assetId = safeId(item?.asset_id);
    const unique = provider + ':' + mediaType + ':' + assetId;
    if (seen.has(unique)) {
      results.push({ provider, media_type: mediaType, asset_id: assetId, imported: false, error: 'Duplicate asset selection.' });
      continue;
    }
    seen.add(unique);
    try {
      const asset = await importStockAsset({ provider, media_type: mediaType, asset_id: assetId });
      results.push({
        imported: true,
        already_saved: Boolean(asset.already_saved),
        id: asset.id,
        provider: asset.provider,
        media_type: asset.media_type,
        title: asset.title,
        creator: asset.creator,
        license: asset.license,
        attribution: asset.attribution,
        filename: asset.filename,
        content_type: asset.content_type,
        size_bytes: asset.size_bytes,
        sha256: asset.sha256,
        download_url: asset.download_url,
        expires_in_seconds: asset.expires_in_seconds || 900,
      });
    } catch (e) {
      results.push({ provider, media_type: mediaType, asset_id: assetId, imported: false, error: String(e?.message || e).slice(0, 260) });
    }
  }
  return {
    requested: items.length,
    imported_count: results.filter(item => item.imported).length,
    failed_count: results.filter(item => !item.imported).length,
    assets: results,
  };
}
export async function createStockMediaBundle(input = {}) {
  const ids = input.asset_ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 12) {
    error('asset_ids must contain between 1 and 12 saved stock asset IDs.');
  }
  const uniqueIds = [...new Set(ids.map(safeId))];
  if (uniqueIds.length !== ids.length) error('asset_ids must not contain duplicates.');
  const entries = [];
  const assetDetails = [];
  let totalBytes = 0;
  for (let index = 0; index < uniqueIds.length; index += 1) {
    const id = uniqueIds[index];
    const manifest = await readJson(ROOT + '/assets/' + id + '/manifest.json');
    if (!manifest || !manifest.storage_path?.startsWith(ROOT + '/assets/' + id + '/')) {
      error('Stock asset not found or not stored in this private library: ' + id, 404);
    }
    const file = await readBinary(manifest.storage_path);
    if (!file || sha(file.buffer) !== manifest.sha256 || file.buffer.length !== manifest.size_bytes) {
      error('Stock asset integrity check failed for ' + manifest.filename, 500);
    }
    totalBytes += file.buffer.length;
    if (totalBytes > ZIP_LIMIT_BYTES) error('Selected media exceeds the 48 MiB bundle limit. Create two smaller packs.', 413);
    const filename = String(index + 1).padStart(2, '0') + '_' + safeArchiveFilename(manifest.filename);
    entries.push({ name: 'media/' + filename, data: file.buffer });
    assetDetails.push({
      id: manifest.id,
      provider: manifest.provider,
      media_type: manifest.media_type,
      title: manifest.title,
      creator: manifest.creator,
      license: manifest.license,
      attribution: manifest.attribution,
      source_url: manifest.source_url,
      filename: filename,
      content_type: manifest.content_type,
      size_bytes: manifest.size_bytes,
      sha256: manifest.sha256,
      duration_seconds: manifest.duration_seconds || null,
      width: manifest.width || null,
      height: manifest.height || null,
    });
  }
  const attribution = [
    'VOICEOVER STUDIO — STOCK MEDIA ATTRIBUTION',
    'Generated: ' + new Date().toISOString(),
    '',
    ...assetDetails.map((asset, i) => [
      (i + 1) + '. ' + asset.title,
      'File: media/' + asset.filename,
      'Provider: ' + asset.provider,
      'Creator: ' + asset.creator,
      'License: ' + asset.license,
      'Source: ' + asset.source_url,
      'Attribution: ' + asset.attribution,
      '',
    ].join('\n')),
    'Check each source page and license before publishing. Freesound API use is currently restricted to non-commercial workflows unless separately approved.',
  ].join('\n');
  const bundleManifest = {
    version: 1,
    bundle_type: 'voiceover-studio-stock-media',
    created_at: new Date().toISOString(),
    asset_count: assetDetails.length,
    media_bytes: totalBytes,
    assets: assetDetails,
  };
  entries.push({ name: 'ATTRIBUTION.txt', data: Buffer.from(attribution, 'utf8') });
  entries.push({ name: 'manifest.json', data: Buffer.from(JSON.stringify(bundleManifest, null, 2), 'utf8') });
  const zip = createStockZipArchive(entries);
  const id = randomUUID();
  const folder = ROOT + '/bundles/' + id;
  const storagePath = folder + '/' + bundleFilename(id);
  const manifest = {
    id,
    provider: 'voiceover-studio',
    media_type: 'bundle',
    title: 'Stock media bundle (' + assetDetails.length + ' assets)',
    filename: bundleFilename(id),
    content_type: 'application/zip',
    size_bytes: zip.length,
    sha256: sha(zip),
    storage_path: storagePath,
    asset_count: assetDetails.length,
    asset_ids: uniqueIds,
    assets: assetDetails,
    attribution,
    imported_at: new Date().toISOString(),
  };
  await write(storagePath, zip, 'application/zip');
  try {
    await write(folder + '/manifest.json', Buffer.from(JSON.stringify(manifest)), 'application/json');
  } catch (e) {
    await remove([storagePath]).catch(() => {});
    throw e;
  }
  return {
    bundle_id: id,
    filename: manifest.filename,
    content_type: manifest.content_type,
    size_bytes: manifest.size_bytes,
    asset_count: manifest.asset_count,
    assets: assetDetails,
    attribution_included: true,
    manifest_included: true,
    download_url: await privateStorageUrl(storagePath, 900, manifest.filename),
    expires_in_seconds: 900,
    next_step: 'The resource_link points to the actual ZIP binary. Download it into the agent editing workspace, extract media/, and read ATTRIBUTION.txt plus manifest.json before editing/publishing.',
  };
}

export function parseStockByteRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(size) || size < 1) return { invalid: true };
  let start, end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix < 1) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) return { invalid: true };
    end = Math.min(end, size - 1);
  }
  return { start, end, length: end - start + 1 };
}

export function stockAssetFilename(asset) {
  return String(asset && asset.filename || 'stock-media.bin').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 140);
}
export function stockAssetContentDisposition(filename, inline) {
  return (inline ? 'inline' : 'attachment') + '; filename="' + stockAssetFilename({ filename: filename }) + '"';
}
