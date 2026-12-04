import { createHash } from 'node:crypto';

const CUTTINGFLOOR_ORIGIN = 'https://api.cuttingfloor.ai';
const TOOL_PREFIX = 'cuttingfloor__';
const CATALOG_TTL_MS = 5 * 60 * 1000;

let catalogCache = null;
let catalogCacheAt = 0;
let catalogPromise = null;
let catalogError = null;
let routeByToolName = new Map();

function apiKey() {
  return String(process.env.CUTTINGFLOOR_API_KEY || '').trim();
}

function safeToolName(remoteName) {
  const normalized = String(remoteName).replace(/[^A-Za-z0-9_-]/g, '_');
  const candidate = TOOL_PREFIX + normalized;
  if (candidate.length <= 64) return candidate;
  const digest = createHash('sha256').update(String(remoteName)).digest('hex').slice(0, 10);
  return TOOL_PREFIX + normalized.slice(0, 64 - TOOL_PREFIX.length - digest.length - 1) + '_' + digest;
}

async function readJson(response, label) {
  const body = await response.text();
  let value;
  try {
    value = body ? JSON.parse(body) : {};
  } catch {
    throw new Error(`Cuttingfloor ${label} returned invalid JSON (HTTP ${response.status}).`);
  }
  if (!response.ok) {
    const message = typeof value?.message === 'string' ? value.message : `HTTP ${response.status}`;
    const hint = typeof value?.hint === 'string' ? ` ${value.hint}` : '';
    throw new Error(`Cuttingfloor ${label} failed: ${message}.${hint}`);
  }
  return value;
}

function resolveSchema(node, schemas, stack = new Set()) {
  if (Array.isArray(node)) return node.map((item) => resolveSchema(item, schemas, stack));
  if (!node || typeof node !== 'object') return node;

  if (typeof node.$ref === 'string' && node.$ref.startsWith('#/components/schemas/')) {
    const id = node.$ref.slice('#/components/schemas/'.length).replace(/~1/g, '/').replace(/~0/g, '~');
    const target = schemas[id];
    if (!target || stack.has(id)) {
      return { type: 'object', additionalProperties: true, description: 'Recursive Cuttingfloor schema omitted at this nesting level.' };
    }
    const next = new Set(stack);
    next.add(id);
    const resolved = resolveSchema(target, schemas, next);
    const siblings = Object.fromEntries(Object.entries(node).filter(([key]) => key !== '$ref'));
    return { ...(resolved && typeof resolved === 'object' ? resolved : {}), ...resolveSchema(siblings, schemas, next) };
  }

  const result = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === '$schema' || key === '$id' || key === '$comment') continue;
    result[key] = resolveSchema(value, schemas, stack);
  }
  return result;
}

async function fetchCatalog() {
  const key = apiKey();
  if (!key) {
    catalogError = 'Set CUTTINGFLOOR_API_KEY in the Vercel project environment to enable Cuttingfloor tools.';
    routeByToolName = new Map();
    return [];
  }

  const headers = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
  const [listResponse, specResponse] = await Promise.all([
    fetch(`${CUTTINGFLOOR_ORIGIN}/v1/tools`, {
      method: 'GET', headers, signal: AbortSignal.timeout(20000),
    }),
    fetch(`${CUTTINGFLOOR_ORIGIN}/openapi.json`, {
      method: 'GET', headers, signal: AbortSignal.timeout(20000),
    }),
  ]);

  const [listing, spec] = await Promise.all([
    readJson(listResponse, 'tool catalog'),
    readJson(specResponse, 'OpenAPI schema'),
  ]);
  const entries = Array.isArray(listing.tools) ? listing.tools : [];
  const components = spec?.components?.schemas || {};
  const nextRoutes = new Map();
  const result = [];

  for (const item of entries) {
    const remoteName = typeof item?.name === 'string' ? item.name : '';
    if (!remoteName || remoteName.length > 180) continue;
    const path = typeof item.path === 'string' ? item.path : `/v1/${remoteName}`;
    const operation = spec?.paths?.[path]?.post;
    const rawSchema = operation?.requestBody?.content?.['application/json']?.schema;
    if (!rawSchema) continue;

    const name = safeToolName(remoteName);
    if (nextRoutes.has(name)) continue;
    nextRoutes.set(name, remoteName);

    const schema = resolveSchema(rawSchema, components);
    const inputSchema = schema && schema.type === 'object'
      ? schema
      : { type: 'object', properties: {}, additionalProperties: false };

    const descriptionParts = [
      item.title && item.title !== remoteName ? item.title : '',
      item.description || operation.description || '',
      `Cuttingfloor tool ID: ${remoteName}. Use this for the corresponding video-editing operation.`,
    ].filter(Boolean);

    result.push({
      name,
      description: descriptionParts.join('\n\n').slice(0, 12000),
      inputSchema,
    });
  }

  routeByToolName = nextRoutes;
  catalogError = result.length
    ? null
    : 'Cuttingfloor returned no usable tools. Check its public tool catalog and OpenAPI schema.';
  return result;
}

export async function getCuttingfloorTools({ force = false } = {}) {
  if (!apiKey()) {
    catalogError = 'Set CUTTINGFLOOR_API_KEY in Vercel to enable the Cuttingfloor toolset.';
    routeByToolName = new Map();
    return [];
  }
  const fresh = catalogCache && Date.now() - catalogCacheAt < CATALOG_TTL_MS;
  if (!force && fresh) return catalogCache;
  if (!force && catalogPromise) return catalogPromise;

  catalogPromise = fetchCatalog()
    .then((tools) => {
      catalogCache = tools;
      catalogCacheAt = Date.now();
      return tools;
    })
    .catch((error) => {
      catalogError = String(error?.message || error);
      catalogCache = [];
      catalogCacheAt = Date.now();
      routeByToolName = new Map();
      return [];
    })
    .finally(() => {
      catalogPromise = null;
    });
  return catalogPromise;
}

export function isCuttingfloorTool(name) {
  return typeof name === 'string' && name.startsWith(TOOL_PREFIX);
}

export async function callCuttingfloorTool(name, args) {
  const key = apiKey();
  if (!key) throw new Error('Cuttingfloor is not configured. Set CUTTINGFLOOR_API_KEY in the Voiceover Studio Vercel project first.');

  if (!routeByToolName.has(name)) await getCuttingfloorTools({ force: true });
  const remoteName = routeByToolName.get(name);
  if (!remoteName) throw new Error('This Cuttingfloor tool is not available in the current catalog. Refresh the Claude connector tools and try again.');

  const headers = {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  const syncKey = String(process.env.CUTTINGFLOOR_SYNC_API_KEY || '').trim();
  if (syncKey) headers['X-Cuttingfloor-Key-Sync'] = syncKey;

  const response = await fetch(`${CUTTINGFLOOR_ORIGIN}/v1/${encodeURIComponent(remoteName)}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(args || {}),
    signal: AbortSignal.timeout(55000),
  });
  const body = await response.text();
  let value;
  try {
    value = body ? JSON.parse(body) : {};
  } catch {
    value = { raw_response: body.slice(0, 12000) };
  }

  if (!response.ok) {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          error: true,
          service: 'Cuttingfloor',
          http_status: response.status,
          ...(value && typeof value === 'object' ? value : { message: String(value) }),
          next_step: value?.hint || 'Check the Cuttingfloor account, tool arguments, and available credits; then retry.',
        }, null, 2),
      }],
      isError: true,
    };
  }

  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  };
}

export async function getCuttingfloorStatus() {
  const key = apiKey();
  if (!key) {
    return {
      configured: false,
      service: 'Cuttingfloor',
      required_environment_variable: 'CUTTINGFLOOR_API_KEY',
      setup_url: 'https://cuttingfloor.ai/account',
      instruction: 'Create an API key on your Cuttingfloor account page. Add it as a server-only Vercel environment variable named CUTTINGFLOOR_API_KEY. Never paste the key into Claude, a prompt, or source code.',
    };
  }

  try {
    const headers = { Authorization: `Bearer ${key}`, Accept: 'application/json', 'Content-Type': 'application/json' };
    const [toolsResponse, accountResponse] = await Promise.all([
      fetch(`${CUTTINGFLOOR_ORIGIN}/v1/tools`, {
        method: 'GET', headers, signal: AbortSignal.timeout(15000),
      }),
      fetch(`${CUTTINGFLOOR_ORIGIN}/v1/credits.get`, {
        method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(15000),
      }),
    ]);
    const listing = await readJson(toolsResponse, 'tool catalog');
    const accountText = await accountResponse.text();
    let account = null;
    try { account = accountText ? JSON.parse(accountText) : {}; } catch { account = null; }
    const accountVerified = accountResponse.ok;
    const tools = Array.isArray(listing.tools) ? listing.tools.length : 0;
    const { balance, low, out, unmetered } = account && typeof account === 'object' ? account : {};
    return {
      configured: true,
      account_key_verified: accountVerified,
      available_cuttingfloor_tools: tools,
      ...(accountVerified ? { credit_status: { balance, low, out, unmetered } } : {
        credit_status: 'Not verified by the optional credits endpoint; a normal tool call will validate the key.',
      }),
      ...(catalogError ? { catalog_note: catalogError } : {}),
      key_exposed_to_claude: false,
      key_storage: 'Vercel server environment only',
    };
  } catch (error) {
    return {
      configured: true,
      account_key_verified: false,
      error: String(error?.message || error),
      instruction: 'Check CUTTINGFLOOR_API_KEY in Vercel Preview environment and retry.',
      key_exposed_to_claude: false,
    };
  }
}

export function resetCuttingfloorCacheForTests() {
  catalogCache = null;
  catalogCacheAt = 0;
  catalogPromise = null;
  catalogError = null;
  routeByToolName = new Map();
}
