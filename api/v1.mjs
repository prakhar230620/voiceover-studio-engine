import { withNodeHandler } from '../lib/vercel-node.mjs';
import {
  isAuthorized, getLoginRole, isValidLoginToken, listVoices, createVoiceProfile, previewVoiceProfile, deleteVoiceProfile,
  createGeneration, processGeneration, getGeneration, listGenerations, retryGeneration,
  testFishConnection, testStorageConnection, errorResponse, jsonResponse, audioLimit,
} from '../lib/core.mjs';

export const config = { api: { bodyParser: false } };

async function handler(request) {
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
      if (contentType.includes('multipart/form-data')) {
        form = await request.formData();
        action = String(form.get('action') || action);
      } else if (contentType.includes('application/json')) {
        payload = await request.json();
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

    return jsonResponse({ error: 'Unknown action.' }, 404);
  } catch (error) {
    return errorResponse(error, 500);
  }
}

export default withNodeHandler(handler);
