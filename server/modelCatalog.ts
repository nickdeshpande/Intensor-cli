import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ensureDir, readJsonFile, writeJsonAtomic } from './paths.ts';
import { safeFetch } from './ssrf.ts';
import { logSecurityEvent } from './securityLog.ts';

export type ChatProviderId = 'nvidia' | 'huggingface' | 'openai' | 'anthropic' | 'gemini' | 'custom';

export interface CatalogModel {
  id: string;
  name: string;
  provider: ChatProviderId;
  kind: 'chat' | 'image';
  contextWindow?: number;
  isNew: boolean;
  isPinned: boolean;
  isCustom: boolean;
  firstSeenAt: string;
}

export interface CatalogMetaFile {
  version: 1;
  firstSeen: Record<string, string>; // key: `${provider}:${modelId}` -> ISO
  pruned: Record<string, { reason: string; prunedAt: string }>;
  pinned: string[]; // `${provider}:${modelId}`
  custom: Array<{ id: string; name: string; provider: ChatProviderId; addedAt: string }>;
  lastSyncedAt: string | null;
}

export interface ProviderCredentials {
  nvidiaKeys: string[];
  hfApiKey?: string;
  openaiApiKey?: string;
  anthropicApiKey?: string;
  geminiApiKey?: string;
  customLlmUrl?: string;
  customLlmApiKey?: string;
  customLlmModel?: string;
  customLlmAllowLocal?: boolean;
  searxngUrl?: string;
  searxngAllowLocal?: boolean;
  googleSearchKey?: string;
  googleSearchCx?: string;
  bingApiKey?: string;
  braveApiKey?: string;
  tavilyApiKey?: string;
}

export const CATALOG_META_FILE = path.join(DATA_DIR, 'catalog-meta.json');
export const NEW_BADGE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Only 3 Image Studio entries remain hardcoded in DEFAULT_MODELS.
 * Zero hardcoded chat models exist anywhere in the catalog.
 */
export const DEFAULT_MODELS: CatalogModel[] = [
  {
    id: 'imagen-3.0-generate-002',
    name: 'Imagen 3',
    provider: 'gemini',
    kind: 'image',
    isNew: false,
    isPinned: false,
    isCustom: false,
    firstSeenAt: '2025-01-01T00:00:00.000Z',
  },
  {
    id: 'dall-e-3',
    name: 'DALL·E 3',
    provider: 'openai',
    kind: 'image',
    isNew: false,
    isPinned: false,
    isCustom: false,
    firstSeenAt: '2025-01-01T00:00:00.000Z',
  },
  {
    id: 'black-forest-labs/flux.1-schnell',
    name: 'FLUX.1 Schnell',
    provider: 'nvidia',
    kind: 'image',
    isNew: false,
    isPinned: false,
    isCustom: false,
    firstSeenAt: '2025-01-01T00:00:00.000Z',
  },
];

const NON_CHAT_PATTERNS: RegExp[] = [
  /embed/i,
  /rerank/i,
  /nvclip/i,
  /\bclip\b/i,
  /guard/i,
  /safety/i,
  /detector/i,
  /starcoder/i,
  /ising/i,
  /decider/i,
  /gliner/i,
  /[-_/]pii\b|\bpii[-_/]/i,
  /riva/i,
  /whisper/i,
  /[-_/]tts\b|\btts[-_/]|^tts$/i,
  /[-_/]asr\b|\basr[-_/]|^asr$/i,
  /ocr/i,
  /[-_/]parse\b|\bparse[-_/]|^parse$/i,
  /diffusion/i,
  /flux/i,
  /sdxl/i,
  /cosmos-predict/i,
  /bionemo/i,
  /protein/i,
  /moderation/i,
  /dall-e/i,
  /imagen/i,
  /\bveo\b/i,
  /\bsora\b/i,
  /realtime/i,
  /\baqa\b/i,
  /text-to-image/i,
  /stable-diffusion/i,
  /audio-preview/i,
  /transcribe/i,
];

export function isNonChatModel(modelId: string): boolean {
  const normalized = (modelId || '').toLowerCase();
  if (!normalized) return true;
  return NON_CHAT_PATTERNS.some((re) => re.test(normalized));
}

export function isReasoningModel(modelId: string): boolean {
  return /(^|\/)(o1|o3|o4|gpt-5)([-.]|$)/i.test(modelId || '');
}

export function isNewWithinDays(firstSeenIso: string, nowMs = Date.now(), ttlMs = NEW_BADGE_TTL_MS): boolean {
  const ts = Date.parse(firstSeenIso);
  if (!Number.isFinite(ts)) return false;
  return nowMs - ts >= 0 && nowMs - ts <= ttlMs;
}

export function modelKey(provider: ChatProviderId, id: string): string {
  return `${provider}:${id}`;
}

export function loadCatalogMeta(): CatalogMetaFile {
  const existing = readJsonFile<CatalogMetaFile>(CATALOG_META_FILE);
  if (existing && typeof existing === 'object' && existing.firstSeen) {
    return {
      version: 1,
      firstSeen: existing.firstSeen ?? {},
      pruned: existing.pruned ?? {},
      pinned: Array.isArray(existing.pinned) ? existing.pinned : [],
      custom: Array.isArray(existing.custom) ? existing.custom : [],
      lastSyncedAt: existing.lastSyncedAt ?? null,
    };
  }
  return {
    version: 1,
    firstSeen: {},
    pruned: {},
    pinned: [],
    custom: [],
    lastSyncedAt: null,
  };
}

export function saveCatalogMeta(meta: CatalogMetaFile): void {
  ensureDir(DATA_DIR);
  writeJsonAtomic(CATALOG_META_FILE, meta);
}

// --- NVIDIA NIM 40 RPM Token-Bucket Pacer & Multi-Key Round-Robin Pool ---

export class TokenBucketPacer {
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private tokens: number;
  private lastRefillMs: number;
  private cooldownUntilMs = 0;

  constructor(rpm = 40) {
    this.capacity = rpm;
    this.refillPerMs = rpm / 60000;
    this.tokens = rpm;
    this.lastRefillMs = Date.now();
  }

  private refill(nowMs: number): void {
    const elapsed = Math.max(0, nowMs - this.lastRefillMs);
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerMs);
    this.lastRefillMs = nowMs;
  }

  canAcquire(nowMs = Date.now()): boolean {
    if (nowMs < this.cooldownUntilMs) return false;
    this.refill(nowMs);
    return this.tokens >= 1;
  }

  acquire(nowMs = Date.now()): { ok: boolean; waitMs: number } {
    if (nowMs < this.cooldownUntilMs) {
      return { ok: false, waitMs: this.cooldownUntilMs - nowMs };
    }
    this.refill(nowMs);
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return { ok: true, waitMs: 0 };
    }
    const waitMs = Math.ceil((1 - this.tokens) / this.refillPerMs);
    return { ok: false, waitMs };
  }

  applyRetryAfter(retryAfterHeader: string | null | undefined, nowMs = Date.now()): void {
    if (!retryAfterHeader) {
      this.cooldownUntilMs = Math.max(this.cooldownUntilMs, nowMs + 2000);
      return;
    }
    const seconds = Number(retryAfterHeader.trim());
    if (Number.isFinite(seconds) && seconds > 0) {
      this.cooldownUntilMs = Math.max(this.cooldownUntilMs, nowMs + Math.min(seconds * 1000, 60000));
      return;
    }
    const parsedDate = Date.parse(retryAfterHeader);
    if (Number.isFinite(parsedDate) && parsedDate > nowMs) {
      this.cooldownUntilMs = Math.max(this.cooldownUntilMs, Math.min(parsedDate, nowMs + 60000));
    }
  }
}

export class NvidiaKeyPool {
  private cursor = 0;
  private readonly pacers = new Map<string, TokenBucketPacer>();

  private getPacer(key: string): TokenBucketPacer {
    let pacer = this.pacers.get(key);
    if (!pacer) {
      pacer = new TokenBucketPacer(40); // 40 RPM per NVIDIA key
      this.pacers.set(key, pacer);
    }
    return pacer;
  }

  selectOrder(keys: string[]): string[] {
    const clean = keys.map((k) => k.trim()).filter(Boolean);
    if (clean.length === 0) return [];
    const start = this.cursor % clean.length;
    this.cursor = (this.cursor + 1) % clean.length;
    const rotated = [...clean.slice(start), ...clean.slice(0, start)];
    // Prioritize keys that currently have tokens available
    const ready = rotated.filter((k) => this.getPacer(k).canAcquire());
    const waiting = rotated.filter((k) => !this.getPacer(k).canAcquire());
    return [...ready, ...waiting];
  }

  async waitForSlot(key: string, signal?: AbortSignal): Promise<void> {
    const pacer = this.getPacer(key);
    const attempt = pacer.acquire();
    if (attempt.ok) return;
    const wait = Math.min(attempt.waitMs, 5000);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, wait);
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          return reject(signal.reason ?? new Error('Aborted'));
        }
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(signal.reason ?? new Error('Aborted'));
          },
          { once: true }
        );
      }
    });
    // Best effort acquire after waiting
    pacer.acquire();
  }

  markRetryAfter(key: string, retryAfterHeader: string | null | undefined): void {
    this.getPacer(key).applyRetryAfter(retryAfterHeader);
  }
}

export const nvidiaPool = new NvidiaKeyPool();

// --- Live Model Cache (per user scope or 'global') ---

const liveModelCache = new Map<string, { models: CatalogModel[]; syncedAt: string }>();

function getModelPriorityRank(id: string): number {
  const low = (id || '').toLowerCase();
  const preferred = [
    'nvidia/nemotron-3.5-super-vl-120b-a12b',
    'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
    'poolside/laguna-xs-2.1',
    'nvidia/nemotron-3.5-lightning-30b-a3b',
    'qwen/qwen4-35b-a3b',
    'thinkingmachines/inkling-2-small',
  ];
  const idx = preferred.indexOf(low);
  if (idx >= 0) return idx;
  if (/(gemma-3-|cosmos-reason|nemotron-3-ultra)/.test(low)) return 90;
  return 20;
}

function prettifyModelName(id: string): string {
  const leaf = id.includes('/') ? id.split('/').slice(-1)[0] : id;
  return leaf
    .replace(/[-_]/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

export function getConfiguredProviders(creds: ProviderCredentials): ChatProviderId[] {
  const list: ChatProviderId[] = [];
  if (creds.nvidiaKeys.length > 0) list.push('nvidia');
  if (creds.hfApiKey) list.push('huggingface');
  if (creds.openaiApiKey) list.push('openai');
  if (creds.anthropicApiKey) list.push('anthropic');
  if (creds.geminiApiKey) list.push('gemini');
  if (creds.customLlmUrl) list.push('custom');
  return list;
}

export function pruneRetiredModel(provider: ChatProviderId, modelId: string, status: number): void {
  if (status !== 404 && status !== 410) return;
  // Keep NVIDIA free endpoints on transient 404 function-entitlement outages; only permanently prune 410 Gone
  if (provider === 'nvidia' && status === 404) return;
  const meta = loadCatalogMeta();
  const key = modelKey(provider, modelId);
  meta.pruned[key] = { reason: `HTTP ${status}`, prunedAt: new Date().toISOString() };
  meta.custom = meta.custom.filter((c) => !(c.provider === provider && c.id === modelId));
  saveCatalogMeta(meta);
  for (const [scope, entry] of liveModelCache.entries()) {
    liveModelCache.set(scope, {
      ...entry,
      models: entry.models.filter((m) => !(m.provider === provider && m.id === modelId)),
    });
  }
  logSecurityEvent('catalog.model_pruned', 'info', {
    details: { provider, modelId, status },
  });
}

export function addCustomCatalogModel(provider: ChatProviderId, id: string, name?: string): CatalogMetaFile {
  const meta = loadCatalogMeta();
  const cleanId = id.trim();
  const cleanName = name?.trim() || prettifyModelName(cleanId);
  const key = modelKey(provider, cleanId);
  delete meta.pruned[key];
  if (!meta.firstSeen[key]) {
    meta.firstSeen[key] = new Date().toISOString();
  }
  const existingIdx = meta.custom.findIndex((c) => c.provider === provider && c.id === cleanId);
  const record = { id: cleanId, name: cleanName, provider, addedAt: new Date().toISOString() };
  if (existingIdx >= 0) meta.custom[existingIdx] = record;
  else meta.custom.unshift(record);
  saveCatalogMeta(meta);
  return meta;
}

export function removeCustomCatalogModel(provider: ChatProviderId, id: string): CatalogMetaFile {
  const meta = loadCatalogMeta();
  meta.custom = meta.custom.filter((c) => !(c.provider === provider && c.id === id.trim()));
  saveCatalogMeta(meta);
  return meta;
}

export function getPrunedCatalogModels(): Array<{ provider: string; id: string; reason: string; prunedAt: string }> {
  const meta = loadCatalogMeta();
  return Object.entries(meta.pruned).map(([key, info]) => {
    const sep = key.includes('::') ? key.indexOf('::') : key.indexOf(':');
    const sepLen = key.includes('::') ? 2 : 1;
    const provider = sep >= 0 ? key.slice(0, sep) : 'unknown';
    const id = sep >= 0 ? key.slice(sep + sepLen) : key;
    return { provider, id, reason: info.reason, prunedAt: info.prunedAt };
  }).sort((a, b) => b.prunedAt.localeCompare(a.prunedAt));
}

export function restorePrunedCatalogModel(provider: ChatProviderId, id: string): CatalogMetaFile {
  const meta = loadCatalogMeta();
  const key = modelKey(provider, id.trim());
  delete meta.pruned[key];
  saveCatalogMeta(meta);
  return meta;
}

export function togglePinnedCatalogModel(provider: ChatProviderId, id: string): { pinned: boolean; meta: CatalogMetaFile } {
  const meta = loadCatalogMeta();
  const key = modelKey(provider, id.trim());
  const exists = meta.pinned.includes(key);
  if (exists) {
    meta.pinned = meta.pinned.filter((k) => k !== key);
  } else {
    meta.pinned = [key, ...meta.pinned].slice(0, 50);
  }
  saveCatalogMeta(meta);
  return { pinned: !exists, meta };
}

async function fetchNvidiaModels(keys: string[]): Promise<Array<{ id: string; name: string }>> {
  const ordered = nvidiaPool.selectOrder(keys);
  for (const key of ordered) {
    try {
      await nvidiaPool.waitForSlot(key);
      const res = await safeFetch('https://integrate.api.nvidia.com/v1/models', {
        method: 'GET',
        allowLocal: false,
        timeoutMs: 12000,
        headers: { Authorization: `Bearer ${key}` },
      });
      if (res.status === 429) {
        nvidiaPool.markRetryAfter(key, res.headers.get('retry-after'));
        continue;
      }
      if (!res.ok) continue;
      const json = (await res.json()) as { data?: Array<{ id?: string }> };
      const rows = (json.data ?? [])
        .map((m) => m.id?.trim() || '')
        .filter((id) => id && !isNonChatModel(id))
        .map((id) => ({ id, name: prettifyModelName(id) }));
      return rows;
    } catch {
      continue;
    }
  }
  return [];
}

async function fetchHuggingFaceModels(apiKey: string): Promise<Array<{ id: string; name: string }>> {
  const res = await safeFetch('https://router.huggingface.co/v1/models', {
    method: 'GET',
    allowLocal: false,
    timeoutMs: 12000,
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) return [];
  const json = (await res.json()) as { data?: Array<{ id?: string }> };
  return (json.data ?? [])
    .map((m) => m.id?.trim() || '')
    .filter((id) => id && !isNonChatModel(id))
    .slice(0, 60)
    .map((id) => ({ id, name: prettifyModelName(id) }));
}

async function fetchOpenAiModels(apiKey: string): Promise<Array<{ id: string; name: string }>> {
  const res = await safeFetch('https://api.openai.com/v1/models', {
    method: 'GET',
    allowLocal: false,
    timeoutMs: 12000,
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) return [];
  const json = (await res.json()) as { data?: Array<{ id?: string }> };
  return (json.data ?? [])
    .map((m) => m.id?.trim() || '')
    .filter((id) => id && !isNonChatModel(id))
    .map((id) => ({ id, name: prettifyModelName(id) }));
}

async function fetchAnthropicModels(apiKey: string): Promise<Array<{ id: string; name: string }>> {
  const res = await safeFetch('https://api.anthropic.com/v1/models', {
    method: 'GET',
    allowLocal: false,
    timeoutMs: 12000,
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
  });
  if (!res.ok) return [];
  const json = (await res.json()) as { data?: Array<{ id?: string; display_name?: string }> };
  return (json.data ?? [])
    .map((m) => ({ id: m.id?.trim() || '', name: m.display_name?.trim() || prettifyModelName(m.id || '') }))
    .filter((m) => m.id && !isNonChatModel(m.id));
}

async function fetchGeminiModels(apiKey: string): Promise<Array<{ id: string; name: string }>> {
  const res = await safeFetch(
    `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'GET',
      allowLocal: false,
      timeoutMs: 12000,
    }
  );
  if (!res.ok) return [];
  const json = (await res.json()) as {
    models?: Array<{ name?: string; displayName?: string; supportedGenerationMethods?: string[] }>;
  };
  return (json.models ?? [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => {
      const rawId = (m.name || '').replace(/^models\//, '').trim();
      return { id: rawId, name: m.displayName?.trim() || prettifyModelName(rawId) };
    })
    .filter((m) => m.id && !isNonChatModel(m.id));
}

async function fetchCustomModels(
  baseUrl: string,
  apiKey?: string,
  allowLocal = false
): Promise<Array<{ id: string; name: string }>> {
  const cleanBase = baseUrl.trim().replace(/\/+$/, '');
  const endpoint = cleanBase.endsWith('/models')
    ? cleanBase
    : cleanBase.endsWith('/v1')
      ? `${cleanBase}/models`
      : `${cleanBase}/v1/models`;
  const headers: Record<string, string> = {};
  if (apiKey?.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;
  const res = await safeFetch(endpoint, {
    method: 'GET',
    allowLocal,
    timeoutMs: 8000,
    headers,
  });
  if (!res.ok) return [];
  const json = (await res.json()) as { data?: Array<{ id?: string }> };
  return (json.data ?? [])
    .map((m) => m.id?.trim() || '')
    .filter((id) => id && !isNonChatModel(id))
    .map((id) => ({ id, name: prettifyModelName(id) }));
}

export async function syncModelCatalog(
  scopeKey: string,
  creds: ProviderCredentials
): Promise<{
  models: CatalogModel[];
  configuredProviders: ChatProviderId[];
  syncedAt: string;
  errors: Record<string, string>;
}> {
  const meta = loadCatalogMeta();
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();
  const configuredProviders = getConfiguredProviders(creds);
  const errors: Record<string, string> = {};
  const collected: CatalogModel[] = [];

  const tasks: Array<Promise<void>> = [];

  if (creds.nvidiaKeys.length > 0) {
    tasks.push(
      fetchNvidiaModels(creds.nvidiaKeys)
        .then((rows) => {
          for (const r of rows) addEntry('nvidia', r.id, r.name, false);
        })
        .catch((err) => {
          errors.nvidia = err instanceof Error ? err.message : 'Sync failed';
        })
    );
  }

  if (creds.hfApiKey) {
    tasks.push(
      fetchHuggingFaceModels(creds.hfApiKey)
        .then((rows) => {
          for (const r of rows) addEntry('huggingface', r.id, r.name, false);
        })
        .catch((err) => {
          errors.huggingface = err instanceof Error ? err.message : 'Sync failed';
        })
    );
  }

  if (creds.openaiApiKey) {
    tasks.push(
      fetchOpenAiModels(creds.openaiApiKey)
        .then((rows) => {
          for (const r of rows) addEntry('openai', r.id, r.name, false);
        })
        .catch((err) => {
          errors.openai = err instanceof Error ? err.message : 'Sync failed';
        })
    );
  }

  if (creds.anthropicApiKey) {
    tasks.push(
      fetchAnthropicModels(creds.anthropicApiKey)
        .then((rows) => {
          for (const r of rows) addEntry('anthropic', r.id, r.name, false);
        })
        .catch((err) => {
          errors.anthropic = err instanceof Error ? err.message : 'Sync failed';
        })
    );
  }

  if (creds.geminiApiKey) {
    tasks.push(
      fetchGeminiModels(creds.geminiApiKey)
        .then((rows) => {
          for (const r of rows) addEntry('gemini', r.id, r.name, false);
        })
        .catch((err) => {
          errors.gemini = err instanceof Error ? err.message : 'Sync failed';
        })
    );
  }

  if (creds.customLlmUrl) {
    tasks.push(
      fetchCustomModels(creds.customLlmUrl, creds.customLlmApiKey, Boolean(creds.customLlmAllowLocal))
        .then((rows) => {
          for (const r of rows) addEntry('custom', r.id, r.name, false);
          if (rows.length === 0 && creds.customLlmModel) {
            addEntry('custom', creds.customLlmModel, creds.customLlmModel, true);
          }
        })
        .catch((err) => {
          errors.custom = err instanceof Error ? err.message : 'Sync failed';
        })
    );
  }

  const seenInSync = new Set<string>();

  function addEntry(provider: ChatProviderId, id: string, name: string, isCustom: boolean) {
    const key = modelKey(provider, id);
    if (seenInSync.has(key)) return;
    if (!isCustom && meta.pruned[key]) return;
    seenInSync.add(key);

    if (!meta.firstSeen[key]) {
      meta.firstSeen[key] = nowIso;
    }
    const firstSeenAt = meta.firstSeen[key];
    collected.push({
      id,
      name,
      provider,
      kind: 'chat',
      isNew: isNewWithinDays(firstSeenAt, nowMs),
      isPinned: meta.pinned.includes(key),
      isCustom,
      firstSeenAt,
    });
  }

  await Promise.all(tasks);

  // Merge user manual custom/paid model IDs for configured providers (or any custom entry)
  for (const c of meta.custom) {
    if (!configuredProviders.includes(c.provider) && c.provider !== 'custom') continue;
    addEntry(c.provider, c.id, c.name, true);
  }

  collected.sort((a, b) => {
    if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
    const rDiff = getModelPriorityRank(a.id) - getModelPriorityRank(b.id);
    if (rDiff !== 0) return rDiff;
    if (a.isNew !== b.isNew) return a.isNew ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  meta.lastSyncedAt = nowIso;
  saveCatalogMeta(meta);
  liveModelCache.set(scopeKey, { models: collected, syncedAt: nowIso });

  return { models: collected, configuredProviders, syncedAt: nowIso, errors };
}

export function getCachedCatalog(
  scopeKey: string,
  creds: ProviderCredentials
): {
  models: CatalogModel[];
  imageModels: CatalogModel[];
  configuredProviders: ChatProviderId[];
  lastSyncedAt: string | null;
} {
  const meta = loadCatalogMeta();
  const configuredProviders = getConfiguredProviders(creds);
  const cached = liveModelCache.get(scopeKey);
  const nowMs = Date.now();

  const baseModels = cached?.models ?? [];
  const mergedMap = new Map<string, CatalogModel>();

  for (const m of baseModels) {
    if (!configuredProviders.includes(m.provider)) continue;
    const key = modelKey(m.provider, m.id);
    if (meta.pruned[key]) continue;
    mergedMap.set(key, {
      ...m,
      isNew: isNewWithinDays(meta.firstSeen[key] ?? m.firstSeenAt, nowMs),
      isPinned: meta.pinned.includes(key),
    });
  }

  // Always include manual custom entries for configured providers
  for (const c of meta.custom) {
    if (!configuredProviders.includes(c.provider)) continue;
    const key = modelKey(c.provider, c.id);
    const firstSeenAt = meta.firstSeen[key] ?? c.addedAt;
    mergedMap.set(key, {
      id: c.id,
      name: c.name,
      provider: c.provider,
      kind: 'chat',
      isNew: isNewWithinDays(firstSeenAt, nowMs),
      isPinned: meta.pinned.includes(key),
      isCustom: true,
      firstSeenAt,
    });
  }

  const models = Array.from(mergedMap.values()).sort((a, b) => {
    if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
    const rDiff = getModelPriorityRank(a.id) - getModelPriorityRank(b.id);
    if (rDiff !== 0) return rDiff;
    if (a.isNew !== b.isNew) return a.isNew ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  // Expose image models only when file is readable; keep all 3 defaults
  void fs;
  return {
    models,
    imageModels: DEFAULT_MODELS,
    configuredProviders,
    lastSyncedAt: cached?.syncedAt ?? meta.lastSyncedAt,
  };
}
