import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkTurn, requestedLibraries } from '../cli/requirements.ts';
import { findRequestedSkills } from './llmHarness.ts';

const skills = ['impeccable', 'design-taste-frontend', 'gsap', 'test', 'landing-page'].map((name) => ({ name }));
const found = (q: string) => findRequestedSkills(skills, q).found.map((s) => s.name).sort();

test('plain skill names load only when clearly named', () => {
  assert.deepEqual(found('use impeccable, gsap or framer motion to add animations'), ['gsap', 'impeccable']);
  assert.deepEqual(found('apply design-taste-frontend here'), ['design-taste-frontend']);
  assert.deepEqual(found('with the impeccable skill'), ['impeccable']);
  assert.deepEqual(found('build a landing page and test it'), []);
  assert.deepEqual(found('use a test button'), []);
  assert.deepEqual(found("don't use impeccable"), []);
});

test('requested libraries, ignoring refused ones', () => {
  assert.deepEqual(requestedLibraries('add GSAP and framer motion'), ['GSAP', 'Framer Motion']);
  assert.deepEqual(requestedLibraries('animate it without gsap'), []);
});

test('turn check finds a missing import and an unlinked stylesheet', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-'));
  fs.mkdirSync(path.join(root, 'app'));
  const write = (f: string, t: string) => fs.writeFileSync(path.join(root, f), t);
  write('app/globals.css', 'body{}');
  write('app/layout.tsx', 'export default function L() {}');
  const before = checkTurn(root, 'use gsap', ['app/layout.tsx']).join('\n');
  assert.match(before, /asked for GSAP/);
  assert.match(before, /app[/\\]globals\.css does not appear/);
  assert.match(before, /Not verified/);
  write('app/layout.tsx', "import './globals.css';\nimport gsap from 'gsap';");
  const after = checkTurn(root, 'use gsap', ['app/layout.tsx']);
  assert.equal(after.length, 1);
  assert.match(after[0], /Not verified/);
  assert.deepEqual(checkTurn(root, 'use gsap', []), []);
  fs.rmSync(root, { recursive: true, force: true });
});
