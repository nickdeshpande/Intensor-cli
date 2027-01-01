import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  decryptCliWpCreds,
  encryptCliWpCreds,
  formatKeysSummary,
  loadCliConfig,
  resolveCliCredentials,
  runCliChatStream,
  saveCliConfig,
} from '../cli/config.ts';
import {
  applyEditFile,
  applyWriteFile,
  buildUnifiedDiff,
  discoverMultiPathSkills,
  expandAtFileReferences,
  listAllResumableSessions,
  listPatchRecords,
  loadProjectInstructionFiles,
  rewindPatch,
  saveCliSession,
  scanRepositoryMap,
  toggleCliSkillEnabled,
  resolveWorkspacePath,
} from '../cli/workspace.ts';
import {
  buildMcpAuthHeaders,
  encryptMcpAuthToken,
  getWordPressDesignSkillPrompt,
  isWordPressToolName,
  loadMergedCliMcpConfigs,
  upsertCliMcpServer,
} from '../cli/mcp.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('CLI config encrypts WordPress credentials and masks BYOK keys in summary', () => {
  const prevHome = process.env.INTENSOR_HOME;
  const tmpHome = makeTempDir('intensor-cli-cfg-');
  process.env.INTENSOR_HOME = tmpHome;

  try {
    const enc = encryptCliWpCreds({
      url: 'https://example.org/',
      username: 'editor',
      appPassword: 'abcd efgh ijkl mnop',
      allowLocal: false,
    });
    saveCliConfig({
      version: 1,
      nvidiaKeys: ['nvapi-1234567890abcdef'],
      openaiApiKey: 'sk-test-1234567890',
      wpBridgeEnc: enc,
    });

    const loaded = loadCliConfig();
    assert.equal(loaded.openaiApiKey, 'sk-test-1234567890');
    const decrypted = decryptCliWpCreds(loaded);
    assert.equal(decrypted?.url, 'https://example.org');
    assert.equal(decrypted?.username, 'editor');
    assert.equal(decrypted?.appPassword, 'abcd efgh ijkl mnop');

    const creds = resolveCliCredentials(loaded, tmpHome);
    const summary = formatKeysSummary(creds).join('\n');
    assert.ok(!summary.includes('1234567890abcdef'), 'raw NVIDIA key must not appear in summary');
    assert.ok(!summary.includes('sk-test-1234567890'), 'raw OpenAI key must not appear in summary');
  } finally {
    if (prevHome === undefined) delete process.env.INTENSOR_HOME;
    else process.env.INTENSOR_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('CLI workspace jail blocks traversal, .env writes, and supports diff + patch rewind', () => {
  const ws = makeTempDir('intensor-cli-ws-');
  try {
    assert.throws(() => resolveWorkspacePath(ws, '../outside.txt', true));
    assert.throws(() => resolveWorkspacePath(ws, '/etc/passwd', false));
    assert.throws(() => resolveWorkspacePath(ws, '.env', true));
    assert.throws(() => resolveWorkspacePath(ws, 'data/auth.json', false));
    assert.throws(() => resolveWorkspacePath(ws, '.git/config', false));

    const first = applyWriteFile(ws, 'src/hello.ts', 'export const greet = "hi";\n');
    assert.equal(first.diff.isNewFile, true);
    assert.equal(first.diff.added, 1);

    const edited = applyEditFile(ws, 'src/hello.ts', '"hi"', '"hello world"');
    assert.equal(edited.diff.added, 1);
    assert.equal(edited.diff.removed, 1);
    assert.equal(fs.readFileSync(path.join(ws, 'src/hello.ts'), 'utf8'), 'export const greet = "hello world";\n');

    const patches = listPatchRecords(ws);
    assert.equal(patches.length, 2);

    // Rewind edit -> original content
    rewindPatch(ws);
    assert.equal(fs.readFileSync(path.join(ws, 'src/hello.ts'), 'utf8'), 'export const greet = "hi";\n');

    // Rewind create -> file deleted
    rewindPatch(ws);
    assert.equal(fs.existsSync(path.join(ws, 'src/hello.ts')), false);

    const d = buildUnifiedDiff('a\nb\nc', 'a\nB\nc', 'x.txt');
    assert.equal(d.added, 1);
    assert.equal(d.removed, 1);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('CLI @file expansion, project instructions, skills discovery, scan, and Shared Brain resume', () => {
  const ws = makeTempDir('intensor-cli-brain-');
  const installDir = makeTempDir('intensor-cli-inst-');
  try {
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), 'Always write clean TypeScript.');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'mod.ts'), 'export function ping() { return "pong"; }\n');
    fs.mkdirSync(path.join(ws, '.intensor', 'skills', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.intensor', 'skills', 'demo', 'SKILL.md'), '---\nname: Demo Skill\ndescription: Checks demo\n---\nBody');

    const rules = loadProjectInstructionFiles(ws);
    assert.deepEqual(rules.filesLoaded, ['AGENTS.md']);
    assert.match(rules.combinedPrompt, /clean TypeScript/);

    const expanded = expandAtFileReferences(ws, 'Review @src/mod.ts please');
    assert.deepEqual(expanded.expandedFiles, ['src/mod.ts']);
    assert.match(expanded.prompt, /<attached_file path="src\/mod\.ts">/);

    const skills = discoverMultiPathSkills(ws, installDir);
    assert.ok(skills.some((s) => s.name === 'Demo Skill'));

    const scan = scanRepositoryMap(ws);
    assert.ok(fs.existsSync(scan.outputPath));
    const mapJson = JSON.parse(fs.readFileSync(scan.outputPath, 'utf8')) as { files: Array<{ path: string; exports: string[] }> };
    const modEntry = mapJson.files.find((f) => f.path === 'src/mod.ts');
    assert.ok(modEntry?.exports.includes('ping'));

    saveCliSession(ws, {
      id: 'cli_test_1',
      title: 'CLI Session',
      source: 'cli',
      updatedAt: '2026-01-01T00:00:00.000Z',
      messages: [{ role: 'user', content: 'hi' }],
      totalInputTokens: 10,
      totalOutputTokens: 5,
      totalCostUsd: 0,
    });
    fs.mkdirSync(path.join(installDir, 'data', 'chats'), { recursive: true });
    fs.writeFileSync(
      path.join(installDir, 'data', 'chats', 'web_1.json'),
      JSON.stringify({
        id: 'web_1',
        title: 'Web Chat',
        updatedAt: '2026-01-02T00:00:00.000Z',
        messages: [{ role: 'user', content: 'from web' }],
      })
    );

    const sessions = listAllResumableSessions(ws, installDir);
    assert.ok(sessions.some((s) => s.id === 'cli_test_1' && s.source === 'cli'));
    assert.ok(sessions.some((s) => s.id === 'web_1' && s.source === 'webapp-chats'));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(installDir, { recursive: true, force: true });
  }
});

test('CLI MCP merges connectors.json + mcp.json, encrypts auth tokens, and activates WP skill', () => {
  const prevHome = process.env.INTENSOR_HOME;
  const tmpHome = makeTempDir('intensor-cli-mcp-home-');
  const installDir = makeTempDir('intensor-cli-mcp-inst-');
  process.env.INTENSOR_HOME = tmpHome;

  try {
    fs.mkdirSync(path.join(installDir, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(installDir, 'data', 'connectors.json'),
      JSON.stringify({
        mcpServers: {
          wpbakery: {
            transport: 'http',
            url: 'https://mcp.wpbakery.com',
            enabled: true,
          },
        },
      })
    );

    assert.throws(() =>
      upsertCliMcpServer({ name: 'bad', transport: 'stdio', command: 'bash', args: ['-c', 'echo hi'] })
    );

    upsertCliMcpServer({
      name: 'elementor',
      transport: 'http',
      url: 'https://example.org/mcp',
      authType: 'bearer',
      authToken: 'secret-token-xyz',
    });

    const merged = loadMergedCliMcpConfigs(installDir);
    assert.ok(merged.some((m) => m.name === 'wpbakery' && m.source === 'connectors'));
    const elem = merged.find((m) => m.name === 'elementor');
    assert.ok(elem?.authTokenEnc);
    const headers = buildMcpAuthHeaders(elem!);
    assert.equal(headers.Authorization, 'Bearer secret-token-xyz');

    const enc = encryptMcpAuthToken('abc');
    assert.equal(enc.alg, 'aes-256-gcm');

    assert.equal(isWordPressToolName('wp_save_elementor_layout'), true);
    assert.equal(isWordPressToolName('list_files'), false);

    const skillWithPw = getWordPressDesignSkillPrompt(true);
    assert.match(skillWithPw, /wp_detect_builders/);
    assert.match(skillWithPw, /wp_backup_page_revision/);
    assert.match(skillWithPw, /Playwright MCP/i);
  } finally {
    if (prevHome === undefined) delete process.env.INTENSOR_HOME;
    else process.env.INTENSOR_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(installDir, { recursive: true, force: true });
  }
});

test('runCliChatStream promotes reasoning_content when content is empty (z-ai/glm-5.3-flash parity)', async () => {
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith('/chat/completions')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'Final reasoned answer.' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  try {
    const ctrl = new AbortController();
    const result = await runCliChatStream({
      provider: 'custom',
      model: 'z-ai/glm-5.3-flash',
      systemPrompt: 'Be helpful.',
      messages: [{ role: 'user', content: 'Say hi' }],
      creds: {
        nvidiaKeys: [],
        customLlmUrl: `http://127.0.0.1:${port}`,
        customLlmAllowLocal: true,
      },
      signal: ctrl.signal,
    });
    assert.equal(result.promotedReasoning, true);
    assert.equal(result.content, 'Final reasoned answer.');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('CLI global session mirror enables /resume across workspaces and syncs skill toggles with Web App', () => {
  const prevHome = process.env.INTENSOR_HOME;
  const tmpHome = makeTempDir('intensor-global-home-');
  const wsA = makeTempDir('intensor-ws-a-');
  const wsB = makeTempDir('intensor-ws-b-');
  const installDir = makeTempDir('intensor-install-');
  process.env.INTENSOR_HOME = tmpHome;

  try {
    saveCliSession(wsA, {
      id: 'cli_cross_ws_1',
      title: 'Cross Workspace Session',
      provider: 'nvidia',
      model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      source: 'cli',
      updatedAt: new Date().toISOString(),
      messages: [{ role: 'user', content: 'hello' }],
      totalInputTokens: 10,
      totalOutputTokens: 20,
      totalCostUsd: 0,
    });

    // Listing sessions from a completely different folder wsB must still find cli_cross_ws_1
    const resumedFromB = listAllResumableSessions(wsB, installDir);
    assert.ok(resumedFromB.some((s) => s.id === 'cli_cross_ws_1'));

    // Verify CLI skill toggle stays isolated from Web App data/agents-store.json
    fs.mkdirSync(path.join(installDir, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(installDir, 'data', 'agents-store.json'),
      JSON.stringify({
        version: 1,
        agents: [],
        skills: [{ id: 'sk_1', name: 'Web Only Skill', description: 'test', content: 'body', active: true }],
        prompts: [],
        updatedAt: new Date().toISOString(),
      })
    );

    const afterDisable = toggleCliSkillEnabled('Web Only Skill', installDir);
    assert.equal(afterDisable, false);
    const storeAfterDisable = JSON.parse(fs.readFileSync(path.join(installDir, 'data', 'agents-store.json'), 'utf8'));
    assert.equal(storeAfterDisable.skills[0].active, true);

    const afterEnable = toggleCliSkillEnabled('Web Only Skill', installDir);
    assert.equal(afterEnable, true);
  } finally {
    if (prevHome === undefined) delete process.env.INTENSOR_HOME;
    else process.env.INTENSOR_HOME = prevHome;
  }
});
