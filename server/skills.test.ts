import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverMultiPathSkills, readSkillText } from '../cli/workspace.ts';
import { capToolResult, findSkillByName, fitSkillText, MAX_SKILL_CHARS } from './llmHarness.ts';

test('indexes real skills and commands only, and reads skills in full', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-'));
  const put = (rel: string, text: string) => {
    const file = path.join(ws, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  try {
    put('.claude/skills/zz-real/SKILL.md', `---\nname: zz-real\ndescription: d\n---\n${'x'.repeat(9000)}END`);
    put('.claude/skills/zz-real/references/notes.md', '# zz notes heading');
    put('.claude/skills/zz-tpl/SKILL.md', '---\nname: {{TITLE}}\n---\nbody');
    put('.claude/commands/_zz-conventions.md', 'internal');
    put('.claude/skills/zz-block/SKILL.md', '---\nname: zz-block\ndescription: |\n  first line\n  second line\nmodel: x\n---\nbody');
    put('.claude/commands/zz-cmd.md', '# Some long heading\nDo it.');
    const skills = discoverMultiPathSkills(ws);
    const local = skills.filter((s) => s.source.startsWith('workspace')).map((s) => s.name).sort();
    assert.deepEqual(local, ['zz-block', 'zz-cmd', 'zz-real']);
    assert.equal(findSkillByName(skills, 'zz-block')!.description, 'first line second line');
    assert.equal(fitSkillText('short'), 'short');
    const long = fitSkillText('x'.repeat(40_000));
    assert.equal(capToolResult('use_skill', long), long);
    assert.equal(capToolResult('read_file', long).length, 12_000);
    assert.match(fitSkillText('x'.repeat(MAX_SKILL_CHARS + 1)), /Skill cut at/);
    assert.ok(readSkillText(findSkillByName(skills, 'zz-real')!).endsWith('END'));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
