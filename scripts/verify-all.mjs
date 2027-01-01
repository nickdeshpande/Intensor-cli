import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const steps = [
  { name: '1. TypeScript typecheck (tsc --noEmit)', cmd: 'npx', args: ['tsc', '--noEmit'] },
  {
    name: '2. Web App & Server production build',
    cmd: 'npm',
    args: ['run', 'build'],
    env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=1536' },
  },
  { name: '3. Intensor CLI production build', cmd: 'npm', args: ['run', 'build:cli'] },
  { name: '4. Full unit test suite', cmd: 'npm', args: ['test'] },
  { name: '5. CLI smoke check (--version)', cmd: 'node', args: ['bin/intensor.mjs', '--version'] },
  { name: '6. CLI smoke check (--status)', cmd: 'node', args: ['bin/intensor.mjs', '--status'] },
  { name: '7. CLI smoke check (--help)', cmd: 'node', args: ['bin/intensor.mjs', '--help'] },
  { name: '8. Zero-key clean export & secret scan', cmd: 'npm', args: ['run', 'export:clean'] },
];

const results = [];
let failed = 0;

for (const step of steps) {
  console.log(`\n=== ${step.name} ===`);
  const t0 = Date.now();
  const res = spawnSync(step.cmd, step.args, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: step.env ?? process.env,
  });
  const ok = res.status === 0;
  if (!ok) failed++;
  results.push({ name: step.name, ok, ms: Date.now() - t0 });
  if (step.cmd === 'npm' && step.args[1] === 'build:cli' && ok) {
    try {
      fs.chmodSync(path.resolve('bin/intensor.mjs'), 0o755);
    } catch {
      // ignore chmod on Windows/FAT32
    }
  }
}

// Step 9: Live Production Server Boot & HTTP Integration Verification on temp port 3999
async function runLiveServerProbe() {
  const t0 = Date.now();
  const port = 3999;
  console.log(`\n=== 9. Live Production Server HTTP E2E Check (port ${port}) ===`);
  const child = spawn(process.execPath, ['dist-server/server.mjs'], {
    env: { ...process.env, NODE_ENV: 'production', INTENSOR_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let serverLogs = '';
  child.stdout?.on('data', (d) => { serverLogs += d.toString(); });
  child.stderr?.on('data', (d) => { serverLogs += d.toString(); });

  try {
    let healthy = false;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (r.ok) {
          const j = await r.json();
          if (j.ok && j.version === '4.0.0') {
            healthy = true;
            break;
          }
        }
      } catch {
        // waiting for listen
      }
    }
    if (!healthy) throw new Error(`Server did not pass /api/health within timeout. Logs:\n${serverLogs}`);

    const authRes = await fetch(`http://127.0.0.1:${port}/api/auth/status`);
    if (!authRes.ok) throw new Error(`/api/auth/status returned HTTP ${authRes.status}`);
    const authJson = await authRes.json();
    if (typeof authJson.claimed !== 'boolean') throw new Error('/api/auth/status missing claimed boolean');

    // Verify protected endpoints enforce 401 when unauthenticated
    const transpileRes = await fetch(`http://127.0.0.1:${port}/api/sandbox/transpile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'export default () => <div/>', language: 'tsx' }),
    });
    if (transpileRes.status !== 401) throw new Error(`/api/sandbox/transpile expected 401 unauthenticated, got ${transpileRes.status}`);

    // Verify SPA index.html is served
    const spaRes = await fetch(`http://127.0.0.1:${port}/`);
    const spaHtml = await spaRes.text();
    if (!spaRes.ok || !spaHtml.includes('<div id="root"')) {
      throw new Error('Production SPA index.html did not render root container');
    }

    console.log('[ok]   /api/health -> 200 OK (v4.0.0)');
    console.log('[ok]   /api/auth/status -> 200 OK');
    console.log('[ok]   /api/sandbox/transpile -> 401 auth guard verified');
    console.log('[ok]   GET / -> production SPA HTML verified');
    results.push({ name: '9. Live Production Server HTTP E2E Check', ok: true, ms: Date.now() - t0 });
  } catch (err) {
    console.error('[FAIL]', err instanceof Error ? err.message : err);
    failed++;
    results.push({ name: '9. Live Production Server HTTP E2E Check', ok: false, ms: Date.now() - t0 });
  } finally {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}

await runLiveServerProbe();

console.log('\n================ VERIFY-ALL SUMMARY ================');
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name} (${(r.ms / 1000).toFixed(1)}s)`);
}
console.log('====================================================');

if (failed > 0) {
  console.error(`\n${failed} verification gate(s) failed.`);
  process.exit(1);
}
console.log('\nALL 9 PRODUCTION VERIFICATION GATES PASSED!');
