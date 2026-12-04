(() => {
  const API = '/api/v1';
  const TOKEN_KEY = 'voiceover-studio-access';
  const $ = (id) => document.getElementById(id);
  const allowedMedia = { pixabay: ['image', 'video'], freesound: ['audio'] };
  let results = [];
  let library = [];

  async function call(action, payload = {}) {
    const token = sessionStorage.getItem(TOKEN_KEY) || '';
    const response = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(Object.assign({ action: action }, payload)),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || ('Request failed (' + response.status + ')'));
    return data;
  }
  function message(text, isError) {
    const node = $('stock-message');
    if (!node) return;
    node.textContent = text || '';
    node.classList.toggle('error', Boolean(isError));
  }
  function setBusy(button, busy, label) {
    button.disabled = busy;
    if (busy) {
      button.dataset.oldLabel = button.textContent;
      button.textContent = label || 'Working…';
    } else if (button.dataset.oldLabel) {
      button.textContent = button.dataset.oldLabel;
      delete button.dataset.oldLabel;
    }
  }
  function node(tag, className, text) {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined && text !== null) item.textContent = String(text);
    return item;
  }
  function renderSearch(items) {
    const target = $('stock-results');
    target.replaceChildren();
    if (!items.length) {
      target.append(node('div', 'empty-state', 'No results found. Try another search phrase.'));
      return;
    }
    items.forEach((item) => {
      const card = node('article', 'stock-card');
      const media = node('div', 'stock-card-media');
      if (item.media_type === 'audio') {
        const player = node('audio', 'stock-audio-preview');
        player.controls = true; player.preload = 'none'; player.src = item.preview_url;
        media.append(player);
      } else if (item.preview_url) {
        const image = node('img', 'stock-preview-image');
        image.loading = 'lazy'; image.alt = item.title || 'Stock media preview'; image.src = item.preview_url;
        media.append(image);
        if (item.media_type === 'video' && item.preview_media_url) {
          const play = node('a', 'stock-preview-link', 'Preview video');
          play.href = item.preview_media_url; play.target = '_blank'; play.rel = 'noopener noreferrer';
          media.append(play);
        }
      }
      const body = node('div', 'stock-card-body');
      body.append(node('h3', '', item.title || 'Untitled media'));
      body.append(node('p', 'stock-meta', 'By ' + (item.creator || 'Unknown creator') + ' · ' + item.provider));
      body.append(node('p', 'stock-license', item.license || 'License information unavailable'));
      const specs = [];
      if (item.width && item.height) specs.push(item.width + '×' + item.height);
      if (item.duration_seconds) specs.push(Math.round(item.duration_seconds) + ' sec');
      if (item.size_bytes) specs.push((item.size_bytes / (1024 * 1024)).toFixed(1) + ' MB');
      if (specs.length) body.append(node('p', 'stock-specs', specs.join(' · ')));
      const actions = node('div', 'stock-card-actions');
      const source = node('a', 'btn btn-quiet btn-small', 'Source ↗');
      source.href = item.source_url; source.target = '_blank'; source.rel = 'noopener noreferrer';
      const save = node('button', 'btn btn-primary btn-small', 'Import to library');
      save.type = 'button';
      save.addEventListener('click', async () => {
        setBusy(save, true, 'Importing…');
        try {
          const saved = await call('stock.import', { provider: item.provider, media_type: item.media_type, asset_id: item.asset_id });
          const link = node('a', 'btn btn-quiet btn-small', 'Download');
          link.href = saved.download_url; link.download = saved.filename; link.target = '_blank'; link.rel = 'noopener';
          actions.replaceChildren(source, link);
          save.remove();
          message(saved.already_saved ? 'This asset was already in your library.' : 'Asset imported and verified in private Supabase storage.');
          await loadLibrary();
        } catch (e) {
          message(e.message, true);
        } finally {
          setBusy(save, false);
        }
      });
      actions.append(source, save);
      body.append(actions);
      card.append(media, body);
      target.append(card);
    });
  }
  function renderLibrary(items) {
    const target = $('stock-library-items');
    target.replaceChildren();
    if (!items.length) {
      target.append(node('div', 'empty-state', 'Your imported images, clips and sound effects will appear here.'));
      return;
    }
    items.forEach((asset) => {
      const card = node('article', 'stock-library-row');
      const media = node('div', 'stock-library-preview');
      if (asset.media_type === 'image' && asset.preview_url) {
        const image = node('img', 'stock-library-preview-image');
        image.loading = 'lazy'; image.alt = asset.title || asset.filename; image.src = asset.preview_url;
        media.append(image);
      } else if (asset.media_type === 'video' && asset.preview_url) {
        const video = node('video', 'stock-library-preview-video');
        video.controls = true; video.playsInline = true; video.preload = 'metadata'; video.src = asset.preview_url;
        video.setAttribute('aria-label', 'Preview ' + (asset.title || asset.filename));
        media.append(video);
      } else if (asset.media_type === 'audio' && asset.preview_url) {
        const audio = node('audio', 'stock-library-preview-audio');
        audio.controls = true; audio.preload = 'none'; audio.src = asset.preview_url;
        audio.setAttribute('aria-label', 'Preview ' + (asset.title || asset.filename));
        media.append(audio);
      }
      const summary = node('div', 'stock-library-summary');
      summary.append(node('strong', '', asset.title || asset.filename));
      summary.append(node('span', '', asset.provider + ' · ' + asset.media_type + ' · ' + asset.filename));
      summary.append(node('span', 'stock-license', asset.license || 'License not recorded'));
      summary.append(node('span', 'stock-attribution', asset.attribution || ''));
      const actions = node('div', 'stock-library-actions');
      const download = node('button', 'btn btn-quiet btn-small', 'Get download link');
      download.type = 'button';
      download.addEventListener('click', async () => {
        setBusy(download, true, 'Preparing…');
        try {
          const result = await call('stock.assets.download', { assetId: asset.id });
          const link = node('a', 'btn btn-primary btn-small', 'Download file');
          link.href = result.download_url; link.download = result.filename; link.target = '_blank'; link.rel = 'noopener';
          actions.replaceChildren(link, remove);
        } catch (e) { message(e.message, true); }
        finally { setBusy(download, false); }
      });
      const remove = node('button', 'btn btn-danger btn-small', 'Delete');
      remove.type = 'button';
      remove.addEventListener('click', async () => {
        if (!window.confirm('Delete this saved media file permanently?')) return;
        setBusy(remove, true, 'Deleting…');
        try {
          await call('stock.assets.delete', { assetId: asset.id });
          message('Asset deleted from private storage.');
          await loadLibrary();
        } catch (e) { message(e.message, true); }
        finally { setBusy(remove, false); }
      });
      actions.append(download, remove);
      card.append(media, summary, actions);
      target.append(card);
    });
  }
  async function loadLibrary() {
    const data = await call('stock.assets.list', { limit: 100 });
    library = data.assets || [];
    renderLibrary(library);
    $('stock-library-count').textContent = String(library.length) + ' saved';
  }
  async function search() {
    const provider = $('stock-provider').value;
    const type = $('stock-media-type').value;
    const query = $('stock-query').value.trim();
    if (query.length < 2) { message('Enter at least two characters to search.', true); return; }
    const button = $('stock-search-button');
    setBusy(button, true, 'Searching…');
    message('Searching ' + (provider === 'pixabay' ? 'Pixabay' : 'Freesound') + '…');
    try {
      const data = await call('stock.search', {
        provider: provider, media_type: type, query: query,
        page: 1, per_page: 20, order: $('stock-order').value,
        category: $('stock-category').value,
        orientation: $('stock-orientation').value,
      });
      results = data.items || [];
      renderSearch(results);
      message(results.length + ' results · ' + (data.cached ? 'served from 24-hour cache' : 'fresh provider results') + ' · Source attribution is shown on each card.');
    } catch (e) {
      message(e.message, true);
      $('stock-results').replaceChildren();
    } finally { setBusy(button, false); }
  }
  async function loadFreesoundOAuthStatus() {
    try {
      const result = await call('freesound.oauth.status');
      const connected = Boolean(result.connected);
      $('freesound-oauth-status').textContent = connected
        ? 'Connected with OAuth2 · token refresh is automatic · expires ' + new Date(result.expires_at).toLocaleString()
        : 'Not connected. Connect with OAuth2 to avoid API-key 401 errors.';
      $('freesound-oauth-badge').textContent = connected ? 'CONNECTED' : 'NOT CONNECTED';
      $('freesound-oauth-badge').classList.toggle('connected', connected);
      $('freesound-authorization-code').disabled = connected;
      $('freesound-exchange-button').disabled = connected;
      $('freesound-connect-button').textContent = connected ? 'Reconnect Freesound' : 'Connect Freesound ↗';
    } catch (e) {
      $('freesound-oauth-status').textContent = e.message;
    }
  }
  async function startFreesoundOAuth() {
    const button = $('freesound-connect-button');
    setBusy(button, true, 'Preparing…');
    try {
      const result = await call('freesound.oauth.start');
      sessionStorage.setItem('freesound-oauth-state', result.state);
      const link = $('freesound-authorize-link');
      link.href = result.authorization_url;
      link.classList.remove('hidden');
      $('freesound-oauth-message').textContent = 'Authorization page opened. After approval, copy the code Freesound displays and paste it below.';
      const opened = window.open(result.authorization_url, '_blank', 'noopener,noreferrer');
      if (!opened) $('freesound-oauth-message').textContent = 'Popup blocked. Tap “Open authorization page” to continue.';
    } catch (e) {
      $('freesound-oauth-message').textContent = e.message;
    } finally { setBusy(button, false); }
  }
  async function completeFreesoundOAuth() {
    const state = sessionStorage.getItem('freesound-oauth-state') || '';
    const code = $('freesound-authorization-code').value.trim();
    if (!state) { $('freesound-oauth-message').textContent = 'Tap Connect Freesound first to start a fresh authorization.'; return; }
    if (!code) { $('freesound-oauth-message').textContent = 'Paste the authorization code from Freesound.'; return; }
    const button = $('freesound-exchange-button');
    setBusy(button, true, 'Connecting…');
    try {
      const result = await call('freesound.oauth.exchange', { state: state, code: code });
      sessionStorage.removeItem('freesound-oauth-state');
      $('freesound-authorization-code').value = '';
      $('freesound-oauth-message').textContent = result.message || 'Freesound connected successfully.';
      $('freesound-authorize-link').classList.add('hidden');
      await loadFreesoundOAuthStatus();
    } catch (e) {
      $('freesound-oauth-message').textContent = e.message;
    } finally { setBusy(button, false); }
  }
  function updateProviderOptions() {
    const provider = $('stock-provider').value;
    $('freesound-oauth-panel').classList.toggle('hidden', provider !== 'freesound');
    const choices = allowedMedia[provider];
    $('stock-media-type').replaceChildren();
    choices.forEach((value) => $('stock-media-type').add(new Option(value.charAt(0).toUpperCase() + value.slice(1), value)));
    $('stock-orientation').disabled = provider !== 'pixabay' || choices[0] !== 'image';
    $('stock-category').disabled = provider !== 'pixabay';
  }
  function init() {
    if (!$('stock-library')) return;
    $('stock-provider').addEventListener('change', () => {
      updateProviderOptions();
      if ($('stock-provider').value === 'freesound') loadFreesoundOAuthStatus();
    });
    $('freesound-connect-button').addEventListener('click', startFreesoundOAuth);
    $('freesound-exchange-button').addEventListener('click', completeFreesoundOAuth);
    $('stock-search-button').addEventListener('click', search);
    $('stock-query').addEventListener('keydown', (event) => { if (event.key === 'Enter') search(); });
    $('stock-refresh-library').addEventListener('click', async () => {
      try { await loadLibrary(); message('Stock Library refreshed.'); } catch (e) { message(e.message, true); }
    });
    updateProviderOptions();
    loadFreesoundOAuthStatus();
    if (sessionStorage.getItem(TOKEN_KEY)) loadLibrary().catch((e) => message(e.message, true));
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
