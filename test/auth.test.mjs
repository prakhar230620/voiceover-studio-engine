import test from 'node:test';
import assert from 'node:assert/strict';

process.env.VOICEOVER_STUDIO_ADMIN_TOKEN = 'owner-test-token-12345678901234567890';
process.env.VOICEOVER_STUDIO_AGENT_TOKEN = 'agent-test-token-12345678901234567890';

const { getLoginRole, isAuthorized } = await import('../lib/core.mjs');

test('authentication distinguishes owner and agent tokens by secret value', () => {
  assert.equal(getLoginRole('owner-test-token-12345678901234567890'), 'owner');
  assert.equal(getLoginRole('agent-test-token-12345678901234567890'), 'agent');
  assert.equal(getLoginRole('vsi_not-a-real-token'), null);
  assert.equal(getLoginRole('wrong-token'), null);
});

test('admin token is not accepted as an MCP agent token', () => {
  const request = new Request('https://example.test/api/mcp', {
    headers: { Authorization: 'Bearer owner-test-token-12345678901234567890' },
  });
  assert.equal(isAuthorized(request, 'agent'), false);
  assert.equal(isAuthorized(request), true);
});

test('dedicated agent token is accepted for MCP but remains distinguishable', () => {
  const request = new Request('https://example.test/api/mcp', {
    headers: { Authorization: 'Bearer agent-test-token-12345678901234567890' },
  });
  assert.equal(isAuthorized(request, 'agent'), true);
  assert.equal(getLoginRole('agent-test-token-12345678901234567890'), 'agent');
});
