import { withNodeHandler } from '../lib/vercel-node.mjs';
import {
  isAuthorized, getRequestRole, getLoginRole, isValidLoginToken, listVoices, createVoiceProfile, previewVoiceProfile, deleteVoiceProfile,
  createGeneration, processGeneration, getGeneration, listGenerations, retryGeneration, deleteGeneration, clearGeneratedStorage,
  testFishConnection, testStorageConnection, errorResponse, jsonResponse, audioLimit,
} from '../lib/core.mjs';
import { searchStockMedia, importStockAsset, importStockAssetsBatch, createStockMediaBundle, listStockAssets, getStockAssetDownloadUrl, deleteStockAsset, purgeStockSearchCache, startFreesoundOAuth, exchangeFreesoundOAuthCode, getFreesoundOAuthStatus } from '../lib/stock-media.mjs';

export const config = { api: { bodyParser: false } };

async function innerHandler(request) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Max-Age': '86400',
    }});
  }
  if (!['GET', 'POST', 'DELETE'].includes(request.method)) return jsonResponse({ error: 'Method not allowed' }, 405);

  try {
    const url = new URL(request.url);
    let action = url.searchParams.get('action') || '';
    let payload = {};
    let form = null;
    const contentType = request.headers.get('content-type') || '';

    if (request.method !== 'GET') {
      if (contentType.toLowerCase().includes('multipart/form-data')) {
        try {
          form = await request.formData();
          action = String(form.get('action') || action);
        } catch {
          return jsonResponse({ error: 'Malformed multipart form body.' }, 400);
        }
      } else if (contentType.toLowerCase().includes('application/json')) {
        try {
          payload = await request.json();
        } catch {
          return jsonResponse({ error: 'Malformed JSON body.' }, 400);
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          return jsonResponse({ error: 'JSON body must be an object.' }, 400);
        }
        action = String(payload.action || action);
      } else if (request.method === 'POST') {
        return jsonResponse({ error: 'Use application/json or multipart/form-data.' }, 415);
      }
    }

    if (action === 'auth.check') {
      const token = String(payload.token || form?.get('token') || '');
      if (!isValidLoginToken(token)) return jsonResponse({ ok: false, error: 'Invalid access token.' }, 401);
      return jsonResponse({ ok: true, role: getLoginRole(token) });
    }

    if (!isAuthorized(request)) return jsonResponse({ error: 'Unauthorized. Enter your Voiceover Studio access token.' }, 401);

    if (action === 'freesound.oauth.status') return jsonResponse(await getFreesoundOAuthStatus());
    if (action === 'freesound.oauth.start') return jsonResponse(await startFreesoundOAuth());
    if (action === 'freesound.oauth.exchange') return jsonResponse(await exchangeFreesoundOAuthCode({
      state: String(payload.state || ''),
      code: String(payload.code || ''),
    }));

    if (action === 'stock.search') return jsonResponse(await searchStockMedia(payload));
    if (action === 'stock.import') return jsonResponse(await importStockAsset(payload), 201);
    if (action === 'stock.import.batch') return jsonResponse(await importStockAssetsBatch(payload), 201);
    if (action === 'stock.bundle.create') return jsonResponse(await createStockMediaBundle(payload), 201);

    if (action === 'stock.assets.list') return jsonResponse({ assets: await listStockAssets(payload) });
    if (action === 'stock.assets.download') return jsonResponse(await getStockAssetDownloadUrl(String(payload.assetId || '')));
    if (action === 'stock.assets.delete') {
      if (getRequestRole(request) !== 'owner') return jsonResponse({ error: 'Only the owner token can delete stock assets.' }, 403);
      return jsonResponse(await deleteStockAsset(String(payload.assetId || '')));
    }

    if (action === 'system.health') return jsonResponse({ ok: true, app: 'Voiceover Studio Engine', version: '1.0.0' });
    if (action === 'system.test') return jsonResponse(await testFishConnection());
    if (action === 'system.storage') return jsonResponse(await testStorageConnection());
    if (action === 'voices.list') return jsonResponse({ voices: await listVoices() });
    if (action === 'voices.preview') return jsonResponse(await previewVoiceProfile(String(payload.voiceId || '')));

    if (action === 'voices.create') {
      const file = form?.get('audio');
      if (!file || typeof file.arrayBuffer !== 'function') return jsonResponse({ error: 'Select a reference audio file.' }, 400);
      if (file.size > audioLimit()) return jsonResponse({ error: 'Audio exceeds the upload limit.' }, 413);
      const voice = await createVoiceProfile({
        title: String(form.get('title') || ''),
        description: String(form.get('description') || ''),
        audio: Buffer.from(await file.arrayBuffer()),
        contentType: file.type || 'audio/wav',
        filename: file.name || 'reference.wav',
        consentConfirmed: form.get('consentConfirmed') === 'true',
      });
      return jsonResponse({ voice }, 201);
    }

    if (action === 'voices.delete') {
      if (getRequestRole(request) !== 'owner') return jsonResponse({ error: 'Only the owner token can delete voice profiles.' }, 403);
      return jsonResponse(await deleteVoiceProfile(String(payload.voiceId || form?.get('voiceId') || '')));
    }

    if (action === 'jobs.create') {
      const job = await createGeneration({
        voiceId: payload.voiceId, script: payload.script, language: payload.language,
        format: payload.format, speed: payload.speed, volume: payload.volume, model: payload.model,
      });
      return jsonResponse({ job }, 201);
    }

    if (action === 'jobs.process') {
      const job = await processGeneration(String(payload.jobId || ''));
      return jsonResponse({ job });
    }

    if (action === 'jobs.get') {
      const job = await getGeneration(String(payload.jobId || url.searchParams.get('jobId') || ''));
      return job ? jsonResponse({ job }) : jsonResponse({ error: 'Generation not found.' }, 404);
    }

    if (action === 'jobs.list') return jsonResponse({ jobs: await listGenerations(30) });
    if (action === 'jobs.retry') return jsonResponse({ job: await retryGeneration(String(payload.jobId || '')) });
    if (action === 'jobs.delete') {
      if (getRequestRole(request) !== 'owner') return jsonResponse({ error: 'Only the owner token can delete generated audio.' }, 403);
      return jsonResponse(await deleteGeneration(String(payload.jobId || '')));
    }

    if (action === 'storage.generated.clear') {
      if (getRequestRole(request) !== 'owner') return jsonResponse({ error: 'Only the owner token can clear generated storage.' }, 403);
      if (payload.confirmation !== 'DELETE_GENERATED_STORAGE') return jsonResponse({ error: 'Explicit confirmation is required.' }, 400);
      const generated = await clearGeneratedStorage();
      try {
        const stockSearchCache = await purgeStockSearchCache();
        return jsonResponse({ generated, stock_search_cache: stockSearchCache });
      } catch (error) {
        return jsonResponse({
          partial: true, generated,
          stock_search_cache: { deleted: false, error: String(error?.message || error) },
        }, 207);
      }
    }

    return jsonResponse({ error: 'Unknown action.' }, 404);
  } catch (error) {
    return errorResponse(error, 500);
  }
}


async function handler(request) {
  const origin = request.headers.get('origin');
  const requestOrigin = new URL(request.url).origin;
  const configured = (process.env.VOICEOVER_API_ALLOWED_ORIGINS || '')
    .split(',').map(value => value.trim()).filter(Boolean);
  if (origin && origin !== requestOrigin && !configured.includes(origin)) {
    return jsonResponse({ error: 'Origin is not allowed.' }, 403);
  }

  const response = await innerHandler(request);
  const headers = new Headers(response.headers);
  headers.delete('Access-Control-Allow-Origin');
  if (origin) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    headers.append('Vary', 'Origin');
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default withNodeHandler(handler);
