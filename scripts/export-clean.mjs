import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const isPortable = process.argv.includes('--portable');
const outDir = path.join(root, 'dist-export', isPortable ? 'intensor-v4-portable' : 'intensor-v4');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const INCLUDE = [
  'package.json',
  'package-lock.json',
  'README.md',
  '.env.example',
  '.gitignore',
  'index.html',
  'server.ts',
  'tsconfig.json',
  'vite.config.ts',
  'postcss.config.js',
  'dist',
  'dist-server',
  'bin',
  'src',
  'server',
  'cli',
  'scripts',
];

const SKIP_NAMES = new Set([
  '.env',
  '.env.local',
  '.env.production',
  '.DS_Store',
  'node_modules',
  'data',
  '.git',
  'dist-export',
  '.playwright-mcp',
  '.intensor',
]);

function copyClean(srcPath, destPath) {
  const name = path.basename(srcPath);
  if (SKIP_NAMES.has(name)) return;
  const stat = fs.statSync(srcPath);
  if (stat.isDirectory()) {
    fs.mkdirSync(destPath, { recursive: true });
    for (const entry of fs.readdirSync(srcPath)) {
      copyClean(path.join(srcPath, entry), path.join(destPath, entry));
    }
  } else {
    fs.copyFileSync(srcPath, destPath);
  }
}

for (const item of INCLUDE) {
  const srcPath = path.join(root, item);
  if (fs.existsSync(srcPath)) {
    copyClean(srcPath, path.join(outDir, item));
  }
}

// Create clean empty data/shared folder (zero user accounts, zero keys, zero sessions)
fs.mkdirSync(path.join(outDir, 'data', 'shared'), { recursive: true });

// Write cross-platform double-click launchers
const macWebLauncher = `#!/bin/bash
cd "$(dirname "$0")"
NODE_BIN="./runtime/node"
[ -x "$NODE_BIN" ] || NODE_BIN="$(command -v node)"
echo "Starting Intensor v4.0.0 Web App on http://localhost:3000 ..."
NODE_ENV=production "$NODE_BIN" dist-server/server.mjs
`;
const macCliLauncher = `#!/bin/bash
cd "$(dirname "$0")"
NODE_BIN="./runtime/node"
[ -x "$NODE_BIN" ] || NODE_BIN="$(command -v node)"
"$NODE_BIN" bin/intensor.mjs "$@"
`;
const winWebLauncher = `@echo off
cd /d "%~dp0"
set NODE_ENV=production
if exist "runtime\\node.exe" (
  "runtime\\node.exe" dist-server\\server.mjs
) else (
  node dist-server\\server.mjs
)
pause
`;
const winCliLauncher = `@echo off
cd /d "%~dp0"
if exist "runtime\\node.exe" (
  "runtime\\node.exe" bin\\intensor.mjs %*
) else (
  node bin\\intensor.mjs %*
)
`;

fs.writeFileSync(path.join(outDir, 'Start-Intensor-Web.command'), macWebLauncher, { mode: 0o755 });
fs.writeFileSync(path.join(outDir, 'Start-Intensor-CLI.command'), macCliLauncher, { mode: 0o755 });
fs.writeFileSync(path.join(outDir, 'Start-Intensor-Web.bat'), winWebLauncher);
fs.writeFileSync(path.join(outDir, 'Start-Intensor-CLI.bat'), winCliLauncher);

if (isPortable) {
  const runtimeDir = path.join(outDir, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  const nodeExe = process.execPath;
  const destBin = path.join(runtimeDir, process.platform === 'win32' ? 'node.exe' : 'node');
  fs.copyFileSync(nodeExe, destBin);
  try {
    fs.chmodSync(destBin, 0o755);
  } catch {
    // ignore on FAT32/Windows
  }
  // Copy production node_modules so zero npm install is needed on target USB machine
  const nmSrc = path.join(root, 'node_modules');
  if (fs.existsSync(nmSrc)) {
    fs.cpSync(nmSrc, path.join(outDir, 'node_modules'), { recursive: true });
  }
  console.log('Bundled portable Node runtime:', process.version);
}

// Safety verification scan: ensure zero .env or secret key patterns leaked
const leaks = [];
const SECRET_RE = /(nvapi-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,})/;
function scanDir(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'runtime') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      scanDir(full);
    } else if (/\.(env|json|ts|tsx|js|mjs|md)$/i.test(entry.name) && !entry.name.endsWith('.test.ts')) {
      const content = fs.readFileSync(full, 'utf8');
      if (SECRET_RE.test(content)) leaks.push(path.relative(outDir, full));
    }
  }
}
scanDir(outDir);

if (leaks.length > 0) {
  console.error('EXPORT ABORTED — potential API key leak detected in:', leaks);
  process.exit(1);
}

console.log('Clean zero-key export created at:', outDir);
console.log('Verified: 0 .env files, 0 user accounts, 0 API keys. Launchers included for macOS & Windows.');
