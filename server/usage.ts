import crypto from 'node:crypto';
import { DATA_DIR, readJsonFile, resolveInside, writeJsonAtomic } from './paths.ts';
import type { ChatProviderId } from './modelCatalog.ts';

export interface ModelRate {
  inputPer1M: number;
  outputPer1M: number;
}

export interface UsageEntry {
  id: string;
  userId: string;
  threadId: string;
  provider: ChatProviderId;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  timestamp: string;
}

export interface BudgetSettings {
  dailyUsdLimit: number;
  monthlyUsdLimit: number;
}

export interface UsageStoreData {
  version: 1;
  rates: Record<string, ModelRate>; // keyed by provider or provider:model
  budget: BudgetSettings;
  entries: UsageEntry[];
  updatedAt: string;
}

const USAGE_FILE = resolveInside(DATA_DIR, 'usage.json');

export const DEFAULT_RATES: Record<string, ModelRate> = {
  nvidia: { inputPer1M: 0.0, outputPer1M: 0.0 },
  huggingface: { inputPer1M: 0.0, outputPer1M: 0.0 },
  gemini: { inputPer1M: 0.35, outputPer1M: 1.05 },
  openai: { inputPer1M: 2.5, outputPer1M: 10.0 },
  anthropic: { inputPer1M: 3.0, outputPer1M: 15.0 },
  custom: { inputPer1M: 0.0, outputPer1M: 0.0 },
};

export function resolveRate(
  rates: Record<string, ModelRate>,
  provider: ChatProviderId,
  model: string
): ModelRate {
  const exactKey = `${provider}:${model}`;
  if (rates[exactKey]) return rates[exactKey];
  if (rates[provider]) return rates[provider];
  return DEFAULT_RATES[provider] ?? { inputPer1M: 0, outputPer1M: 0 };
}

export function calculateCostUsd(
  rates: Record<string, ModelRate>,
  provider: ChatProviderId,
  model: string,
  inputTokens: number,
  outputTokens: number
): number {
  const r = resolveRate(rates, provider, model);
  const cost = (Math.max(0, inputTokens) / 1_000_000) * r.inputPer1M + (Math.max(0, outputTokens) / 1_000_000) * r.outputPer1M;
  return Number(cost.toFixed(6));
}

export function loadUsageStore(): UsageStoreData {
  const existing = readJsonFile<Partial<UsageStoreData>>(USAGE_FILE);
  if (!existing) {
    return {
      version: 1,
      rates: { ...DEFAULT_RATES },
      budget: { dailyUsdLimit: 5.0, monthlyUsdLimit: 50.0 },
      entries: [],
      updatedAt: new Date().toISOString(),
    };
  }
  return {
    version: 1,
    rates: { ...DEFAULT_RATES, ...(existing.rates ?? {}) },
    budget: existing.budget ?? { dailyUsdLimit: 5.0, monthlyUsdLimit: 50.0 },
    entries: Array.isArray(existing.entries) ? existing.entries : [],
    updatedAt: existing.updatedAt ?? new Date().toISOString(),
  };
}

export function saveUsageStore(data: UsageStoreData): void {
  data.updatedAt = new Date().toISOString();
  writeJsonAtomic(USAGE_FILE, data);
}

export function recordUsageEvent(input: {
  userId: string;
  threadId: string;
  provider: ChatProviderId;
  model: string;
  inputTokens: number;
  outputTokens: number;
}): { entry: UsageEntry; summary: ReturnType<typeof getUsageSummary> } {
  const store = loadUsageStore();
  const costUsd = calculateCostUsd(store.rates, input.provider, input.model, input.inputTokens, input.outputTokens);
  const entry: UsageEntry = {
    id: `usg_${crypto.randomBytes(4).toString('hex')}`,
    userId: input.userId,
    threadId: input.threadId,
    provider: input.provider,
    model: input.model,
    inputTokens: Math.max(0, Math.round(input.inputTokens)),
    outputTokens: Math.max(0, Math.round(input.outputTokens)),
    costUsd,
    timestamp: new Date().toISOString(),
  };
  store.entries.unshift(entry);
  if (store.entries.length > 5000) store.entries = store.entries.slice(0, 5000);
  saveUsageStore(store);
  return { entry, summary: getUsageSummary(input.userId, store) };
}

export function getUsageSummary(userId: string, existingStore?: UsageStoreData) {
  const store = existingStore ?? loadUsageStore();
  const userEntries = store.entries.filter((e) => e.userId === userId);
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

  let dailyUsd = 0;
  let monthlyUsd = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  const byProvider: Record<string, { inputTokens: number; outputTokens: number; costUsd: number; calls: number }> = {};
  const byModel: Record<string, { provider: string; model: string; inputTokens: number; outputTokens: number; costUsd: number; calls: number }> = {};
  const byThread: Record<string, number> = {};

  for (const e of userEntries) {
    const ts = new Date(e.timestamp).getTime();
    if (ts >= dayStart) dailyUsd += e.costUsd;
    if (ts >= monthStart) monthlyUsd += e.costUsd;
    totalInputTokens += e.inputTokens;
    totalOutputTokens += e.outputTokens;

    if (!byProvider[e.provider]) byProvider[e.provider] = { inputTokens: 0, outputTokens: 0, costUsd: 0, calls: 0 };
    byProvider[e.provider].inputTokens += e.inputTokens;
    byProvider[e.provider].outputTokens += e.outputTokens;
    byProvider[e.provider].costUsd = Number((byProvider[e.provider].costUsd + e.costUsd).toFixed(6));
    byProvider[e.provider].calls += 1;

    const mKey = `${e.provider}:${e.model}`;
    if (!byModel[mKey]) byModel[mKey] = { provider: e.provider, model: e.model, inputTokens: 0, outputTokens: 0, costUsd: 0, calls: 0 };
    byModel[mKey].inputTokens += e.inputTokens;
    byModel[mKey].outputTokens += e.outputTokens;
    byModel[mKey].costUsd = Number((byModel[mKey].costUsd + e.costUsd).toFixed(6));
    byModel[mKey].calls += 1;

    byThread[e.threadId] = Number(((byThread[e.threadId] ?? 0) + e.costUsd).toFixed(6));
  }

  dailyUsd = Number(dailyUsd.toFixed(6));
  monthlyUsd = Number(monthlyUsd.toFixed(6));

  return {
    rates: store.rates,
    budget: store.budget,
    dailyUsd,
    monthlyUsd,
    dailyExceeded: store.budget.dailyUsdLimit > 0 && dailyUsd >= store.budget.dailyUsdLimit,
    monthlyExceeded: store.budget.monthlyUsdLimit > 0 && monthlyUsd >= store.budget.monthlyUsdLimit,
    totalInputTokens,
    totalOutputTokens,
    totalCalls: userEntries.length,
    byProvider,
    byModel: Object.values(byModel).sort((a, b) => b.costUsd - a.costUsd || b.outputTokens - a.outputTokens),
    byThread,
  };
}
