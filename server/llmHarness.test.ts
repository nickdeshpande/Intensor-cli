import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findRequestedSkills, guardIdle, mergeToolDelta, sanitizeTools, selectRelevantSkills, type ToolCallAcc } from './llmHarness.ts';

test('parallel tool calls without index stay separate and keep signatures', () => {
  const map = new Map<number, ToolCallAcc>();
  mergeToolDelta(map, { id: 'a', extra_content: { sig: 1 }, function: { name: 'read', arguments: '{}' } });
  mergeToolDelta(map, { id: 'b', function: { name: 'list', arguments: '{}' } });
  assert.deepEqual([...map.values()].map((c) => c.name), ['read', 'list']);
  assert.deepEqual(map.get(0)?.extra_content, { sig: 1 });
});

test('gemini schemas drop unsupported keys but keep property names', () => {
  const [t] = sanitizeTools('gemini', [{ function: { parameters: { $schema: 'x', type: 'object', additionalProperties: false, properties: { format: { type: ['string', 'null'] } } } } }])!;
  assert.deepEqual(t.function.parameters, { type: 'object', properties: { format: { type: 'string', nullable: true } } });
});

test('unrelated skills are not injected', () => {
  assert.equal(selectRelevantSkills([{ name: 'kubernetes', description: 'cluster ops' }], 'Reply with OK only.').length, 0);
});

test('idle guard errors a silent stream', async () => {
  const silent = new Response(new ReadableStream({ start() {} }));
  await assert.rejects(guardIdle(silent, 50).text(), /stalled/);
});

test('+name loads installed skills and reports unknown ones', () => {
  const skills = [{ name: 'design-taste-frontend' }, { name: 'gsap' }, { name: 'gsap-scrolltrigger' }];
  const r = findRequestedSkills(skills, 'build hero +taste +gsap +nope, C++ and 2+2');
  assert.deepEqual(r.found.map((s) => s.name), ['design-taste-frontend', 'gsap']);
  assert.deepEqual(r.missing, ['nope']);
});
