import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOpenAiCompatParams,
  finalizeAssistantOutput,
  splitInlineThinkBlocks,
} from './chatStream.ts';

test('splitInlineThinkBlocks extracts reasoning trace cleanly', () => {
  const parsed = splitInlineThinkBlocks('<think>Step 1: analyze\nStep 2: verify</think>\nFinal concise answer.');
  assert.equal(parsed.reasoning, 'Step 1: analyze\nStep 2: verify');
  assert.equal(parsed.content, 'Final concise answer.');

  const unclosed = splitInlineThinkBlocks('Drafting... <think>still thinking');
  assert.equal(unclosed.content, 'Drafting...');
  assert.equal(unclosed.reasoning, 'still thinking');
});

test('finalizeAssistantOutput promotes reasoning text when content is empty (e.g. z-ai/glm-5.3-flash)', () => {
  const res = finalizeAssistantOutput('   ', 'Here is the complete solution derived during reasoning.');
  assert.equal(res.promotedReasoning, true);
  assert.equal(res.content, 'Here is the complete solution derived during reasoning.');
  assert.equal(res.reasoning, 'Here is the complete solution derived during reasoning.');

  const normal = finalizeAssistantOutput('Direct answer', 'Internal check');
  assert.equal(normal.promotedReasoning, false);
  assert.equal(normal.content, 'Direct answer');
  assert.equal(normal.reasoning, 'Internal check');
});

test('buildOpenAiCompatParams uses max_completion_tokens and omits temperature for o1/o3/o4/gpt-5', () => {
  const o3Params = buildOpenAiCompatParams({
    model: 'o3-mini',
    messages: [],
    stream: true,
    temperature: 0.7,
    maxTokens: 2048,
    effort: 'high',
  });
  assert.equal(o3Params.max_completion_tokens, 2048);
  assert.equal('max_tokens' in o3Params, false);
  assert.equal('temperature' in o3Params, false);
  assert.equal(o3Params.reasoning_effort, 'high');

  const gpt5Params = buildOpenAiCompatParams({
    model: 'gpt-5',
    messages: [],
    stream: true,
    temperature: 0.5,
  });
  assert.equal('temperature' in gpt5Params, false);
  assert.ok('max_completion_tokens' in gpt5Params);

  const regularParams = buildOpenAiCompatParams({
    model: 'meta/llama-3.3-70b-instruct',
    messages: [],
    stream: true,
    temperature: 0.4,
    maxTokens: 1024,
  });
  assert.equal(regularParams.max_tokens, 1024);
  assert.equal(regularParams.temperature, 0.4);
});
