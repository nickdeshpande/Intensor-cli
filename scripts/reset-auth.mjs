#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const dataDir = path.resolve('./data');
const authFile = path.resolve('./data/auth.json');
const logFile = path.resolve('./data/security.log');

function main() {
  if (!fs.existsSync(authFile)) {
    console.log('No auth.json found at ./data/auth.json. First-run setup is already available.');
    process.exit(0);
  }

  const stat = fs.lstatSync(authFile);
  if (stat.isSymbolicLink()) {
    console.error('Refusing to modify symlinked auth.json.');
    process.exit(1);
  }

  const backupName = `auth.reset-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  const backupPath = path.join(dataDir, backupName);
  fs.renameSync(authFile, backupPath);

  const event = {
    timestamp: new Date().toISOString(),
    level: 'warn',
    event: 'auth.cli_reset',
    actorId: 'cli',
    details: { backupFile: backupName },
  };
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(logFile, JSON.stringify(event) + '\n', { encoding: 'utf8', mode: 0o600 });

  console.log(`Authentication reset complete. Previous file archived to ./data/${backupName}`);
  console.log('Restart Intensor to complete fresh first-run setup.');
}

main();
