import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  AUTH_FILE,
  DATA_DIR,
  VAULT_KEY_FILE,
  ensureDir,
  getUserDir,
  readJsonFile,
  resolveInside,
  writeJsonAtomic,
} from './paths.ts';
import {
  EncryptedVaultEnvelope,
  decryptVaultPayload,
  deriveUserVaultKey,
  encryptVaultPayload,
  generateCsrfToken,
  generateRecoveryCode,
  generateSessionToken,
  generateUserId,
  hashSecret,
  maskSecretValue,
  normalizeRecoveryCode,
  verifySecret,
  verifyTotpToken,
} from './cryptoAuth.ts';
import { logSecurityEvent } from './securityLog.ts';
import type { ChatProviderId, ProviderCredentials } from './modelCatalog.ts';

export const DEFAULT_SETUP_EMAIL = '';
export const SESSION_COOKIE_NAME = 'intensor_session';
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export type UserRole = 'admin' | 'member';
export type ProviderId = ChatProviderId;

export interface StoredUser {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  passwordHash: string;
  pinHash?: string;
  totpSecret?: string;
  totpEnabled: boolean;
  recoveryCodeHash: string;
  createdAt: string;
  updatedAt: string;
  lastLoginAt?: string;
}

export interface AuthFileData {
  version: 1;
  claimed: boolean;
  modeBEnabled?: boolean;
  users: StoredUser[];
}

export interface PublicUser {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  hasPin: boolean;
  totpEnabled: boolean;
  createdAt: string;
  lastLoginAt?: string;
}

export interface UserSecrets {
  nvidiaApiKey?: string;
  nvidiaApiKey2?: string;
  nvidiaApiKey3?: string;
  geminiApiKey?: string;
  openaiApiKey?: string;
  anthropicApiKey?: string;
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
  wordpressUrl?: string;
  wordpressUser?: string;
  wordpressAppPassword?: string;
  wordpressAllowLocal?: boolean;
  hfApiKey?: string;
  hfModel?: string;
  cfAccountId?: string;
  cfApiToken?: string;
  togetherApiKey?: string;
}

export interface MaskedUserSecrets {
  nvidiaApiKey: string;
  hasNvidiaApiKey: boolean;
  nvidiaApiKey2: string;
  hasNvidiaApiKey2: boolean;
  nvidiaApiKey3: string;
  hasNvidiaApiKey3: boolean;
  envNvidiaCount: number;
  geminiApiKey: string;
  hasGeminiApiKey: boolean;
  openaiApiKey: string;
  hasOpenaiApiKey: boolean;
  anthropicApiKey: string;
  hasAnthropicApiKey: boolean;
  customLlmUrl: string;
  customLlmApiKey: string;
  hasCustomLlmApiKey: boolean;
  customLlmModel: string;
  customLlmAllowLocal: boolean;
  searxngUrl: string;
  searxngAllowLocal: boolean;
  hasGoogleSearchKey: boolean;
  googleSearchCx: string;
  hasBingApiKey: boolean;
  hasBraveApiKey: boolean;
  hasTavilyApiKey: boolean;
  wordpressUrl: string;
  wordpressUser: string;
  hasWordpressAppPassword: boolean;
  wordpressAllowLocal: boolean;
  hasHfApiKey: boolean;
  hfModel: string;
  hasCfAccountId: boolean;
  cfAccountId: string;
  hasCfApiToken: boolean;
  hasTogetherApiKey: boolean;
  serverGeminiConfigured: boolean;
  serverOpenAiConfigured: boolean;
  serverAnthropicConfigured: boolean;
  updatedAt: string | null;
}

export interface MessageCitation {
  index: number;
  title: string;
  url: string;
  snippet: string;
  source: string;
}

export interface MessageToolEvent {
  name: string;
  step: number;
  status: 'running' | 'done';
  argsPreview?: string;
  durationMs?: number;
}

export interface MessageMetrics {
  latencyMs: number;
  ttftMs: number;
  outputTokens: number;
  tokPerSec: number;
  estimatedCostUsd: number;
}

export interface MessageAttachment {
  name: string;
  mimeType: string;
  dataUrl: string;
  kind: 'image' | 'text';
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  reasoning?: string;
  promotedReasoning?: boolean;
  provider?: ProviderId;
  model?: string;
  citations?: MessageCitation[];
  toolEvents?: MessageToolEvent[];
  metrics?: MessageMetrics;
  arenaGroupId?: string;
  attachments?: MessageAttachment[];
  checkpointId?: string;
  createdAt: string;
}

export interface ProjectFolder {
  id: string;
  name: string;
  systemPrompt: string;
  createdAt: string;
}

export interface MemoryRule {
  id: string;
  text: string;
  createdAt: string;
}

export interface CheckpointRecord {
  id: string;
  threadId: string;
  partialContent: string;
  partialReasoning: string;
  provider: ProviderId;
  model: string;
  createdAt: string;
}

export interface ChatThread {
  id: string;
  title: string;
  provider: ProviderId;
  model: string;
  systemPrompt: string;
  folderId?: string | null;
  pinned?: boolean;
  autoTitle?: boolean;
  messages: ChatMessage[];
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceDocumentRecord {
  id: string;
  name: string;
  kind: 'docx' | 'yaml' | 'md' | 'txt';
  sizeBytes: number;
  preview: string;
  createdAt: string;
}

export interface UserPreferences {
  theme: 'dark' | 'light';
  fontScale: 'S' | 'M' | 'L';
  defaultProvider: ProviderId;
  defaultModel: string;
  defaultEffort?: 'low' | 'med' | 'high';
  defaultTone?: 'default' | 'technical' | 'executive' | 'seo' | 'concise';
  autoTitle?: boolean;
  enterToSend?: boolean;
}

export interface UserWorkspace {
  version: 1;
  threads: ChatThread[];
  folders: ProjectFolder[];
  memories: MemoryRule[];
  checkpoints: Record<string, CheckpointRecord[]>;
  scratchpad: string;
  lockedCodingModel: { provider: ProviderId; model: string } | null;
  documents: WorkspaceDocumentRecord[];
  preferences: UserPreferences;
  updatedAt: string;
}

export interface SessionRecord {
  tokenHash: string;
  userId: string;
  csrfToken: string;
  createdAt: number;
  expiresAt: number;
}

const sessions = new Map<string, SessionRecord>();
const pendingTotpSecrets = new Map<string, { secret: string; email: string; createdAt: number }>();

function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function getMasterVaultSecret(): string {
  const envKey = process.env.INTENSOR_VAULT_KEY?.trim();
  if (envKey && envKey.length >= 16) {
    return envKey;
  }
  ensureDir(DATA_DIR);
  if (fs.existsSync(VAULT_KEY_FILE)) {
    const existing = fs.readFileSync(VAULT_KEY_FILE, 'utf8').trim();
    if (existing.length >= 32) return existing;
  }
  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(VAULT_KEY_FILE, generated + '\n', { encoding: 'utf8', mode: 0o600 });
  return generated;
}

/**
 * Resolves effective provider credentials by combining encrypted per-user BYOK keys
 * with admin .env fallbacks. Never mixes Gemini and NVIDIA keys.
 */
export function buildProviderCredentials(secrets: UserSecrets, includeEnvFallback = true): ProviderCredentials {
  const userNvidia = [secrets.nvidiaApiKey, secrets.nvidiaApiKey2, secrets.nvidiaApiKey3]
    .map((k) => k?.trim() || '')
    .filter(Boolean);
  const envNvidia = includeEnvFallback
    ? [process.env.NVIDIA_API_KEY, process.env.NVIDIA_API_KEY_2, process.env.NVIDIA_API_KEY_3]
        .map((k) => k?.trim() || '')
        .filter(Boolean)
    : [];
  const mergedNvidia = Array.from(new Set([...userNvidia, ...envNvidia]));

  return {
    nvidiaKeys: mergedNvidia,
    hfApiKey:
      secrets.hfApiKey?.trim() ||
      (includeEnvFallback
        ? process.env.HF_TOKEN?.trim() || process.env.HF_API_KEY?.trim() || process.env.HUGGINGFACE_API_KEY?.trim()
        : undefined) ||
      undefined,
    openaiApiKey: secrets.openaiApiKey?.trim() || (includeEnvFallback ? process.env.OPENAI_API_KEY?.trim() : undefined) || undefined,
    anthropicApiKey:
      secrets.anthropicApiKey?.trim() || (includeEnvFallback ? process.env.ANTHROPIC_API_KEY?.trim() : undefined) || undefined,
    geminiApiKey: secrets.geminiApiKey?.trim() || (includeEnvFallback ? process.env.GEMINI_API_KEY?.trim() : undefined) || undefined,
    customLlmUrl: secrets.customLlmUrl?.trim() || undefined,
    customLlmApiKey: secrets.customLlmApiKey?.trim() || undefined,
    customLlmModel: secrets.customLlmModel?.trim() || undefined,
    customLlmAllowLocal: Boolean(secrets.customLlmAllowLocal),
    searxngUrl: secrets.searxngUrl?.trim() || undefined,
    searxngAllowLocal: Boolean(secrets.searxngAllowLocal),
    googleSearchKey: secrets.googleSearchKey?.trim() || undefined,
    googleSearchCx: secrets.googleSearchCx?.trim() || undefined,
    bingApiKey: secrets.bingApiKey?.trim() || undefined,
    braveApiKey: secrets.braveApiKey?.trim() || undefined,
    tavilyApiKey: secrets.tavilyApiKey?.trim() || undefined,
  };
}

export function loadAuthFile(): AuthFileData {
  const existing = readJsonFile<AuthFileData>(AUTH_FILE);
  if (!existing || !Array.isArray(existing.users)) {
    return { version: 1, claimed: false, users: [] };
  }
  return existing;
}

export function saveAuthFile(data: AuthFileData): void {
  writeJsonAtomic(AUTH_FILE, data);
}

export function toPublicUser(user: StoredUser): PublicUser {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    hasPin: Boolean(user.pinHash),
    totpEnabled: user.totpEnabled,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
  };
}

export function isSetupClaimed(): boolean {
  const auth = loadAuthFile();
  return auth.claimed && auth.users.length > 0;
}

export function findUserByEmail(email: string): StoredUser | null {
  const normalized = email.trim().toLowerCase();
  const auth = loadAuthFile();
  return auth.users.find((u) => u.email.toLowerCase() === normalized) ?? null;
}

export function findUserById(userId: string): StoredUser | null {
  const auth = loadAuthFile();
  return auth.users.find((u) => u.id === userId) ?? null;
}

export function storePendingTotp(token: string, secret: string, email: string): void {
  const now = Date.now();
  for (const [k, v] of pendingTotpSecrets.entries()) {
    if (now - v.createdAt > 20 * 60 * 1000) pendingTotpSecrets.delete(k);
  }
  pendingTotpSecrets.set(token, { secret, email: email.toLowerCase(), createdAt: now });
}

export function consumePendingTotp(token: string): { secret: string; email: string } | null {
  const entry = pendingTotpSecrets.get(token);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > 20 * 60 * 1000) {
    pendingTotpSecrets.delete(token);
    return null;
  }
  pendingTotpSecrets.delete(token);
  return { secret: entry.secret, email: entry.email };
}

export async function claimInitialAdmin(input: {
  email: string;
  displayName: string;
  password: string;
  pin?: string;
  totpSecret?: string;
  totpCode?: string;
}): Promise<{ user: PublicUser; recoveryCode: string }> {
  const auth = loadAuthFile();
  if (auth.claimed && auth.users.length > 0) {
    throw new Error('Workspace is already initialized');
  }

  let totpEnabled = false;
  let storedTotpSecret: string | undefined;
  if (input.totpSecret && input.totpCode) {
    if (!verifyTotpToken(input.totpSecret, input.totpCode)) {
      throw new Error('Invalid 6-digit authenticator verification code');
    }
    storedTotpSecret = input.totpSecret;
    totpEnabled = true;
  }

  const recoveryCode = generateRecoveryCode();
  const [passwordHash, pinHash, recoveryCodeHash] = await Promise.all([
    hashSecret(input.password),
    input.pin ? hashSecret(input.pin) : Promise.resolve(undefined),
    hashSecret(normalizeRecoveryCode(recoveryCode)),
  ]);

  const now = new Date().toISOString();
  const user: StoredUser = {
    id: generateUserId(),
    email: input.email.trim().toLowerCase(),
    displayName: input.displayName.trim() || 'Administrator',
    role: 'admin',
    passwordHash,
    pinHash,
    totpSecret: storedTotpSecret,
    totpEnabled,
    recoveryCodeHash,
    createdAt: now,
    updatedAt: now,
    lastLoginAt: now,
  };

  auth.claimed = true;
  auth.users = [user];
  saveAuthFile(auth);

  saveUserWorkspace(user.id, createDefaultWorkspace());
  saveUserSecrets(user.id, {});

  logSecurityEvent('auth.setup_claimed', 'info', {
    actorId: user.id,
    details: { email: user.email, totpEnabled, hasPin: Boolean(pinHash) },
  });

  return { user: toPublicUser(user), recoveryCode };
}

export async function createMemberUser(input: {
  email: string;
  displayName: string;
  password: string;
  role: UserRole;
  actorId: string;
}): Promise<{ user: PublicUser; recoveryCode: string }> {
  const auth = loadAuthFile();
  const normalized = input.email.trim().toLowerCase();
  if (auth.users.some((u) => u.email.toLowerCase() === normalized)) {
    throw new Error('A user with this email already exists');
  }
  const recoveryCode = generateRecoveryCode();
  const [passwordHash, recoveryCodeHash] = await Promise.all([
    hashSecret(input.password),
    hashSecret(normalizeRecoveryCode(recoveryCode)),
  ]);
  const now = new Date().toISOString();
  const user: StoredUser = {
    id: generateUserId(),
    email: normalized,
    displayName: input.displayName.trim() || normalized.split('@')[0],
    role: input.role,
    passwordHash,
    totpEnabled: false,
    recoveryCodeHash,
    createdAt: now,
    updatedAt: now,
  };
  auth.users.push(user);
  saveAuthFile(auth);
  saveUserWorkspace(user.id, createDefaultWorkspace());
  saveUserSecrets(user.id, {});

  logSecurityEvent('auth.user_created', 'info', {
    actorId: input.actorId,
    details: { createdUserId: user.id, email: user.email, role: user.role },
  });

  return { user: toPublicUser(user), recoveryCode };
}

export function touchUserLastLogin(userId: string): void {
  const auth = loadAuthFile();
  const user = auth.users.find((u) => u.id === userId);
  if (!user) return;
  user.lastLoginAt = new Date().toISOString();
  user.updatedAt = user.lastLoginAt;
  saveAuthFile(auth);
}

export async function verifyUserCredentials(input: {
  email: string;
  password?: string;
  pin?: string;
  totpCode?: string;
  recoveryCode?: string;
}): Promise<{ ok: true; user: StoredUser; usedRecovery: boolean; newRecoveryCode?: string } | { ok: false; reason: string }> {
  const user = findUserByEmail(input.email);
  if (!user) {
    await verifySecret(
      'dummy-password-check',
      'scrypt$16384$8$1$00000000000000000000000000000000$00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000'
    );
    return { ok: false, reason: 'Invalid email or credentials' };
  }

  if (input.recoveryCode && input.recoveryCode.trim().length > 0) {
    const normalized = normalizeRecoveryCode(input.recoveryCode);
    const matches = await verifySecret(normalized, user.recoveryCodeHash);
    if (!matches) {
      return { ok: false, reason: 'Invalid recovery code' };
    }
    const newRecoveryCode = generateRecoveryCode();
    const newHash = await hashSecret(normalizeRecoveryCode(newRecoveryCode));
    const auth = loadAuthFile();
    const target = auth.users.find((u) => u.id === user.id);
    if (target) {
      target.recoveryCodeHash = newHash;
      target.updatedAt = new Date().toISOString();
      if (input.password && input.password.length >= 8) {
        target.passwordHash = await hashSecret(input.password);
      }
      saveAuthFile(auth);
      return { ok: true, user: target, usedRecovery: true, newRecoveryCode };
    }
    return { ok: false, reason: 'Account record unavailable' };
  }

  let factorOk = false;
  if (input.pin && input.pin.trim().length > 0 && user.pinHash) {
    factorOk = await verifySecret(input.pin.trim(), user.pinHash);
  } else if (input.password && input.password.length > 0) {
    factorOk = await verifySecret(input.password, user.passwordHash);
  }

  if (!factorOk) {
    return { ok: false, reason: 'Invalid email or credentials' };
  }

  if (user.totpEnabled && user.totpSecret) {
    if (!input.totpCode || !verifyTotpToken(user.totpSecret, input.totpCode)) {
      return { ok: false, reason: 'Valid 6-digit authenticator code required' };
    }
  }

  return { ok: true, user, usedRecovery: false };
}

// --- Session management ---

export function createSession(userId: string): { rawToken: string; csrfToken: string; expiresAt: number } {
  const rawToken = generateSessionToken();
  const csrfToken = generateCsrfToken();
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  const tokenHash = hashSessionToken(rawToken);
  sessions.set(tokenHash, {
    tokenHash,
    userId,
    csrfToken,
    createdAt: now,
    expiresAt,
  });
  return { rawToken, csrfToken, expiresAt };
}

export function getSessionByRawToken(rawToken: string | undefined): SessionRecord | null {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const tokenHash = hashSessionToken(rawToken);
  const record = sessions.get(tokenHash);
  if (!record) return null;
  if (Date.now() > record.expiresAt) {
    sessions.delete(tokenHash);
    return null;
  }
  return record;
}

export function revokeSessionByRawToken(rawToken: string | undefined): void {
  if (!rawToken) return;
  sessions.delete(hashSessionToken(rawToken));
}

export function rotateSession(oldRawToken: string | undefined, userId: string) {
  revokeSessionByRawToken(oldRawToken);
  return createSession(userId);
}

// --- Sliding-window login rate limiter ---

const loginAttempts = new Map<string, number[]>();
const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_MAX_ATTEMPTS = 8;

export function checkLoginRateLimit(key: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const history = (loginAttempts.get(key) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
  loginAttempts.set(key, history);
  if (history.length >= RATE_MAX_ATTEMPTS) {
    const oldest = history[0];
    const retryAfterSec = Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - oldest)) / 1000));
    return { allowed: false, retryAfterSec };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export function recordFailedLogin(key: string): void {
  const now = Date.now();
  const history = (loginAttempts.get(key) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
  history.push(now);
  loginAttempts.set(key, history);
}

export function clearFailedLogins(key: string): void {
  loginAttempts.delete(key);
}

// --- Per-user AES-256-GCM BYOK secrets vault ---

function getSecretsFilePath(userId: string): string {
  return resolveInside(getUserDir(userId), 'secrets.enc.json');
}

export function loadUserSecrets(userId: string): { secrets: UserSecrets; updatedAt: string | null } {
  const filePath = getSecretsFilePath(userId);
  const envelope = readJsonFile<EncryptedVaultEnvelope>(filePath);
  if (!envelope) {
    return { secrets: {}, updatedAt: null };
  }
  const key = deriveUserVaultKey(getMasterVaultSecret(), userId);
  const secrets = decryptVaultPayload<UserSecrets>(envelope, key);
  return { secrets, updatedAt: envelope.updatedAt };
}

export function saveUserSecrets(userId: string, secrets: UserSecrets): string {
  const filePath = getSecretsFilePath(userId);
  const key = deriveUserVaultKey(getMasterVaultSecret(), userId);
  const envelope = encryptVaultPayload(secrets, key);
  writeJsonAtomic(filePath, envelope);
  return envelope.updatedAt;
}

export function getMaskedUserSecrets(userId: string): MaskedUserSecrets {
  const { secrets, updatedAt } = loadUserSecrets(userId);
  const envNvidiaCount = [process.env.NVIDIA_API_KEY, process.env.NVIDIA_API_KEY_2, process.env.NVIDIA_API_KEY_3].filter(
    (k) => Boolean(k?.trim())
  ).length;
  return {
    nvidiaApiKey: maskSecretValue(secrets.nvidiaApiKey),
    hasNvidiaApiKey: Boolean(secrets.nvidiaApiKey),
    nvidiaApiKey2: maskSecretValue(secrets.nvidiaApiKey2),
    hasNvidiaApiKey2: Boolean(secrets.nvidiaApiKey2),
    nvidiaApiKey3: maskSecretValue(secrets.nvidiaApiKey3),
    hasNvidiaApiKey3: Boolean(secrets.nvidiaApiKey3),
    envNvidiaCount,
    geminiApiKey: maskSecretValue(secrets.geminiApiKey),
    hasGeminiApiKey: Boolean(secrets.geminiApiKey),
    openaiApiKey: maskSecretValue(secrets.openaiApiKey),
    hasOpenaiApiKey: Boolean(secrets.openaiApiKey),
    anthropicApiKey: maskSecretValue(secrets.anthropicApiKey),
    hasAnthropicApiKey: Boolean(secrets.anthropicApiKey),
    customLlmUrl: secrets.customLlmUrl ?? '',
    customLlmApiKey: maskSecretValue(secrets.customLlmApiKey),
    hasCustomLlmApiKey: Boolean(secrets.customLlmApiKey),
    customLlmModel: secrets.customLlmModel ?? '',
    customLlmAllowLocal: Boolean(secrets.customLlmAllowLocal),
    searxngUrl: secrets.searxngUrl ?? '',
    searxngAllowLocal: Boolean(secrets.searxngAllowLocal),
    hasGoogleSearchKey: Boolean(secrets.googleSearchKey),
    googleSearchCx: secrets.googleSearchCx ?? '',
    hasBingApiKey: Boolean(secrets.bingApiKey),
    hasBraveApiKey: Boolean(secrets.braveApiKey),
    hasTavilyApiKey: Boolean(secrets.tavilyApiKey),
    wordpressUrl: secrets.wordpressUrl ?? '',
    wordpressUser: secrets.wordpressUser ?? '',
    hasWordpressAppPassword: Boolean(secrets.wordpressAppPassword),
    wordpressAllowLocal: Boolean(secrets.wordpressAllowLocal),
    hasHfApiKey: Boolean(secrets.hfApiKey || process.env.HF_TOKEN?.trim() || process.env.HF_API_KEY?.trim() || process.env.HUGGINGFACE_API_KEY?.trim()),
    hfModel: secrets.hfModel ?? process.env.HF_IMAGE_MODEL?.trim() ?? 'black-forest-labs/FLUX.1-schnell',
    hasCfAccountId: Boolean(secrets.cfAccountId || process.env.CLOUDFLARE_ACCOUNT_ID?.trim()),
    cfAccountId: secrets.cfAccountId ?? '',
    hasCfApiToken: Boolean(secrets.cfApiToken || process.env.CLOUDFLARE_API_TOKEN?.trim()),
    hasTogetherApiKey: Boolean(secrets.togetherApiKey || process.env.TOGETHER_API_KEY?.trim()),
    serverGeminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    serverOpenAiConfigured: Boolean(process.env.OPENAI_API_KEY?.trim()),
    serverAnthropicConfigured: Boolean(process.env.ANTHROPIC_API_KEY?.trim()),
    updatedAt,
  };
}

// --- Per-user Workspace storage ---

function getWorkspaceFilePath(userId: string): string {
  return resolveInside(getUserDir(userId), 'workspace.json');
}

export function createDefaultWorkspace(): UserWorkspace {
  const now = new Date().toISOString();
  const welcomeThreadId = `thr_${crypto.randomBytes(6).toString('hex')}`;
  return {
    version: 1,
    threads: [
      {
        id: welcomeThreadId,
        title: 'Welcome to Intensor',
        provider: 'gemini',
        model: '',
        systemPrompt: 'You are Intensor, a precise, concise engineering and research assistant.',
        folderId: null,
        pinned: true,
        autoTitle: true,
        messages: [
          {
            id: `msg_${crypto.randomBytes(6).toString('hex')}`,
            role: 'assistant',
            content:
              'Intensor v4.0.0 is ready with dynamic BYOK model syncing, zero hardcoded chat models, and precision streaming.\n\n**Get started**\n1. Open **Settings** (Vault & Sharing) to add your NVIDIA NIM pool keys (`_1`, `_2`, `_3`), OpenAI, Anthropic, Gemini, or custom OpenAI-compatible URL.\n2. Open the **Model Picker** in the composer to sync live chat models (14-day lime `NEW` badges, pinning, manual custom IDs).\n3. Try slash commands like `/plan`, `/resume`, `/compact`, or toggle **Search**, **Scrub PII**, **Architect**, and **Arena**.',
            provider: 'gemini',
            model: 'system',
            createdAt: now,
          },
        ],
        createdAt: now,
        updatedAt: now,
      },
    ],
    folders: [],
    memories: [],
    checkpoints: {},
    scratchpad: '',
    lockedCodingModel: null,
    documents: [],
    preferences: {
      theme: 'dark',
      fontScale: 'M',
      defaultProvider: 'gemini',
      defaultModel: '',
    },
    updatedAt: now,
  };
}

export function loadUserWorkspace(userId: string): UserWorkspace {
  const filePath = getWorkspaceFilePath(userId);
  const existing = readJsonFile<Partial<UserWorkspace>>(filePath);
  if (!existing || !Array.isArray(existing.threads)) {
    const fresh = createDefaultWorkspace();
    saveUserWorkspace(userId, fresh);
    return fresh;
  }
  return {
    version: 1,
    threads: existing.threads,
    folders: Array.isArray(existing.folders) ? existing.folders : [],
    memories: Array.isArray(existing.memories) ? existing.memories : [],
    checkpoints: existing.checkpoints && typeof existing.checkpoints === 'object' ? existing.checkpoints : {},
    scratchpad: typeof existing.scratchpad === 'string' ? existing.scratchpad : '',
    lockedCodingModel: existing.lockedCodingModel ?? null,
    documents: Array.isArray(existing.documents) ? existing.documents : [],
    preferences: existing.preferences ?? {
      theme: 'dark',
      fontScale: 'M',
      defaultProvider: 'gemini',
      defaultModel: '',
    },
    updatedAt: existing.updatedAt ?? new Date().toISOString(),
  };
}

export function saveUserWorkspace(userId: string, workspace: UserWorkspace): void {
  const filePath = getWorkspaceFilePath(userId);
  workspace.updatedAt = new Date().toISOString();
  writeJsonAtomic(filePath, workspace);
}

export function listPublicUsers(): PublicUser[] {
  const auth = loadAuthFile();
  return auth.users.map(toPublicUser);
}

export function isModeBEnabled(): boolean {
  const auth = loadAuthFile();
  return auth.modeBEnabled !== false;
}

export function setModeBEnabled(enabled: boolean): boolean {
  const auth = loadAuthFile();
  auth.modeBEnabled = Boolean(enabled);
  saveAuthFile(auth);
  return auth.modeBEnabled;
}

export function getWorkspaceRootForCheck(): string {
  return path.resolve('.');
}
