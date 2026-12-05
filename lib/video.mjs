import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { createClient } from '@supabase/supabase-js';

const MAX_VIDEO_BYTES = 45 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 40_000;
const MAX_REDIRECTS = 4;
const VIDEO_TYPES = new Set(['video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska']);
const TYPE_EXTENSIONS = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
};
const STORAGE_TYPES = [
  'application/json', 'application/gzip',
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/mp4', 'audio/x-m4a',
  'audio/ogg', 'audio/opus', 'audio/flac', 'audio/webm',
  ...VIDEO_TYPES,
];

let supabase;
let bucketReady = false;

function getSupabase() {
  const url = process.env.SUPABASE_URL || '';
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !key) {
    const error = new Error('Private Supabase Storage is not configured for video downloads.');
    error.status = 503;
    throw error;
  }
  if (!supabase) supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  return supabase;
}

function getStorage() {
  return getSupabase().storage.from(process.env.SUPABASE_STORAGE_BUCKET || 'voiceover-private');
}

async function ensureVideoBucket() {
  if (bucketReady) return;
  const bucket = process.env.SUPABASE_STORAGE_BUCKET || 'voiceover-private';
  const { error } = await getSupabase().storage.updateBucket(bucket, {
    public: false,
    allowedMimeTypes: STORAGE_TYPES,
  });
  if (error) throw new Error(`Could not enable private video MIME types in Supabase Storage: ${error.message}`);
  bucketReady = true;
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function constantTimeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function isPrivateOrReservedIPv4(address) {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((v) => !Number.isInteger(v) || v < 0 || v > 255)) return true;
  const [a, b, c] = parts;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168)) ||
    (a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) ||
    (a === 203 && b === 0 && c === 113);
}

export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !isPrivateOrReservedIPv4(address);
  if (family !== 6) return false;
  const value = address.toLowerCase().split('%')[0];
  if (value === '::' || value === '::1' || value.startsWith('fc') || value.startsWith('fd') ||
      /^fe[89ab]/.test(value) || value.startsWith('ff') || value.startsWith('2001:db8:')) return false;
  const mapped = value.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return !isPrivateOrReservedIPv4(mapped[1]);
  return true;
}

export function validateVideoUrlStructure(input) {
  let url;
  try { url = new URL(input); } catch { throw new Error('url must be a valid HTTPS direct-media URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) {
    throw new Error('Only public HTTPS video URLs on the standard port are supported.');
  }
  if (!url.hostname || isIP(url.hostname) || url.hostname === 'localhost' ||
      url.hostname.endsWith('.localhost') || url.hostname.endsWith('.local') ||
      url.hostname.endsWith('.internal') || url.hostname.endsWith('.home')) {
    throw new Error('This video host is not allowed. Use a public domain with a direct media URL.');
  }
  url.hash = '';
  return url;
}

async function validatePublicHost(url) {
  const records = await lookup(url.hostname, { all: true, verbatim: true });
  if (!records.length || records.some((record) => !isPublicAddress(record.address))) {
    throw new Error('The video host resolves to a private or reserved network address and was blocked.');
  }
}

async function fetchVideoResponse(inputUrl) {
  let current = validateVideoUrlStructure(inputUrl);
  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
    await validatePublicHost(current);
    const response = await fetch(current, {
      method: 'GET',
      redirect: 'manual',
      headers: { Accept: 'video/mp4, video/webm, video/quicktime, video/x-matroska, application/octet-stream' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location || redirect === MAX_REDIRECTS) throw new Error('The video source redirected too many times or returned an invalid redirect.');
      current = validateVideoUrlStructure(new URL(location, current).toString());
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Video source returned HTTP ${response.status}. Use a direct URL that is publicly downloadable without login.`);
    }
    return { response, sourceHost: current.hostname };
  }
  throw new Error('Unable to follow the video source URL.');
}

export function sniffVideoType(bytes) {
  if (bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp') return 'video/mp4';
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return 'video/webm';
  }
  return null;
}

function filenameFromResponse(response, url, contentType, requestedName) {
  const extension = TYPE_EXTENSIONS[contentType];
  let name = requestedName || '';
  const disposition = response.headers.get('content-disposition') || '';
  if (!name) {
    const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
    const quoted = disposition.match(/filename="?([^";]+)"?/i)?.[1];
    if (encoded) {
      try { name = decodeURIComponent(encoded); } catch {}
    }
    if (!name && quoted) name = quoted;
  }
  if (!name) {
    try { name = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'video'); } catch { name = 'video'; }
  }
  name = String(name).replace(/[\\/\u0000-\u001f\u007f]/g, '_').replace(/[^\w .()\-]/g, '_').trim().slice(0, 100);
  name = name.replace(/\.[^.]+$/, '').replace(/\.+$/, '').trim() || 'video';
  return `${name}.${extension}`;
}

function signVideoUrl(id, ttlSeconds = 900) {
  const secret = process.env.VOICEOVER_DOWNLOAD_SECRET || '';
  if (secret.length < 32) throw new Error('Download signing secret must be configured with at least 32 characters.');
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  const signature = createHmac('sha256', secret).update(`video.${id}.${expires}`).digest('hex');
  const host = process.env.VERCEL_ENV === 'production'
    ? (process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL)
    : (process.env.VERCEL_URL || process.env.VERCEL_PROJECT_PRODUCTION_URL);
  const base = host ? `https://${host}` : '';
  return `${base}/api/video-download?id=${encodeURIComponent(id)}&expires=${expires}&sig=${signature}`;
}

async function readVideoMetadata(id) {
  const { data, error } = await getStorage().download(`voiceover/v2/videos/${id}.json`);
  if (error || !data) return null;
  let metadata;
  try { metadata = JSON.parse(await data.text()); } catch { throw new Error('Stored video metadata is invalid.'); }
  return metadata?.id === id && typeof metadata.objectPath === 'string' ? metadata : null;
}

export async function downloadVideoFromUrl({ url, filename }) {
  if (typeof url !== 'string' || url.length > 4096) throw new Error('url must be a direct video URL no longer than 4,096 characters.');
  if (filename !== undefined && (typeof filename !== 'string' || filename.length > 120)) throw new Error('filename must be 120 characters or fewer.');
  const source = validateVideoUrlStructure(url);
  const { response, sourceHost } = await fetchVideoResponse(source.toString());
  const declaredLength = Number(response.headers.get('content-length') || 0);
  if (declaredLength > MAX_VIDEO_BYTES) {
    await response.body?.cancel().catch(() => {});
    const error = new Error('Video exceeds the 45 MiB per-file limit for this deployment.');
    error.status = 413;
    throw error;
  }
  if (!response.body) throw new Error('The video source returned an empty response body.');

  const chunks = [];
  let total = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const part = Buffer.from(value);
      total += part.length;
      if (total > MAX_VIDEO_BYTES) {
        await reader.cancel().catch(() => {});
        const error = new Error('Video exceeds the 45 MiB per-file limit for this deployment.');
        error.status = 413;
        throw error;
      }
      chunks.push(part);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks, total);
  if (bytes.length < 1024) throw new Error('The source did not return a valid video file.');
  const declaredType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const contentType = VIDEO_TYPES.has(declaredType) ? declaredType : sniffVideoType(bytes);
  if (!contentType || !VIDEO_TYPES.has(contentType)) throw new Error('The URL did not return a supported MP4, WebM, MOV, or Matroska video file. Video watch pages and HTML responses are not supported.');
  const detectedType = sniffVideoType(bytes);
  if (detectedType && contentType !== detectedType &&
      !(contentType === 'video/quicktime' && detectedType === 'video/mp4') &&
      !(contentType === 'video/x-matroska' && detectedType === 'video/webm')) {
    throw new Error('The file signature does not match its declared video type.');
  }

  const storage = getStorage();
  await ensureVideoBucket();
  const id = randomUUID();
  const safeFilename = filenameFromResponse(response, source.toString(), contentType, filename);
  const objectPath = `voiceover/v2/videos/${id}/source.${TYPE_EXTENSIONS[contentType]}`;
  const { error: uploadError } = await storage.upload(objectPath, bytes, {
    contentType, cacheControl: '0', upsert: false,
  });
  if (uploadError) throw new Error(`Private video storage upload failed: ${uploadError.message}`);

  const metadata = {
    id, objectPath, filename: safeFilename, contentType, sizeBytes: bytes.length,
    sha256: sha256(bytes), sourceHost, createdAt: new Date().toISOString(),
  };
  const { error: metadataError } = await storage.upload(
    `voiceover/v2/videos/${id}.json`,
    Buffer.from(JSON.stringify(metadata)),
    { contentType: 'application/json', cacheControl: '0', upsert: false },
  );
  if (metadataError) {
    await storage.remove([objectPath]).catch(() => {});
    throw new Error(`Private video metadata save failed: ${metadataError.message}`);
  }

  return {
    video_id: id,
    filename: safeFilename,
    content_type: contentType,
    size_bytes: bytes.length,
    source_host: sourceHost,
    download_url: signVideoUrl(id),
    expires_in_seconds: 900,
  };
}

export async function getVideoDownloadUrl(id) {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error('video_id is invalid.');
  const metadata = await readVideoMetadata(id);
  if (!metadata) throw new Error('Video not found in private storage.');
  return {
    video_id: id,
    filename: metadata.filename,
    content_type: metadata.contentType,
    size_bytes: metadata.sizeBytes,
    download_url: signVideoUrl(id),
    expires_in_seconds: 900,
  };
}

export async function verifyVideoDownload(id, expires, signature) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || '')) || !/^\d+$/.test(String(expires))) return null;
  const now = Math.floor(Date.now() / 1000);
  if (Number(expires) < now || Number(expires) > now + 3600) return null;
  const secret = process.env.VOICEOVER_DOWNLOAD_SECRET || '';
  if (secret.length < 32) return null;
  const expected = createHmac('sha256', secret).update(`video.${id}.${expires}`).digest('hex');
  if (!constantTimeEqual(expected, signature)) return null;
  const metadata = await readVideoMetadata(id);
  if (!metadata) return null;
  const { data, error } = await getStorage().download(metadata.objectPath);
  if (error || !data) return null;
  const bytes = Buffer.from(await data.arrayBuffer());
  if (bytes.length !== metadata.sizeBytes || sha256(bytes) !== metadata.sha256) {
    throw new Error('Stored video failed its size or SHA-256 integrity check.');
  }
  return { bytes, filename: metadata.filename, contentType: metadata.contentType, size: metadata.sizeBytes };
}

export const videoDownloadLimits = { maxBytes: MAX_VIDEO_BYTES, timeoutMs: FETCH_TIMEOUT_MS };
