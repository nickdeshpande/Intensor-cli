import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arrangeModels, checkModel, type ModelStatusMap } from '../cli/modelCheck.ts';

const reply = (message: unknown) => ({ status: 200, text: JSON.stringify({ choices: [{ message }] }) });
const toolThenText = async (body: Record<string, unknown>) =>
  (body.messages as unknown[]).length === 1 ? reply({ tool_calls: [{ id: '1' }] }) : reply({ content: 'zebra42 OK' });

test('classifies pass, no tools, 404, server error and timeout', async () => {
  assert.equal((await checkModel('m', toolThenText)).state, 'ok');
  assert.equal((await checkModel('m', async () => reply({ content: 'hi' }))).state, 'no-tools');
  assert.equal((await checkModel('m', async () => ({ status: 404, text: 'nf' }))).state, 'missing');
  assert.equal((await checkModel('m', async () => ({ status: 503, text: 'busy' }))).state, 'error');
  const hang = async () => { throw new DOMException('timeout', 'TimeoutError'); };
  assert.equal((await checkModel('m', hang)).state, 'slow');
  assert.equal((await checkModel('m', async (b) => (b.reasoning_effort ? toolThenText(b) : hang()))).state, 'low-effort');
});

test('passing models first, 404 hidden unless active', () => {
  const s = (state: 'ok' | 'slow' | 'missing') => ({ state, detail: '', checkedAt: '' });
  const status: ModelStatusMap = { a: s('slow'), b: s('missing'), d: s('ok') };
  const models = ['a', 'b', 'c', 'd'].map((id) => ({ id, provider: 'nvidia' }));
  assert.deepEqual(arrangeModels(models, status).map((m) => m.id), ['d', 'c', 'a']);
  assert.deepEqual(arrangeModels(models, status, 'b').map((m) => m.id), ['d', 'c', 'a', 'b']);
});
