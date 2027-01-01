import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkHtmlEdit } from '../cli/htmlCheck.ts';
import { pageText } from '../cli/workspace.ts';
import { capToolResult } from './llmHarness.ts';

test('large files can be read completely in chunks', () => {
  const text = `${'a'.repeat(30_000)}END`;
  let offset = 0;
  let seen = '';
  for (;;) {
    const page = pageText(text, offset);
    assert.equal(capToolResult('read_file', page), page);
    const next = /offset=(\d+)/.exec(page);
    seen += page.split('\n... [')[0];
    if (!next) break;
    offset = Number(next[1]);
  }
  assert.equal(seen, text);
  assert.equal(pageText('short'), 'short');
});

test('reports only newly added HTML problems', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'html-'));
  try {
    fs.writeFileSync(path.join(root, 'ok.png'), '');
    const head = '<script src="https://cdn.tailwindcss.com"></script>';
    const before = `${head}<img src="old-missing.png">`;
    const after = `${before}<img src="ok.png"><img src="https://x.test/a.png"><img src="no.png"><p class="hover:bg-brown-600 text-gray-900">`;
    assert.deepEqual(checkHtmlEdit(root, 'index.html', before, after), ['Missing image file: no.png', 'Undefined Tailwind colour: brown-*']);
    const defined = `${head}<script>tailwind.config={theme:{extend:{colors:{brown:{600:'#000'}}}}}</script><p class="bg-brown-600">`;
    assert.deepEqual(checkHtmlEdit(root, 'index.html', '', defined), []);
    assert.deepEqual(checkHtmlEdit(root, 'app.tsx', '', after), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
