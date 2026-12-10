import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { get, put, del } from '@vercel/blob';
import { createClient } from '@supabase/supabase-js';
import { getToken } from '@vercel/connect';

const FISH_BASE = 'https://api.fish.audio';
const MAX_SCRIPT_CHARS = 80000;
const CHUNK_CHARS = 900;
const MAX_AUDIO_BYTES = Number(process.env.VOICEOVER_MAX_UPLOAD_BYTES || 4194304);

function equalSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const aa = Buffer.from(a);
  const bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}

function inputError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function isUuid(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export function getLoginRole(token) {
  if (equalSecret(token, process.env.VOICEOVER_STUDIO_ADMIN_TOKEN || '')) return 'owner';
  if (equalSecret(token, process.env.VOICEOVER_STUDIO_AGENT_TOKEN || '')) return 'agent';
  return null;
}

export function getRequestRole(request) {
  const auth = request.headers.get('authorization') || '';
  const supplied = auth.match(/^Bearer\s+(.+)$/i)?.[1] || '';
  return getLoginRole(supplied);
}

export function isAuthorized(request, scope = 'admin') {
  const role = getRequestRole(request);
  if (!role) return false;
  return scope === 'agent' ? role === 'agent' : true;
}

export function isValidLoginToken(token) {
  return getLoginRole(token) !== null;
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders },
  });
}

async function getFishToken() {
  const connector = process.env.FISH_CONNECTOR_REF || 'fish-audio/lime-park';
  return getToken(connector, { subject: { type: 'app' } });
}

async function fishFetch(path, options = {}) {
  const token = await getFishToken();
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(`${FISH_BASE}${path}`, {
    ...options,
    headers,
    signal: options.signal || AbortSignal.timeout(45000),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    let detail = body;
    try { detail = JSON.parse(body)?.message || JSON.parse(body)?.detail || body; } catch {}
    const error = new Error(`Fish Audio ${response.status}: ${String(detail).slice(0, 500)}`);
    error.status = response.status;
    throw error;
  }
  return response;
}

let supabaseClient;
function getSupabaseStorage() {
  const url = process.env.SUPABASE_URL || '';
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !key) return null;
  if (!supabaseClient) {
    supabaseClient = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
  }
  return supabaseClient.storage.from(process.env.SUPABASE_STORAGE_BUCKET || 'voiceover-private');
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function chooseStorageEncoding(data, contentType) {
  const normalized = String(contentType || '').toLowerCase();
  const compressible = normalized.includes('json') || normalized.startsWith('text/') || normalized === 'audio/wav' || normalized === 'audio/x-wav';
  if (!compressible || data.length < 1024) return { body: data, encoding: 'identity', pathSuffix: '' };
  const compressed = gzipSync(data, { level: 6 });
  if (compressed.length >= Math.floor(data.length * 0.95)) {
    return { body: data, encoding: 'identity', pathSuffix: '' };
  }
  return { body: compressed, encoding: 'gzip', pathSuffix: '.gz' };
}

async function uploadSupabaseObject(path, body, contentType, options = {}) {
  const storage = getSupabaseStorage();
  if (!storage) return null;
  const data = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const selected = chooseStorageEncoding(data, contentType);
  const objectPath = path + selected.pathSuffix;
  const objectContentType = selected.encoding === 'gzip' ? 'application/gzip' : contentType;
  const manifest = {
    version: 1,
    objectPath,
    encoding: selected.encoding,
    contentType,
    originalBytes: data.length,
    storedBytes: selected.body.length,
    sha256: sha256(data),
    updatedAt: new Date().toISOString(),
  };

  const { error: uploadError } = await storage.upload(objectPath, selected.body, {
    contentType: objectContentType,
    cacheControl: '0',
    upsert: true,
  });
  if (uploadError) throw new Error(`Supabase Storage upload failed: ${uploadError.message}`);

  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const { error: manifestError } = await storage.upload(`${path}.meta.json`, manifestBytes, {
    contentType: 'application/json',
    cacheControl: '0',
    upsert: true,
  });
  if (manifestError) {
    await storage.remove([objectPath, `${path}.meta.json`]).catch(() => {});
    throw new Error(`Supabase Storage manifest write failed: ${manifestError.message}`);
  }
  return { pathname: path, contentType, encoding: selected.encoding, originalBytes: data.length, storedBytes: selected.body.length };
}

async function downloadSupabaseObject(path) {
  const storage = getSupabaseStorage();
  if (!storage) return null;

  const { data: manifestFile, error: manifestError } = await storage.download(`${path}.meta.json`);
  if (!manifestError && manifestFile) {
    let manifest;
    try { manifest = JSON.parse(await manifestFile.text()); }
    catch { throw new Error(`Storage manifest for ${path} is invalid JSON.`); }
    if (manifest?.version !== 1 || typeof manifest.objectPath !== 'string' ||
        !['identity', 'gzip'].includes(manifest.encoding) || typeof manifest.sha256 !== 'string') {
      throw new Error(`Storage manifest for ${path} has an unsupported format.`);
    }
    const { data: storedFile, error: objectError } = await storage.download(manifest.objectPath);
    if (objectError || !storedFile) throw new Error(`Stored object ${path} could not be downloaded: ${objectError?.message || 'not found'}`);
    const stored = Buffer.from(await storedFile.arrayBuffer());
    if (stored.length !== manifest.storedBytes) throw new Error(`Stored byte count check failed for ${path}.`);
    const original = manifest.encoding === 'gzip' ? gunzipSync(stored) : stored;
    if (original.length !== manifest.originalBytes || sha256(original) !== manifest.sha256) {
      throw new Error(`Storage integrity check failed for ${path} (size or SHA-256 mismatch).`);
    }
    return { data: original, contentType: manifest.contentType || 'application/octet-stream' };
  }

  const { data: rawFile, error: rawError } = await storage.download(path);
  if (!rawError && rawFile) {
    const raw = Buffer.from(await rawFile.arrayBuffer());
    return { data: raw, contentType: rawFile.type || 'application/octet-stream' };
  }

  const notFound = (error) => !error || Number(error.statusCode || error.status) === 404 || error.name === 'NotFound';
  if (manifestError && !notFound(manifestError)) {
    throw new Error(`Supabase Storage manifest read failed: ${manifestError.message}`);
  }
  if (rawError && !notFound(rawError)) {
    throw new Error(`Supabase Storage object read failed: ${rawError.message}`);
  }
  return null;
}

function inferContentType(path) {
  const lower = String(path || '').toLowerCase();
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.m4a')) return 'audio/mp4';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  if (lower.endsWith('.opus')) return 'audio/opus';
  if (lower.endsWith('.flac')) return 'audio/flac';
  if (lower.endsWith('.webm')) return 'audio/webm';
  return 'application/octet-stream';
}

async function readLegacyBlob(path) {
  try {
    const result = await get(path, { access: 'private' });
    if (!result || result.statusCode !== 200) return null;
    return {
      data: Buffer.from(await new Response(result.stream).arrayBuffer()),
      contentType: result.blob?.contentType || result.contentType || inferContentType(path),
    };
  } catch (error) {
    const detail = String(error?.message || error).slice(0, 240);
    console.error('Legacy Blob read unavailable; refusing to treat existing data as missing:', detail);
    const guarded = new Error(
      `Legacy Vercel Blob storage is unavailable, so existing voice/job metadata could not be read. No empty index was written. Restore access to the old private Blob store before changing saved voices or jobs. Provider detail: ${detail}`
    );
    guarded.status = 503;
    guarded.code = 'LEGACY_STORAGE_UNAVAILABLE';
    throw guarded;
  }
}

const SUPABASE_ONLY_PREFIX = 'voiceover/v2/';

export function isSupabaseOnlyPath(path) {
  return typeof path === 'string' && path.startsWith(SUPABASE_ONLY_PREFIX);
}

async function readBlob(path) {
  if (getSupabaseStorage()) {
    const current = await downloadSupabaseObject(path);
    if (current) return current.data;

    // New v2 data is Supabase-native. Never query the suspended legacy Blob
    // store for a path that did not exist in the old namespace.
    if (isSupabaseOnlyPath(path)) return null;

    // Legacy objects are read-through migrated only when the old store is readable.
    const legacy = await readLegacyBlob(path);
    if (!legacy) return null;
    await uploadSupabaseObject(path, legacy.data, legacy.contentType);
    return legacy.data;
  }
  if (isSupabaseOnlyPath(path)) return null;
  const legacy = await readLegacyBlob(path);
  return legacy?.data || null;
}

async function readJson(path, fallback) {
  const data = await readBlob(path);
  if (!data) return fallback;
  try { return JSON.parse(data.toString('utf8')); } catch { throw new Error(`Stored JSON object ${path} is corrupt and was not overwritten.`); }
}

async function writeJson(path, value) {
  const body = Buffer.from(JSON.stringify(value));
  if (getSupabaseStorage()) {
    await uploadSupabaseObject(path, body, 'application/json; charset=utf-8');
    return;
  }
  await put(path, body, {
    access: 'private', addRandomSuffix: false, allowOverwrite: true,
    contentType: 'application/json; charset=utf-8', cacheControlMaxAge: 0,
  });
}

async function storePrivate(path, data, contentType) {
  if (getSupabaseStorage()) {
    return uploadSupabaseObject(path, data, contentType);
  }
  const blob = await put(path, data, {
    access: 'private', addRandomSuffix: false, allowOverwrite: true,
    contentType, cacheControlMaxAge: 0,
  });
  return { pathname: blob.pathname, contentType, encoding: 'identity' };
}

async function deletePrivateMany(paths) {
  const uniquePaths = [...new Set(paths.filter(path => typeof path === 'string' && path.length > 0))];
  const storage = getSupabaseStorage();
  if (storage && uniquePaths.length) {
    const objects = uniquePaths.flatMap(path => [path, `${path}.gz`, `${path}.meta.json`]);
    for (let offset = 0; offset < objects.length; offset += 1000) {
      const { error } = await storage.remove(objects.slice(offset, offset + 1000));
      if (error && Number(error.statusCode || error.status) !== 404) throw new Error(`Supabase Storage delete failed: ${error.message}`);
    }
  }
  await Promise.all(uniquePaths.map(path => del(path).catch(() => {})));
}

async function deletePrivate(path) { await deletePrivateMany([path]); }


const CLEANUP_UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const GENERATED_AUDIO_OBJECT_RE = new RegExp('^voiceover/v2/audio/(' + CLEANUP_UUID_PATTERN + ')/part-[0-9]{3}[.]mp3(?:[.]gz|[.]meta[.]json)?$', 'i');
const GENERATED_JOB_OBJECT_RE = new RegExp('^voiceover/v2/jobs/(' + CLEANUP_UUID_PATTERN + ')[.]json(?:[.]gz|[.]meta[.]json)?
export function isGeneratedStorageCleanupPath(path) {
  return typeof path === 'string' &&
    (GENERATED_AUDIO_OBJECT_RE.test(path) || GENERATED_JOB_OBJECT_RE.test(path) || LEGACY_FINAL_AUDIO_OBJECT_RE.test(path) || JOBS_INDEX_OBJECT_RE.test(path));
}

async function listStorageObjectsUnder(storage, prefix) {
  const found = [];
  async function visit(folder, depth = 0) {
    if (depth > 6) throw new Error('Storage cleanup stopped: unexpected folder nesting.');
    for (let offset = 0; ; offset += 100) {
      const { data, error } = await storage.list(folder, {
        limit: 100, offset, sortBy: { column: 'name', order: 'asc' },
      });
      if (error) throw new Error('Supabase Storage listing failed for ' + folder + ': ' + error.message);
      const entries = Array.isArray(data) ? data : [];
      for (const item of entries) {
        const objectPath = folder + '/' + item.name;
        if (item.id === null) {
          await visit(objectPath, depth + 1);
        } else {
          found.push({ path: objectPath, size: Number(item.metadata?.size ?? item.size ?? 0) || 0 });
          if (found.length > 10000) throw new Error('Storage cleanup stopped: more than 10,000 generated objects were found.');
        }
      }
      if (entries.length < 100) break;
    }
  }
  await visit(prefix);
  return found;
}

/**
 * Permanently removes generated MP3 chunks, generation job records and the
 * jobs index using the Supabase Storage API. Voice profiles, voice reference
 * recordings, Freesound OAuth data, stock manifests and unrelated files are
 * deliberately outside the allowlist.
 */
export async function clearGeneratedStorage() {
  const storage = getSupabaseStorage();
  if (!storage) throw inputError('Supabase private Storage is not configured.', 503);

  // Serialise against generation creation/index changes before enumerating.
  const indexLock = await acquireGenerationLock('__jobs_index__');
  const jobLocks = [];
  try {
    const index = await readJson(JOBS_INDEX_PATH, { ids: [] });
    const indexedIds = (Array.isArray(index?.ids) ? index.ids : []).filter(isUuid);
    const [audioBefore, jobsBefore, legacyAudioBefore] = await Promise.all([
      listStorageObjectsUnder(storage, 'voiceover/v2/audio'),
      listStorageObjectsUnder(storage, 'voiceover/v2/jobs'),
      listStorageObjectsUnder(storage, 'voiceover/final'),
    ]);
    const pathIds = [...audioBefore, ...jobsBefore, ...legacyAudioBefore].flatMap(({ path }) => {
      const match = path.match(GENERATED_AUDIO_OBJECT_RE) ||
        path.match(GENERATED_JOB_OBJECT_RE) || path.match(LEGACY_FINAL_AUDIO_OBJECT_RE);
      return match ? [match[1]] : [];
    });
    const jobIds = [...new Set([...indexedIds, ...pathIds])].sort();

    // A running synthesis/deletion owns this lock. Abort before deleting any
    // object rather than racing an active job or leaving a partial generation.
    for (const id of jobIds) jobLocks.push(await acquireGenerationLock(id));

    const [audioObjects, jobObjects, legacyAudioObjects, metadataObjects] = await Promise.all([
      listStorageObjectsUnder(storage, 'voiceover/v2/audio'),
      listStorageObjectsUnder(storage, 'voiceover/v2/jobs'),
      listStorageObjectsUnder(storage, 'voiceover/final'),
      listStorageObjectsUnder(storage, 'voiceover/v2/metadata'),
    ]);
    const jobIdSet = new Set(jobIds);
    const audioTargets = [
      ...audioObjects.filter(({ path }) => {
        const match = path.match(GENERATED_AUDIO_OBJECT_RE);
        return match && jobIdSet.has(match[1]);
      }),
      ...legacyAudioObjects.filter(({ path }) => {
        const match = path.match(LEGACY_FINAL_AUDIO_OBJECT_RE);
        return match && jobIdSet.has(match[1]);
      }),
    ];
    const jobTargets = jobObjects.filter(({ path }) => {
      const match = path.match(GENERATED_JOB_OBJECT_RE);
      return match && jobIdSet.has(match[1]);
    });
    const indexTargets = metadataObjects.filter(({ path }) => JOBS_INDEX_OBJECT_RE.test(path));
    const indexPaths = [JOBS_INDEX_PATH, JOBS_INDEX_PATH + '.gz', JOBS_INDEX_PATH + '.meta.json'];
    const targets = [...new Map(
      [...audioTargets, ...jobTargets, ...indexTargets, ...indexPaths.map(path => ({ path, size: 0 }))]
        .filter(item => isGeneratedStorageCleanupPath(item.path))
        .map(item => [item.path, item])
    ).values()];
    const paths = targets.map(item => item.path);

    for (let offset = 0; offset < paths.length; offset += 1000) {
      const { error } = await storage.remove(paths.slice(offset, offset + 1000));
      if (error && Number(error.statusCode || error.status) !== 404) {
        throw new Error('Supabase Storage generated-data deletion failed: ' + error.message);
      }
    }

    // Remove a legacy Vercel Blob index too, if an older deployment wrote one.
    await del(JOBS_INDEX_PATH).catch(() => {});
    return {
      deleted: true,
      generation_jobs: jobIds.length,
      audio_objects_deleted: audioTargets.length,
      job_record_objects_deleted: jobTargets.length,
      jobs_index_objects_deleted: indexTargets.length,
      total_objects_deleted: targets.length,
      bytes_deleted: targets.reduce((sum, item) => sum + item.size, 0),
      preserved: ['voiceover/v2/metadata/voices.json', 'voiceover/v2/references/**'],
    };
  } finally {
    for (const lock of jobLocks.reverse()) await releaseGenerationLock(lock);
    await releaseGenerationLock(indexLock);
  }
}


const VOICES_PATH = 'voiceover/v2/metadata/voices.json';
const JOBS_INDEX_PATH = 'voiceover/v2/metadata/jobs.json';
const JOBS_PATH = (id) => `voiceover/v2/jobs/${id}.json`;

export async function listVoices() {
  const data = await readJson(VOICES_PATH, { items: [] });
  const items = data.items || [];
  if (getSupabaseStorage()) {
    for (const profile of items) {
      if (profile.referencePath) {
        try { await readBlob(profile.referencePath); }
        catch (error) { console.warn('Legacy voice reference migration deferred:', String(error?.message || error).slice(0, 180)); }
      }
    }
  }
  return items.sort((a, b) => b.createdAt - a.createdAt);
}

export async function createVoiceProfile({ title, description = '', audio, contentType = 'audio/wav', filename = 'reference.wav', consentConfirmed }) {
  if (!consentConfirmed) throw inputError('Please confirm that you own this voice or have permission to clone it.');
  if (!title || title.trim().length < 2 || title.trim().length > 60) throw inputError('Voice name must be between 2 and 60 characters.');
  if (!Buffer.isBuffer(audio) || audio.length < 12000) throw inputError('Audio must be at least 12 KB.');
  if (audio.length > MAX_AUDIO_BYTES) throw inputError('Audio exceeds the 4 MB upload limit.', 413);
  const allowed = ['audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/ogg', 'audio/opus', 'audio/flac', 'audio/webm'];
  if (!allowed.includes(contentType.toLowerCase())) throw inputError('Unsupported audio type. Upload WAV, MP3, M4A, OGG, FLAC or WebM.');

  const safeName = filename.replace(/[^\w.-]+/g, '_').slice(0, 80) || 'reference.wav';
  const profileId = randomUUID();
  const referencePath = `voiceover/v2/references/${profileId}/${safeName}`;
  await storePrivate(referencePath, audio, contentType);

  const form = new FormData();
  form.set('type', 'tts');
  form.set('title', title.trim());
  form.set('description', description.trim().slice(0, 300));
  form.set('visibility', 'private');
  form.set('train_mode', 'fast');
  form.set('enhance_audio_quality', 'true');
  form.append('voices', new Blob([audio], { type: contentType }), safeName);

  let createdModelId = null;
  try {
    const response = await fishFetch('/model', { method: 'POST', body: form });
    const model = await response.json();
    const modelId = model._id || model.id;
    if (!modelId) throw new Error('Fish Audio did not return a voice model ID.');
    createdModelId = modelId;
    const profile = {
      id: profileId, modelId, title: title.trim(), description: description.trim().slice(0, 300),
      state: model.state || 'created', referencePath, contentType, filename: safeName,
      createdAt: Date.now(), provider: 'fish-audio', consentConfirmed: true,
    };
    const indexLock = await acquireGenerationLock('__voices_index__');
    try {
      const index = await readJson(VOICES_PATH, { items: [] });
      index.items = [profile, ...(index.items || []).filter(x => x.id !== profileId)];
      await writeJson(VOICES_PATH, index);
    } finally {
      await releaseGenerationLock(indexLock);
    }
    return profile;
  } catch (error) {
    if (createdModelId) {
      await fishFetch(`/model/${encodeURIComponent(createdModelId)}`, { method: 'DELETE' }).catch(() => {});
    }
    await deletePrivate(referencePath).catch(() => {});
    throw error;
  }
}


export async function previewVoiceProfile(id) {
  const profile = (await listVoices()).find(item => item.id === id);
  if (!profile) throw inputError('Voice profile not found.', 404);

  const response = await fishFetch('/v1/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', model: 's2.1-pro-free' },
    body: JSON.stringify({
      text: 'नमस्ते! यह मेरी आवाज़ का एक छोटा सा नमूना है। आज हम एक नए विषय के बारे में जानेंगे।',
      reference_id: profile.modelId,
      format: 'mp3',
      language: 'hi',
      latency: 'normal',
      normalize: true,
      prosody: { speed: 1, volume: 0, normalize_loudness: true },
    }),
  });
  const audio = Buffer.from(await response.arrayBuffer());
  if (audio.length < 1000 || audio.length > 2 * 1024 * 1024) {
    throw new Error('Fish Audio returned an invalid preview audio file.');
  }
  return { voiceId: profile.id, contentType: 'audio/mpeg', audioBase64: audio.toString('base64') };
}

export async function deleteVoiceProfile(id) {
  const lock = await acquireGenerationLock('__voices_index__');
  try {
    const index = await readJson(VOICES_PATH, { items: [] });
    const profile = (index.items || []).find(x => x.id === id);
    if (!profile) throw inputError('Voice profile not found.', 404);
    await fishFetch(`/model/${encodeURIComponent(profile.modelId)}`, { method: 'DELETE' });
    if (profile.referencePath) await deletePrivate(profile.referencePath);
    index.items = index.items.filter(x => x.id !== id);
    await writeJson(VOICES_PATH, index);
    return { deleted: true, id };
  } finally {
    await releaseGenerationLock(lock);
  }
}

function splitScript(script) {
  const paragraphs = script.replace(/\r/g, '').split(/\n+/).map(x => x.trim()).filter(Boolean);
  const chunks = [];
  let current = '';
  const add = (piece) => {
    const next = current ? `${current} ${piece}` : piece;
    if (next.length <= CHUNK_CHARS) current = next;
    else {
      if (current) chunks.push(current);
      current = piece;
    }
  };
  for (const paragraph of paragraphs) {
    if (paragraph.length <= CHUNK_CHARS) { add(paragraph); continue; }
    const sentences = paragraph.match(/[^.!?।]+[.!?।]?/g) || [paragraph];
    for (const sentenceRaw of sentences) {
      let sentence = sentenceRaw.trim();
      while (sentence.length > CHUNK_CHARS) {
        let cut = sentence.lastIndexOf(' ', CHUNK_CHARS);
        if (cut < 350) cut = CHUNK_CHARS;
        add(sentence.slice(0, cut).trim());
        sentence = sentence.slice(cut).trim();
      }
      if (sentence) add(sentence);
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export async function createGeneration({ voiceId, script, language = 'auto', format = 'mp3', speed = 1, volume = 0, model }) {
  const text = String(script || '').trim();
  if (text.length < 10) throw inputError('Script must contain at least 10 characters.');
  if (text.length > MAX_SCRIPT_CHARS) throw inputError(`Script is too long. Maximum is ${MAX_SCRIPT_CHARS.toLocaleString()} characters.`);
  if (!['auto', 'en', 'hi'].includes(language)) throw inputError('Language must be auto, en, or hi.');
  if (format !== 'mp3') throw inputError('MP3 is the only supported output format. WAV and Opus chunk concatenation is not enabled.');
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.5 || speed > 2) throw inputError('Speed must be a number between 0.5 and 2.');
  if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < -12 || volume > 12) throw inputError('Volume must be a number between -12 and 12.');
  const profile = (await listVoices()).find(x => x.id === voiceId);
  if (!profile) throw inputError('Select a saved voice profile first.', 404);
  const chunks = splitScript(text);
  if (!chunks.length || chunks.length > 180) throw inputError('Script produced too many chunks. Reduce the script length.');
  const generationId = randomUUID();
  const generation = {
    id: generationId, voiceId, voiceTitle: profile.title, modelId: profile.modelId,
    script: text, chunks, nextChunkIndex: 0, totalChunks: chunks.length, completedChunks: 0,
    status: 'queued', format: 'mp3',
    language: ['en', 'hi', 'auto'].includes(language) ? language : 'auto',
    speed,
    volume,
    model: 's2.1-pro-free',
    parts: [], createdAt: Date.now(), updatedAt: Date.now(), error: null,
  };
  // Hold the jobs-index lock while writing the job and its index entry. Bulk
  // cleanup uses the same lock so it cannot miss a just-created generation.
  const indexLock = await acquireGenerationLock('__jobs_index__');
  try {
    await writeJson(JOBS_PATH(generationId), generation);
    const index = await readJson(JOBS_INDEX_PATH, { ids: [] });
    index.ids = [generationId, ...(index.ids || []).filter(id => id !== generationId)].slice(0, 100);
    await writeJson(JOBS_INDEX_PATH, index);
  } catch (error) {
    await deletePrivate(JOBS_PATH(generationId)).catch(() => {});
    throw error;
  } finally {
    await releaseGenerationLock(indexLock);
  }
  return publicJob(generation);
}

function publicJob(job) {
  return {
    id: job.id, voiceId: job.voiceId, voiceTitle: job.voiceTitle, status: job.status,
    totalChunks: job.totalChunks, completedChunks: job.completedChunks,
    progress: job.totalChunks ? Math.round((job.completedChunks / job.totalChunks) * 100) : 0,
    createdAt: job.createdAt, updatedAt: job.updatedAt, error: job.error || null,
    format: job.format,
    outputBytes: Number.isSafeInteger(job.outputBytes) && job.outputBytes > 0 ? job.outputBytes : null,
    downloadUrl: job.status === 'completed' ? createDownloadUrl(job.id) : null,
  };
}

export async function getGeneration(id) {
  if (!isUuid(id)) return null;
  const job = await readJson(JOBS_PATH(id), null);
  return job ? publicJob(job) : null;
}

export async function listGenerations(limit = 100) {
  const index = await readJson(JOBS_INDEX_PATH, { ids: [] });
  const out = [];
  for (const id of (index.ids || []).slice(0, Math.min(100, Math.max(1, limit)))) {
    const job = await readJson(JOBS_PATH(id), null);
    if (job) out.push(publicJob(job));
  }
  return out;
}

async function updateJobsIndex(id) {
  const lock = await acquireGenerationLock('__jobs_index__');
  try {
    const index = await readJson(JOBS_INDEX_PATH, { ids: [] });
    index.ids = [id, ...(index.ids || []).filter(x => x !== id)].slice(0, 100);
    await writeJson(JOBS_INDEX_PATH, index);
  } finally {
    await releaseGenerationLock(lock);
  }
}

async function removeJobFromIndex(id) {
  const lock = await acquireGenerationLock('__jobs_index__');
  try {
    const index = await readJson(JOBS_INDEX_PATH, { ids: [] });
    index.ids = (index.ids || []).filter(existingId => existingId !== id);
    await writeJson(JOBS_INDEX_PATH, index);
  } finally {
    await releaseGenerationLock(lock);
  }
}

function audioPartPath(jobId, index) {
  return `voiceover/v2/audio/${jobId}/part-${String(index + 1).padStart(3, '0')}.mp3`;
}

export function generationAudioPaths(jobId, job) {
  if (!isUuid(jobId)) throw inputError('Invalid generation ID.');
  const count = Number.isInteger(job?.totalChunks) ? job.totalChunks : (Array.isArray(job?.parts) ? job.parts.length : 0);
  if (count < 0 || count > 180) throw inputError('Generation chunk metadata is invalid.');
  const paths = new Set();
  for (let index = 0; index < count; index += 1) paths.add(audioPartPath(jobId, index));
  if (typeof job?.finalPath === 'string' && job.finalPath.startsWith('voiceover/') && !job.finalPath.split('/').includes('..')) paths.add(job.finalPath);
  return [...paths];
}

async function firstMissingChunkIndex(job) {
  for (let index = 0; index < job.totalChunks; index += 1) {
    const chunk = await readBlob(audioPartPath(job.id, index));
    if (!chunk) return index;
  }
  return -1;
}

async function assembleFinalAudio(job) {
  if (!Number.isInteger(job.totalChunks) || job.totalChunks < 1 || job.totalChunks > 180) {
    throw new Error('Generation chunk metadata is invalid.');
  }
  let totalBytes = 0;
  const verifiedParts = [];
  for (let index = 0; index < job.totalChunks; index += 1) {
    const path = audioPartPath(job.id, index);
    const item = await readBlob(path);
    if (!item) throw new Error(`Audio chunk ${index + 1} is missing; the generation can be resumed.`);
    totalBytes += item.length;
    verifiedParts.push(path);
  }
  // MP3 is already compressed. Keep chunks as separate verified objects and
  // stream them in order at download time instead of duplicating a large final file.
  job.parts = verifiedParts;
  job.finalPath = null;
  job.outputBytes = totalBytes;
  job.status = 'completed';
  job.updatedAt = Date.now();
}

const activeGenerationRuns = new Set();

async function acquireGenerationLock(id) {
  if (typeof id !== 'string' || !id.trim() || id.length > 80) throw inputError('Invalid generation ID.');
  if (activeGenerationRuns.has(id)) throw inputError('This generation is already being processed.', 409);
  activeGenerationRuns.add(id);
  const token = randomUUID();
  try {
    const storage = getSupabaseStorage();
    if (storage) {
      const { data, error } = await supabaseClient.rpc('voiceover_acquire_generation_lock', {
        p_job_id: id,
        p_lock_token: token,
        p_lease_seconds: 180,
      });
      if (error) throw new Error(`Generation lock check failed. Apply supabase/voiceover-storage.sql first: ${error.message}`);
      if (data !== true) throw inputError('This generation is already being processed by another request.', 409);
      return { id, token, remote: true };
    }
    return { id, token, remote: false };
  } catch (error) {
    activeGenerationRuns.delete(id);
    throw error;
  }
}

async function releaseGenerationLock(lock) {
  try {
    if (lock.remote && supabaseClient) {
      const { error } = await supabaseClient.rpc('voiceover_release_generation_lock', {
        p_job_id: lock.id,
        p_lock_token: lock.token,
      });
      if (error) console.error('Could not release generation lock; lease will expire:', error.message);
    }
  } finally {
    activeGenerationRuns.delete(lock.id);
  }
}

export async function processGeneration(id) {
  if (!isUuid(id)) throw inputError('Invalid generation ID.');
  const lock = await acquireGenerationLock(id);
  try {
    const job = await readJson(JOBS_PATH(id), null);
    if (!job) throw inputError('Generation not found.', 404);
    if (job.status === 'completed') return publicJob(job);
    if (job.status === 'failed') throw inputError(job.error || 'Generation failed. Retry the failed job first.', 409);
    if (job.status === 'processing' && !lock.remote) {
      throw inputError('This generation is marked as processing. Retry after its active request finishes.', 409);
    }

    // If a previous Vercel invocation expired, the Postgres lease can expire too.
    // The next owner resumes the same job and reuses a saved part if one already exists.
    job.status = 'processing';
    job.updatedAt = Date.now();
    job.error = null;
    await writeJson(JOBS_PATH(id), job);
    try {
      if (job.completedChunks >= job.totalChunks || job.nextChunkIndex >= job.totalChunks) {
        const missingIndex = await firstMissingChunkIndex(job);
        if (missingIndex === -1) {
          await assembleFinalAudio(job);
          await writeJson(JOBS_PATH(id), job);
          await updateJobsIndex(id);
          return publicJob(job);
        }
        // Rewind to the first absent object and regenerate only that part.
        job.nextChunkIndex = missingIndex;
        job.completedChunks = missingIndex;
      }

      const index = job.nextChunkIndex;
      if (index >= job.totalChunks || !job.chunks[index]) throw new Error('Generation is in an inconsistent state.');
      const partPath = audioPartPath(id, index);
      let audio = await readBlob(partPath);
      if (!audio) {
        const payload = {
          text: job.chunks[index], reference_id: job.modelId, format: 'mp3',
          latency: 'normal', normalize: true,
          prosody: { speed: job.speed, volume: job.volume, normalize_loudness: true },
        };
        if (job.language !== 'auto') payload.language = job.language;
        const response = await fishFetch('/v1/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', model: 's2.1-pro-free' },
          body: JSON.stringify(payload),
        });
        audio = Buffer.from(await response.arrayBuffer());
        if (audio.length < 1000) throw new Error('Fish Audio returned an unexpectedly small audio file.');
        await storePrivate(partPath, audio, 'audio/mpeg');
      }

      job.parts = Array.isArray(job.parts) ? job.parts : [];
      job.parts[index] = partPath;
      job.nextChunkIndex = index + 1;
      job.completedChunks = index + 1;
      job.updatedAt = Date.now();
      if (job.completedChunks === job.totalChunks) {
        await assembleFinalAudio(job);
      } else {
        job.status = 'queued';
      }
      await writeJson(JOBS_PATH(id), job);
      await updateJobsIndex(id);
      return publicJob(job);
    } catch (error) {
      job.status = 'failed';
      job.error = String(error?.message || error).slice(0, 700);
      job.updatedAt = Date.now();
      await writeJson(JOBS_PATH(id), job);
      throw error;
    }
  } finally {
    await releaseGenerationLock(lock);
  }
}

export async function retryGeneration(id) {
  if (!isUuid(id)) throw inputError('Invalid generation ID.');
  const lock = await acquireGenerationLock(id);
  try {
    const job = await readJson(JOBS_PATH(id), null);
    if (!job) throw inputError('Generation not found.', 404);
    if (job.status === 'completed') return publicJob(job);
    if (job.status === 'processing' && !lock.remote) {
      throw inputError('This generation is marked as processing. Retry after its active request finishes.', 409);
    }
    job.status = 'queued';
    job.error = null;
    job.updatedAt = Date.now();
    await writeJson(JOBS_PATH(id), job);
    return publicJob(job);
  } finally {
    await releaseGenerationLock(lock);
  }
}

export async function deleteGeneration(id) {
  if (!isUuid(id)) throw inputError('Invalid generation ID.');
  const lock = await acquireGenerationLock(id);
  try {
    const job = await readJson(JOBS_PATH(id), null);
    if (!job) throw inputError('Generation not found.', 404);
    const audioPaths = generationAudioPaths(id, job);
    await deletePrivateMany(audioPaths);
    await deletePrivate(JOBS_PATH(id));
    await removeJobFromIndex(id);
    return { deleted: true, id, deletedAudioObjects: audioPaths.length };
  } finally {
    await releaseGenerationLock(lock);
  }
}

export function resolvePublicDownloadBase(env = process.env) {
  // Third-party editors cannot pass Vercel's preview SSO/share cookie. Always
  // sign links against the public production domain, even when MCP runs on a
  // protected Preview deployment.
  const configured = env.VOICEOVER_PUBLIC_BASE_URL ||
    env.VERCEL_PROJECT_PRODUCTION_URL ||
    'voiceover-studio-engine-lilac.vercel.app';
  try {
    const candidate = configured.startsWith('https://') || configured.startsWith('http://') ? configured : 'https://' + configured;
    return new URL(candidate).origin;
  } catch {
    const fallback = String(env.VERCEL_URL || '').replace('https://', '').replace('http://', '').replace(/\/+$/, '');
    return fallback ? 'https://' + fallback : '';
  }
}

function createDownloadUrl(id, ttlSeconds = 900) {
  const secret = process.env.VOICEOVER_DOWNLOAD_SECRET || '';
  if (secret.length < 32) throw new Error('Download signing secret must be configured with at least 32 characters.');
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = createHmac('sha256', secret).update(id + '.' + expires).digest('hex');
  const base = resolvePublicDownloadBase();
  return base + '/api/download?id=' + encodeURIComponent(id) + '&expires=' + expires + '&sig=' + sig;
}
export async function verifyDownload(id, expires, sig) {
  if (!isUuid(id) || !/^\d+$/.test(String(expires)) || Number(expires) < Math.floor(Date.now() / 1000)) return null;
  if (Number(expires) > Math.floor(Date.now() / 1000) + 3600) return null;
  const secret = process.env.VOICEOVER_DOWNLOAD_SECRET || '';
  if (secret.length < 32) return null;
  const expected = createHmac('sha256', secret).update(`${id}.${expires}`).digest('hex');
  if (!equalSecret(expected, sig)) return null;
  const job = await readJson(JOBS_PATH(id), null);
  if (!job || job.status !== 'completed') return null;

  if (Array.isArray(job.parts) && job.parts.length === job.totalChunks && job.parts.length > 0) {
    let index = 0;
    const parts = [...job.parts];
    const stream = new ReadableStream({
      async pull(controller) {
        if (index >= parts.length) {
          controller.close();
          return;
        }
        try {
          const chunk = await readBlob(parts[index++]);
          if (!chunk) throw new Error('A verified audio chunk is unavailable.');
          controller.enqueue(new Uint8Array(chunk));
        } catch (error) {
          controller.error(error);
        }
      },
    });
    return {
      stream,
      contentType: 'audio/mpeg',
      size: Number.isSafeInteger(job.outputBytes) ? job.outputBytes : undefined,
      format: 'mp3',
    };
  }

  // Compatibility path for completed jobs created by the earlier single-file implementation.
  if (job.finalPath) {
    const audio = await readBlob(job.finalPath);
    if (!audio) return null;
    return {
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(audio));
          controller.close();
        },
      }),
      contentType: 'audio/mpeg',
      size: audio.length,
      format: 'mp3',
    };
  }
  return null;
}

export async function testStorageConnection() {
  const storage = getSupabaseStorage();
  if (!storage) {
    return {
      connected: false,
      provider: 'supabase-storage',
      configured: false,
      bucket: process.env.SUPABASE_STORAGE_BUCKET || 'voiceover-private',
      missing: [
        ...(!process.env.SUPABASE_URL ? ['SUPABASE_URL'] : []),
        ...(!(process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY) ? ['SUPABASE_SECRET_KEY'] : []),
      ],
    };
  }
  const path = `voiceover/health/${randomUUID()}.json`;
  const payload = Buffer.from(JSON.stringify({ check: 'storage-roundtrip', createdAt: Date.now(), nonce: randomUUID() }));
  const lockJobId = `health-${randomUUID()}`;
  const lockToken = randomUUID();
  let lockAcquired = false;
  try {
    const { data: lockResult, error: lockError } = await supabaseClient.rpc('voiceover_acquire_generation_lock', {
      p_job_id: lockJobId,
      p_lock_token: lockToken,
      p_lease_seconds: 120,
    });
    if (lockError) throw new Error(`Supabase job-lock migration is missing or unavailable: ${lockError.message}`);
    if (lockResult !== true) throw new Error('Supabase job-lock test could not acquire an exclusive lease.');
    lockAcquired = true;

    const stored = await uploadSupabaseObject(path, payload, 'application/json');
    const restored = await downloadSupabaseObject(path);
    if (!restored || !restored.data.equals(payload)) {
      throw new Error('Storage round-trip did not return the original bytes.');
    }
    await deletePrivate(path);
    const { data: released, error: releaseError } = await supabaseClient.rpc('voiceover_release_generation_lock', {
      p_job_id: lockJobId,
      p_lock_token: lockToken,
    });
    if (releaseError || released !== true) throw new Error(`Supabase job-lock release test failed: ${releaseError?.message || 'lease was not released'}`);
    lockAcquired = false;
    return {
      connected: true,
      provider: 'supabase-storage',
      configured: true,
      bucket: process.env.SUPABASE_STORAGE_BUCKET || 'voiceover-private',
      writeReadDelete: true,
      integrityVerified: true,
      jobLockVerified: true,
      encoding: stored.encoding,
      originalBytes: stored.originalBytes,
      storedBytes: stored.storedBytes,
    };
  } catch (error) {
    await deletePrivate(path).catch(() => {});
    if (lockAcquired) {
      await supabaseClient.rpc('voiceover_release_generation_lock', {
        p_job_id: lockJobId,
        p_lock_token: lockToken,
      }).catch(() => {});
    }
    throw error;
  }
}

export async function testFishConnection() {
  const response = await fishFetch('/wallet/self/api-credit', { method: 'GET' });
  const data = await response.json();
  return { connected: true, credit: data, model: process.env.FISH_AUDIO_MODEL || 's2.1-pro-free', connector: process.env.FISH_CONNECTOR_REF || 'fish-audio/lime-park' };
}

export function errorResponse(error, fallbackStatus = 400) {
  const status = Number(error?.status) >= 400 && Number(error?.status) < 600 ? Number(error.status) : fallbackStatus;
  return json({ error: String(error?.message || 'Unexpected error').slice(0, 800) }, status);
}

export function jsonResponse(data, status = 200) { return json(data, status); }

export function audioLimit() { return MAX_AUDIO_BYTES; }
, 'i');
const LEGACY_FINAL_AUDIO_OBJECT_RE = new RegExp('^voiceover/final/(' + CLEANUP_UUID_PATTERN + ')[.]mp3(?:[.]gz|[.]meta[.]json)?
export function isGeneratedStorageCleanupPath(path) {
  return typeof path === 'string' &&
    (GENERATED_AUDIO_OBJECT_RE.test(path) || GENERATED_JOB_OBJECT_RE.test(path) || JOBS_INDEX_OBJECT_RE.test(path));
}

async function listStorageObjectsUnder(storage, prefix) {
  const found = [];
  async function visit(folder, depth = 0) {
    if (depth > 6) throw new Error('Storage cleanup stopped: unexpected folder nesting.');
    for (let offset = 0; ; offset += 100) {
      const { data, error } = await storage.list(folder, {
        limit: 100, offset, sortBy: { column: 'name', order: 'asc' },
      });
      if (error) throw new Error('Supabase Storage listing failed for ' + folder + ': ' + error.message);
      const entries = Array.isArray(data) ? data : [];
      for (const item of entries) {
        const objectPath = folder + '/' + item.name;
        if (item.id === null) {
          await visit(objectPath, depth + 1);
        } else {
          found.push({ path: objectPath, size: Number(item.metadata?.size ?? item.size ?? 0) || 0 });
          if (found.length > 10000) throw new Error('Storage cleanup stopped: more than 10,000 generated objects were found.');
        }
      }
      if (entries.length < 100) break;
    }
  }
  await visit(prefix);
  return found;
}

/**
 * Permanently removes generated MP3 chunks, generation job records and the
 * jobs index using the Supabase Storage API. Voice profiles, voice reference
 * recordings, Freesound OAuth data, stock manifests and unrelated files are
 * deliberately outside the allowlist.
 */
export async function clearGeneratedStorage() {
  const storage = getSupabaseStorage();
  if (!storage) throw inputError('Supabase private Storage is not configured.', 503);

  // Serialise against generation creation/index changes before enumerating.
  const indexLock = await acquireGenerationLock('__jobs_index__');
  const jobLocks = [];
  try {
    const index = await readJson(JOBS_INDEX_PATH, { ids: [] });
    const indexedIds = (Array.isArray(index?.ids) ? index.ids : []).filter(isUuid);
    const [audioBefore, jobsBefore] = await Promise.all([
      listStorageObjectsUnder(storage, 'voiceover/v2/audio'),
      listStorageObjectsUnder(storage, 'voiceover/v2/jobs'),
    ]);
    const pathIds = [...audioBefore, ...jobsBefore].flatMap(({ path }) => {
      const match = path.match(GENERATED_AUDIO_OBJECT_RE) || path.match(GENERATED_JOB_OBJECT_RE);
      return match ? [match[1]] : [];
    });
    const jobIds = [...new Set([...indexedIds, ...pathIds])].sort();

    // A running synthesis/deletion owns this lock. Abort before deleting any
    // object rather than racing an active job or leaving a partial generation.
    for (const id of jobIds) jobLocks.push(await acquireGenerationLock(id));

    const [audioObjects, jobObjects, metadataObjects] = await Promise.all([
      listStorageObjectsUnder(storage, 'voiceover/v2/audio'),
      listStorageObjectsUnder(storage, 'voiceover/v2/jobs'),
      listStorageObjectsUnder(storage, 'voiceover/v2/metadata'),
    ]);
    const jobIdSet = new Set(jobIds);
    const audioTargets = audioObjects.filter(({ path }) => {
      const match = path.match(GENERATED_AUDIO_OBJECT_RE);
      return match && jobIdSet.has(match[1]);
    });
    const jobTargets = jobObjects.filter(({ path }) => {
      const match = path.match(GENERATED_JOB_OBJECT_RE);
      return match && jobIdSet.has(match[1]);
    });
    const indexTargets = metadataObjects.filter(({ path }) => JOBS_INDEX_OBJECT_RE.test(path));
    const indexPaths = [JOBS_INDEX_PATH, JOBS_INDEX_PATH + '.gz', JOBS_INDEX_PATH + '.meta.json'];
    const targets = [...new Map(
      [...audioTargets, ...jobTargets, ...indexTargets, ...indexPaths.map(path => ({ path, size: 0 }))]
        .filter(item => isGeneratedStorageCleanupPath(item.path))
        .map(item => [item.path, item])
    ).values()];
    const paths = targets.map(item => item.path);

    for (let offset = 0; offset < paths.length; offset += 1000) {
      const { error } = await storage.remove(paths.slice(offset, offset + 1000));
      if (error && Number(error.statusCode || error.status) !== 404) {
        throw new Error('Supabase Storage generated-data deletion failed: ' + error.message);
      }
    }

    // Remove a legacy Vercel Blob index too, if an older deployment wrote one.
    await del(JOBS_INDEX_PATH).catch(() => {});
    return {
      deleted: true,
      generation_jobs: jobIds.length,
      audio_objects_deleted: audioTargets.length,
      job_record_objects_deleted: jobTargets.length,
      jobs_index_objects_deleted: indexTargets.length,
      total_objects_deleted: targets.length,
      bytes_deleted: targets.reduce((sum, item) => sum + item.size, 0),
      preserved: ['voiceover/v2/metadata/voices.json', 'voiceover/v2/references/**'],
    };
  } finally {
    for (const lock of jobLocks.reverse()) await releaseGenerationLock(lock);
    await releaseGenerationLock(indexLock);
  }
}


const VOICES_PATH = 'voiceover/v2/metadata/voices.json';
const JOBS_INDEX_PATH = 'voiceover/v2/metadata/jobs.json';
const JOBS_PATH = (id) => `voiceover/v2/jobs/${id}.json`;

export async function listVoices() {
  const data = await readJson(VOICES_PATH, { items: [] });
  const items = data.items || [];
  if (getSupabaseStorage()) {
    for (const profile of items) {
      if (profile.referencePath) {
        try { await readBlob(profile.referencePath); }
        catch (error) { console.warn('Legacy voice reference migration deferred:', String(error?.message || error).slice(0, 180)); }
      }
    }
  }
  return items.sort((a, b) => b.createdAt - a.createdAt);
}

export async function createVoiceProfile({ title, description = '', audio, contentType = 'audio/wav', filename = 'reference.wav', consentConfirmed }) {
  if (!consentConfirmed) throw inputError('Please confirm that you own this voice or have permission to clone it.');
  if (!title || title.trim().length < 2 || title.trim().length > 60) throw inputError('Voice name must be between 2 and 60 characters.');
  if (!Buffer.isBuffer(audio) || audio.length < 12000) throw inputError('Audio must be at least 12 KB.');
  if (audio.length > MAX_AUDIO_BYTES) throw inputError('Audio exceeds the 4 MB upload limit.', 413);
  const allowed = ['audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/ogg', 'audio/opus', 'audio/flac', 'audio/webm'];
  if (!allowed.includes(contentType.toLowerCase())) throw inputError('Unsupported audio type. Upload WAV, MP3, M4A, OGG, FLAC or WebM.');

  const safeName = filename.replace(/[^\w.-]+/g, '_').slice(0, 80) || 'reference.wav';
  const profileId = randomUUID();
  const referencePath = `voiceover/v2/references/${profileId}/${safeName}`;
  await storePrivate(referencePath, audio, contentType);

  const form = new FormData();
  form.set('type', 'tts');
  form.set('title', title.trim());
  form.set('description', description.trim().slice(0, 300));
  form.set('visibility', 'private');
  form.set('train_mode', 'fast');
  form.set('enhance_audio_quality', 'true');
  form.append('voices', new Blob([audio], { type: contentType }), safeName);

  let createdModelId = null;
  try {
    const response = await fishFetch('/model', { method: 'POST', body: form });
    const model = await response.json();
    const modelId = model._id || model.id;
    if (!modelId) throw new Error('Fish Audio did not return a voice model ID.');
    createdModelId = modelId;
    const profile = {
      id: profileId, modelId, title: title.trim(), description: description.trim().slice(0, 300),
      state: model.state || 'created', referencePath, contentType, filename: safeName,
      createdAt: Date.now(), provider: 'fish-audio', consentConfirmed: true,
    };
    const indexLock = await acquireGenerationLock('__voices_index__');
    try {
      const index = await readJson(VOICES_PATH, { items: [] });
      index.items = [profile, ...(index.items || []).filter(x => x.id !== profileId)];
      await writeJson(VOICES_PATH, index);
    } finally {
      await releaseGenerationLock(indexLock);
    }
    return profile;
  } catch (error) {
    if (createdModelId) {
      await fishFetch(`/model/${encodeURIComponent(createdModelId)}`, { method: 'DELETE' }).catch(() => {});
    }
    await deletePrivate(referencePath).catch(() => {});
    throw error;
  }
}


export async function previewVoiceProfile(id) {
  const profile = (await listVoices()).find(item => item.id === id);
  if (!profile) throw inputError('Voice profile not found.', 404);

  const response = await fishFetch('/v1/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', model: 's2.1-pro-free' },
    body: JSON.stringify({
      text: 'नमस्ते! यह मेरी आवाज़ का एक छोटा सा नमूना है। आज हम एक नए विषय के बारे में जानेंगे।',
      reference_id: profile.modelId,
      format: 'mp3',
      language: 'hi',
      latency: 'normal',
      normalize: true,
      prosody: { speed: 1, volume: 0, normalize_loudness: true },
    }),
  });
  const audio = Buffer.from(await response.arrayBuffer());
  if (audio.length < 1000 || audio.length > 2 * 1024 * 1024) {
    throw new Error('Fish Audio returned an invalid preview audio file.');
  }
  return { voiceId: profile.id, contentType: 'audio/mpeg', audioBase64: audio.toString('base64') };
}

export async function deleteVoiceProfile(id) {
  const lock = await acquireGenerationLock('__voices_index__');
  try {
    const index = await readJson(VOICES_PATH, { items: [] });
    const profile = (index.items || []).find(x => x.id === id);
    if (!profile) throw inputError('Voice profile not found.', 404);
    await fishFetch(`/model/${encodeURIComponent(profile.modelId)}`, { method: 'DELETE' });
    if (profile.referencePath) await deletePrivate(profile.referencePath);
    index.items = index.items.filter(x => x.id !== id);
    await writeJson(VOICES_PATH, index);
    return { deleted: true, id };
  } finally {
    await releaseGenerationLock(lock);
  }
}

function splitScript(script) {
  const paragraphs = script.replace(/\r/g, '').split(/\n+/).map(x => x.trim()).filter(Boolean);
  const chunks = [];
  let current = '';
  const add = (piece) => {
    const next = current ? `${current} ${piece}` : piece;
    if (next.length <= CHUNK_CHARS) current = next;
    else {
      if (current) chunks.push(current);
      current = piece;
    }
  };
  for (const paragraph of paragraphs) {
    if (paragraph.length <= CHUNK_CHARS) { add(paragraph); continue; }
    const sentences = paragraph.match(/[^.!?।]+[.!?।]?/g) || [paragraph];
    for (const sentenceRaw of sentences) {
      let sentence = sentenceRaw.trim();
      while (sentence.length > CHUNK_CHARS) {
        let cut = sentence.lastIndexOf(' ', CHUNK_CHARS);
        if (cut < 350) cut = CHUNK_CHARS;
        add(sentence.slice(0, cut).trim());
        sentence = sentence.slice(cut).trim();
      }
      if (sentence) add(sentence);
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export async function createGeneration({ voiceId, script, language = 'auto', format = 'mp3', speed = 1, volume = 0, model }) {
  const text = String(script || '').trim();
  if (text.length < 10) throw inputError('Script must contain at least 10 characters.');
  if (text.length > MAX_SCRIPT_CHARS) throw inputError(`Script is too long. Maximum is ${MAX_SCRIPT_CHARS.toLocaleString()} characters.`);
  if (!['auto', 'en', 'hi'].includes(language)) throw inputError('Language must be auto, en, or hi.');
  if (format !== 'mp3') throw inputError('MP3 is the only supported output format. WAV and Opus chunk concatenation is not enabled.');
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.5 || speed > 2) throw inputError('Speed must be a number between 0.5 and 2.');
  if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < -12 || volume > 12) throw inputError('Volume must be a number between -12 and 12.');
  const profile = (await listVoices()).find(x => x.id === voiceId);
  if (!profile) throw inputError('Select a saved voice profile first.', 404);
  const chunks = splitScript(text);
  if (!chunks.length || chunks.length > 180) throw inputError('Script produced too many chunks. Reduce the script length.');
  const generationId = randomUUID();
  const generation = {
    id: generationId, voiceId, voiceTitle: profile.title, modelId: profile.modelId,
    script: text, chunks, nextChunkIndex: 0, totalChunks: chunks.length, completedChunks: 0,
    status: 'queued', format: 'mp3',
    language: ['en', 'hi', 'auto'].includes(language) ? language : 'auto',
    speed,
    volume,
    model: 's2.1-pro-free',
    parts: [], createdAt: Date.now(), updatedAt: Date.now(), error: null,
  };
  // Hold the jobs-index lock while writing the job and its index entry. Bulk
  // cleanup uses the same lock so it cannot miss a just-created generation.
  const indexLock = await acquireGenerationLock('__jobs_index__');
  try {
    await writeJson(JOBS_PATH(generationId), generation);
    const index = await readJson(JOBS_INDEX_PATH, { ids: [] });
    index.ids = [generationId, ...(index.ids || []).filter(id => id !== generationId)].slice(0, 100);
    await writeJson(JOBS_INDEX_PATH, index);
  } catch (error) {
    await deletePrivate(JOBS_PATH(generationId)).catch(() => {});
    throw error;
  } finally {
    await releaseGenerationLock(indexLock);
  }
  return publicJob(generation);
}

function publicJob(job) {
  return {
    id: job.id, voiceId: job.voiceId, voiceTitle: job.voiceTitle, status: job.status,
    totalChunks: job.totalChunks, completedChunks: job.completedChunks,
    progress: job.totalChunks ? Math.round((job.completedChunks / job.totalChunks) * 100) : 0,
    createdAt: job.createdAt, updatedAt: job.updatedAt, error: job.error || null,
    format: job.format,
    outputBytes: Number.isSafeInteger(job.outputBytes) && job.outputBytes > 0 ? job.outputBytes : null,
    downloadUrl: job.status === 'completed' ? createDownloadUrl(job.id) : null,
  };
}

export async function getGeneration(id) {
  if (!isUuid(id)) return null;
  const job = await readJson(JOBS_PATH(id), null);
  return job ? publicJob(job) : null;
}

export async function listGenerations(limit = 100) {
  const index = await readJson(JOBS_INDEX_PATH, { ids: [] });
  const out = [];
  for (const id of (index.ids || []).slice(0, Math.min(100, Math.max(1, limit)))) {
    const job = await readJson(JOBS_PATH(id), null);
    if (job) out.push(publicJob(job));
  }
  return out;
}

async function updateJobsIndex(id) {
  const lock = await acquireGenerationLock('__jobs_index__');
  try {
    const index = await readJson(JOBS_INDEX_PATH, { ids: [] });
    index.ids = [id, ...(index.ids || []).filter(x => x !== id)].slice(0, 100);
    await writeJson(JOBS_INDEX_PATH, index);
  } finally {
    await releaseGenerationLock(lock);
  }
}

async function removeJobFromIndex(id) {
  const lock = await acquireGenerationLock('__jobs_index__');
  try {
    const index = await readJson(JOBS_INDEX_PATH, { ids: [] });
    index.ids = (index.ids || []).filter(existingId => existingId !== id);
    await writeJson(JOBS_INDEX_PATH, index);
  } finally {
    await releaseGenerationLock(lock);
  }
}

function audioPartPath(jobId, index) {
  return `voiceover/v2/audio/${jobId}/part-${String(index + 1).padStart(3, '0')}.mp3`;
}

export function generationAudioPaths(jobId, job) {
  if (!isUuid(jobId)) throw inputError('Invalid generation ID.');
  const count = Number.isInteger(job?.totalChunks) ? job.totalChunks : (Array.isArray(job?.parts) ? job.parts.length : 0);
  if (count < 0 || count > 180) throw inputError('Generation chunk metadata is invalid.');
  const paths = new Set();
  for (let index = 0; index < count; index += 1) paths.add(audioPartPath(jobId, index));
  if (typeof job?.finalPath === 'string' && job.finalPath.startsWith('voiceover/') && !job.finalPath.split('/').includes('..')) paths.add(job.finalPath);
  return [...paths];
}

async function firstMissingChunkIndex(job) {
  for (let index = 0; index < job.totalChunks; index += 1) {
    const chunk = await readBlob(audioPartPath(job.id, index));
    if (!chunk) return index;
  }
  return -1;
}

async function assembleFinalAudio(job) {
  if (!Number.isInteger(job.totalChunks) || job.totalChunks < 1 || job.totalChunks > 180) {
    throw new Error('Generation chunk metadata is invalid.');
  }
  let totalBytes = 0;
  const verifiedParts = [];
  for (let index = 0; index < job.totalChunks; index += 1) {
    const path = audioPartPath(job.id, index);
    const item = await readBlob(path);
    if (!item) throw new Error(`Audio chunk ${index + 1} is missing; the generation can be resumed.`);
    totalBytes += item.length;
    verifiedParts.push(path);
  }
  // MP3 is already compressed. Keep chunks as separate verified objects and
  // stream them in order at download time instead of duplicating a large final file.
  job.parts = verifiedParts;
  job.finalPath = null;
  job.outputBytes = totalBytes;
  job.status = 'completed';
  job.updatedAt = Date.now();
}

const activeGenerationRuns = new Set();

async function acquireGenerationLock(id) {
  if (typeof id !== 'string' || !id.trim() || id.length > 80) throw inputError('Invalid generation ID.');
  if (activeGenerationRuns.has(id)) throw inputError('This generation is already being processed.', 409);
  activeGenerationRuns.add(id);
  const token = randomUUID();
  try {
    const storage = getSupabaseStorage();
    if (storage) {
      const { data, error } = await supabaseClient.rpc('voiceover_acquire_generation_lock', {
        p_job_id: id,
        p_lock_token: token,
        p_lease_seconds: 180,
      });
      if (error) throw new Error(`Generation lock check failed. Apply supabase/voiceover-storage.sql first: ${error.message}`);
      if (data !== true) throw inputError('This generation is already being processed by another request.', 409);
      return { id, token, remote: true };
    }
    return { id, token, remote: false };
  } catch (error) {
    activeGenerationRuns.delete(id);
    throw error;
  }
}

async function releaseGenerationLock(lock) {
  try {
    if (lock.remote && supabaseClient) {
      const { error } = await supabaseClient.rpc('voiceover_release_generation_lock', {
        p_job_id: lock.id,
        p_lock_token: lock.token,
      });
      if (error) console.error('Could not release generation lock; lease will expire:', error.message);
    }
  } finally {
    activeGenerationRuns.delete(lock.id);
  }
}

export async function processGeneration(id) {
  if (!isUuid(id)) throw inputError('Invalid generation ID.');
  const lock = await acquireGenerationLock(id);
  try {
    const job = await readJson(JOBS_PATH(id), null);
    if (!job) throw inputError('Generation not found.', 404);
    if (job.status === 'completed') return publicJob(job);
    if (job.status === 'failed') throw inputError(job.error || 'Generation failed. Retry the failed job first.', 409);
    if (job.status === 'processing' && !lock.remote) {
      throw inputError('This generation is marked as processing. Retry after its active request finishes.', 409);
    }

    // If a previous Vercel invocation expired, the Postgres lease can expire too.
    // The next owner resumes the same job and reuses a saved part if one already exists.
    job.status = 'processing';
    job.updatedAt = Date.now();
    job.error = null;
    await writeJson(JOBS_PATH(id), job);
    try {
      if (job.completedChunks >= job.totalChunks || job.nextChunkIndex >= job.totalChunks) {
        const missingIndex = await firstMissingChunkIndex(job);
        if (missingIndex === -1) {
          await assembleFinalAudio(job);
          await writeJson(JOBS_PATH(id), job);
          await updateJobsIndex(id);
          return publicJob(job);
        }
        // Rewind to the first absent object and regenerate only that part.
        job.nextChunkIndex = missingIndex;
        job.completedChunks = missingIndex;
      }

      const index = job.nextChunkIndex;
      if (index >= job.totalChunks || !job.chunks[index]) throw new Error('Generation is in an inconsistent state.');
      const partPath = audioPartPath(id, index);
      let audio = await readBlob(partPath);
      if (!audio) {
        const payload = {
          text: job.chunks[index], reference_id: job.modelId, format: 'mp3',
          latency: 'normal', normalize: true,
          prosody: { speed: job.speed, volume: job.volume, normalize_loudness: true },
        };
        if (job.language !== 'auto') payload.language = job.language;
        const response = await fishFetch('/v1/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', model: 's2.1-pro-free' },
          body: JSON.stringify(payload),
        });
        audio = Buffer.from(await response.arrayBuffer());
        if (audio.length < 1000) throw new Error('Fish Audio returned an unexpectedly small audio file.');
        await storePrivate(partPath, audio, 'audio/mpeg');
      }

      job.parts = Array.isArray(job.parts) ? job.parts : [];
      job.parts[index] = partPath;
      job.nextChunkIndex = index + 1;
      job.completedChunks = index + 1;
      job.updatedAt = Date.now();
      if (job.completedChunks === job.totalChunks) {
        await assembleFinalAudio(job);
      } else {
        job.status = 'queued';
      }
      await writeJson(JOBS_PATH(id), job);
      await updateJobsIndex(id);
      return publicJob(job);
    } catch (error) {
      job.status = 'failed';
      job.error = String(error?.message || error).slice(0, 700);
      job.updatedAt = Date.now();
      await writeJson(JOBS_PATH(id), job);
      throw error;
    }
  } finally {
    await releaseGenerationLock(lock);
  }
}

export async function retryGeneration(id) {
  if (!isUuid(id)) throw inputError('Invalid generation ID.');
  const lock = await acquireGenerationLock(id);
  try {
    const job = await readJson(JOBS_PATH(id), null);
    if (!job) throw inputError('Generation not found.', 404);
    if (job.status === 'completed') return publicJob(job);
    if (job.status === 'processing' && !lock.remote) {
      throw inputError('This generation is marked as processing. Retry after its active request finishes.', 409);
    }
    job.status = 'queued';
    job.error = null;
    job.updatedAt = Date.now();
    await writeJson(JOBS_PATH(id), job);
    return publicJob(job);
  } finally {
    await releaseGenerationLock(lock);
  }
}

export async function deleteGeneration(id) {
  if (!isUuid(id)) throw inputError('Invalid generation ID.');
  const lock = await acquireGenerationLock(id);
  try {
    const job = await readJson(JOBS_PATH(id), null);
    if (!job) throw inputError('Generation not found.', 404);
    const audioPaths = generationAudioPaths(id, job);
    await deletePrivateMany(audioPaths);
    await deletePrivate(JOBS_PATH(id));
    await removeJobFromIndex(id);
    return { deleted: true, id, deletedAudioObjects: audioPaths.length };
  } finally {
    await releaseGenerationLock(lock);
  }
}

export function resolvePublicDownloadBase(env = process.env) {
  // Third-party editors cannot pass Vercel's preview SSO/share cookie. Always
  // sign links against the public production domain, even when MCP runs on a
  // protected Preview deployment.
  const configured = env.VOICEOVER_PUBLIC_BASE_URL ||
    env.VERCEL_PROJECT_PRODUCTION_URL ||
    'voiceover-studio-engine-lilac.vercel.app';
  try {
    const candidate = configured.startsWith('https://') || configured.startsWith('http://') ? configured : 'https://' + configured;
    return new URL(candidate).origin;
  } catch {
    const fallback = String(env.VERCEL_URL || '').replace('https://', '').replace('http://', '').replace(/\/+$/, '');
    return fallback ? 'https://' + fallback : '';
  }
}

function createDownloadUrl(id, ttlSeconds = 900) {
  const secret = process.env.VOICEOVER_DOWNLOAD_SECRET || '';
  if (secret.length < 32) throw new Error('Download signing secret must be configured with at least 32 characters.');
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = createHmac('sha256', secret).update(id + '.' + expires).digest('hex');
  const base = resolvePublicDownloadBase();
  return base + '/api/download?id=' + encodeURIComponent(id) + '&expires=' + expires + '&sig=' + sig;
}
export async function verifyDownload(id, expires, sig) {
  if (!isUuid(id) || !/^\d+$/.test(String(expires)) || Number(expires) < Math.floor(Date.now() / 1000)) return null;
  if (Number(expires) > Math.floor(Date.now() / 1000) + 3600) return null;
  const secret = process.env.VOICEOVER_DOWNLOAD_SECRET || '';
  if (secret.length < 32) return null;
  const expected = createHmac('sha256', secret).update(`${id}.${expires}`).digest('hex');
  if (!equalSecret(expected, sig)) return null;
  const job = await readJson(JOBS_PATH(id), null);
  if (!job || job.status !== 'completed') return null;

  if (Array.isArray(job.parts) && job.parts.length === job.totalChunks && job.parts.length > 0) {
    let index = 0;
    const parts = [...job.parts];
    const stream = new ReadableStream({
      async pull(controller) {
        if (index >= parts.length) {
          controller.close();
          return;
        }
        try {
          const chunk = await readBlob(parts[index++]);
          if (!chunk) throw new Error('A verified audio chunk is unavailable.');
          controller.enqueue(new Uint8Array(chunk));
        } catch (error) {
          controller.error(error);
        }
      },
    });
    return {
      stream,
      contentType: 'audio/mpeg',
      size: Number.isSafeInteger(job.outputBytes) ? job.outputBytes : undefined,
      format: 'mp3',
    };
  }

  // Compatibility path for completed jobs created by the earlier single-file implementation.
  if (job.finalPath) {
    const audio = await readBlob(job.finalPath);
    if (!audio) return null;
    return {
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(audio));
          controller.close();
        },
      }),
      contentType: 'audio/mpeg',
      size: audio.length,
      format: 'mp3',
    };
  }
  return null;
}

export async function testStorageConnection() {
  const storage = getSupabaseStorage();
  if (!storage) {
    return {
      connected: false,
      provider: 'supabase-storage',
      configured: false,
      bucket: process.env.SUPABASE_STORAGE_BUCKET || 'voiceover-private',
      missing: [
        ...(!process.env.SUPABASE_URL ? ['SUPABASE_URL'] : []),
        ...(!(process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY) ? ['SUPABASE_SECRET_KEY'] : []),
      ],
    };
  }
  const path = `voiceover/health/${randomUUID()}.json`;
  const payload = Buffer.from(JSON.stringify({ check: 'storage-roundtrip', createdAt: Date.now(), nonce: randomUUID() }));
  const lockJobId = `health-${randomUUID()}`;
  const lockToken = randomUUID();
  let lockAcquired = false;
  try {
    const { data: lockResult, error: lockError } = await supabaseClient.rpc('voiceover_acquire_generation_lock', {
      p_job_id: lockJobId,
      p_lock_token: lockToken,
      p_lease_seconds: 120,
    });
    if (lockError) throw new Error(`Supabase job-lock migration is missing or unavailable: ${lockError.message}`);
    if (lockResult !== true) throw new Error('Supabase job-lock test could not acquire an exclusive lease.');
    lockAcquired = true;

    const stored = await uploadSupabaseObject(path, payload, 'application/json');
    const restored = await downloadSupabaseObject(path);
    if (!restored || !restored.data.equals(payload)) {
      throw new Error('Storage round-trip did not return the original bytes.');
    }
    await deletePrivate(path);
    const { data: released, error: releaseError } = await supabaseClient.rpc('voiceover_release_generation_lock', {
      p_job_id: lockJobId,
      p_lock_token: lockToken,
    });
    if (releaseError || released !== true) throw new Error(`Supabase job-lock release test failed: ${releaseError?.message || 'lease was not released'}`);
    lockAcquired = false;
    return {
      connected: true,
      provider: 'supabase-storage',
      configured: true,
      bucket: process.env.SUPABASE_STORAGE_BUCKET || 'voiceover-private',
      writeReadDelete: true,
      integrityVerified: true,
      jobLockVerified: true,
      encoding: stored.encoding,
      originalBytes: stored.originalBytes,
      storedBytes: stored.storedBytes,
    };
  } catch (error) {
    await deletePrivate(path).catch(() => {});
    if (lockAcquired) {
      await supabaseClient.rpc('voiceover_release_generation_lock', {
        p_job_id: lockJobId,
        p_lock_token: lockToken,
      }).catch(() => {});
    }
    throw error;
  }
}

export async function testFishConnection() {
  const response = await fishFetch('/wallet/self/api-credit', { method: 'GET' });
  const data = await response.json();
  return { connected: true, credit: data, model: process.env.FISH_AUDIO_MODEL || 's2.1-pro-free', connector: process.env.FISH_CONNECTOR_REF || 'fish-audio/lime-park' };
}

export function errorResponse(error, fallbackStatus = 400) {
  const status = Number(error?.status) >= 400 && Number(error?.status) < 600 ? Number(error.status) : fallbackStatus;
  return json({ error: String(error?.message || 'Unexpected error').slice(0, 800) }, status);
}

export function jsonResponse(data, status = 200) { return json(data, status); }

export function audioLimit() { return MAX_AUDIO_BYTES; }
, 'i');
const JOBS_INDEX_OBJECT_RE = /^voiceover\/v2\/metadata\/jobs[.]json(?:[.]gz|[.]meta[.]json)?$/i;

export function isGeneratedStorageCleanupPath(path) {
  return typeof path === 'string' &&
    (GENERATED_AUDIO_OBJECT_RE.test(path) || GENERATED_JOB_OBJECT_RE.test(path) || JOBS_INDEX_OBJECT_RE.test(path));
}

async function listStorageObjectsUnder(storage, prefix) {
  const found = [];
  async function visit(folder, depth = 0) {
    if (depth > 6) throw new Error('Storage cleanup stopped: unexpected folder nesting.');
    for (let offset = 0; ; offset += 100) {
      const { data, error } = await storage.list(folder, {
        limit: 100, offset, sortBy: { column: 'name', order: 'asc' },
      });
      if (error) throw new Error('Supabase Storage listing failed for ' + folder + ': ' + error.message);
      const entries = Array.isArray(data) ? data : [];
      for (const item of entries) {
        const objectPath = folder + '/' + item.name;
        if (item.id === null) {
          await visit(objectPath, depth + 1);
        } else {
          found.push({ path: objectPath, size: Number(item.metadata?.size ?? item.size ?? 0) || 0 });
          if (found.length > 10000) throw new Error('Storage cleanup stopped: more than 10,000 generated objects were found.');
        }
      }
      if (entries.length < 100) break;
    }
  }
  await visit(prefix);
  return found;
}

/**
 * Permanently removes generated MP3 chunks, generation job records and the
 * jobs index using the Supabase Storage API. Voice profiles, voice reference
 * recordings, Freesound OAuth data, stock manifests and unrelated files are
 * deliberately outside the allowlist.
 */
export async function clearGeneratedStorage() {
  const storage = getSupabaseStorage();
  if (!storage) throw inputError('Supabase private Storage is not configured.', 503);

  // Serialise against generation creation/index changes before enumerating.
  const indexLock = await acquireGenerationLock('__jobs_index__');
  const jobLocks = [];
  try {
    const index = await readJson(JOBS_INDEX_PATH, { ids: [] });
    const indexedIds = (Array.isArray(index?.ids) ? index.ids : []).filter(isUuid);
    const [audioBefore, jobsBefore] = await Promise.all([
      listStorageObjectsUnder(storage, 'voiceover/v2/audio'),
      listStorageObjectsUnder(storage, 'voiceover/v2/jobs'),
    ]);
    const pathIds = [...audioBefore, ...jobsBefore].flatMap(({ path }) => {
      const match = path.match(GENERATED_AUDIO_OBJECT_RE) || path.match(GENERATED_JOB_OBJECT_RE);
      return match ? [match[1]] : [];
    });
    const jobIds = [...new Set([...indexedIds, ...pathIds])].sort();

    // A running synthesis/deletion owns this lock. Abort before deleting any
    // object rather than racing an active job or leaving a partial generation.
    for (const id of jobIds) jobLocks.push(await acquireGenerationLock(id));

    const [audioObjects, jobObjects, metadataObjects] = await Promise.all([
      listStorageObjectsUnder(storage, 'voiceover/v2/audio'),
      listStorageObjectsUnder(storage, 'voiceover/v2/jobs'),
      listStorageObjectsUnder(storage, 'voiceover/v2/metadata'),
    ]);
    const jobIdSet = new Set(jobIds);
    const audioTargets = audioObjects.filter(({ path }) => {
      const match = path.match(GENERATED_AUDIO_OBJECT_RE);
      return match && jobIdSet.has(match[1]);
    });
    const jobTargets = jobObjects.filter(({ path }) => {
      const match = path.match(GENERATED_JOB_OBJECT_RE);
      return match && jobIdSet.has(match[1]);
    });
    const indexTargets = metadataObjects.filter(({ path }) => JOBS_INDEX_OBJECT_RE.test(path));
    const indexPaths = [JOBS_INDEX_PATH, JOBS_INDEX_PATH + '.gz', JOBS_INDEX_PATH + '.meta.json'];
    const targets = [...new Map(
      [...audioTargets, ...jobTargets, ...indexTargets, ...indexPaths.map(path => ({ path, size: 0 }))]
        .filter(item => isGeneratedStorageCleanupPath(item.path))
        .map(item => [item.path, item])
    ).values()];
    const paths = targets.map(item => item.path);

    for (let offset = 0; offset < paths.length; offset += 1000) {
      const { error } = await storage.remove(paths.slice(offset, offset + 1000));
      if (error && Number(error.statusCode || error.status) !== 404) {
        throw new Error('Supabase Storage generated-data deletion failed: ' + error.message);
      }
    }

    // Remove a legacy Vercel Blob index too, if an older deployment wrote one.
    await del(JOBS_INDEX_PATH).catch(() => {});
    return {
      deleted: true,
      generation_jobs: jobIds.length,
      audio_objects_deleted: audioTargets.length,
      job_record_objects_deleted: jobTargets.length,
      jobs_index_objects_deleted: indexTargets.length,
      total_objects_deleted: targets.length,
      bytes_deleted: targets.reduce((sum, item) => sum + item.size, 0),
      preserved: ['voiceover/v2/metadata/voices.json', 'voiceover/v2/references/**'],
    };
  } finally {
    for (const lock of jobLocks.reverse()) await releaseGenerationLock(lock);
    await releaseGenerationLock(indexLock);
  }
}


const VOICES_PATH = 'voiceover/v2/metadata/voices.json';
const JOBS_INDEX_PATH = 'voiceover/v2/metadata/jobs.json';
const JOBS_PATH = (id) => `voiceover/v2/jobs/${id}.json`;

export async function listVoices() {
  const data = await readJson(VOICES_PATH, { items: [] });
  const items = data.items || [];
  if (getSupabaseStorage()) {
    for (const profile of items) {
      if (profile.referencePath) {
        try { await readBlob(profile.referencePath); }
        catch (error) { console.warn('Legacy voice reference migration deferred:', String(error?.message || error).slice(0, 180)); }
      }
    }
  }
  return items.sort((a, b) => b.createdAt - a.createdAt);
}

export async function createVoiceProfile({ title, description = '', audio, contentType = 'audio/wav', filename = 'reference.wav', consentConfirmed }) {
  if (!consentConfirmed) throw inputError('Please confirm that you own this voice or have permission to clone it.');
  if (!title || title.trim().length < 2 || title.trim().length > 60) throw inputError('Voice name must be between 2 and 60 characters.');
  if (!Buffer.isBuffer(audio) || audio.length < 12000) throw inputError('Audio must be at least 12 KB.');
  if (audio.length > MAX_AUDIO_BYTES) throw inputError('Audio exceeds the 4 MB upload limit.', 413);
  const allowed = ['audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/ogg', 'audio/opus', 'audio/flac', 'audio/webm'];
  if (!allowed.includes(contentType.toLowerCase())) throw inputError('Unsupported audio type. Upload WAV, MP3, M4A, OGG, FLAC or WebM.');

  const safeName = filename.replace(/[^\w.-]+/g, '_').slice(0, 80) || 'reference.wav';
  const profileId = randomUUID();
  const referencePath = `voiceover/v2/references/${profileId}/${safeName}`;
  await storePrivate(referencePath, audio, contentType);

  const form = new FormData();
  form.set('type', 'tts');
  form.set('title', title.trim());
  form.set('description', description.trim().slice(0, 300));
  form.set('visibility', 'private');
  form.set('train_mode', 'fast');
  form.set('enhance_audio_quality', 'true');
  form.append('voices', new Blob([audio], { type: contentType }), safeName);

  let createdModelId = null;
  try {
    const response = await fishFetch('/model', { method: 'POST', body: form });
    const model = await response.json();
    const modelId = model._id || model.id;
    if (!modelId) throw new Error('Fish Audio did not return a voice model ID.');
    createdModelId = modelId;
    const profile = {
      id: profileId, modelId, title: title.trim(), description: description.trim().slice(0, 300),
      state: model.state || 'created', referencePath, contentType, filename: safeName,
      createdAt: Date.now(), provider: 'fish-audio', consentConfirmed: true,
    };
    const indexLock = await acquireGenerationLock('__voices_index__');
    try {
      const index = await readJson(VOICES_PATH, { items: [] });
      index.items = [profile, ...(index.items || []).filter(x => x.id !== profileId)];
      await writeJson(VOICES_PATH, index);
    } finally {
      await releaseGenerationLock(indexLock);
    }
    return profile;
  } catch (error) {
    if (createdModelId) {
      await fishFetch(`/model/${encodeURIComponent(createdModelId)}`, { method: 'DELETE' }).catch(() => {});
    }
    await deletePrivate(referencePath).catch(() => {});
    throw error;
  }
}


export async function previewVoiceProfile(id) {
  const profile = (await listVoices()).find(item => item.id === id);
  if (!profile) throw inputError('Voice profile not found.', 404);

  const response = await fishFetch('/v1/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', model: 's2.1-pro-free' },
    body: JSON.stringify({
      text: 'नमस्ते! यह मेरी आवाज़ का एक छोटा सा नमूना है। आज हम एक नए विषय के बारे में जानेंगे।',
      reference_id: profile.modelId,
      format: 'mp3',
      language: 'hi',
      latency: 'normal',
      normalize: true,
      prosody: { speed: 1, volume: 0, normalize_loudness: true },
    }),
  });
  const audio = Buffer.from(await response.arrayBuffer());
  if (audio.length < 1000 || audio.length > 2 * 1024 * 1024) {
    throw new Error('Fish Audio returned an invalid preview audio file.');
  }
  return { voiceId: profile.id, contentType: 'audio/mpeg', audioBase64: audio.toString('base64') };
}

export async function deleteVoiceProfile(id) {
  const lock = await acquireGenerationLock('__voices_index__');
  try {
    const index = await readJson(VOICES_PATH, { items: [] });
    const profile = (index.items || []).find(x => x.id === id);
    if (!profile) throw inputError('Voice profile not found.', 404);
    await fishFetch(`/model/${encodeURIComponent(profile.modelId)}`, { method: 'DELETE' });
    if (profile.referencePath) await deletePrivate(profile.referencePath);
    index.items = index.items.filter(x => x.id !== id);
    await writeJson(VOICES_PATH, index);
    return { deleted: true, id };
  } finally {
    await releaseGenerationLock(lock);
  }
}

function splitScript(script) {
  const paragraphs = script.replace(/\r/g, '').split(/\n+/).map(x => x.trim()).filter(Boolean);
  const chunks = [];
  let current = '';
  const add = (piece) => {
    const next = current ? `${current} ${piece}` : piece;
    if (next.length <= CHUNK_CHARS) current = next;
    else {
      if (current) chunks.push(current);
      current = piece;
    }
  };
  for (const paragraph of paragraphs) {
    if (paragraph.length <= CHUNK_CHARS) { add(paragraph); continue; }
    const sentences = paragraph.match(/[^.!?।]+[.!?।]?/g) || [paragraph];
    for (const sentenceRaw of sentences) {
      let sentence = sentenceRaw.trim();
      while (sentence.length > CHUNK_CHARS) {
        let cut = sentence.lastIndexOf(' ', CHUNK_CHARS);
        if (cut < 350) cut = CHUNK_CHARS;
        add(sentence.slice(0, cut).trim());
        sentence = sentence.slice(cut).trim();
      }
      if (sentence) add(sentence);
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export async function createGeneration({ voiceId, script, language = 'auto', format = 'mp3', speed = 1, volume = 0, model }) {
  const text = String(script || '').trim();
  if (text.length < 10) throw inputError('Script must contain at least 10 characters.');
  if (text.length > MAX_SCRIPT_CHARS) throw inputError(`Script is too long. Maximum is ${MAX_SCRIPT_CHARS.toLocaleString()} characters.`);
  if (!['auto', 'en', 'hi'].includes(language)) throw inputError('Language must be auto, en, or hi.');
  if (format !== 'mp3') throw inputError('MP3 is the only supported output format. WAV and Opus chunk concatenation is not enabled.');
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.5 || speed > 2) throw inputError('Speed must be a number between 0.5 and 2.');
  if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < -12 || volume > 12) throw inputError('Volume must be a number between -12 and 12.');
  const profile = (await listVoices()).find(x => x.id === voiceId);
  if (!profile) throw inputError('Select a saved voice profile first.', 404);
  const chunks = splitScript(text);
  if (!chunks.length || chunks.length > 180) throw inputError('Script produced too many chunks. Reduce the script length.');
  const generationId = randomUUID();
  const generation = {
    id: generationId, voiceId, voiceTitle: profile.title, modelId: profile.modelId,
    script: text, chunks, nextChunkIndex: 0, totalChunks: chunks.length, completedChunks: 0,
    status: 'queued', format: 'mp3',
    language: ['en', 'hi', 'auto'].includes(language) ? language : 'auto',
    speed,
    volume,
    model: 's2.1-pro-free',
    parts: [], createdAt: Date.now(), updatedAt: Date.now(), error: null,
  };
  // Hold the jobs-index lock while writing the job and its index entry. Bulk
  // cleanup uses the same lock so it cannot miss a just-created generation.
  const indexLock = await acquireGenerationLock('__jobs_index__');
  try {
    await writeJson(JOBS_PATH(generationId), generation);
    const index = await readJson(JOBS_INDEX_PATH, { ids: [] });
    index.ids = [generationId, ...(index.ids || []).filter(id => id !== generationId)].slice(0, 100);
    await writeJson(JOBS_INDEX_PATH, index);
  } catch (error) {
    await deletePrivate(JOBS_PATH(generationId)).catch(() => {});
    throw error;
  } finally {
    await releaseGenerationLock(indexLock);
  }
  return publicJob(generation);
}

function publicJob(job) {
  return {
    id: job.id, voiceId: job.voiceId, voiceTitle: job.voiceTitle, status: job.status,
    totalChunks: job.totalChunks, completedChunks: job.completedChunks,
    progress: job.totalChunks ? Math.round((job.completedChunks / job.totalChunks) * 100) : 0,
    createdAt: job.createdAt, updatedAt: job.updatedAt, error: job.error || null,
    format: job.format,
    outputBytes: Number.isSafeInteger(job.outputBytes) && job.outputBytes > 0 ? job.outputBytes : null,
    downloadUrl: job.status === 'completed' ? createDownloadUrl(job.id) : null,
  };
}

export async function getGeneration(id) {
  if (!isUuid(id)) return null;
  const job = await readJson(JOBS_PATH(id), null);
  return job ? publicJob(job) : null;
}

export async function listGenerations(limit = 100) {
  const index = await readJson(JOBS_INDEX_PATH, { ids: [] });
  const out = [];
  for (const id of (index.ids || []).slice(0, Math.min(100, Math.max(1, limit)))) {
    const job = await readJson(JOBS_PATH(id), null);
    if (job) out.push(publicJob(job));
  }
  return out;
}

async function updateJobsIndex(id) {
  const lock = await acquireGenerationLock('__jobs_index__');
  try {
    const index = await readJson(JOBS_INDEX_PATH, { ids: [] });
    index.ids = [id, ...(index.ids || []).filter(x => x !== id)].slice(0, 100);
    await writeJson(JOBS_INDEX_PATH, index);
  } finally {
    await releaseGenerationLock(lock);
  }
}

async function removeJobFromIndex(id) {
  const lock = await acquireGenerationLock('__jobs_index__');
  try {
    const index = await readJson(JOBS_INDEX_PATH, { ids: [] });
    index.ids = (index.ids || []).filter(existingId => existingId !== id);
    await writeJson(JOBS_INDEX_PATH, index);
  } finally {
    await releaseGenerationLock(lock);
  }
}

function audioPartPath(jobId, index) {
  return `voiceover/v2/audio/${jobId}/part-${String(index + 1).padStart(3, '0')}.mp3`;
}

export function generationAudioPaths(jobId, job) {
  if (!isUuid(jobId)) throw inputError('Invalid generation ID.');
  const count = Number.isInteger(job?.totalChunks) ? job.totalChunks : (Array.isArray(job?.parts) ? job.parts.length : 0);
  if (count < 0 || count > 180) throw inputError('Generation chunk metadata is invalid.');
  const paths = new Set();
  for (let index = 0; index < count; index += 1) paths.add(audioPartPath(jobId, index));
  if (typeof job?.finalPath === 'string' && job.finalPath.startsWith('voiceover/') && !job.finalPath.split('/').includes('..')) paths.add(job.finalPath);
  return [...paths];
}

async function firstMissingChunkIndex(job) {
  for (let index = 0; index < job.totalChunks; index += 1) {
    const chunk = await readBlob(audioPartPath(job.id, index));
    if (!chunk) return index;
  }
  return -1;
}

async function assembleFinalAudio(job) {
  if (!Number.isInteger(job.totalChunks) || job.totalChunks < 1 || job.totalChunks > 180) {
    throw new Error('Generation chunk metadata is invalid.');
  }
  let totalBytes = 0;
  const verifiedParts = [];
  for (let index = 0; index < job.totalChunks; index += 1) {
    const path = audioPartPath(job.id, index);
    const item = await readBlob(path);
    if (!item) throw new Error(`Audio chunk ${index + 1} is missing; the generation can be resumed.`);
    totalBytes += item.length;
    verifiedParts.push(path);
  }
  // MP3 is already compressed. Keep chunks as separate verified objects and
  // stream them in order at download time instead of duplicating a large final file.
  job.parts = verifiedParts;
  job.finalPath = null;
  job.outputBytes = totalBytes;
  job.status = 'completed';
  job.updatedAt = Date.now();
}

const activeGenerationRuns = new Set();

async function acquireGenerationLock(id) {
  if (typeof id !== 'string' || !id.trim() || id.length > 80) throw inputError('Invalid generation ID.');
  if (activeGenerationRuns.has(id)) throw inputError('This generation is already being processed.', 409);
  activeGenerationRuns.add(id);
  const token = randomUUID();
  try {
    const storage = getSupabaseStorage();
    if (storage) {
      const { data, error } = await supabaseClient.rpc('voiceover_acquire_generation_lock', {
        p_job_id: id,
        p_lock_token: token,
        p_lease_seconds: 180,
      });
      if (error) throw new Error(`Generation lock check failed. Apply supabase/voiceover-storage.sql first: ${error.message}`);
      if (data !== true) throw inputError('This generation is already being processed by another request.', 409);
      return { id, token, remote: true };
    }
    return { id, token, remote: false };
  } catch (error) {
    activeGenerationRuns.delete(id);
    throw error;
  }
}

async function releaseGenerationLock(lock) {
  try {
    if (lock.remote && supabaseClient) {
      const { error } = await supabaseClient.rpc('voiceover_release_generation_lock', {
        p_job_id: lock.id,
        p_lock_token: lock.token,
      });
      if (error) console.error('Could not release generation lock; lease will expire:', error.message);
    }
  } finally {
    activeGenerationRuns.delete(lock.id);
  }
}

export async function processGeneration(id) {
  if (!isUuid(id)) throw inputError('Invalid generation ID.');
  const lock = await acquireGenerationLock(id);
  try {
    const job = await readJson(JOBS_PATH(id), null);
    if (!job) throw inputError('Generation not found.', 404);
    if (job.status === 'completed') return publicJob(job);
    if (job.status === 'failed') throw inputError(job.error || 'Generation failed. Retry the failed job first.', 409);
    if (job.status === 'processing' && !lock.remote) {
      throw inputError('This generation is marked as processing. Retry after its active request finishes.', 409);
    }

    // If a previous Vercel invocation expired, the Postgres lease can expire too.
    // The next owner resumes the same job and reuses a saved part if one already exists.
    job.status = 'processing';
    job.updatedAt = Date.now();
    job.error = null;
    await writeJson(JOBS_PATH(id), job);
    try {
      if (job.completedChunks >= job.totalChunks || job.nextChunkIndex >= job.totalChunks) {
        const missingIndex = await firstMissingChunkIndex(job);
        if (missingIndex === -1) {
          await assembleFinalAudio(job);
          await writeJson(JOBS_PATH(id), job);
          await updateJobsIndex(id);
          return publicJob(job);
        }
        // Rewind to the first absent object and regenerate only that part.
        job.nextChunkIndex = missingIndex;
        job.completedChunks = missingIndex;
      }

      const index = job.nextChunkIndex;
      if (index >= job.totalChunks || !job.chunks[index]) throw new Error('Generation is in an inconsistent state.');
      const partPath = audioPartPath(id, index);
      let audio = await readBlob(partPath);
      if (!audio) {
        const payload = {
          text: job.chunks[index], reference_id: job.modelId, format: 'mp3',
          latency: 'normal', normalize: true,
          prosody: { speed: job.speed, volume: job.volume, normalize_loudness: true },
        };
        if (job.language !== 'auto') payload.language = job.language;
        const response = await fishFetch('/v1/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', model: 's2.1-pro-free' },
          body: JSON.stringify(payload),
        });
        audio = Buffer.from(await response.arrayBuffer());
        if (audio.length < 1000) throw new Error('Fish Audio returned an unexpectedly small audio file.');
        await storePrivate(partPath, audio, 'audio/mpeg');
      }

      job.parts = Array.isArray(job.parts) ? job.parts : [];
      job.parts[index] = partPath;
      job.nextChunkIndex = index + 1;
      job.completedChunks = index + 1;
      job.updatedAt = Date.now();
      if (job.completedChunks === job.totalChunks) {
        await assembleFinalAudio(job);
      } else {
        job.status = 'queued';
      }
      await writeJson(JOBS_PATH(id), job);
      await updateJobsIndex(id);
      return publicJob(job);
    } catch (error) {
      job.status = 'failed';
      job.error = String(error?.message || error).slice(0, 700);
      job.updatedAt = Date.now();
      await writeJson(JOBS_PATH(id), job);
      throw error;
    }
  } finally {
    await releaseGenerationLock(lock);
  }
}

export async function retryGeneration(id) {
  if (!isUuid(id)) throw inputError('Invalid generation ID.');
  const lock = await acquireGenerationLock(id);
  try {
    const job = await readJson(JOBS_PATH(id), null);
    if (!job) throw inputError('Generation not found.', 404);
    if (job.status === 'completed') return publicJob(job);
    if (job.status === 'processing' && !lock.remote) {
      throw inputError('This generation is marked as processing. Retry after its active request finishes.', 409);
    }
    job.status = 'queued';
    job.error = null;
    job.updatedAt = Date.now();
    await writeJson(JOBS_PATH(id), job);
    return publicJob(job);
  } finally {
    await releaseGenerationLock(lock);
  }
}

export async function deleteGeneration(id) {
  if (!isUuid(id)) throw inputError('Invalid generation ID.');
  const lock = await acquireGenerationLock(id);
  try {
    const job = await readJson(JOBS_PATH(id), null);
    if (!job) throw inputError('Generation not found.', 404);
    const audioPaths = generationAudioPaths(id, job);
    await deletePrivateMany(audioPaths);
    await deletePrivate(JOBS_PATH(id));
    await removeJobFromIndex(id);
    return { deleted: true, id, deletedAudioObjects: audioPaths.length };
  } finally {
    await releaseGenerationLock(lock);
  }
}

export function resolvePublicDownloadBase(env = process.env) {
  // Third-party editors cannot pass Vercel's preview SSO/share cookie. Always
  // sign links against the public production domain, even when MCP runs on a
  // protected Preview deployment.
  const configured = env.VOICEOVER_PUBLIC_BASE_URL ||
    env.VERCEL_PROJECT_PRODUCTION_URL ||
    'voiceover-studio-engine-lilac.vercel.app';
  try {
    const candidate = configured.startsWith('https://') || configured.startsWith('http://') ? configured : 'https://' + configured;
    return new URL(candidate).origin;
  } catch {
    const fallback = String(env.VERCEL_URL || '').replace('https://', '').replace('http://', '').replace(/\/+$/, '');
    return fallback ? 'https://' + fallback : '';
  }
}

function createDownloadUrl(id, ttlSeconds = 900) {
  const secret = process.env.VOICEOVER_DOWNLOAD_SECRET || '';
  if (secret.length < 32) throw new Error('Download signing secret must be configured with at least 32 characters.');
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = createHmac('sha256', secret).update(id + '.' + expires).digest('hex');
  const base = resolvePublicDownloadBase();
  return base + '/api/download?id=' + encodeURIComponent(id) + '&expires=' + expires + '&sig=' + sig;
}
export async function verifyDownload(id, expires, sig) {
  if (!isUuid(id) || !/^\d+$/.test(String(expires)) || Number(expires) < Math.floor(Date.now() / 1000)) return null;
  if (Number(expires) > Math.floor(Date.now() / 1000) + 3600) return null;
  const secret = process.env.VOICEOVER_DOWNLOAD_SECRET || '';
  if (secret.length < 32) return null;
  const expected = createHmac('sha256', secret).update(`${id}.${expires}`).digest('hex');
  if (!equalSecret(expected, sig)) return null;
  const job = await readJson(JOBS_PATH(id), null);
  if (!job || job.status !== 'completed') return null;

  if (Array.isArray(job.parts) && job.parts.length === job.totalChunks && job.parts.length > 0) {
    let index = 0;
    const parts = [...job.parts];
    const stream = new ReadableStream({
      async pull(controller) {
        if (index >= parts.length) {
          controller.close();
          return;
        }
        try {
          const chunk = await readBlob(parts[index++]);
          if (!chunk) throw new Error('A verified audio chunk is unavailable.');
          controller.enqueue(new Uint8Array(chunk));
        } catch (error) {
          controller.error(error);
        }
      },
    });
    return {
      stream,
      contentType: 'audio/mpeg',
      size: Number.isSafeInteger(job.outputBytes) ? job.outputBytes : undefined,
      format: 'mp3',
    };
  }

  // Compatibility path for completed jobs created by the earlier single-file implementation.
  if (job.finalPath) {
    const audio = await readBlob(job.finalPath);
    if (!audio) return null;
    return {
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(audio));
          controller.close();
        },
      }),
      contentType: 'audio/mpeg',
      size: audio.length,
      format: 'mp3',
    };
  }
  return null;
}

export async function testStorageConnection() {
  const storage = getSupabaseStorage();
  if (!storage) {
    return {
      connected: false,
      provider: 'supabase-storage',
      configured: false,
      bucket: process.env.SUPABASE_STORAGE_BUCKET || 'voiceover-private',
      missing: [
        ...(!process.env.SUPABASE_URL ? ['SUPABASE_URL'] : []),
        ...(!(process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY) ? ['SUPABASE_SECRET_KEY'] : []),
      ],
    };
  }
  const path = `voiceover/health/${randomUUID()}.json`;
  const payload = Buffer.from(JSON.stringify({ check: 'storage-roundtrip', createdAt: Date.now(), nonce: randomUUID() }));
  const lockJobId = `health-${randomUUID()}`;
  const lockToken = randomUUID();
  let lockAcquired = false;
  try {
    const { data: lockResult, error: lockError } = await supabaseClient.rpc('voiceover_acquire_generation_lock', {
      p_job_id: lockJobId,
      p_lock_token: lockToken,
      p_lease_seconds: 120,
    });
    if (lockError) throw new Error(`Supabase job-lock migration is missing or unavailable: ${lockError.message}`);
    if (lockResult !== true) throw new Error('Supabase job-lock test could not acquire an exclusive lease.');
    lockAcquired = true;

    const stored = await uploadSupabaseObject(path, payload, 'application/json');
    const restored = await downloadSupabaseObject(path);
    if (!restored || !restored.data.equals(payload)) {
      throw new Error('Storage round-trip did not return the original bytes.');
    }
    await deletePrivate(path);
    const { data: released, error: releaseError } = await supabaseClient.rpc('voiceover_release_generation_lock', {
      p_job_id: lockJobId,
      p_lock_token: lockToken,
    });
    if (releaseError || released !== true) throw new Error(`Supabase job-lock release test failed: ${releaseError?.message || 'lease was not released'}`);
    lockAcquired = false;
    return {
      connected: true,
      provider: 'supabase-storage',
      configured: true,
      bucket: process.env.SUPABASE_STORAGE_BUCKET || 'voiceover-private',
      writeReadDelete: true,
      integrityVerified: true,
      jobLockVerified: true,
      encoding: stored.encoding,
      originalBytes: stored.originalBytes,
      storedBytes: stored.storedBytes,
    };
  } catch (error) {
    await deletePrivate(path).catch(() => {});
    if (lockAcquired) {
      await supabaseClient.rpc('voiceover_release_generation_lock', {
        p_job_id: lockJobId,
        p_lock_token: lockToken,
      }).catch(() => {});
    }
    throw error;
  }
}

export async function testFishConnection() {
  const response = await fishFetch('/wallet/self/api-credit', { method: 'GET' });
  const data = await response.json();
  return { connected: true, credit: data, model: process.env.FISH_AUDIO_MODEL || 's2.1-pro-free', connector: process.env.FISH_CONNECTOR_REF || 'fish-audio/lime-park' };
}

export function errorResponse(error, fallbackStatus = 400) {
  const status = Number(error?.status) >= 400 && Number(error?.status) < 600 ? Number(error.status) : fallbackStatus;
  return json({ error: String(error?.message || 'Unexpected error').slice(0, 800) }, status);
}

export function jsonResponse(data, status = 200) { return json(data, status); }

export function audioLimit() { return MAX_AUDIO_BYTES; }
