import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  MCP_MARKETPLACE_PRESETS,
  deleteMcpServer,
  listPublicMcpServers,
  loadUserMcpServers,
  upsertMcpServer,
  validateStdioCommand,
} from './mcpClient.ts';

test('MCP marketplace contains all 9 required 1-click presets', () => {
  const ids = new Set(MCP_MARKETPLACE_PRESETS.map((p) => p.id));
  for (const required of [
    'playwright',
    'filesystem',
    'fetch',
    'github',
    'elementor-mcp',
    'wpbakery-mcp',
    'emcp-tools',
    'wp-mcp-adapter',
    'builtin-wp-bridge',
  ]) {
    assert.ok(ids.has(required), `Missing preset: ${required}`);
  }
  const wpb = MCP_MARKETPLACE_PRESETS.find((p) => p.id === 'wpbakery-mcp');
  assert.equal(wpb?.url, 'https://mcp.wpbakery.com');
  const pw = MCP_MARKETPLACE_PRESETS.find((p) => p.id === 'playwright');
  assert.equal(pw?.command, 'npx');
  assert.deepEqual(pw?.args, ['-y', '@playwright/mcp@latest', '--headless']);
});

test('validateStdioCommand restricts runners to safe allow-list', () => {
  assert.equal(validateStdioCommand('npx', ['-y', '@playwright/mcp@latest']).ok, true);
  assert.equal(validateStdioCommand('node', ['server.js']).ok, true);
  assert.equal(validateStdioCommand('bash', ['-c', 'whoami']).ok, false);
  assert.equal(validateStdioCommand('sh', ['-c', 'ls']).ok, false);
});

test('upsertMcpServer encrypts auth tokens and omits plaintext from public listing', () => {
  const uid = 'test_mcp_unit_user';
  const master = 'a'.repeat(64);
  const created = upsertMcpServer(uid, master, {
    name: 'WPBakery Prod',
    transport: 'http',
    url: 'https://mcp.wpbakery.com',
    authType: 'bearer',
    authToken: 'super-secret-bearer-token-12345',
  });
  assert.equal(created.hasAuthHeader, true);
  const pubList = listPublicMcpServers(uid);
  assert.equal(pubList.length, 1);
  assert.equal(JSON.stringify(pubList).includes('super-secret-bearer-token-12345'), false);

  const raw = loadUserMcpServers(uid);
  assert.ok(raw[0].authHeaderEnc);
  assert.equal(JSON.stringify(raw).includes('super-secret-bearer-token-12345'), false);

  assert.equal(deleteMcpServer(uid, created.id), true);
  assert.equal(listPublicMcpServers(uid).length, 0);
  fs.rmSync(`./data/users/${uid}`, { recursive: true, force: true });
});
