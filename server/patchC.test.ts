import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkLimit, MAX_CHECKS } from '../cli/checkLimit.ts';
import { readSkillText } from '../cli/workspace.ts';

test('commands stop after the limit', () => {
  assert.equal(checkLimit(MAX_CHECKS), null);
  assert.match(checkLimit(MAX_CHECKS + 1)!, /Stop running commands/);
});

test('a skill script path points at the installed skill', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-')), 'impeccable');
  fs.mkdirSync(dir);
  const filePath = path.join(dir, 'SKILL.md');
  fs.writeFileSync(filePath, 'Run `.agents/skills/impeccable/scripts/impeccable context`.\nKeep ~/.agents/skills/impeccable/x and .agents/skills/other/y.');
  const text = readSkillText({ filePath, content: '' });
  assert.ok(text.includes(`\`${dir}/scripts/impeccable context\``));
  assert.ok(text.includes('~/.agents/skills/impeccable/x'));
  assert.ok(text.includes('.agents/skills/other/y'));
  assert.ok(text.startsWith(`This skill's folder is ${dir}.`));
});
