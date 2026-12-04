import test from 'node:test';
import assert from 'node:assert/strict';
import { getSupabaseMcpConfig, getSupabaseProtectedResourceMetadata } from '../lib/mcp-auth.mjs';

test('Supabase MCP OAuth config uses the project Auth issuer and exact MCP resource', () => {
  process.env.SUPABASE_URL = 'https://voiceover-test.supabase.co';
  process.env.VOICEOVER_MCP_RESOURCE_URL = 'https://voiceover-test.example/api/mcp';
  process.env.VOICEOVER_MCP_ALLOWED_EMAILS = 'owner@example.com';
  const config = getSupabaseMcpConfig('https://voiceover-test.example/api/mcp');
  assert.equal(config.issuer, 'https://voiceover-test.supabase.co/auth/v1');
  assert.equal(config.resource, 'https://voiceover-test.example/api/mcp');
  assert.deepEqual([...config.allowedEmails], ['owner@example.com']);

  const metadata = getSupabaseProtectedResourceMetadata('https://voiceover-test.example/api/mcp');
  assert.equal(metadata.resource, 'https://voiceover-test.example/api/mcp');
  assert.deepEqual(metadata.authorization_servers, ['https://voiceover-test.supabase.co/auth/v1']);
  assert.deepEqual(metadata.bearer_methods_supported, ['header']);
  assert.ok(metadata.scopes_supported.includes('openid'));
});
