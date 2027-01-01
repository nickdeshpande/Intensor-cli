import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateCostUsd, DEFAULT_RATES, getUsageSummary, resolveRate, type UsageStoreData } from './usage.ts';

test('DEFAULT_RATES sets NVIDIA NIM cost to $0.00', () => {
  assert.equal(DEFAULT_RATES.nvidia.inputPer1M, 0);
  assert.equal(DEFAULT_RATES.nvidia.outputPer1M, 0);
  assert.equal(calculateCostUsd(DEFAULT_RATES, 'nvidia', 'meta/llama-3.3-70b-instruct', 50000, 10000), 0);
});

test('resolveRate and calculateCostUsd honor model-specific overrides', () => {
  const rates = {
    ...DEFAULT_RATES,
    'openai:gpt-5-mini': { inputPer1M: 0.5, outputPer1M: 2.0 },
  };
  const rate = resolveRate(rates, 'openai', 'gpt-5-mini');
  assert.equal(rate.inputPer1M, 0.5);
  const cost = calculateCostUsd(rates, 'openai', 'gpt-5-mini', 1_000_000, 500_000);
  assert.equal(cost, 1.5);
});

test('getUsageSummary computes per-provider, per-model, per-thread totals and soft budget warnings', () => {
  const nowIso = new Date().toISOString();
  const mockStore: UsageStoreData = {
    version: 1,
    rates: { ...DEFAULT_RATES },
    budget: { dailyUsdLimit: 1.0, monthlyUsdLimit: 5.0 },
    entries: [
      {
        id: 'e1',
        userId: 'u1',
        threadId: 'th_1',
        provider: 'openai',
        model: 'gpt-4o',
        inputTokens: 100_000,
        outputTokens: 100_000,
        costUsd: 1.25,
        timestamp: nowIso,
      },
      {
        id: 'e2',
        userId: 'u1',
        threadId: 'th_1',
        provider: 'nvidia',
        model: 'z-ai/glm-5.3-flash',
        inputTokens: 5_000,
        outputTokens: 2_000,
        costUsd: 0,
        timestamp: nowIso,
      },
      {
        id: 'e3',
        userId: 'u2',
        threadId: 'th_other',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        inputTokens: 100_000,
        outputTokens: 100_000,
        costUsd: 9.0,
        timestamp: nowIso,
      },
    ],
    updatedAt: nowIso,
  };

  const summary = getUsageSummary('u1', mockStore);
  assert.equal(summary.totalCalls, 2);
  assert.equal(summary.dailyUsd, 1.25);
  assert.equal(summary.monthlyUsd, 1.25);
  assert.equal(summary.dailyExceeded, true);
  assert.equal(summary.monthlyExceeded, false);
  assert.equal(summary.byThread.th_1, 1.25);
  assert.equal(summary.byThread.th_other, undefined);
  assert.equal(summary.byProvider.nvidia.costUsd, 0);
});
