(() => {
  const $ = (id) => document.getElementById(id);
  const API = '/api/v1';
  const tokenKey = 'voiceover-studio-access';
  let token = sessionStorage.getItem(tokenKey) || '';
  let voices = [];
  let jobs = [];
  let activeJob = null;
  let toastTimer;

  function notify(message) {
    const node = $('toast'); node.textContent = message; node.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => node.classList.remove('show'), 2800);
  }
  async function api(action, body = {}, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (token) headers.Authorization = `Bearer ${token}`;
    let response;
    if (options.form) {
      options.form.set('action', action);
      response = await fetch(API, { method: 'POST', headers, body: options.form });
    } else if (options.method === 'GET') {
      const query = new URLSearchParams({ action, ...(options.query || {}) });
      response = await fetch(`${API}?${query}`, { headers });
    } else {
      headers['Content-Type'] = 'application/json';
      response = await fetch(API, { method: options.method || 'POST', headers, body: JSON.stringify({ action, ...body }) });
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
    return data;
  }
  function setMessage(id, message, error = false) {
    const node = $(id); node.textContent = message || ''; node.classList.toggle('error', !!error);
  }
  function showApp() {
    $('login-screen').classList.add('hidden'); $('app').classList.remove('hidden');
    $('mcp-url').textContent = `${location.origin}/api/mcp`;
    $('rest-url').textContent = `${location.origin}/api/v1`;
    loadDashboard();
  }
  async function login(value) {
    const response = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'auth.check', token: value }) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.ok) throw new Error(result.error || 'Invalid access token.');
    token = value; sessionStorage.setItem(tokenKey, value); showApp();
  }
  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault(); setMessage('login-error', '');
    const button = event.currentTarget.querySelector('button'); button.disabled = true;
    try { await login($('access-token').value.trim()); }
    catch (error) { setMessage('login-error', error.message, true); }
    finally { button.disabled = false; }
  });
  $('logout-button').addEventListener('click', () => { sessionStorage.removeItem(tokenKey); token = ''; $('app').classList.add('hidden'); $('login-screen').classList.remove('hidden'); $('access-token').value = ''; });

  async function loadDashboard() {
    try {
      const [voiceData, jobData] = await Promise.all([api('voices.list'), api('jobs.list')]);
      voices = voiceData.voices || []; jobs = jobData.jobs || [];
      renderVoices(); renderJobs(); updateStats(); updateVoiceSelect();
      if (!voices.length) $('selected-voice').innerHTML = '<option value="">Add a voice profile first</option>';
    } catch (error) { notify(error.message); }
  }
  function updateStats() {
    $('stat-voices').textContent = voices.length;
    $('stat-jobs').textContent = jobs.length;
    $('stat-completed').textContent = jobs.filter(job => job.status === 'completed').length;
  }
  function updateVoiceSelect() {
    const select = $('selected-voice'); const old = select.value;
    select.replaceChildren();
    if (!voices.length) { const option = new Option('Add a voice profile first', ''); select.add(option); return; }
    select.add(new Option('Choose a saved voice', ''));
    voices.forEach(voice => select.add(new Option(voice.title, voice.id)));
    if (voices.some(voice => voice.id === old)) select.value = old;
    else select.value = voices[0].id;
  }
  function renderVoices() {
    const target = $('voices-list'); target.replaceChildren();
    if (!voices.length) { target.innerHTML = '<div class="empty-state">No saved voices yet. Upload a reference recording above to create your first private profile.</div>'; return; }
    voices.forEach(voice => {
      const card = document.createElement('article'); card.className = 'voice-card';
      const top = document.createElement('div'); top.className = 'voice-card-top';
      const icon = document.createElement('div'); icon.className = 'voice-icon'; icon.textContent = '◉';
      const state = document.createElement('span'); state.className = 'voice-state'; state.textContent = String(voice.state || 'READY').toUpperCase();
      top.append(icon, state);
      const title = document.createElement('h3'); title.textContent = voice.title;
      const description = document.createElement('p'); description.textContent = voice.description || 'Private Fish Audio voice profile';

      const previewWrap = document.createElement('div'); previewWrap.className = 'voice-preview hidden';
      const player = document.createElement('audio'); player.controls = true; player.preload = 'none';
      player.setAttribute('aria-label', `Audio preview of ${voice.title}`);
      previewWrap.append(player);

      const meta = document.createElement('div'); meta.className = 'voice-meta';
      const date = document.createElement('span'); date.textContent = `Created ${new Date(voice.createdAt).toLocaleDateString()}`;
      const actions = document.createElement('div'); actions.className = 'voice-card-actions';
      const preview = document.createElement('button'); preview.className = 'btn btn-quiet btn-small'; preview.textContent = 'Preview voice';
      preview.addEventListener('click', async () => {
        preview.disabled = true; preview.textContent = 'Generating…';
        try {
          const result = await api('voices.preview', { voiceId: voice.id });
          const binary = atob(result.audioBase64 || '');
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          if (player.dataset.objectUrl) URL.revokeObjectURL(player.dataset.objectUrl);
          const objectUrl = URL.createObjectURL(new Blob([bytes], { type: result.contentType || 'audio/mpeg' }));
          player.dataset.objectUrl = objectUrl; player.src = objectUrl;
          previewWrap.classList.remove('hidden'); player.load();
          notify('Voice preview is ready. Tap play in the audio player.');
        } catch (error) {
          notify(error.message || 'Unable to generate this voice preview.');
        } finally {
          preview.disabled = false; preview.textContent = 'Preview voice';
        }
      });
      const remove = document.createElement('button'); remove.className = 'delete-voice'; remove.textContent = 'Delete';
      remove.addEventListener('click', () => removeVoice(voice.id, voice.title));
      actions.append(preview, remove); meta.append(date, actions);
      card.append(top, title, description, previewWrap, meta); target.append(card);
    });
  }
  async function removeVoice(id, title) {
    if (!confirm(`Delete the private voice profile “${title}”? This also removes its Fish Audio model.`)) return;
    try { await api('voices.delete', { voiceId: id }); notify('Voice profile deleted.'); await loadDashboard(); }
    catch (error) { notify(error.message); }
  }
  function withPreviewAccess(url) {
    const target = new URL(url, location.origin);
    // Vercel share links authorize the dashboard request; include the same
    // short-lived token on same-origin API/audio requests behind Preview SSO.
    // Never forward it to a different origin.
    if (target.origin === location.origin) {
      const shareToken = new URL(location.href).searchParams.get('_vercel_share');
      if (shareToken) target.searchParams.set('_vercel_share', shareToken);
    }
    return target.toString();
  }

  function renderJobs() {
    const target = $('jobs-list'); target.replaceChildren();
    if (!jobs.length) { target.innerHTML = '<div class="empty-state">No generations yet. Your audio jobs will appear here.</div>'; return; }
    jobs.forEach(job => {
      const row = document.createElement('div'); row.className = 'job-row';
      const main = document.createElement('div'); main.className = 'job-main';
      const title = document.createElement('b'); title.textContent = `Voiceover ${job.id.slice(0, 8)}`;
      const meta = document.createElement('span'); meta.textContent = new Date(job.createdAt).toLocaleString(); main.append(title, meta);
      const voice = document.createElement('div'); voice.className = 'job-voice'; voice.textContent = job.voiceTitle || 'Voice profile';
      const status = document.createElement('div'); status.className = `job-state ${job.status}`; status.textContent = job.status;
      const progress = document.createElement('div'); progress.className = 'job-progress'; progress.textContent = `${job.progress || 0}% · ${job.completedChunks || 0}/${job.totalChunks || 0}`;
      const actions = document.createElement('div'); actions.className = 'job-actions';
      if (job.status === 'completed' && job.downloadUrl) {
        const play = document.createElement('button');
        play.className = 'btn btn-quiet btn-small';
        play.type = 'button';
        play.textContent = 'Play';
        play.addEventListener('click', () => showJobAudio(job, true));
        const link = document.createElement('a'); link.className = 'btn btn-quiet btn-small'; link.href = withPreviewAccess(job.downloadUrl); link.textContent = 'Download'; link.target = '_blank'; link.rel = 'noopener';
        actions.append(play, link);
      } else if (job.status === 'failed') {
        const retry = document.createElement('button'); retry.className = 'btn btn-quiet btn-small'; retry.textContent = 'Retry'; retry.addEventListener('click', () => retryJob(job.id)); actions.append(retry);
      } else if (job.status === 'queued' || job.status === 'processing') {
        const resume = document.createElement('button'); resume.className = 'btn btn-quiet btn-small'; resume.textContent = 'Resume'; resume.addEventListener('click', () => resumeJob(job.id)); actions.append(resume);
      }
      const remove = document.createElement('button'); remove.className = 'btn btn-quiet btn-small delete-job';
      remove.type = 'button'; remove.textContent = 'Delete'; remove.title = 'Permanently delete this generated audio and its history';
      remove.addEventListener('click', () => removeJob(job.id, job.voiceTitle || 'this voiceover', remove));
      actions.append(remove);
      row.append(main, voice, status, actions); target.append(row);
    });
  }
  async function removeJob(id, title, button) {
    if (!confirm(`Permanently delete the generated audio for ${title}? The saved MP3 and its generation history will be removed.`)) return;
    if (button) button.disabled = true;
    try {
      await api('jobs.delete', { jobId: id });
      if (activeJob?.id === id) {
        const player = $('result-audio'); player.pause(); player.removeAttribute('src'); player.load();
        if (playbackObjectUrl) { URL.revokeObjectURL(playbackObjectUrl); playbackObjectUrl = null; }
        $('generation-result').classList.add('hidden'); activeJob = null;
      }
      notify('Generated audio and its stored data were deleted.'); await loadDashboard();
    } catch (error) {
      notify(error.message || 'Unable to delete this generated audio.'); if (button) button.disabled = false;
    }
  }
  $('voice-audio').addEventListener('change', () => { const file = $('voice-audio').files[0]; $('file-label').textContent = file ? `${file.name} · ${(file.size / 1024 / 1024).toFixed(2)} MB` : 'Drop a reference audio file here'; });
  const zone = document.querySelector('.upload-zone');
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('dragover'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('dragover'));
  zone.addEventListener('drop', e => { e.preventDefault(); zone.classList.remove('dragover'); const file = e.dataTransfer.files[0]; if (file) { const transfer = new DataTransfer(); transfer.items.add(file); $('voice-audio').files = transfer.files; $('voice-audio').dispatchEvent(new Event('change')); } });
  $('voice-form').addEventListener('submit', async event => {
    event.preventDefault(); setMessage('voice-message', '');
    const button = $('create-voice-button'); button.disabled = true; button.textContent = 'Creating private voice…';
    try {
      const form = new FormData();
      form.set('title', $('voice-title').value.trim()); form.set('description', $('voice-description').value.trim());
      form.set('audio', $('voice-audio').files[0]); form.set('consentConfirmed', $('voice-consent').checked ? 'true' : 'false');
      const result = await api('voices.create', {}, { form });
      setMessage('voice-message', `Voice profile “${result.voice.title}” created successfully.`);
      $('voice-form').reset(); $('file-label').textContent = 'Drop a reference audio file here';
      await loadDashboard(); $('selected-voice').value = result.voice.id;
      notify('Voice profile ready.');
    } catch (error) { setMessage('voice-message', error.message, true); }
    finally { button.disabled = false; button.innerHTML = 'Create private voice <span>↗</span>'; }
  });
  $('script').addEventListener('input', () => { $('char-count').textContent = `${$('script').value.length.toLocaleString()} characters`; });
  $('speed').addEventListener('input', () => { $('speed-value').textContent = `${Number($('speed').value).toFixed(2)}×`; });
  $('volume').addEventListener('input', () => { const value = Number($('volume').value); $('volume-value').textContent = `${value > 0 ? '+' : ''}${value} dB`; });

  function updateProgress(job, subtitle = '') {
    activeJob = job;
    $('generation-progress').classList.remove('hidden'); $('generation-result').classList.add('hidden');
    $('progress-title').textContent = job.status === 'completed' ? 'Narration complete' : 'Generating your narration';
    $('progress-subtitle').textContent = subtitle || `Using ${job.voiceTitle || 'your selected voice'}`;
    $('progress-percent').textContent = `${job.progress || 0}%`;
    $('progress-bar').style.width = `${job.progress || 0}%`;
    $('progress-steps').textContent = `${job.completedChunks || 0} / ${job.totalChunks || 0} sections`;
    $('progress-status').textContent = job.status;
  }
  let playbackObjectUrl = null;

  async function fallbackAudioPlayback(player) {
    if (player.dataset.fallbackAttempted === 'true') return;
    player.dataset.fallbackAttempted = 'true';
    const sourceUrl = player.dataset.sourceUrl;
    if (!sourceUrl) return;
    try {
      const response = await fetch(sourceUrl, { method: 'GET', cache: 'no-store', credentials: 'same-origin' });
      if (!response.ok) throw new Error(`Audio server returned HTTP ${response.status}.`);
      const audioBlob = await response.blob();
      if (!audioBlob.size) throw new Error('The audio file is empty.');
      if (playbackObjectUrl) URL.revokeObjectURL(playbackObjectUrl);
      playbackObjectUrl = URL.createObjectURL(new Blob([audioBlob], { type: audioBlob.type || 'audio/mpeg' }));
      player.src = playbackObjectUrl;
      player.load();
      notify('Using compatibility playback for this recording.');
      if (player.dataset.autoplay === 'true') {
        await player.play();
      }
    } catch (error) {
      notify(`Audio playback failed: ${error.message || 'unsupported audio response'}`);
    }
  }

  const resultAudioPlayer = $('result-audio');
  resultAudioPlayer.addEventListener('error', () => fallbackAudioPlayback(resultAudioPlayer));

  function showJobAudio(job, autoplay = false) {
    if (!job?.downloadUrl) return notify('Audio playback is not available for this job.');
    const playbackUrl = new URL(withPreviewAccess(job.downloadUrl));
    playbackUrl.searchParams.set('inline', '1');
    $('generation-result').classList.remove('hidden');
    $('result-meta').textContent = `${job.totalChunks || 0} sections · ${String(job.format || 'mp3').toUpperCase()} · ${new Date(job.updatedAt || job.createdAt).toLocaleTimeString()}`;
    $('result-download').href = withPreviewAccess(job.downloadUrl);
    $('result-download').textContent = `Download ${String(job.format || 'mp3').toUpperCase()} ↓`;
    const player = $('result-audio');
    player.pause();
    player.dataset.sourceUrl = playbackUrl.toString();
    player.dataset.fallbackAttempted = 'false';
    player.dataset.autoplay = autoplay ? 'true' : 'false';
    player.src = playbackUrl.toString();
    player.load();
    $('generation-result').scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (autoplay) {
      player.play().catch(() => {
        // Native playback may reject before metadata is available. The media
        // error handler will retry through a Blob URL if the stream is unsupported.
      });
    }
  }

  async function runGeneration(job) {
    updateProgress(job, 'Your script has been split into sections. Keep this tab open while it renders.');
    $('generate-button').disabled = true;
    $('progress-error').textContent = '';
    try {
      let current = job;
      while (current.status !== 'completed') {
        if (current.status === 'failed') throw new Error(current.error || 'Generation failed.');
        const result = await api('jobs.process', { jobId: current.id }); current = result.job;
        updateProgress(current, current.status === 'completed' ? 'All audio sections assembled into one file.' : 'Rendering the next section…');
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      showJobAudio(current, false);
      notify('Your voiceover is ready.'); await loadDashboard();
    } catch (error) {
      $('progress-error').textContent = error.message;
      notify('Generation needs attention.'); await loadDashboard();
    } finally { $('generate-button').disabled = false; }
  }
  $('generate-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (!$('selected-voice').value) return notify('Create or select a voice profile first.');
    if ($('script').value.trim().length < 10) return notify('Add a longer script before generating.');
    const button = $('generate-button'); button.disabled = true; button.textContent = 'Preparing…';
    try {
      const result = await api('jobs.create', {
        voiceId: $('selected-voice').value, script: $('script').value.trim(), language: $('language').value,
        model: $('model').value, format: 'mp3', speed: Number($('speed').value), volume: Number($('volume').value),
      });
      $('generate-button').innerHTML = 'Generate voiceover <span>↗</span>';
      await runGeneration(result.job);
    } catch (error) { notify(error.message); }
    finally { button.disabled = false; button.innerHTML = 'Generate voiceover <span>↗</span>'; }
  });
  async function resumeJob(id) {
    try { const result = await api('jobs.get', { jobId: id }); await runGeneration(result.job); }
    catch (error) { notify(error.message); }
  }
  async function retryJob(id) {
    try { const result = await api('jobs.retry', { jobId: id }); await runGeneration(result.job); }
    catch (error) { notify(error.message); }
  }
  $('refresh-jobs').addEventListener('click', loadDashboard);
  $('test-storage').addEventListener('click', async () => {
    const button = $('test-storage');
    button.disabled = true;
    button.textContent = 'Testing storage…';
    try {
      const result = await api('system.storage');
      if (!result.connected) {
        const missing = Array.isArray(result.missing) ? result.missing.join(', ') : 'configuration incomplete';
        notify(`Supabase storage is not configured: ${missing}`);
        button.textContent = 'Storage needs setup';
        return;
      }
      const checks = [
        result.writeReadDelete ? 'private upload/read/delete' : null,
        result.integrityVerified ? 'SHA-256 integrity' : null,
        result.jobLockVerified ? 'database lease lock' : null,
      ].filter(Boolean);
      notify(`Supabase verified · ${checks.join(' · ')}`);
      button.textContent = 'Storage verified';
    } catch (error) {
      notify(`Supabase storage test failed: ${error.message}`);
      button.textContent = 'Retry storage test';
    } finally {
      button.disabled = false;
    }
  });
  $('test-connection').addEventListener('click', async () => {
    const pill = $('fish-status'); pill.querySelector('span').textContent = 'Testing…';
    try {
      const result = await api('system.test'); pill.classList.remove('offline'); pill.querySelector('span').textContent = 'Fish Audio connected';
      const credit = result.credit?.credit ?? result.credit?.balance ?? result.credit?.total ?? '';
      notify(credit === '' ? 'Fish Audio connector responded successfully.' : `Fish Audio connected · credit ${credit}`);
    } catch (error) { pill.classList.add('offline'); pill.querySelector('span').textContent = 'Provider not verified'; notify(error.message); }
  });
  document.querySelectorAll('.copy-button').forEach(button => button.addEventListener('click', async () => {
    const value = $(button.dataset.copy).textContent;
    await navigator.clipboard.writeText(value); notify('Copied to clipboard.');
  }));
  $('copy-claude-config').addEventListener('click', async () => {
    const config = `MCP URL: ${location.origin}/api/mcp\nAuthentication header: Authorization: Bearer YOUR_VOICEOVER_STUDIO_AGENT_TOKEN\nTransport: Streamable HTTP`;
    await navigator.clipboard.writeText(config); notify('Claude setup details copied.');
  });
  document.querySelectorAll('.nav-item[href^="#"]').forEach(link => link.addEventListener('click', () => {
    const id = link.getAttribute('href').slice(1); const titles = { overview: 'Overview', 'voice-library': 'Voice library', 'create-voice': 'Add a voice', generate: 'Voiceover studio', 'stock-library': 'Stock Library', integrations: 'AI integrations' };
    if (titles[id]) $('breadcrumb-current').textContent = titles[id];
  }));
  if (token) login(token).catch(() => { sessionStorage.removeItem(tokenKey); token = ''; });
})();
