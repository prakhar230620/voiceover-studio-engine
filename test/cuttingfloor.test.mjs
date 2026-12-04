import test from 'node:test';
import assert from 'node:assert/strict';

import {
  callCuttingfloorTool,
  getCuttingfloorStatus,
  getCuttingfloorTools,
  resetCuttingfloorCacheForTests,
} from '../lib/cuttingfloor.mjs';

const previousFetch = globalThis.fetch;
const previousKey = process.env.CUTTINGFLOOR_API_KEY;
const previousSyncKey = process.env.CUTTINGFLOOR_SYNC_API_KEY;

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const listing = {
  tools: [{
    name: 'timeline.create',
    title: 'Create timeline',
    description: 'Create a new editable video timeline.',
    path: '/v1/timeline.create',
  }],
};
const openapi = {
  components: {
    schemas: {
      timeline_create_args: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          sequence: { $ref: '#/components/schemas/sequence_schema' },
        },
        required: ['name', 'sequence'],
        additionalProperties: false,
      },
      sequence_schema: {
        type: 'object',
        properties: { width: { type: 'integer' }, height: { type: 'integer' } },
        required: ['width', 'height'],
        additionalProperties: false,
      },
    },
  },
  paths: {
    '/v1/timeline.create': {
      post: {
        description: 'Create a video sequence.',
        requestBody: {
          content: { 'application/json': { schema: { $ref: '#/components/schemas/timeline_create_args' } } },
        },
      },
    },
  },
};

test('Cuttingfloor tools are hidden until the server key is configured', async () => {
  delete process.env.CUTTINGFLOOR_API_KEY;
  resetCuttingfloorCacheForTests();
  assert.deepEqual(await getCuttingfloorTools(), []);
  const status = await getCuttingfloorStatus();
  assert.equal(status.configured, false);
  assert.equal(status.required_environment_variable, 'CUTTINGFLOOR_API_KEY');
});

test('Cuttingfloor catalog maps the full tool schema and namespaces names safely', async () => {
  process.env.CUTTINGFLOOR_API_KEY = 'cf_test_account_key_123456789';
  resetCuttingfloorCacheForTests();
  globalThis.fetch = async (url) => {
    const value = String(url);
    if (value.endsWith('/v1/tools')) return jsonResponse(listing);
    if (value.endsWith('/openapi.json')) return jsonResponse(openapi);
    throw new Error(`Unexpected URL: ${value}`);
  };

  const tools = await getCuttingfloorTools({ force: true });
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'cuttingfloor__timeline_create');
  assert.deepEqual(tools[0].inputSchema.required, ['name', 'sequence']);
  assert.equal(tools[0].inputSchema.properties.sequence.properties.width.type, 'integer');
  assert.match(tools[0].description, /timeline\.create/);
});

test('Cuttingfloor calls use the server key and forward arguments to the matching REST tool', async () => {
  process.env.CUTTINGFLOOR_API_KEY = 'cf_test_account_key_123456789';
  process.env.CUTTINGFLOOR_SYNC_API_KEY = 'sync_test_key';
  resetCuttingfloorCacheForTests();
  const requests = [];
  globalThis.fetch = async (url, init = {}) => {
    const value = String(url);
    requests.push({ url: value, init });
    if (value.endsWith('/v1/tools')) return jsonResponse(listing);
    if (value.endsWith('/openapi.json')) return jsonResponse(openapi);
    if (value.endsWith('/v1/timeline.create')) return jsonResponse({ timeline_id: 'tl_test_123' });
    throw new Error(`Unexpected URL: ${value}`);
  };

  await getCuttingfloorTools({ force: true });
  const result = await callCuttingfloorTool('cuttingfloor__timeline_create', {
    name: 'smoke test',
    sequence: { width: 1080, height: 1920 },
  });
  const request = requests.find((item) => item.url.endsWith('/v1/timeline.create'));
  assert.ok(request);
  assert.equal(request.init.headers.Authorization, 'Bearer cf_test_account_key_123456789');
  assert.equal(request.init.headers['X-Cuttingfloor-Key-Sync'], 'sync_test_key');
  assert.deepEqual(JSON.parse(request.init.body), {
    name: 'smoke test',
    sequence: { width: 1080, height: 1920 },
  });
  assert.match(result.content[0].text, /tl_test_123/);
  assert.doesNotMatch(result.content[0].text, /cf_test_account_key/);
});

test.after(() => {
  globalThis.fetch = previousFetch;
  if (previousKey === undefined) delete process.env.CUTTINGFLOOR_API_KEY;
  else process.env.CUTTINGFLOOR_API_KEY = previousKey;
  if (previousSyncKey === undefined) delete process.env.CUTTINGFLOOR_SYNC_API_KEY;
  else process.env.CUTTINGFLOOR_SYNC_API_KEY = previousSyncKey;
});
