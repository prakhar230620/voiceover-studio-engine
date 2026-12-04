import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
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
async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    let detail = body;
    try { detail = JSON.parse(body).detail || JSON.parse(body).message || body; } catch {}
    error('Provider API ' + response.status + ': ' + String(detail).slice(0, 300), response.status === 429 ? 429 : 502);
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
async function readBinary(path) {
  const { data, error: err } = await storage().download(path);
  if (err || !data) return null;
  return { buffer: Buffer.from(await data.arrayBuffer()), contentType: data.type || 'application/octet-stream' };
}
async function remove(paths) {
  const { error: err } = await storage().remove(paths);
  if (err && Number(err.statusCode || err.status) !== 404) error('Supabase Storage delete failed: ' + err.message, 502);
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
    download_url: hit.fullHDURL || hit.largeImageURL || hit.webformatURL,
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
    download_url: rendition && rendition.url, width: rendition && rendition.width,
    height: rendition && rendition.height, duration_seconds: Number(hit.duration) || null,
    size_bytes: rendition && rendition.size, downloads: hit.downloads || 0,
  };
}
function normalizeFreesound(hit) {
  const p = hit.previews || {};
  const url = p['preview-hq-mp3'] || p['preview-lq-mp3'] || p['preview-hq-ogg'] || null;
  return {
    asset_id: String(hit.id), provider: 'freesound', media_type: 'audio',
    title: String(hit.name || ('Freesound ' + hit.id)).slice(0, 180),
    tags: Array.isArray(hit.tags) ? hit.tags.join(', ') : '',
    creator: hit.username || 'Freesound contributor', license: hit.license || 'See source page',
    source_url: hit.url || ('https://freesound.org/s/' + hit.id + '/'),
    preview_url: url, download_url: url, duration_seconds: Number(hit.duration) || null,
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
      items: (data.hits || []).map(hit => normalizePixabay(hit, type)).filter(item => item.download_url).map(item => { const mediaUrl = item.download_url; const safe = Object.assign({}, item); delete safe.download_url; if (type === 'video') safe.preview_media_url = mediaUrl; return safe; }),
      total: Number(data.totalHits || data.total || 0), page: input.page, per_page: input.perPage,
      provider: provider, media_type: type,
    };
  }
  const params = new URLSearchParams({
    query: input.query,
    token: apiKey('FREESOUND_API_KEY', 'FREESOUND_API_KEY is missing in Vercel.'),
    page: String(input.page), page_size: String(input.perPage),
    fields: 'id,name,username,license,url,previews,duration,filesize,samplerate,channels,tags',
    sort: input.order === 'latest' ? 'created_desc' : 'score',
  });
  const data = await getJson('https://freesound.org/apiv2/search/text/?' + params);
  return {
    items: (data.results || []).map(normalizeFreesound).filter(item => item.download_url).map(item => { const safe = Object.assign({}, item); delete safe.download_url; return safe; }),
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
  const key = sha(JSON.stringify({ provider, mediaType, query: query.toLowerCase(), page, perPage, order, category, orientation }));
  const cachePath = ROOT + '/cache/' + key + '.json';
  const cached = await readJson(cachePath);
  if (cached && cached.expiresAt > Date.now()) return Object.assign({}, cached.payload, { cached: true });
  const payload = await providerSearch({ provider, mediaType, query, page, perPage, order, category, orientation });
  await write(cachePath, Buffer.from(JSON.stringify({ expiresAt: Date.now() + CACHE_MS, payload })), 'application/json');
  return Object.assign({}, payload, { cached: false });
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
    token: apiKey('FREESOUND_API_KEY', 'FREESOUND_API_KEY is missing in Vercel.'),
    fields: 'id,name,username,license,url,previews,duration,filesize,samplerate,channels,tags',
  });
  return normalizeFreesound(await getJson('https://freesound.org/apiv2/sounds/' + encodeURIComponent(assetId) + '/?' + params));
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
    const response = await fetch(current, { redirect: 'manual', headers: { Accept: 'image/*, video/*, audio/*, application/octet-stream' }, signal: AbortSignal.timeout(30000) });
    if ([301,302,303,307,308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location || n === 3) error('Provider download redirected too many times.', 502);
      current = new URL(location, current); continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      error('Provider media download failed with HTTP ' + response.status + '.', 502);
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
  if (previous) return Object.assign({}, previous, { already_saved: true, download_url: signedUrl(previous.id) });
  const source = await getProviderAsset(provider, type, providerId);
  if (!source.download_url) error('No downloadable rendition is available for this result.', 422);
  const media = await fetchMedia(source.download_url, type);
  const ext = extension(media.contentType, source.download_url, type);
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
    quality: provider === 'freesound' ? 'preview (original requires Freesound OAuth2)' : 'best available API rendition',
    duration_seconds: source.duration_seconds || null, width: source.width || null, height: source.height || null,
  };
  await write(filePath, media.buffer, media.contentType);
  try { await write(folder + '/manifest.json', Buffer.from(JSON.stringify(manifest)), 'application/json'); }
  catch (e) { await remove([filePath]).catch(() => {}); throw e; }
  return Object.assign({}, manifest, { already_saved: false, download_url: signedUrl(id), expires_in_seconds: 900 });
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
  return rows.sort((a,b) => String(b.imported_at).localeCompare(String(a.imported_at)));
}
export async function getStockAssetDownloadUrl(id) {
  const assetId = safeId(id);
  const asset = await readJson(ROOT + '/assets/' + assetId + '/manifest.json');
  if (!asset) error('Stock asset not found.', 404);
  return Object.assign({}, asset, { download_url: signedUrl(assetId), expires_in_seconds: 900 });
}
export async function verifyStockAssetDownload(id, expires, signature) {
  const assetId = safeId(id), now = Math.floor(Date.now() / 1000);
  if (!/^\d+$/.test(String(expires)) || Number(expires) < now || Number(expires) > now + 3600) return null;
  const secret = process.env.VOICEOVER_DOWNLOAD_SECRET || '';
  if (secret.length < 32) return null;
  const expected = createHmac('sha256', secret).update('stock.' + assetId + '.' + expires).digest('hex');
  if (!equal(expected, signature)) return null;
  const asset = await readJson(ROOT + '/assets/' + assetId + '/manifest.json');
  if (!asset || typeof asset.storage_path !== 'string' || !asset.storage_path.startsWith(ROOT + '/assets/' + assetId + '/')) return null;
  const file = await readBinary(asset.storage_path);
  if (!file || sha(file.buffer) !== asset.sha256 || file.buffer.length !== asset.size_bytes) return null;
  return Object.assign({}, file, { asset: asset });
}
export async function deleteStockAsset(id) {
  const assetId = safeId(id), path = ROOT + '/assets/' + assetId + '/manifest.json';
  const asset = await readJson(path);
  if (!asset) error('Stock asset not found.', 404);
  await remove([asset.storage_path, path]);
  return { deleted: true, id: assetId, filename: asset.filename };
}
export function stockAssetFilename(asset) {
  return String(asset && asset.filename || 'stock-media.bin').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 140);
}
export function stockAssetContentDisposition(filename, inline) {
  return (inline ? 'inline' : 'attachment') + '; filename="' + stockAssetFilename({ filename: filename }) + '"';
}
