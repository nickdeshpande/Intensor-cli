import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findRequestedSkills, installWarnings, isDroppedConnection, isFilePath } from './llmHarness.ts';
import { applyWriteFile, copyAttachment, listPatchRecords } from '../cli/workspace.ts';

test('patch A helpers', () => {
  const r = findRequestedSkills([{ name: 'learn-taste' }, { name: 'design-taste-frontend' }], '+taste');
  assert.equal(r.found.length, 0);
  assert.equal(r.ambiguous.length, 1);
  assert.ok(isDroppedConnection(new TypeError('terminated')));
  assert.ok(!isDroppedConnection(new Error('nvidia error (400)')));
  assert.ok(isFilePath('app/page.tsx'));
  assert.ok(!isFilePath('app/page.tsx\n"use client"'));
  assert.equal(installWarnings('npm warn deprecated next@14.2.0: security vulnerability\nfound 0 vulnerabilities').length, 1);
});

test('attachments are copied only when attached; same-millisecond patches keep order', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-'));
  try {
    const img = path.join(ws, 'src.png');
    fs.writeFileSync(img, 'x');
    assert.throws(() => copyAttachment(ws, new Set(), img, 'images/a.png'), /attached/);
    copyAttachment(ws, new Set([img]), img, 'images/a.png');
    assert.ok(fs.existsSync(path.join(ws, 'images/a.png')));
    for (let i = 0; i < 20; i++) applyWriteFile(ws, 'f.txt', String(i));
    assert.deepEqual(listPatchRecords(ws).map((p) => p.newContent), Array.from({ length: 20 }, (_, i) => String(19 - i)));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
