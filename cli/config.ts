import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import {
  decryptVaultPayload,
  encryptVaultPayload,
  maskSecretValue,
  type EncryptedVaultEnvelope,
} from '../server/cryptoAuth.ts';
import {
  finalizeAssistantOutput,
  splitInlineThinkBlocks,
  buildOpenAiCompatParams,
  type StreamToolDefinition,
} from '../server/chatStream.ts';
import {
  isNewWithinDays,
  isNonChatModel,
  nvidiaPool,
  type ChatProviderId,
  type ProviderCredentials,
} from '../server/modelCatalog.ts';
import { safeFetch } from '../server/ssrf.ts';
import { capToolResult, guardIdle, isDroppedConnection, isToolSchemaError, mergeToolDelta, sanitizeTools, toAssistantToolCalls } from '../server/llmHarness.ts';
import { calculateCostUsd, DEFAULT_RATES, type ModelRate } from '../server/usage.ts';
import type { WordPressBridgeCreds } from '../server/wpMcpBridge.ts';

export const CLI_VERSION = '4.0.0';
export const CLI_FETCH_TIMEOUT_MS = 180_000;

export type CliEffort = 'low' | 'med' | 'high';
export type CliApprovalMode = 'ask' | 'plan' | 'auto';

export interface CliCatalogModel {
  id: string;
  name: string;
  provider: ChatProviderId;
  isNew: boolean;
  isCustom: boolean;
  firstSeenAt: string;
}

export interface CliCatalogMeta {
  version: 1;
  firstSeen: Record<string, string>;
  custom: Array<{ id: string; name: string; provider: ChatProviderId; addedAt: string }>;
  pruned: Record<string, { reason: string; prunedAt: string }>;
  lastSyncedAt: string | null;
}

export interface CliConfigData {
  version: 1;
  defaultProvider?: ChatProviderId;
  defaultModel?: string;
  effort?: CliEffort;
  mode?: CliApprovalMode;
  nvidiaKeys?: string[];
  hfApiKey?: string;
  openaiApiKey?: string;
  anthropicApiKey?: string;
  geminiApiKey?: string;
  customLlmUrl?: string;
  customLlmApiKey?: string;
  customLlmModel?: string;
  customLlmAllowLocal?: boolean;
  wpBridgeEnc?: EncryptedVaultEnvelope;
  updatedAt?: string;
}

export function getCliHomeDir(): string {
  return process.env.INTENSOR_HOME?.trim()
    ? path.resolve(process.env.INTENSOR_HOME.trim())
    : path.join(os.homedir(), '.intensor');
}

export function getCliConfigPath(): string {
  return path.join(getCliHomeDir(), 'config.json');
}

export function getCliVaultKeyPath(): string {
  return path.join(getCliHomeDir(), '.vault-key');
}

export function getCliCatalogMetaPath(): string {
  return path.join(getCliHomeDir(), 'catalog-meta.json');
}

export function getCliMcpConfigPath(): string {
  return path.join(getCliHomeDir(), 'mcp.json');
}

export function getCliPluginsDir(): string {
  return path.join(getCliHomeDir(), 'plugins');
}

export function ensureCliDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
}

export function writeCliJsonAtomic(filePath: string, data: unknown, mode = 0o600): void {
  const dir = path.dirname(filePath);
  ensureCliDir(dir);
  const tmp = path.join(dir, `.tmp-${crypto.randomBytes(6).toString('hex')}.json`);
  const payload = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode });
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.writeFileSync(filePath, payload, { encoding: 'utf8', mode });
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
  }
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // ignore chmod failure on FAT32/Windows
  }
}

export function readCliJson<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function getOrCreateCliVaultKey(): Buffer {
  const keyPath = getCliVaultKeyPath();
  ensureCliDir(path.dirname(keyPath));
  try {
    if (fs.existsSync(keyPath)) {
      const hex = fs.readFileSync(keyPath, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        return Buffer.from(hex, 'hex');
      }
    }
  } catch {
    // regenerate below
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, key.toString('hex') + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(keyPath, 0o600);
  } catch {
    // ignore chmod failure
  }
  return key;
}

export function loadCliConfig(): CliConfigData {
  const existing = readCliJson<CliConfigData>(getCliConfigPath());
  return existing && typeof existing === 'object' ? { ...existing, version: 1 } : { version: 1 };
}

export function saveCliConfig(config: CliConfigData): void {
  const next: CliConfigData = {
    ...config,
    version: 1,
    updatedAt: new Date().toISOString(),
  };
  writeCliJsonAtomic(getCliConfigPath(), next, 0o600);
}

export function encryptCliWpCreds(creds: WordPressBridgeCreds): EncryptedVaultEnvelope {
  const key = getOrCreateCliVaultKey();
  return encryptVaultPayload(
    {
      url: creds.url.trim().replace(/\/+$/, ''),
      username: creds.username.trim(),
      appPassword: creds.appPassword.trim(),
      allowLocal: Boolean(creds.allowLocal),
    },
    key
  );
}

export function decryptCliWpCreds(config?: CliConfigData): WordPressBridgeCreds | null {
  const cfg = config ?? loadCliConfig();
  if (!cfg.wpBridgeEnc) return null;
  try {
    const key = getOrCreateCliVaultKey();
    const creds = decryptVaultPayload<WordPressBridgeCreds>(cfg.wpBridgeEnc, key);
    if (!creds?.url || !creds?.username || !creds?.appPassword) return null;
    return creds;
  } catch {
    return null;
  }
}

export function loadDotEnvFallback(cwd = process.cwd(), installDir?: string): Record<string, string> {
  const merged: Record<string, string> = {};
  const candidates = [
    ...(installDir ? [path.join(installDir, '.env'), path.join(installDir, '.env.local')] : []),
    path.join(cwd, '.env'),
    path.join(cwd, '.env.local'),
  ];
  for (const envPath of candidates) {
    try {
      if (fs.existsSync(envPath) && !fs.lstatSync(envPath).isSymbolicLink()) {
        const parsed = dotenv.parse(fs.readFileSync(envPath, 'utf8'));
        Object.assign(merged, parsed);
      }
    } catch {
      // ignore unreadable .env
    }
  }
  return merged;
}

export function resolveCliCredentials(
  config?: CliConfigData,
  cwd = process.cwd(),
  installDir?: string
): ProviderCredentials {
  const cfg = config ?? loadCliConfig();
  const fileEnv = loadDotEnvFallback(cwd, installDir);
  const env = (name: string): string | undefined => {
    const val = process.env[name]?.trim() || fileEnv[name]?.trim();
    return val || undefined;
  };

  const envNvidia = [
    env('NVIDIA_API_KEY'),
    env('NVIDIA_API_KEY_2'),
    env('NVIDIA_API_KEY_3'),
  ].filter((v): v is string => Boolean(v));

  const cfgNvidia = Array.isArray(cfg.nvidiaKeys)
    ? cfg.nvidiaKeys.map((k) => k.trim()).filter(Boolean)
    : [];

  const mergedNvidia = Array.from(new Set([...cfgNvidia, ...envNvidia]));

  const allowLocalRaw = env('CUSTOM_LLM_ALLOW_LOCAL');
  return {
    nvidiaKeys: mergedNvidia,
    hfApiKey: cfg.hfApiKey?.trim() || env('HF_TOKEN') || env('HF_API_KEY') || env('HUGGINGFACE_API_KEY'),
    openaiApiKey: cfg.openaiApiKey?.trim() || env('OPENAI_API_KEY'),
    anthropicApiKey: cfg.anthropicApiKey?.trim() || env('ANTHROPIC_API_KEY'),
    geminiApiKey: cfg.geminiApiKey?.trim() || env('GEMINI_API_KEY'),
    customLlmUrl: cfg.customLlmUrl?.trim() || env('CUSTOM_LLM_URL'),
    customLlmApiKey: cfg.customLlmApiKey?.trim() || env('CUSTOM_LLM_API_KEY'),
    customLlmModel: cfg.customLlmModel?.trim() || env('CUSTOM_LLM_MODEL'),
    customLlmAllowLocal:
      typeof cfg.customLlmAllowLocal === 'boolean'
        ? cfg.customLlmAllowLocal
        : allowLocalRaw === 'true' || allowLocalRaw === '1',
  };
}

export function getCliConfiguredProviders(creds: ProviderCredentials): ChatProviderId[] {
  const out: ChatProviderId[] = [];
  if (creds.nvidiaKeys.length > 0) out.push('nvidia');
  if (creds.hfApiKey) out.push('huggingface');
  if (creds.openaiApiKey) out.push('openai');
  if (creds.anthropicApiKey) out.push('anthropic');
  if (creds.geminiApiKey) out.push('gemini');
  if (creds.customLlmUrl) out.push('custom');
  return out;
}

export function formatKeysSummary(creds: ProviderCredentials): string[] {
  const lines: string[] = [];
  lines.push(
    `nvidia    : ${creds.nvidiaKeys.length > 0 ? `${creds.nvidiaKeys.length} key(s) (${creds.nvidiaKeys.map((k) => maskSecretValue(k)).join(', ')})` : 'not configured'}`
  );
  lines.push(`huggingface: ${creds.hfApiKey ? maskSecretValue(creds.hfApiKey) : 'not configured'}`);
  lines.push(`openai    : ${creds.openaiApiKey ? maskSecretValue(creds.openaiApiKey) : 'not configured'}`);
  lines.push(`anthropic : ${creds.anthropicApiKey ? maskSecretValue(creds.anthropicApiKey) : 'not configured'}`);
  lines.push(`gemini    : ${creds.geminiApiKey ? maskSecretValue(creds.geminiApiKey) : 'not configured'}`);
  lines.push(
    `custom    : ${creds.customLlmUrl ? `${creds.customLlmUrl}${creds.customLlmApiKey ? ` (${maskSecretValue(creds.customLlmApiKey)})` : ''}${creds.customLlmAllowLocal ? ' [local ok]' : ''}` : 'not configured'}`
  );
  return lines;
}

function prettifyModelName(id: string): string {
  const leaf = id.includes('/') ? id.split('/').slice(-1)[0] : id;
  return leaf
    .replace(/[-_]/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

export function loadCliCatalogMeta(): CliCatalogMeta {
  const raw = readCliJson<CliCatalogMeta>(getCliCatalogMetaPath());
  if (raw && typeof raw === 'object') {
    return {
      version: 1,
      firstSeen: raw.firstSeen ?? {},
      custom: Array.isArray(raw.custom) ? raw.custom : [],
      pruned: raw.pruned ?? {},
      lastSyncedAt: raw.lastSyncedAt ?? null,
    };
  }
  return { version: 1, firstSeen: {}, custom: [], pruned: {}, lastSyncedAt: null };
}

export function saveCliCatalogMeta(meta: CliCatalogMeta): void {
  writeCliJsonAtomic(getCliCatalogMetaPath(), meta, 0o600);
}

export function addCliCustomModel(provider: ChatProviderId, id: string): CliCatalogMeta {
  const meta = loadCliCatalogMeta();
  const cleanId = id.trim();
  const key = `${provider}:${cleanId}`;
  delete meta.pruned[key];
  if (!meta.firstSeen[key]) meta.firstSeen[key] = new Date().toISOString();
  meta.custom = [
    { id: cleanId, name: prettifyModelName(cleanId), provider, addedAt: new Date().toISOString() },
    ...meta.custom.filter((c) => !(c.provider === provider && c.id === cleanId)),
  ];
  saveCliCatalogMeta(meta);
  return meta;
}

function combinedAbortSignal(userSignal?: AbortSignal, timeoutMs = CLI_FETCH_TIMEOUT_MS): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => {
    timeoutCtrl.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, 'TimeoutError'));
  }, timeoutMs);
  const signal = userSignal ? AbortSignal.any([userSignal, timeoutCtrl.signal]) : timeoutCtrl.signal;
  return { signal, cleanup: () => clearTimeout(timer) };
}

async function fetchModelsForProvider(
  provider: ChatProviderId,
  creds: ProviderCredentials,
  signal?: AbortSignal
): Promise<Array<{ id: string; name: string }>> {
  const { signal: combined, cleanup } = combinedAbortSignal(signal, CLI_FETCH_TIMEOUT_MS);
  try {
    if (provider === 'nvidia') {
      const keys = nvidiaPool.selectOrder(creds.nvidiaKeys);
      for (const key of keys) {
        try {
          await nvidiaPool.waitForSlot(key, combined);
          const res = await safeFetch('https://integrate.api.nvidia.com/v1/models', {
            method: 'GET',
            allowLocal: false,
            timeoutMs: CLI_FETCH_TIMEOUT_MS,
            signal: combined,
            headers: { Authorization: `Bearer ${key}` },
          });
          if (res.status === 429) {
            nvidiaPool.markRetryAfter(key, res.headers.get('retry-after'));
            continue;
          }
          if (!res.ok) continue;
          const json = (await res.json()) as { data?: Array<{ id?: string }> };
          return (json.data ?? [])
            .map((m) => m.id?.trim() || '')
            .filter((id) => id && !isNonChatModel(id))
            .map((id) => ({ id, name: prettifyModelName(id) }));
        } catch (err) {
          if (combined.aborted) throw err;
          continue;
        }
      }
      return [];
    }

    if (provider === 'huggingface' && creds.hfApiKey) {
      // Verify HF token before listing public router models so invalid/expired tokens don't flood the picker with 401s
      try {
        const whoami = await safeFetch('https://huggingface.co/api/whoami-v2', {
          method: 'GET',
          allowLocal: false,
          timeoutMs: 8000,
          signal,
          headers: { Authorization: `Bearer ${creds.hfApiKey}` },
        });
        if (!whoami.ok) return [];
      } catch {
        return [];
      }
      const res = await safeFetch('https://router.huggingface.co/v1/models', {
        method: 'GET',
        allowLocal: false,
        timeoutMs: CLI_FETCH_TIMEOUT_MS,
        signal: combined,
        headers: { Authorization: `Bearer ${creds.hfApiKey}` },
      });
      if (!res.ok) return [];
      const json = (await res.json()) as { data?: Array<{ id?: string }> };
      return (json.data ?? [])
        .map((m) => m.id?.trim() || '')
        .filter((id) => id && !isNonChatModel(id))
        .slice(0, 60)
        .map((id) => ({ id, name: prettifyModelName(id) }));
    }

    if (provider === 'openai' && creds.openaiApiKey) {
      const res = await safeFetch('https://api.openai.com/v1/models', {
        method: 'GET',
        allowLocal: false,
        timeoutMs: CLI_FETCH_TIMEOUT_MS,
        signal: combined,
        headers: { Authorization: `Bearer ${creds.openaiApiKey}` },
      });
      if (!res.ok) return [];
      const json = (await res.json()) as { data?: Array<{ id?: string }> };
      return (json.data ?? [])
        .map((m) => m.id?.trim() || '')
        .filter((id) => id && !isNonChatModel(id))
        .map((id) => ({ id, name: prettifyModelName(id) }));
    }

    if (provider === 'anthropic' && creds.anthropicApiKey) {
      const res = await safeFetch('https://api.anthropic.com/v1/models', {
        method: 'GET',
        allowLocal: false,
        timeoutMs: CLI_FETCH_TIMEOUT_MS,
        signal: combined,
        headers: {
          'x-api-key': creds.anthropicApiKey,
          'anthropic-version': '2023-06-01',
        },
      });
      if (!res.ok) return [];
      const json = (await res.json()) as { data?: Array<{ id?: string; display_name?: string }> };
      return (json.data ?? [])
        .map((m) => ({
          id: m.id?.trim() || '',
          name: m.display_name?.trim() || prettifyModelName(m.id || ''),
        }))
        .filter((m) => m.id && !isNonChatModel(m.id));
    }

    if (provider === 'gemini' && creds.geminiApiKey) {
      const res = await safeFetch(
        `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(creds.geminiApiKey)}`,
        {
          method: 'GET',
          allowLocal: false,
          timeoutMs: CLI_FETCH_TIMEOUT_MS,
          signal: combined,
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

    if (provider === 'custom' && creds.customLlmUrl) {
      const cleanBase = creds.customLlmUrl.trim().replace(/\/+$/, '');
      const endpoint = cleanBase.endsWith('/models')
        ? cleanBase
        : cleanBase.endsWith('/v1')
          ? `${cleanBase}/models`
          : `${cleanBase}/v1/models`;
      const headers: Record<string, string> = {};
      if (creds.customLlmApiKey?.trim()) headers.Authorization = `Bearer ${creds.customLlmApiKey.trim()}`;
      const res = await safeFetch(endpoint, {
        method: 'GET',
        allowLocal: Boolean(creds.customLlmAllowLocal),
        timeoutMs: CLI_FETCH_TIMEOUT_MS,
        signal: combined,
        headers,
      });
      if (!res.ok) return [];
      const json = (await res.json()) as { data?: Array<{ id?: string }> };
      return (json.data ?? [])
        .map((m) => m.id?.trim() || '')
        .filter((id) => id && !isNonChatModel(id))
        .map((id) => ({ id, name: prettifyModelName(id) }));
    }

    return [];
  } finally {
    cleanup();
  }
}

export async function syncCliModels(
  creds: ProviderCredentials,
  signal?: AbortSignal
): Promise<{
  models: CliCatalogModel[];
  errors: Record<string, string>;
  syncedAt: string;
}> {
  const meta = loadCliCatalogMeta();
  const providers = getCliConfiguredProviders(creds);
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();
  const errors: Record<string, string> = {};
  const collected: CliCatalogModel[] = [];
  const seen = new Set<string>();

  const addEntry = (provider: ChatProviderId, id: string, name: string, isCustom: boolean) => {
    const key = `${provider}:${id}`;
    if (seen.has(key)) return;
    if (!isCustom && meta.pruned[key]) return;
    seen.add(key);
    if (!meta.firstSeen[key]) meta.firstSeen[key] = nowIso;
    const firstSeenAt = meta.firstSeen[key];
    collected.push({
      id,
      name,
      provider,
      isNew: isNewWithinDays(firstSeenAt, nowMs),
      isCustom,
      firstSeenAt,
    });
  };

  await Promise.all(
    providers.map(async (provider) => {
      try {
        const rows = await fetchModelsForProvider(provider, creds, signal);
        for (const r of rows) addEntry(provider, r.id, r.name, false);
        if (provider === 'custom' && rows.length === 0 && creds.customLlmModel) {
          addEntry('custom', creds.customLlmModel, creds.customLlmModel, true);
        }
      } catch (err) {
        errors[provider] = err instanceof Error ? err.message : 'Sync failed';
      }
    })
  );

  for (const c of meta.custom) {
    if (!providers.includes(c.provider) && c.provider !== 'custom') continue;
    addEntry(c.provider, c.id, c.name, true);
  }

  const cliModelRank = (id: string): number => {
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
    if (/(gemma-3-|cosmos-reason|nemotron-3-ultra)/.test(low)) return 99;
    return 20;
  };
  collected.sort((a, b) => {
    const rDiff = cliModelRank(a.id) - cliModelRank(b.id);
    if (rDiff !== 0) return rDiff;
    if (a.isNew !== b.isNew) return a.isNew ? -1 : 1;
    if (a.provider !== b.provider) return a.provider.localeCompare(b.provider);
    return a.id.localeCompare(b.id);
  });

  meta.lastSyncedAt = nowIso;
  saveCliCatalogMeta(meta);
  return { models: collected, errors, syncedAt: nowIso };
}

export interface CliMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  images?: Array<{ name: string; dataUrl: string }>;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

export interface CliStreamCallbacks {
  onMeta?: (info: { provider: ChatProviderId; model: string; keySlot?: number }) => void;
  onContent?: (delta: string) => void;
  onStepText?: (text: string) => void;
  onReasoning?: (delta: string) => void;
  onActivity?: (chars: number) => void;
  onWarning?: (message: string) => void;
  onToolStart?: (info: { name: string; args: Record<string, unknown>; step: number }) => void;
  onToolDone?: (info: { name: string; step: number; durationMs: number; preview: string }) => void;
}

function parsePromptToolCalls(text: string): {
  cleanedText: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
} {
  const toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
  let idx = 0;
  const cleanedText = text
    .replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi, (_m, inner: string) => {
      try {
        const parsed = JSON.parse(inner) as { name?: string; arguments?: Record<string, unknown> };
        if (parsed?.name) {
          toolCalls.push({
            id: `prompt_tc_${Date.now()}_${idx++}`,
            name: String(parsed.name),
            arguments: JSON.stringify(parsed.arguments ?? {}),
          });
          return '';
        }
      } catch {
        // leave unparseable block intact
      }
      return _m;
    })
    .trim();
  return { cleanedText, toolCalls };
}

export interface CliStreamResult {
  content: string;
  reasoning: string;
  promotedReasoning: boolean;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  stepsUsed: number;
  aborted: boolean;
}

interface ParsedToolCall {
  extra_content?: unknown;
  id: string;
  name: string;
  arguments: string;
}

async function consumeOpenAiResponse(
  res: Response,
  onContent: (d: string) => void,
  onReasoning: (d: string) => void,
  onActivity?: (chars: number) => void
): Promise<{ content: string; reasoning: string; toolCalls: ParsedToolCall[]; inputTokens?: number; outputTokens?: number; finishReason?: string }> {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('text/event-stream')) {
    const json = (await res.json()) as {
      usage?: { prompt_tokens?: number; completion_tokens?: number };
      choices?: Array<{
        message?: {
          content?: string;
          reasoning_content?: string;
          reasoning?: string;
          tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
        };
      }>;
    };
    const msg = json.choices?.[0]?.message;
    const content = msg?.content || '';
    const reasoning = msg?.reasoning_content || msg?.reasoning || '';
    if (reasoning) onReasoning(reasoning);
    if (content) onContent(content);
    const toolCalls = (msg?.tool_calls ?? [])
      .map((tc, i) => ({
        id: tc.id || `call_${i}`,
        name: tc.function?.name || '',
        arguments: tc.function?.arguments || '{}',
      }))
      .filter((tc) => tc.name);
    return {
      content,
      reasoning,
      toolCalls,
      inputTokens: json.usage?.prompt_tokens,
      outputTokens: json.usage?.completion_tokens,
    };
  }

  const reader = res.body?.getReader();
  if (!reader) return { content: '', reasoning: '', toolCalls: [] };
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  const tcMap = new Map<number, ParsedToolCall>();

  let finishReason: string | undefined;
  let ended = false;

  while (!ended) {
    const { done, value } = await reader.read();
    ended = done;
    buffer += done ? '\n' : decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let streamError = '';
      try {
        const parsed = JSON.parse(data) as {
          error?: { message?: string };
          usage?: { prompt_tokens?: number; completion_tokens?: number };
          choices?: Array<{
            finish_reason?: string | null;
            delta?: {
              content?: string | null;
              reasoning_content?: string | null;
              reasoning?: string | null;
              tool_calls?: Array<{
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
          }>;
        };
        if (parsed.usage?.prompt_tokens) inputTokens = parsed.usage.prompt_tokens;
        if (parsed.usage?.completion_tokens) outputTokens = parsed.usage.completion_tokens;
        if (parsed.error) streamError = parsed.error.message || JSON.stringify(parsed.error);
        finishReason = parsed.choices?.[0]?.finish_reason || finishReason;
        const delta = parsed.choices?.[0]?.delta;
        if (!delta) {
          if (streamError) throw new SyntaxError(streamError);
          continue;
        }
        const rText = delta.reasoning_content ?? delta.reasoning;
        if (typeof rText === 'string' && rText.length > 0) {
          reasoning += rText;
          onReasoning(rText);
        }
        if (typeof delta.content === 'string' && delta.content.length > 0) {
          content += delta.content;
          onContent(delta.content);
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            mergeToolDelta(tcMap, tc);
            onActivity?.((tc.function?.arguments || tc.function?.name || '').length);
          }
        }
      } catch {
        // skip malformed SSE chunk
      }
      if (streamError) throw new Error(`Provider stream error: ${streamError.slice(0, 220)}`);
    }
  }

  return {
    content,
    reasoning,
    toolCalls: Array.from(tcMap.values()).filter((tc) => tc.name),
    inputTokens,
    outputTokens,
    finishReason,
  };
}

function estimateTokensFromText(text: string): number {
  return Math.max(1, Math.ceil((text || '').length / 4));
}

export async function runCliChatStream(input: {
  provider: ChatProviderId;
  model: string;
  systemPrompt: string;
  messages: CliMessage[];
  creds: ProviderCredentials;
  effort?: CliEffort;
  maxTokens?: number;
  tools?: StreamToolDefinition[];
  executeTool?: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<string>;
  signal: AbortSignal;
  callbacks?: CliStreamCallbacks;
  customRates?: Record<string, ModelRate>;
}): Promise<CliStreamResult> {
  const startedAt = Date.now();
  const cb = input.callbacks ?? {};
  const rates = { ...DEFAULT_RATES, ...(input.customRates ?? {}) };
  let totalContent = '';
  let totalReasoning = '';
  let usageInput = 0;
  let usageOutput = 0;
  let stepsUsed = 0;

  const inputChars =
    input.systemPrompt.length +
    input.messages.reduce((sum, m) => sum + (m.content?.length || 0), 0);

  const emitContent = (d: string) => {
    totalContent += d;
    cb.onContent?.(d);
  };
  const emitReasoning = (d: string) => {
    totalReasoning += d;
    cb.onReasoning?.(d);
  };

  const makeResult = (aborted: boolean): CliStreamResult => {
    const finalized = finalizeAssistantOutput(totalContent, totalReasoning);
    const inTok = usageInput > 0 ? usageInput : estimateTokensFromText('x'.repeat(inputChars));
    const outTok =
      usageOutput > 0
        ? usageOutput
        : estimateTokensFromText(finalized.content + finalized.reasoning);
    const costUsd = calculateCostUsd(rates, input.provider, input.model, inTok, outTok);
    return {
      ...finalized,
      inputTokens: inTok,
      outputTokens: outTok,
      costUsd,
      latencyMs: Date.now() - startedAt,
      stepsUsed,
      aborted,
    };
  };

  const throwIfAborted = () => {
    if (input.signal.aborted) {
      const err = new Error('Request cancelled');
      err.name = 'AbortError';
      throw err;
    }
  };

  // --- Anthropic native /v1/messages SSE ---
  if (input.provider === 'anthropic') {
    const apiKey = input.creds.anthropicApiKey?.trim();
    if (!apiKey) throw new Error('Anthropic API key is not configured. Use /keys or .env.');
    cb.onMeta?.({ provider: 'anthropic', model: input.model });
    const conv: Array<{ role: 'user' | 'assistant'; content: unknown }> = input.messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }));

    const anthropicTools = (input.tools ?? []).map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
    }));

    let activeAnthropicTools = anthropicTools.length > 0 ? anthropicTools : undefined;
    let endedOnTool = false;

    for (let step = 1; step <= 25; step++) {
      throwIfAborted();
      stepsUsed = step;
      const { signal, cleanup } = combinedAbortSignal(input.signal, CLI_FETCH_TIMEOUT_MS);
      let res: Response;
      try {
        res = await safeFetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          allowLocal: false,
          timeoutMs: CLI_FETCH_TIMEOUT_MS,
          signal,
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: input.model,
            max_tokens: input.maxTokens ?? 16384,
            stream: true,
            ...(input.systemPrompt.trim() ? { system: input.systemPrompt.trim() } : {}),
            ...(activeAnthropicTools ? { tools: activeAnthropicTools } : {}),
            messages: conv,
          }),
        });
      } finally {
        cleanup();
      }

      if ((res.status === 400 || res.status === 422) && activeAnthropicTools) {
        cb.onWarning?.('Anthropic rejected tool schemas; retrying without tools.');
        activeAnthropicTools = undefined;
        step -= 1;
        continue;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Anthropic error (${res.status}): ${text.slice(0, 220)}`);
      }

      const reader = guardIdle(res).body?.getReader();
      let stepText = '';
      const toolUses: Array<{ id: string; name: string; inputJson: string }> = [];
      let currentBlockIdx = -1;
      const blockToToolIdx = new Map<number, number>();

      if (reader) {
        const decoder = new TextDecoder();
        let buf = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line.startsWith('data:')) continue;
            const raw = line.slice(5).trim();
            if (!raw || raw === '[DONE]') continue;
            try {
              const ev = JSON.parse(raw) as {
                type?: string;
                index?: number;
                message?: { usage?: { input_tokens?: number } };
                usage?: { output_tokens?: number };
                content_block?: { type?: string; id?: string; name?: string };
                delta?: { type?: string; text?: string; thinking?: string; partial_json?: string };
              };
              if (ev.type === 'message_start' && ev.message?.usage?.input_tokens) {
                usageInput += ev.message.usage.input_tokens;
              }
              if (ev.type === 'message_delta' && ev.usage?.output_tokens) {
                usageOutput += ev.usage.output_tokens;
              }
              if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
                currentBlockIdx = ev.index ?? toolUses.length;
                blockToToolIdx.set(currentBlockIdx, toolUses.length);
                toolUses.push({
                  id: ev.content_block.id || `tool_${toolUses.length}`,
                  name: ev.content_block.name || '',
                  inputJson: '',
                });
              } else if (ev.type === 'content_block_delta') {
                if (ev.delta?.type === 'thinking_delta' && ev.delta.thinking) {
                  emitReasoning(ev.delta.thinking);
                } else if (ev.delta?.type === 'text_delta' && ev.delta.text) {
                  stepText += ev.delta.text;
                  emitContent(ev.delta.text);
                } else if (ev.delta?.type === 'input_json_delta' && ev.delta.partial_json) {
                  const idx = blockToToolIdx.get(ev.index ?? currentBlockIdx);
                  if (idx !== undefined && toolUses[idx]) {
                    toolUses[idx].inputJson += ev.delta.partial_json;
                  }
                }
              }
            } catch {
              // ignore malformed SSE
            }
          }
        }
      }

      if (toolUses.length === 0 || !input.executeTool) {
        endedOnTool = false;
        break;
      }

      endedOnTool = true;
      const assistantBlocks: unknown[] = [];
      if (stepText) assistantBlocks.push({ type: 'text', text: stepText });
      const toolResults: unknown[] = [];
      for (const tu of toolUses) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(tu.inputJson || '{}') as Record<string, unknown>;
        } catch {
          parsedArgs = {};
        }
        assistantBlocks.push({ type: 'tool_use', id: tu.id, name: tu.name, input: parsedArgs });
        cb.onToolStart?.({ name: tu.name, args: parsedArgs, step });
        const tStart = Date.now();
        const { signal: tSignal, cleanup: tClean } = combinedAbortSignal(input.signal, CLI_FETCH_TIMEOUT_MS);
        let resultText = '';
        try {
          resultText = await input.executeTool(tu.name, parsedArgs, tSignal);
        } catch (err) {
          throwIfAborted();
          resultText = JSON.stringify({ error: err instanceof Error ? err.message : 'Tool failed' });
        } finally {
          tClean();
        }
        cb.onToolDone?.({
          name: tu.name,
          step,
          durationMs: Date.now() - tStart,
          preview: resultText.slice(0, 140),
        });
        toolResults.push({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: capToolResult(tu.name, resultText),
        });
      }
      conv.push({ role: 'assistant', content: assistantBlocks });
      conv.push({ role: 'user', content: toolResults });
    }

    if (endedOnTool) {
      throwIfAborted();
      conv.push({ role: 'user', content: 'Synthesize a complete final answer using the tool results above.' });
      const { signal, cleanup } = combinedAbortSignal(input.signal, CLI_FETCH_TIMEOUT_MS);
      try {
        const res = await safeFetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          allowLocal: false,
          timeoutMs: CLI_FETCH_TIMEOUT_MS,
          signal,
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: input.model,
            max_tokens: input.maxTokens ?? 16384,
            stream: false,
            ...(input.systemPrompt.trim() ? { system: input.systemPrompt.trim() } : {}),
            messages: conv,
          }),
        });
        if (res.ok) {
          const json = (await res.json()) as {
            content?: Array<{ type?: string; text?: string }>;
          };
          for (const b of json.content ?? []) {
            if (b.type === 'text' && b.text) emitContent(b.text);
          }
        }
      } finally {
        cleanup();
      }
    }

    return makeResult(false);
  }

  // --- OpenAI-compatible path (NVIDIA NIM, OpenAI, Custom URL) ---
  let endpoint = '';
  let keys: Array<{ key: string; slot: number }> = [];
  let allowLocal = false;

  if (input.provider === 'nvidia') {
    if (input.creds.nvidiaKeys.length === 0) throw new Error('No NVIDIA API key configured. Use /keys or .env.');
    endpoint = 'https://integrate.api.nvidia.com/v1/chat/completions';
    keys = nvidiaPool.selectOrder(input.creds.nvidiaKeys).map((key, idx) => ({ key, slot: idx + 1 }));
  } else if (input.provider === 'huggingface') {
    if (!input.creds.hfApiKey) throw new Error('Hugging Face token is not configured. Use /keys set huggingface <token> or .env.');
    endpoint = 'https://router.huggingface.co/v1/chat/completions';
    keys = [{ key: input.creds.hfApiKey, slot: 1 }];
  } else if (input.provider === 'openai') {
    if (!input.creds.openaiApiKey) throw new Error('OpenAI API key is not configured. Use /keys or .env.');
    endpoint = 'https://api.openai.com/v1/chat/completions';
    keys = [{ key: input.creds.openaiApiKey, slot: 1 }];
  } else if (input.provider === 'gemini') {
    const apiKey = input.creds.geminiApiKey?.trim();
    if (!apiKey) throw new Error('Google Gemini API key is not configured. Use /keys or .env.');
    endpoint = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
    keys = [{ key: apiKey, slot: 1 }];
  } else {
    const base = input.creds.customLlmUrl?.trim();
    if (!base) throw new Error('Custom LLM URL is not configured. Use /keys or .env.');
    const norm = base.replace(/\/+$/, '');
    endpoint = norm.endsWith('/chat/completions')
      ? norm
      : norm.endsWith('/v1')
        ? `${norm}/chat/completions`
        : `${norm}/v1/chat/completions`;
    allowLocal = Boolean(input.creds.customLlmAllowLocal);
    keys = [{ key: input.creds.customLlmApiKey?.trim() || '', slot: 1 }];
  }

  const conversation: unknown[] = [];
  if (input.systemPrompt.trim()) {
    conversation.push({ role: 'system', content: input.systemPrompt.trim() });
  }
  for (const m of input.messages) {
    if (m.role === 'tool') {
      conversation.push({ role: 'tool', tool_call_id: m.tool_call_id || 'tool_0', content: m.content });
    } else if (m.tool_calls && m.tool_calls.length > 0) {
      conversation.push({ role: 'assistant', content: m.content || '', tool_calls: m.tool_calls });
    } else if (m.images && m.images.length > 0 && m.role === 'user') {
      const supportsVision = /(vl|omni|vision|gemini|gpt-4o|gpt-5|claude|llava|pixtral|qwen2\.5-vl|qwen3-vl)/i.test(input.model);
      if (supportsVision) {
        const parts: unknown[] = [{ type: 'text', text: m.content }];
        for (const img of m.images) {
          parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
        }
        conversation.push({ role: 'user', content: parts });
      } else {
        cb.onWarning?.(`Model ${input.model} is text-only; image attachment omitted. Switch to a vision model (e.g. nemotron-3.5-super-vl or nemotron-3-nano-omni) to inspect screenshots.`);
        conversation.push({ role: 'user', content: m.content });
      }
    } else {
      conversation.push({ role: m.role, content: m.content });
    }
  }

  let activeTools = input.tools && input.tools.length > 0 ? input.tools : undefined;
  let promptToolFallback = false;
  let useStreaming = true;
  let endedOnTool = false;

  let retries = 0;
  const callOnce = async (allowTools: boolean): Promise<Awaited<ReturnType<typeof consumeOpenAiResponse>>> => {
    let lastErr: Error | null = null;
    for (const candidate of keys) {
      throwIfAborted();
      if (input.provider === 'nvidia') {
        await nvidiaPool.waitForSlot(candidate.key, input.signal);
        cb.onMeta?.({ provider: input.provider, model: input.model, keySlot: candidate.slot });
      } else {
        cb.onMeta?.({ provider: input.provider, model: input.model });
      }

      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (candidate.key) headers.Authorization = `Bearer ${candidate.key}`;

      // Auto-compact older turns if conversation exceeds ~45k tokens (~180,000 chars)
      const estChars: number = conversation.reduce<number>((sum, rawMsg) => {
        const m = (rawMsg && typeof rawMsg === 'object' ? rawMsg : {}) as Record<string, unknown>;
        const content = m.content;
        return sum + (typeof content === 'string' ? content.length : JSON.stringify(content ?? '').length);
      }, 0);
      if (estChars > 180000 && conversation.length > 10) {
        const firstMsg = (conversation[0] && typeof conversation[0] === 'object' ? conversation[0] : {}) as Record<string, unknown>;
        const sysMsg = firstMsg.role === 'system' ? [conversation[0]] : [];
        const restStart = sysMsg.length;
        let cutAt = conversation.length - 6;
        while (cutAt > restStart && (conversation[cutAt] as { role?: string }).role === 'tool') cutAt -= 1;
        const tail = conversation.slice(cutAt);
        const middle = conversation.slice(restStart, cutAt);
        const compactedSummary = middle
          .map((rawMsg) => {
            const m = (rawMsg && typeof rawMsg === 'object' ? rawMsg : {}) as Record<string, unknown>;
            const role = String(m.role ?? 'msg');
            const content = m.content;
            const text = typeof content === 'string' ? content : JSON.stringify(content ?? '');
            return `[${role}] ${text.replace(/\s+/g, ' ').slice(0, 220)}`;
          })
          .slice(-14)
          .join('\n');
        conversation.splice(
          0,
          conversation.length,
          ...sysMsg,
          {
            role: 'system',
            content: `[Auto-Compacted Earlier Context (~${Math.round(estChars / 4000)}k tok -> compact)]\n${compactedSummary}`,
          },
          ...tail
        );
        cb.onWarning?.(`Auto-compacted context (~${Math.round(estChars / 4000)}k tokens) to keep model accuracy sharp.`);
      }

      const body = buildOpenAiCompatParams({
        model: input.model,
        messages: conversation,
        stream: useStreaming,
        maxTokens: input.maxTokens ?? 16384,
        effort: input.effort,
        tools: allowTools ? sanitizeTools(input.provider, activeTools) : undefined,
      }) as Record<string, unknown>;

      // Enforce NVIDIA NIM recommended sampling (text: temp 1.0 / top_p 0.95; vision: temp 0.6 / top_p 0.95)
      if (input.provider === 'nvidia') {
        const hasVisionInput = input.messages.some((m) => Boolean(m.images && m.images.length > 0));
        body.temperature = hasVisionInput || allowTools ? 0.6 : 0.7;
        body.top_p = 0.95;
      }

      const { signal, cleanup } = combinedAbortSignal(input.signal, CLI_FETCH_TIMEOUT_MS);
      let res: Response;
      try {
        res = await safeFetch(endpoint, {
          method: 'POST',
          allowLocal,
          timeoutMs: CLI_FETCH_TIMEOUT_MS,
          signal,
          headers,
          body: JSON.stringify(body),
        });
      } finally {
        cleanup();
      }

      if (res.status === 429 && input.provider === 'nvidia') {
        nvidiaPool.markRetryAfter(candidate.key, res.headers.get('retry-after'));
        lastErr = new Error('NVIDIA rate limit (429), rotating to next key');
        continue;
      }

      if ([502, 503, 504].includes(res.status) && retries < 2) {
        retries += 1;
        cb.onWarning?.(`${input.provider} is busy (${res.status}); retry ${retries}/2...`);
        await new Promise((r) => setTimeout(r, retries * 3000));
        return callOnce(allowTools);
      }

      const badBody = res.status === 400 || res.status === 422 ? await res.clone().text().catch(() => '') : '';

      if ((res.status === 400 || res.status === 422) && allowTools && activeTools && isToolSchemaError(badBody)) {
        cb.onWarning?.(`Model rejected native tools (${badBody.slice(0, 160)}); switching to prompt-based tool mode.`);
        const toolNames = activeTools.map((t) => `${t.function.name}(${Object.keys((t.function.parameters as { properties?: Record<string, unknown> })?.properties ?? {}).join(', ')})`).join(', ');
        conversation.unshift({
          role: 'system',
          content: `To call a tool, output <tool_call>{"name":"tool_name","arguments":{...}}</tool_call>. Available tools: ${toolNames}.`,
        });
        activeTools = undefined;
        promptToolFallback = true;
        return callOnce(false);
      }

      if (badBody && useStreaming && /stream/i.test(badBody)) {
        useStreaming = false;
        cb.onWarning?.('Streaming unsupported by model; falling back to non-streaming mode.');
        return callOnce(allowTools);
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        if (input.provider === 'huggingface' && res.status === 401) {
          throw new Error(
            'Hugging Face token rejected (401). Enable "Make calls to Inference Providers" at https://huggingface.co/settings/tokens and update via /keys.'
          );
        }
        lastErr = new Error(
          res.status === 404
            ? `${input.model} is not available on your ${input.provider} account (404). Pick another with /model.`
            : `${input.provider} error (${res.status}): ${text.slice(0, 220)}`
        );
        if (input.provider === 'nvidia' && (res.status >= 500 || res.status === 401)) {
          continue;
        }
        throw lastErr;
      }

      const parsed = await consumeOpenAiResponse(guardIdle(res), emitContent, emitReasoning, cb.onActivity);
      if (!parsed.content && !parsed.reasoning && parsed.toolCalls.length === 0) {
        throw new Error(`${input.model} returned no output (finish_reason: ${parsed.finishReason ?? 'none'}).`);
      }
      if (parsed.inputTokens) usageInput += parsed.inputTokens;
      if (parsed.outputTokens) usageOutput += parsed.outputTokens;
      return parsed;
    }

    throw lastErr ?? new Error(`All configured ${input.provider} keys failed.`);
  };

  let autoNudgeCount = 0;
  let lastToolSig = '';
  let repeatToolCount = 0;

  for (let step = 1; step <= 50; step++) {
    stepsUsed = step;
    const contentBefore = totalContent.length;
    let turn: Awaited<ReturnType<typeof callOnce>>;
    for (let attempt = 1; ; attempt++) {
      try {
        turn = await callOnce(Boolean(activeTools));
        break;
      } catch (err) {
        // Retrying after text was shown would print it twice.
        if (!isDroppedConnection(err) || input.signal.aborted) throw err;
        if (attempt > 2 || totalContent.length !== contentBefore) {
          throw new Error(`The connection to ${input.provider} dropped before the reply finished. Send your message again.`);
        }
        cb.onWarning?.(`Connection dropped; retry ${attempt}/2...`);
        await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }
    let effectiveToolCalls = turn.toolCalls;
    let stepNarration = turn.content || '';
    if (effectiveToolCalls.length === 0 && promptToolFallback && stepNarration.includes('<tool_call>')) {
      const parsedPrompt = parsePromptToolCalls(stepNarration);
      effectiveToolCalls = parsedPrompt.toolCalls;
      stepNarration = parsedPrompt.cleanedText;
    }
    if (effectiveToolCalls.length === 0 || !input.executeTool) {
      const trimmed = stepNarration.trim();
      const hitReasoningCutoff = Boolean(input.executeTool) && trimmed.length === 0 && totalReasoning.trim().length > 0;
      const looksUnfinished =
        Boolean(input.executeTool) &&
        autoNudgeCount < 2 &&
        (hitReasoningCutoff ||
          (trimmed.length > 0 &&
            trimmed.length < 400 &&
            (trimmed.endsWith(':') || /^(let me|i['’]ll|i will|next,? i)/i.test(trimmed))));
      if (looksUnfinished) {
        autoNudgeCount += 1;
        if (trimmed) cb.onStepText?.(trimmed);
        totalContent = '';
        totalReasoning = '';
        conversation.push({ role: 'assistant', content: trimmed || 'Ready to execute the next step.' });
        conversation.push({
          role: 'user',
          content: hitReasoningCutoff
            ? 'Your previous turn ran out of tokens during reasoning before calling a tool. Stop planning and call the required tool (e.g. write_file) immediately now.'
            : 'Proceed immediately by calling the required tool(s) now instead of describing what you will do.',
        });
        continue;
      }
      endedOnTool = false;
      break;
    }

    const sig = effectiveToolCalls.map((tc) => `${tc.name}:${tc.arguments}`).join('|');
    if (sig === lastToolSig) {
      repeatToolCount += 1;
      if (repeatToolCount >= 3) {
        cb.onWarning?.('Stopped repeated identical tool-call loop.');
        endedOnTool = true;
        break;
      }
    } else {
      lastToolSig = sig;
      repeatToolCount = 1;
    }

    endedOnTool = true;
    if (stepNarration.trim()) {
      cb.onStepText?.(stepNarration.trim());
    }
    totalContent = '';
    if (promptToolFallback) {
      conversation.push({ role: 'assistant', content: turn.content || '' });
    } else {
      conversation.push({
        role: 'assistant',
        content: turn.content || '',
        tool_calls: toAssistantToolCalls(effectiveToolCalls),
      });
    }

    for (const tc of effectiveToolCalls) {
      throwIfAborted();
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = JSON.parse(tc.arguments || '{}') as Record<string, unknown>;
      } catch {
        parsedArgs = {};
      }
      cb.onToolStart?.({ name: tc.name, args: parsedArgs, step });
      const tStart = Date.now();
      const { signal: tSignal, cleanup: tClean } = combinedAbortSignal(input.signal, CLI_FETCH_TIMEOUT_MS);
      let toolResult = '';
      try {
        toolResult = await input.executeTool(tc.name, parsedArgs, tSignal);
      } catch (err) {
        throwIfAborted();
        toolResult = JSON.stringify({ error: err instanceof Error ? err.message : 'Tool failed' });
      } finally {
        tClean();
      }
      cb.onToolDone?.({
        name: tc.name,
        step,
        durationMs: Date.now() - tStart,
        preview: toolResult.slice(0, 140),
      });
      if (promptToolFallback) {
        conversation.push({
          role: 'user',
          content: `[Tool Result: ${tc.name}]\n${capToolResult(tc.name, toolResult)}`,
        });
      } else {
        conversation.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: capToolResult(tc.name, toolResult),
        });
      }
    }
  }

  // Forced final synthesis call if the 10-step loop ended on a tool call
  if (endedOnTool) {
    throwIfAborted();
    conversation.push({
      role: 'user',
      content: 'Synthesize a complete final answer using the tool results above.',
    });
    await callOnce(false);
  }

  // If the model put everything inside <think>...</think>, ensure output is promoted cleanly
  void splitInlineThinkBlocks;
  return makeResult(false);
}
