import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProposal, scopeBlock } from '../cli/scopeLock.ts';

test('writes are blocked until listed and approved', () => {
  const lock = parseProposal('/w', { files: [{ path: './index.html', reason: 'fix colours' }] })!.paths;
  assert.equal(scopeBlock('/w', lock, 'index.html'), null);
  assert.equal(scopeBlock('/w', lock, '/w/index.html'), null);
  assert.match(scopeBlock('/w', lock, 'style.css')!, /not in the approved list/);
  assert.match(scopeBlock('/w', lock, 'sub/../style.css')!, /not in the approved list/);
  assert.match(scopeBlock('/w', null, 'index.html')!, /propose_changes first/);
  assert.equal(parseProposal('/w', { files: [] }), null);
});
