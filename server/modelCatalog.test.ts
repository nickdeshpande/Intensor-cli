import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MODELS,
  NvidiaKeyPool,
  TokenBucketPacer,
  isNewWithinDays,
  isNonChatModel,
  isReasoningModel,
} from './modelCatalog.ts';

test('DEFAULT_MODELS keeps strictly 3 Image Studio entries and zero chat models', () => {
  assert.equal(DEFAULT_MODELS.length, 3);
  assert.ok(DEFAULT_MODELS.every((m) => m.kind === 'image'));
});

test('isNonChatModel filters all required non-chat patterns accurately', () => {
  const blocked = [
    'nvidia/nv-embedqa-e5-v5',
    'nvidia/llama-3.2-nv-rerankqa-1b-v2',
    'nvidia/nvclip',
    'meta/llama-guard-3-8b',
    'nvidia/nemotron-content-safety',
    'nvidia/gliner-pii',
    'nvidia/riva-translate',
    'openai/whisper-large-v3',
    'elevenlabs/tts-1',
    'nvidia/canary-asr',
    'nvidia/paddleocr',
    'nvidia/nemoretriever-parse',
    'black-forest-labs/flux.1-schnell',
    'stabilityai/sdxl-turbo',
    'nvidia/cosmos-predict1',
    'nvidia/bionemo-molmim',
    'openai/dall-e-3',
    'google/imagen-3',
    'google/veo-2',
    'openai/sora',
    'openai/gpt-4o-realtime-preview',
    'google/aqa',
  ];
  for (const id of blocked) {
    assert.equal(isNonChatModel(id), true, `Expected ${id} to be excluded`);
  }

  const allowed = [
    'z-ai/glm-5.3-flash',
    'meta/llama-3.3-70b-instruct',
    'openai/gpt-4o',
    'anthropic/claude-sonnet-4-20250514',
    'gemini-2.5-flash',
  ];
  for (const id of allowed) {
    assert.equal(isNonChatModel(id), false, `Expected ${id} to be allowed`);
  }
});

test('isReasoningModel matches o1/o3/o4/gpt-5 family cleanly', () => {
  assert.equal(isReasoningModel('o1'), true);
  assert.equal(isReasoningModel('o3-mini'), true);
  assert.equal(isReasoningModel('openai/o4-mini'), true);
  assert.equal(isReasoningModel('gpt-5-preview'), true);
  assert.equal(isReasoningModel('gpt-4o-mini'), false);
  assert.equal(isReasoningModel('gemini-2.5-flash'), false);
});

test('isNewWithinDays checks 14-day TTL window', () => {
  const now = Date.parse('2026-12-24T00:00:00.000Z');
  assert.equal(isNewWithinDays('2026-12-20T00:00:00.000Z', now), true);
  assert.equal(isNewWithinDays('2026-12-01T00:00:00.000Z', now), false);
});

test('TokenBucketPacer (40 RPM) and NvidiaKeyPool round-robin rotation', () => {
  const pacer = new TokenBucketPacer(40);
  assert.equal(pacer.acquire(1000).ok, true);
  pacer.applyRetryAfter('10', 1000);
  assert.equal(pacer.canAcquire(2000), false);
  assert.equal(pacer.canAcquire(12000), true);

  const pool = new NvidiaKeyPool();
  const order1 = pool.selectOrder(['k1', 'k2', 'k3']);
  const order2 = pool.selectOrder(['k1', 'k2', 'k3']);
  assert.equal(order1[0], 'k1');
  assert.equal(order2[0], 'k2');
});
