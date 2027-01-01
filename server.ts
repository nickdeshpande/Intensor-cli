import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import mammoth from 'mammoth';
import * as yaml from 'js-yaml';
import {
  DEFAULT_SETUP_EMAIL,
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  buildProviderCredentials,
  checkLoginRateLimit,
  claimInitialAdmin,
  clearFailedLogins,
  consumePendingTotp,
  createMemberUser,
  createSession,
  findUserById,
  getMaskedUserSecrets,
  getMasterVaultSecret,
  getSessionByRawToken,
  isModeBEnabled,
  isSetupClaimed,
  listPublicUsers,
  loadAuthFile,
  loadUserSecrets,
  loadUserWorkspace,
  recordFailedLogin,
  revokeSessionByRawToken,
  rotateSession,
  saveAuthFile,
  saveUserSecrets,
  saveUserWorkspace,
  setModeBEnabled,
  storePendingTotp,
  toPublicUser,
  touchUserLastLogin,
  verifyUserCredentials,
  type ChatMessage,
  type ChatThread,
  type MessageCitation,
  type MessageToolEvent,
  type ProviderId,
  type SessionRecord,
  type StoredUser,
  type UserSecrets,
} from './server/store.ts';
import {
  addCustomCatalogModel,
  getCachedCatalog,
  getPrunedCatalogModels,
  removeCustomCatalogModel,
  restorePrunedCatalogModel,
  syncModelCatalog,
  togglePinnedCatalogModel,
  type ChatProviderId,
} from './server/modelCatalog.ts';
import { streamChatCompletion, type StreamMessageInput, type StreamToolDefinition } from './server/chatStream.ts';
import { extractUrlText, runWebSearch } from './server/search.ts';
import { scrubPii } from './src/utils/piiScrubber.ts';
import { createTotpEnrollment, verifyTotpToken } from './server/cryptoAuth.ts';
import { logSecurityEvent, readRecentSecurityEvents } from './server/securityLog.ts';
import { safeFetch, validateOutboundUrl } from './server/ssrf.ts';
import {
  MAX_ZIP_ENTRIES,
  MAX_ZIP_UNCOMPRESSED_BYTES,
  buildCleanAppExportZip,
  buildWorkspaceBackupZip,
  inspectZipBuffer,
} from './server/zipUtils.ts';
import { createIntensorMcpServer } from './server/mcp.ts';
import {
  WP_BRIDGE_TOOL_NAMES,
  detectWordPressBuilders,
  executeWpBridgeTool,
  getWpBridgeToolDefinitions,
  isWpBridgeTool,
  listWpBackups,
} from './server/wpMcpBridge.ts';
import {
  MCP_MARKETPLACE_PRESETS,
  WebMcpSession,
  deleteMcpServer,
  listPublicMcpServers,
  loadUserMcpServers,
  testMcpServer,
  upsertMcpServer,
} from './server/mcpClient.ts';
import {
  createOAuthAuthorizationUrl,
  disconnectConnector,
  handleOAuthCallback,
  listPublicConnectors,
  saveConnectorConfig,
  type OAuthConnectorProvider,
} from './server/connectors.ts';
import { DATA_DIR, ROOT_DIR, resolveInside, writeJsonAtomic } from './server/paths.ts';
import {
  buildImageCredentialsFromSecrets,
  enhanceImagePrompt,
  generateWatermarkFreeImage,
} from './server/images.ts';
import {
  CURATED_PLUGIN_MARKETPLACE,
  enforceHardPolicyDefaults,
  importFromGitHubUrl,
  importFromUpload,
  loadAgentsStore,
  mergeImportedPack,
  saveAgentsStore,
  scanLocalMachineSkills,
  selectProgressiveSkills,
} from './server/agents.ts';
import {
  addDocumentToVault,
  deleteDocumentFromVault,
  formatRagContextBlock,
  listUserVaultFolders,
  queryKnowledgeVault,
} from './server/vault.ts';
import {
  deleteRecipe,
  loadRecipesStore,
  renderRecipePrompt,
  upsertRecipe,
} from './server/recipes.ts';
import {
  getUsageSummary,
  loadUsageStore,
  recordUsageEvent,
  saveUsageStore,
} from './server/usage.ts';

const PORT = Number(process.env.INTENSOR_PORT || process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

interface AuthenticatedRequest extends Request {
  session?: SessionRecord;
  user?: StoredUser;
  rawSessionToken?: string;
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

function isSecureRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim() === 'https') return true;
  return false;
}

function setSessionCookie(req: Request, res: Response, rawToken: string): void {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  const secureFlag = isSecureRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secureFlag}`
  );
}

function clearSessionCookie(req: Request, res: Response): void {
  const secureFlag = isSecureRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureFlag}`
  );
}

function getClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function safeCompareStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function attachSession(req: AuthenticatedRequest): void {
  const cookies = parseCookies(req.headers.cookie);
  const rawToken = cookies[SESSION_COOKIE_NAME];
  if (!rawToken) return;
  const session = getSessionByRawToken(rawToken);
  if (!session) return;
  const user = findUserById(session.userId);
  if (!user) {
    revokeSessionByRawToken(rawToken);
    return;
  }
  req.rawSessionToken = rawToken;
  req.session = session;
  req.user = user;
}

function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  attachSession(req);
  if (!req.session || !req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  next();
}

function requireCsrf(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.session) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  const headerToken = req.headers['x-intensor-csrf'];
  if (typeof headerToken !== 'string' || !safeCompareStrings(headerToken, req.session.csrfToken)) {
    logSecurityEvent('csrf.mismatch', 'warn', {
      actorId: req.user?.id,
      ip: getClientIp(req),
      details: { method: req.method, path: req.path },
    });
    res.status(403).json({ error: 'Invalid or missing CSRF token' });
    return;
  }
  next();
}

function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.user || req.user.role !== 'admin') {
    logSecurityEvent('authz.admin_denied', 'warn', {
      actorId: req.user?.id,
      ip: getClientIp(req),
      details: { method: req.method, path: req.path },
    });
    res.status(403).json({ error: 'Administrator permission required' });
    return;
  }
  next();
}

function estimateThreadTokens(messages: ChatMessage[]): number {
  return Math.ceil(messages.reduce((sum, m) => sum + (m.content?.length || 0), 0) / 4);
}

function extractMemoryCandidate(prompt: string): string | null {
  const match = /(?:^|[.!?\n]\s*)(?:remember that|please remember|always remember|always use|never use)\s+([^\n.!?]{6,140})/i.exec(
    prompt
  );
  if (!match) return null;
  return match[1].trim();
}

function buildCompactSummary(messages: ChatMessage[]): string {
  const bullets = messages.slice(0, -4).map((m) => {
    const role = m.role === 'user' ? 'User' : 'Assistant';
    const snippet = m.content.replace(/\s+/g, ' ').trim().slice(0, 180);
    return `- **${role}**: ${snippet}${m.content.length > 180 ? '…' : ''}`;
  });
  return `**Compacted conversation summary** (${messages.length - 4} earlier messages)\n\n${bullets.join('\n')}`;
}

function getEffectiveCredsForUser(userId: string) {
  const { secrets } = loadUserSecrets(userId);
  return buildProviderCredentials(secrets, true);
}

// --- Zod Validation Schemas ---

const ProviderEnum = z.enum(['nvidia', 'huggingface', 'openai', 'anthropic', 'gemini', 'custom']);

const SetupSchema = z
  .object({
    email: z.string().email().max(160),
    displayName: z.string().min(1).max(80),
    password: z.string().min(8).max(128),
    pin: z.string().regex(/^\d{4,8}$/).optional().or(z.literal('')),
    totpHandle: z.string().max(128).optional(),
    totpCode: z.string().max(16).optional(),
  })
  .strict();

const LoginSchema = z
  .object({
    email: z.string().email().max(160),
    password: z.string().max(128).optional(),
    pin: z.string().max(16).optional(),
    totpCode: z.string().max(16).optional(),
    recoveryCode: z.string().max(64).optional(),
  })
  .strict();

const TotpPreviewSchema = z.object({ email: z.string().email().max(160).optional() }).strict();
const TotpEnableSchema = z.object({ totpHandle: z.string().min(8).max(128), totpCode: z.string().regex(/^\d{6}$/) }).strict();

const CreateUserSchema = z
  .object({
    email: z.string().email().max(160),
    displayName: z.string().min(1).max(80),
    password: z.string().min(8).max(128),
    role: z.enum(['admin', 'member']),
  })
  .strict();

const PreferencesSchema = z
  .object({
    theme: z.enum(['dark', 'light']),
    fontScale: z.enum(['S', 'M', 'L']),
    defaultProvider: ProviderEnum,
    defaultModel: z.string().max(140),
    defaultEffort: z.enum(['low', 'med', 'high']).optional(),
    defaultTone: z.enum(['default', 'technical', 'executive', 'seo', 'concise']).optional(),
    autoTitle: z.boolean().optional(),
    enterToSend: z.boolean().optional(),
  })
  .strict();

const CreateThreadSchema = z
  .object({
    title: z.string().min(1).max(140).optional(),
    provider: ProviderEnum.optional(),
    model: z.string().max(140).optional(),
    systemPrompt: z.string().max(4000).optional(),
    folderId: z.string().max(80).nullable().optional(),
  })
  .strict();

const UpdateThreadSchema = z
  .object({
    title: z.string().min(1).max(140).optional(),
    provider: ProviderEnum.optional(),
    model: z.string().max(140).optional(),
    systemPrompt: z.string().max(4000).optional(),
    folderId: z.string().max(80).nullable().optional(),
    pinned: z.boolean().optional(),
    autoTitle: z.boolean().optional(),
  })
  .strict();

const BulkDeleteSchema = z.object({ ids: z.array(z.string().min(1).max(100)).min(1).max(200) }).strict();
const ForkThreadSchema = z.object({ upToMessageId: z.string().min(1).max(100).optional() }).strict();
const ArenaKeepSchema = z.object({ arenaGroupId: z.string().min(1).max(100), keepMessageId: z.string().min(1).max(100) }).strict();

const FolderSchema = z.object({ name: z.string().min(1).max(80), systemPrompt: z.string().max(4000).default('') }).strict();
const FolderUpdateSchema = z
  .object({ name: z.string().min(1).max(80).optional(), systemPrompt: z.string().max(4000).optional() })
  .strict();

const MemoryCreateSchema = z.object({ text: z.string().min(2).max(400) }).strict();
const ScratchpadSchema = z.object({ text: z.string().max(50000) }).strict();
const LockedModelSchema = z
  .object({
    lockedCodingModel: z.object({ provider: ProviderEnum, model: z.string().min(1).max(140) }).nullable(),
  })
  .strict();

const CustomModelSchema = z
  .object({ provider: ProviderEnum, id: z.string().min(1).max(180), name: z.string().max(120).optional() })
  .strict();
const RemoveCustomModelSchema = z.object({ provider: ProviderEnum, id: z.string().min(1).max(180) }).strict();
const PinModelSchema = z.object({ provider: ProviderEnum, id: z.string().min(1).max(180) }).strict();

const AttachmentSchema = z.object({
  name: z.string().min(1).max(180),
  mimeType: z.string().max(120),
  dataUrl: z.string().max(12 * 1024 * 1024),
  kind: z.enum(['image', 'text']),
});

const ChatStreamSchema = z
  .object({
    threadId: z.string().min(1).max(100),
    content: z.string().min(1).max(64000),
    provider: ProviderEnum,
    model: z.string().min(1).max(180),
    effort: z.enum(['low', 'med', 'high']).optional(),
    tone: z.enum(['default', 'technical', 'executive', 'seo', 'concise']).optional(),
    autoMode: z.boolean().optional(),
    searchEnabled: z.boolean().optional(),
    scrubPii: z.boolean().optional(),
    architectMode: z.boolean().optional(),
    planMode: z.boolean().optional(),
    enableTools: z.boolean().optional(),
    arenaGroupId: z.string().max(100).optional(),
    skipUserAppend: z.boolean().optional(),
    editFromMessageId: z.string().max(100).optional(),
    resumeCheckpointId: z.string().max(100).optional(),
    continueFromLast: z.boolean().optional(),
    attachments: z.array(AttachmentSchema).max(6).optional(),
  })
  .strict();

const FetchUrlSchema = z.object({ url: z.string().url().max(500), allowLocal: z.boolean().optional() }).strict();
const SearchSchema = z.object({ query: z.string().min(1).max(400), maxResults: z.number().int().min(1).max(10).optional() }).strict();

const VaultUpdateSchema = z
  .object({
    nvidiaApiKey: z.string().max(300).optional(),
    clearNvidiaApiKey: z.boolean().optional(),
    nvidiaApiKey2: z.string().max(300).optional(),
    clearNvidiaApiKey2: z.boolean().optional(),
    nvidiaApiKey3: z.string().max(300).optional(),
    clearNvidiaApiKey3: z.boolean().optional(),
    geminiApiKey: z.string().max(300).optional(),
    clearGeminiApiKey: z.boolean().optional(),
    openaiApiKey: z.string().max(300).optional(),
    clearOpenaiApiKey: z.boolean().optional(),
    anthropicApiKey: z.string().max(300).optional(),
    clearAnthropicApiKey: z.boolean().optional(),
    customLlmUrl: z.string().max(300).optional(),
    customLlmApiKey: z.string().max(300).optional(),
    clearCustomLlmApiKey: z.boolean().optional(),
    customLlmModel: z.string().max(140).optional(),
    customLlmAllowLocal: z.boolean().optional(),
    searxngUrl: z.string().max(300).optional(),
    searxngAllowLocal: z.boolean().optional(),
    googleSearchKey: z.string().max(300).optional(),
    clearGoogleSearchKey: z.boolean().optional(),
    googleSearchCx: z.string().max(160).optional(),
    bingApiKey: z.string().max(300).optional(),
    clearBingApiKey: z.boolean().optional(),
    braveApiKey: z.string().max(300).optional(),
    clearBraveApiKey: z.boolean().optional(),
    tavilyApiKey: z.string().max(300).optional(),
    clearTavilyApiKey: z.boolean().optional(),
    wordpressUrl: z.string().max(300).optional(),
    wordpressUser: z.string().max(120).optional(),
    wordpressAppPassword: z.string().max(300).optional(),
    clearWordpressAppPassword: z.boolean().optional(),
    wordpressAllowLocal: z.boolean().optional(),
    hfApiKey: z.string().max(300).optional(),
    clearHfApiKey: z.boolean().optional(),
    hfModel: z.string().max(160).optional(),
    cfAccountId: z.string().max(100).optional(),
    clearCfAccountId: z.boolean().optional(),
    cfApiToken: z.string().max(300).optional(),
    clearCfApiToken: z.boolean().optional(),
    togetherApiKey: z.string().max(300).optional(),
    clearTogetherApiKey: z.boolean().optional(),
  })
  .strict();

const TestUrlSchema = z.object({ url: z.string().url().max(300), allowLocal: z.boolean().optional() }).strict();
const ParseDocumentSchema = z.object({ filename: z.string().min(1).max(200), base64: z.string().min(1).max(40 * 1024 * 1024) }).strict();
const RestoreWorkspaceSchema = z.object({ base64: z.string().min(1).max(40 * 1024 * 1024) }).strict();

const RestoredWorkspaceSchema = z.object({
  version: z.literal(1).optional(),
  threads: z.array(z.any()).max(500),
  folders: z.array(z.any()).max(100).optional(),
  memories: z.array(z.any()).max(200).optional(),
  scratchpad: z.string().max(50000).optional(),
  documents: z.array(z.any()).max(200).default([]),
  preferences: PreferencesSchema.optional(),
});

async function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Zero-CDN strict CSP (includes media-src for Remotion player data buffer)
  app.use((_req, res, next) => {
    const csp = IS_PROD
      ? "default-src 'self'; font-src 'self' data:; img-src 'self' data: blob:; media-src 'self' data: blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'"
      : "default-src 'self'; font-src 'self' data:; img-src 'self' data: blob:; media-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'";
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
    next();
  });

  // 50mb limit on upload/import/stream routes
  app.use('/api/documents/parse', express.json({ limit: '50mb' }));
  app.use('/api/workspace/restore', express.json({ limit: '50mb' }));
  app.use('/api/chat/stream', express.json({ limit: '50mb' }));
  app.use('/api/agents/import/upload', express.json({ limit: '50mb' }));
  app.use('/api/knowledge-vault/upload', express.json({ limit: '50mb' }));
  app.use(express.json({ limit: '2mb' }));

  // Non-blocking bootstrap sync from admin .env providers
  setTimeout(() => {
    const envCreds = buildProviderCredentials({}, true);
    void syncModelCatalog('global-env', envCreds).catch(() => {});
  }, 800);

  // --- Health & Auth ---

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, name: 'Intensor', version: '4.0.0' });
  });

  app.get('/api/auth/status', (req: AuthenticatedRequest, res) => {
    const claimed = isSetupClaimed();
    attachSession(req);
    if (req.user && req.session) {
      res.json({
        claimed,
        defaultEmail: DEFAULT_SETUP_EMAIL,
        authenticated: true,
        user: toPublicUser(req.user),
        csrfToken: req.session.csrfToken,
      });
      return;
    }
    res.json({ claimed, defaultEmail: DEFAULT_SETUP_EMAIL, authenticated: false });
  });

  app.post('/api/auth/totp-preview', async (req: AuthenticatedRequest, res) => {
    const parsed = TotpPreviewSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request payload' });
      return;
    }
    const claimed = isSetupClaimed();
    attachSession(req);
    if (claimed && !req.user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const email = req.user ? req.user.email : parsed.data.email || DEFAULT_SETUP_EMAIL || 'admin@intensor.local';
    const enrollment = await createTotpEnrollment(email);
    const handle = crypto.randomBytes(16).toString('base64url');
    storePendingTotp(handle, enrollment.secret, email);
    res.json({ totpHandle: handle, qrDataUrl: enrollment.qrDataUrl, manualKey: enrollment.secret });
  });

  app.post('/api/auth/setup', async (req: AuthenticatedRequest, res) => {
    if (isSetupClaimed()) {
      res.status(409).json({ error: 'Workspace has already been claimed. Please sign in.' });
      return;
    }
    const parsed = SetupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Please provide a valid email, name, and password (at least 8 characters).' });
      return;
    }
    let totpSecret: string | undefined;
    if (parsed.data.totpHandle && parsed.data.totpCode?.trim()) {
      const pending = consumePendingTotp(parsed.data.totpHandle);
      if (!pending) {
        res.status(400).json({ error: 'Authenticator setup expired. Please regenerate the QR code.' });
        return;
      }
      totpSecret = pending.secret;
    }
    try {
      const { user, recoveryCode } = await claimInitialAdmin({
        email: parsed.data.email,
        displayName: parsed.data.displayName,
        password: parsed.data.password,
        pin: parsed.data.pin ? parsed.data.pin : undefined,
        totpSecret,
        totpCode: parsed.data.totpCode?.trim() || undefined,
      });
      const session = createSession(user.id);
      setSessionCookie(req, res, session.rawToken);
      res.status(201).json({ user, csrfToken: session.csrfToken, recoveryCode });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to complete setup' });
    }
  });

  app.post('/api/auth/login', async (req: AuthenticatedRequest, res) => {
    const parsed = LoginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid sign-in request.' });
      return;
    }
    const ip = getClientIp(req);
    const emailKey = parsed.data.email.trim().toLowerCase();
    const rateKey = `${ip}:${emailKey}`;
    const rate = checkLoginRateLimit(rateKey);
    if (!rate.allowed) {
      logSecurityEvent('auth.rate_limited', 'warn', { ip, details: { email: emailKey, retryAfterSec: rate.retryAfterSec } });
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({
        error: `Too many failed sign-in attempts. Try again in ${Math.ceil(rate.retryAfterSec / 60)} minute(s).`,
      });
      return;
    }
    const result = await verifyUserCredentials({
      email: parsed.data.email,
      password: parsed.data.password,
      pin: parsed.data.pin,
      totpCode: parsed.data.totpCode,
      recoveryCode: parsed.data.recoveryCode,
    });
    if (!result.ok) {
      recordFailedLogin(rateKey);
      logSecurityEvent('auth.login_failed', 'warn', { ip, details: { email: emailKey, reason: result.reason } });
      res.status(401).json({ error: result.reason });
      return;
    }
    clearFailedLogins(rateKey);
    touchUserLastLogin(result.user.id);
    const existingCookies = parseCookies(req.headers.cookie);
    const session = rotateSession(existingCookies[SESSION_COOKIE_NAME], result.user.id);
    setSessionCookie(req, res, session.rawToken);
    logSecurityEvent('auth.login_succeeded', 'info', { actorId: result.user.id, ip, details: { usedRecovery: result.usedRecovery } });
    res.json({
      user: toPublicUser(result.user),
      csrfToken: session.csrfToken,
      recoveryRotated: result.usedRecovery,
      newRecoveryCode: result.newRecoveryCode,
    });
  });

  app.post('/api/auth/logout', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    revokeSessionByRawToken(req.rawSessionToken);
    clearSessionCookie(req, res);
    logSecurityEvent('auth.logout', 'info', { actorId: req.user?.id, ip: getClientIp(req) });
    res.json({ ok: true });
  });

  app.post('/api/auth/totp/enable', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const parsed = TotpEnableSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide a valid 6-digit verification code.' });
      return;
    }
    const pending = consumePendingTotp(parsed.data.totpHandle);
    if (!pending || pending.email !== req.user!.email.toLowerCase()) {
      res.status(400).json({ error: 'Authenticator enrollment expired. Please regenerate the QR code.' });
      return;
    }
    if (!verifyTotpToken(pending.secret, parsed.data.totpCode)) {
      res.status(400).json({ error: 'Verification code did not match.' });
      return;
    }
    const auth = loadAuthFile();
    const target = auth.users.find((u) => u.id === req.user!.id);
    if (!target) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    target.totpSecret = pending.secret;
    target.totpEnabled = true;
    target.updatedAt = new Date().toISOString();
    saveAuthFile(auth);
    logSecurityEvent('auth.totp_enabled', 'info', { actorId: req.user!.id, ip: getClientIp(req) });
    res.json({ user: toPublicUser(target) });
  });

  // --- Admin ---

  app.get('/api/admin/users', requireAuth, requireAdmin, (_req, res) => {
    res.json({ users: listPublicUsers() });
  });

  app.post('/api/admin/users', requireAuth, requireCsrf, requireAdmin, async (req: AuthenticatedRequest, res) => {
    const parsed = CreateUserSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide valid email, name, role, and password (8+ chars).' });
      return;
    }
    try {
      const created = await createMemberUser({
        email: parsed.data.email,
        displayName: parsed.data.displayName,
        password: parsed.data.password,
        role: parsed.data.role,
        actorId: req.user!.id,
      });
      res.status(201).json(created);
    } catch (err: unknown) {
      res.status(409).json({ error: err instanceof Error ? err.message : 'Unable to create user' });
    }
  });

  app.get('/api/admin/security-log', requireAuth, requireAdmin, (req, res) => {
    const rawLimit = Number(req.query.limit ?? 50);
    res.json({ events: readRecentSecurityEvents(Number.isFinite(rawLimit) ? rawLimit : 50) });
  });

  // --- Dynamic Multi-Provider Model Catalog ---

  app.get('/api/models', requireAuth, (req: AuthenticatedRequest, res) => {
    const creds = getEffectiveCredsForUser(req.user!.id);
    const catalog = getCachedCatalog(req.user!.id, creds);
    res.json({ ...catalog, prunedModels: getPrunedCatalogModels() });
  });

  app.post('/api/models/sync', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const creds = getEffectiveCredsForUser(req.user!.id);
    const result = await syncModelCatalog(req.user!.id, creds);
    const full = getCachedCatalog(req.user!.id, creds);
    res.json({ ...full, syncErrors: result.errors, prunedModels: getPrunedCatalogModels() });
  });

  app.post('/api/models/custom', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const parsed = CustomModelSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide provider and valid model ID.' });
      return;
    }
    addCustomCatalogModel(parsed.data.provider as ChatProviderId, parsed.data.id, parsed.data.name);
    const creds = getEffectiveCredsForUser(req.user!.id);
    res.status(201).json({ ...getCachedCatalog(req.user!.id, creds), prunedModels: getPrunedCatalogModels() });
  });

  app.post('/api/models/remove', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const parsed = RemoveCustomModelSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide provider and model ID.' });
      return;
    }
    removeCustomCatalogModel(parsed.data.provider as ChatProviderId, parsed.data.id);
    const creds = getEffectiveCredsForUser(req.user!.id);
    res.json({ ...getCachedCatalog(req.user!.id, creds), prunedModels: getPrunedCatalogModels() });
  });

  app.post('/api/models/restore-pruned', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const parsed = RemoveCustomModelSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide provider and model ID.' });
      return;
    }
    restorePrunedCatalogModel(parsed.data.provider as ChatProviderId, parsed.data.id);
    const creds = getEffectiveCredsForUser(req.user!.id);
    res.json({ ...getCachedCatalog(req.user!.id, creds), prunedModels: getPrunedCatalogModels() });
  });

  app.post('/api/models/pin', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const parsed = PinModelSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide provider and model ID.' });
      return;
    }
    const { pinned } = togglePinnedCatalogModel(parsed.data.provider as ChatProviderId, parsed.data.id);
    const creds = getEffectiveCredsForUser(req.user!.id);
    res.json({ pinned, ...getCachedCatalog(req.user!.id, creds), prunedModels: getPrunedCatalogModels() });
  });

  // --- Precision SSE Streaming Endpoint (res.on('close'), NEVER req.on('close')) ---

  app.post('/api/chat/stream', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res: Response) => {
    const parsed = ChatStreamSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid stream request payload.' });
      return;
    }
    const data = parsed.data;
    const workspace = loadUserWorkspace(req.user!.id);
    const thread = workspace.threads.find((t) => t.id === data.threadId);
    if (!thread) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }

    const creds = getEffectiveCredsForUser(req.user!.id);

    // Optional PII scrubber
    let promptText = data.content;
    let piiRedactions = 0;
    if (data.scrubPii) {
      const scrubbed = scrubPii(promptText);
      promptText = scrubbed.text;
      piiRedactions = scrubbed.redactions;
    }

    // Inline edit & resend trims history from edited message onward
    if (data.editFromMessageId) {
      const idx = thread.messages.findIndex((m) => m.id === data.editFromMessageId);
      if (idx >= 0) {
        thread.messages = thread.messages.slice(0, idx);
      }
    }

    // Auto-memory extraction for durable preferences
    if (!data.skipUserAppend && !data.continueFromLast && !data.resumeCheckpointId) {
      const memCandidate = extractMemoryCandidate(promptText);
      if (memCandidate && !workspace.memories.some((m) => m.text.toLowerCase() === memCandidate.toLowerCase())) {
        workspace.memories.unshift({
          id: `mem_${crypto.randomBytes(4).toString('hex')}`,
          text: memCandidate,
          createdAt: new Date().toISOString(),
        });
        workspace.memories = workspace.memories.slice(0, 50);
      }
    }

    // Auto-compact warning/action at ~12k tokens
    let autoCompacted = false;
    if (estimateThreadTokens(thread.messages) >= 12000 && thread.messages.length > 6) {
      const summary = buildCompactSummary(thread.messages);
      thread.messages = [
        {
          id: `msg_${crypto.randomBytes(6).toString('hex')}`,
          role: 'system',
          content: summary,
          createdAt: new Date().toISOString(),
        },
        ...thread.messages.slice(-4),
      ];
      autoCompacted = true;
    }

    // Resume from checkpoint or append user message
    let resumePrefix = '';
    if (data.resumeCheckpointId) {
      const list = workspace.checkpoints[thread.id] ?? [];
      const cp = list.find((c) => c.id === data.resumeCheckpointId);
      if (cp) {
        resumePrefix = cp.partialContent;
        promptText = `Continue seamlessly from where you stopped. Already written:\n\n${cp.partialContent.slice(-1500)}`;
      }
    } else if (data.continueFromLast) {
      const lastAssistant = [...thread.messages].reverse().find((m) => m.role === 'assistant');
      if (lastAssistant) {
        resumePrefix = lastAssistant.content;
        promptText = `Continue seamlessly from where you stopped:\n\n${lastAssistant.content.slice(-1500)}`;
      }
    } else if (!data.skipUserAppend) {
      const userMsg: ChatMessage = {
        id: `msg_${crypto.randomBytes(6).toString('hex')}`,
        role: 'user',
        content: promptText,
        provider: data.provider,
        model: data.model,
        attachments: data.attachments,
        createdAt: new Date().toISOString(),
      };
      thread.messages.push(userMsg);
      if ((thread.autoTitle ?? true) && thread.title === 'New conversation') {
        thread.title = promptText.replace(/\s+/g, ' ').trim().slice(0, 56) || 'New conversation';
      }
    }

    thread.provider = data.provider;
    thread.model = data.model;
    thread.updatedAt = new Date().toISOString();
    saveUserWorkspace(req.user!.id, workspace);

    // Prepare SSE headers
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const writeSse = (payload: Record<string, unknown>) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    // Listen strictly to res.on('close') — NEVER req.on('close')
    const abortController = new AbortController();
    let clientDisconnected = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        clientDisconnected = true;
        abortController.abort(new Error('Client disconnected'));
      }
    });

    if (piiRedactions > 0) {
      writeSse({ type: 'warning', message: `Scrubbed ${piiRedactions} sensitive item(s) before sending.` });
    }
    if (autoCompacted) {
      writeSse({ type: 'warning', message: 'Auto-compacted earlier messages (~12k token threshold).' });
    }

    // Optional live web search citations
    let citations: MessageCitation[] = [];
    if (data.searchEnabled && !data.continueFromLast) {
      writeSse({ type: 'tool_start', name: 'web_search', argsPreview: promptText.slice(0, 80), step: 0 });
      const t0 = Date.now();
      citations = await runWebSearch(promptText, creds, 6);
      writeSse({ type: 'tool_done', name: 'web_search', step: 0, durationMs: Date.now() - t0 });
      if (citations.length > 0) {
        writeSse({ type: 'citations', citations });
      }
    }

    // Build effective system prompt (folder shared prompt + thread prompt + memories + tone/architect/plan)
    const folder = thread.folderId ? workspace.folders.find((f) => f.id === thread.folderId) : null;
    const systemParts: string[] = [];
    if (folder?.systemPrompt?.trim()) systemParts.push(`[Project Folder Context: ${folder.name}]\n${folder.systemPrompt.trim()}`);
    if (thread.systemPrompt.trim()) systemParts.push(thread.systemPrompt.trim());
    if (workspace.memories.length > 0) {
      systemParts.push(
        `User Preferences & Memory:\n${workspace.memories
          .slice(0, 12)
          .map((m) => `- ${m.text}`)
          .join('\n')}`
      );
    }
    const toneMap: Record<string, string> = {
      technical: 'Respond in a precise, deeply technical engineering tone.',
      executive: 'Respond concisely with executive clarity, trade-offs, and key decisions first.',
      seo: 'Optimize headings, structure, scannability, and clear keyword phrasing for SEO readers.',
      concise: 'Be brief, direct, and minimal. Omit filler.',
    };
    if (data.tone && toneMap[data.tone]) systemParts.push(toneMap[data.tone]);
    if (data.architectMode) {
      systemParts.push(
        'ARCHITECT MODE: Do NOT write implementation code. Produce a structured PRD/TRD, architecture diagrams (text/mermaid), risks, and testable acceptance criteria.'
      );
    }
    if (data.planMode) {
      systemParts.push('PLAN MODE: Present a step-by-step ordered execution plan with clear risks and verification gates before acting.');
    }
    // Context-aware progressive skills injection (strictly budgeted)
    const agentsStore = loadAgentsStore();
    const matchedSkills = selectProgressiveSkills(agentsStore.skills, promptText, 2400);
    if (matchedSkills.length > 0) {
      systemParts.push(
        `Active Progressive Skills:\n${matchedSkills
          .map((s) => `### ${s.name}\n${s.content.slice(0, 1200)}`)
          .join('\n\n')}`
      );
    }
    const activeAgents = agentsStore.agents.filter((a) => a.active);
    if (activeAgents.length > 0) {
      systemParts.push(
        `Agent Policy Boundaries (${activeAgents[0].name}, mode=${activeAgents[0].policy.mode}): Never touch forbidden paths (${activeAgents[0].policy.forbiddenPaths.join(', ')}).`
      );
    }

    // Zero-DB local Knowledge Vault BM25 RAG (inside <untrusted_reference_docs>)
    const ragHits = queryKnowledgeVault(req.user!.id, folder?.name ?? thread.folderId ?? undefined, promptText, 4);
    if (ragHits.length > 0) {
      systemParts.push(formatRagContextBlock(ragHits));
      for (const h of ragHits) {
        citations.push({
          index: citations.length + 1,
          title: `${h.docName} (#${h.chunkIndex + 1})`,
          url: `vault://${encodeURIComponent(h.docName)}`,
          snippet: h.text.slice(0, 220),
          source: 'Knowledge Vault',
        });
      }
      writeSse({ type: 'citations', citations });
    }

    if (citations.length > 0) {
      systemParts.push(
        `Citations available (cite inline using [1], [2], etc.):\n${citations
          .map((c) => `[${c.index}] ${c.title} (${c.url})\n${c.snippet}`)
          .join('\n\n')}`
      );
    }

    const streamMessages: StreamMessageInput[] = thread.messages.map((m) => ({
      role: m.role === 'system' ? 'system' : m.role,
      content: m.content,
      attachments: m.attachments,
    }));

    // Safe built-in MCP + WordPress Bridge tool definitions for 10-step loop (when enabled or autoMode)
    const { secrets: userSecretsForTools } = loadUserSecrets(req.user!.id);
    const wpBridgeReady = Boolean(
      userSecretsForTools.wordpressUrl?.trim() &&
        userSecretsForTools.wordpressUser?.trim() &&
        userSecretsForTools.wordpressAppPassword?.trim()
    );
    const rawToolList: StreamToolDefinition[] = [
      {
        type: 'function',
        function: {
          name: 'intensor_status',
          description: 'Returns local Intensor workspace status and thread count.',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
      },
      {
        type: 'function',
        function: {
          name: 'intensor_web_search',
          description: 'Searches the live web and returns cited snippets.',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string', description: 'Search query' } },
            required: ['query'],
          },
        },
      },
      ...(wpBridgeReady ? getWpBridgeToolDefinitions() : []),
    ];
    const allowedToolSet =
      activeAgents.length > 0 && activeAgents[0].policy.allowedTools.length > 0
        ? new Set(activeAgents[0].policy.allowedTools)
        : null;
    const promptWantsMcp = /\b(playwright|screenshot|browser|navigate|click|filesystem|mcp)\b/i.test(promptText);
    const shouldUseTools = Boolean(data.enableTools || data.autoMode || promptWantsMcp);
    const webMcpSession = new WebMcpSession();

    const toolEvents: MessageToolEvent[] = [];
    let partialContent = '';
    let partialReasoning = '';

    try {
      let mcpTools: StreamToolDefinition[] | undefined;
      if (shouldUseTools) {
        const connected = await webMcpSession.connectEnabled(req.user!.id, getMasterVaultSecret(), abortController.signal);
        const combined = [...rawToolList, ...webMcpSession.getToolDefinitions()];
        mcpTools = combined.filter(
          (t) => !allowedToolSet || allowedToolSet.has(t.function.name) || allowedToolSet.has('*')
        );
        if (connected.servers > 0) {
          writeSse({
            type: 'warning',
            message: `MCP active: ${connected.servers} server(s) · ${connected.tools} tool(s)`,
          });
        }
      }
      await streamChatCompletion({
        provider: data.provider,
        model: data.model,
        systemPrompt: systemParts.join('\n\n'),
        messages: streamMessages,
        creds,
        effort: data.effort,
        temperature: data.tone === 'technical' || data.tone === 'concise' ? 0.2 : 0.6,
        tools: mcpTools,
        executeTool: async (name, args, signal) => {
          if (allowedToolSet && !allowedToolSet.has(name) && !allowedToolSet.has('*')) {
            return JSON.stringify({ error: `Tool "${name}" blocked by agent policy.` });
          }
          if (name === 'intensor_status') {
            return JSON.stringify({
              app: 'Intensor',
              version: '4.0.0',
              threadCount: workspace.threads.length,
              folderCount: workspace.folders.length,
              wpBridgeReady,
            });
          }
          if (name === 'intensor_web_search' && typeof args.query === 'string') {
            if (signal.aborted) throw new Error('Tool aborted');
            const rows = await runWebSearch(args.query, creds, 4);
            citations = [...citations, ...rows.map((r, i) => ({ ...r, index: citations.length + i + 1 }))];
            writeSse({ type: 'citations', citations });
            return JSON.stringify(rows);
          }
          if (isWpBridgeTool(name)) {
            if (signal.aborted) throw new Error('Tool aborted');
            return await executeWpBridgeTool(
              req.user!.id,
              {
                url: userSecretsForTools.wordpressUrl ?? '',
                username: userSecretsForTools.wordpressUser ?? '',
                appPassword: userSecretsForTools.wordpressAppPassword ?? '',
                allowLocal: Boolean(userSecretsForTools.wordpressAllowLocal),
              },
              name,
              args
            );
          }
          if (webMcpSession.hasTool(name)) {
            if (signal.aborted) throw new Error('Tool aborted');
            return await webMcpSession.callTool(name, args);
          }
          return JSON.stringify({ error: `Unknown tool: ${name}` });
        },
        signal: abortController.signal,
        onEvent: (ev) => {
          if (ev.type === 'content') partialContent += ev.delta;
          if (ev.type === 'reasoning') partialReasoning += ev.delta;
          if (ev.type === 'tool_start') {
            toolEvents.push({ name: ev.name, step: ev.step, status: 'running', argsPreview: ev.argsPreview });
          }
          if (ev.type === 'tool_done') {
            const match = toolEvents.find((t) => t.name === ev.name && t.step === ev.step);
            if (match) {
              match.status = 'done';
              match.durationMs = ev.durationMs;
            }
          }
          if (ev.type === 'done') {
            const finalText = resumePrefix ? `${resumePrefix}\n\n${ev.content}` : ev.content;
            const assistantMsg: ChatMessage = {
              id: `msg_${crypto.randomBytes(6).toString('hex')}`,
              role: 'assistant',
              content: finalText,
              reasoning: ev.reasoning || undefined,
              promotedReasoning: ev.promotedReasoning || undefined,
              provider: ev.provider,
              model: ev.model,
              citations: citations.length > 0 ? citations : undefined,
              toolEvents: toolEvents.length > 0 ? toolEvents : undefined,
              arenaGroupId: data.arenaGroupId,
              metrics: {
                latencyMs: ev.latencyMs,
                ttftMs: ev.ttftMs,
                outputTokens: ev.outputTokens,
                tokPerSec: ev.tokPerSec,
                estimatedCostUsd: ev.estimatedCostUsd,
              },
              createdAt: new Date().toISOString(),
            };
            const freshWs = loadUserWorkspace(req.user!.id);
            const targetThread = freshWs.threads.find((t) => t.id === thread.id);
            if (targetThread) {
              targetThread.messages.push(assistantMsg);
              targetThread.updatedAt = assistantMsg.createdAt;
              saveUserWorkspace(req.user!.id, freshWs);
            }
            const usageRecorded = recordUsageEvent({
              userId: req.user!.id,
              threadId: thread.id,
              provider: ev.provider,
              model: ev.model,
              inputTokens: Math.max(1, Math.ceil((systemParts.join('').length + promptText.length) / 4)),
              outputTokens: ev.outputTokens,
            });
            assistantMsg.metrics = {
              ...assistantMsg.metrics!,
              estimatedCostUsd: usageRecorded.entry.costUsd,
            };
            const freshWs2 = loadUserWorkspace(req.user!.id);
            const t2 = freshWs2.threads.find((t) => t.id === thread.id);
            if (t2) {
              const last = t2.messages[t2.messages.length - 1];
              if (last && last.id === assistantMsg.id) {
                last.metrics = assistantMsg.metrics;
                saveUserWorkspace(req.user!.id, freshWs2);
              }
            }
            writeSse({
              type: 'done',
              message: assistantMsg,
              threadTitle: targetThread?.title ?? thread.title,
              memories: freshWs.memories,
              threadCostUsd: usageRecorded.summary.byThread[thread.id] ?? 0,
              dailyExceeded: usageRecorded.summary.dailyExceeded,
              monthlyExceeded: usageRecorded.summary.monthlyExceeded,
            });
            return;
          }
          writeSse(ev as unknown as Record<string, unknown>);
        },
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Streaming failed';
      // Save checkpoint if partial output was emitted before error/disconnect
      if (partialContent.trim() || partialReasoning.trim()) {
        const freshWs = loadUserWorkspace(req.user!.id);
        const cpId = `cp_${crypto.randomBytes(5).toString('hex')}`;
        const list = freshWs.checkpoints[thread.id] ?? [];
        list.unshift({
          id: cpId,
          threadId: thread.id,
          partialContent: resumePrefix ? `${resumePrefix}\n\n${partialContent}` : partialContent,
          partialReasoning,
          provider: data.provider,
          model: data.model,
          createdAt: new Date().toISOString(),
        });
        freshWs.checkpoints[thread.id] = list.slice(0, 10);
        saveUserWorkspace(req.user!.id, freshWs);
        if (!clientDisconnected) {
          writeSse({ type: 'checkpoint', checkpointId: cpId });
        }
      }
      if (!clientDisconnected) {
        logSecurityEvent('stream.failed', 'warn', { actorId: req.user!.id, details: { provider: data.provider, error: msg } });
        writeSse({ type: 'error', error: msg });
      }
    } finally {
      await webMcpSession.closeAll();
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // --- Checkpoints, Fetch URL & Live Web Search ---

  app.get('/api/checkpoints/:threadId', requireAuth, (req: AuthenticatedRequest, res) => {
    const workspace = loadUserWorkspace(req.user!.id);
    const list = workspace.checkpoints[req.params.threadId] ?? [];
    res.json({ checkpoints: list });
  });

  app.post('/api/fetch-url', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const parsed = FetchUrlSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide a valid http/https URL.' });
      return;
    }
    try {
      const extracted = await extractUrlText(parsed.data.url, Boolean(parsed.data.allowLocal));
      res.json(extracted);
    } catch (err: unknown) {
      logSecurityEvent('fetch_url.blocked_or_failed', 'warn', {
        actorId: req.user!.id,
        details: { url: parsed.data.url, reason: err instanceof Error ? err.message : 'Blocked' },
      });
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to fetch URL' });
    }
  });

  app.post('/api/search', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const parsed = SearchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide a search query.' });
      return;
    }
    const creds = getEffectiveCredsForUser(req.user!.id);
    const citations = await runWebSearch(parsed.data.query, creds, parsed.data.maxResults ?? 6);
    res.json({ citations });
  });

  // --- Workspace, Threads, Folders, Memories, Scratchpad, Lock ---

  app.get('/api/workspace', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ workspace: loadUserWorkspace(req.user!.id) });
  });

  app.put('/api/workspace/preferences', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const parsed = PreferencesSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid preferences payload' });
      return;
    }
    const workspace = loadUserWorkspace(req.user!.id);
    workspace.preferences = parsed.data;
    saveUserWorkspace(req.user!.id, workspace);
    res.json({ preferences: workspace.preferences });
  });

  app.put('/api/workspace/scratchpad', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const parsed = ScratchpadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid scratchpad payload' });
      return;
    }
    const workspace = loadUserWorkspace(req.user!.id);
    workspace.scratchpad = parsed.data.text;
    saveUserWorkspace(req.user!.id, workspace);
    res.json({ ok: true });
  });

  app.put('/api/workspace/locked-model', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const parsed = LockedModelSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid locked model payload' });
      return;
    }
    const workspace = loadUserWorkspace(req.user!.id);
    workspace.lockedCodingModel = parsed.data.lockedCodingModel;
    saveUserWorkspace(req.user!.id, workspace);
    res.json({ lockedCodingModel: workspace.lockedCodingModel });
  });

  app.post('/api/folders', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const parsed = FolderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide a folder name.' });
      return;
    }
    const workspace = loadUserWorkspace(req.user!.id);
    const folder = {
      id: `fld_${crypto.randomBytes(5).toString('hex')}`,
      name: parsed.data.name.trim(),
      systemPrompt: parsed.data.systemPrompt,
      createdAt: new Date().toISOString(),
    };
    workspace.folders.push(folder);
    saveUserWorkspace(req.user!.id, workspace);
    res.status(201).json({ folder });
  });

  app.patch('/api/folders/:id', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const parsed = FolderUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid folder update.' });
      return;
    }
    const workspace = loadUserWorkspace(req.user!.id);
    const folder = workspace.folders.find((f) => f.id === req.params.id);
    if (!folder) {
      res.status(404).json({ error: 'Folder not found.' });
      return;
    }
    if (parsed.data.name !== undefined) folder.name = parsed.data.name.trim();
    if (parsed.data.systemPrompt !== undefined) folder.systemPrompt = parsed.data.systemPrompt;
    saveUserWorkspace(req.user!.id, workspace);
    res.json({ folder });
  });

  app.delete('/api/folders/:id', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const workspace = loadUserWorkspace(req.user!.id);
    workspace.folders = workspace.folders.filter((f) => f.id !== req.params.id);
    for (const t of workspace.threads) {
      if (t.folderId === req.params.id) t.folderId = null;
    }
    saveUserWorkspace(req.user!.id, workspace);
    res.json({ ok: true });
  });

  app.post('/api/memory', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const parsed = MemoryCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide a memory rule.' });
      return;
    }
    const workspace = loadUserWorkspace(req.user!.id);
    const memory = { id: `mem_${crypto.randomBytes(4).toString('hex')}`, text: parsed.data.text.trim(), createdAt: new Date().toISOString() };
    workspace.memories.unshift(memory);
    saveUserWorkspace(req.user!.id, workspace);
    res.status(201).json({ memory, memories: workspace.memories });
  });

  app.delete('/api/memory/:id', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const workspace = loadUserWorkspace(req.user!.id);
    workspace.memories = workspace.memories.filter((m) => m.id !== req.params.id);
    saveUserWorkspace(req.user!.id, workspace);
    res.json({ memories: workspace.memories });
  });

  app.post('/api/threads', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const parsed = CreateThreadSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid thread payload' });
      return;
    }
    const workspace = loadUserWorkspace(req.user!.id);
    const now = new Date().toISOString();
    const thread: ChatThread = {
      id: `thr_${crypto.randomBytes(6).toString('hex')}`,
      title: parsed.data.title?.trim() || 'New conversation',
      provider: (parsed.data.provider ?? workspace.preferences.defaultProvider ?? 'gemini') as ProviderId,
      model: parsed.data.model?.trim() ?? workspace.preferences.defaultModel ?? '',
      systemPrompt: parsed.data.systemPrompt ?? 'You are Intensor, a precise, concise engineering and research assistant.',
      folderId: parsed.data.folderId ?? null,
      pinned: false,
      autoTitle: true,
      messages: [],
      createdAt: now,
      updatedAt: now,
    };
    workspace.threads.unshift(thread);
    saveUserWorkspace(req.user!.id, workspace);
    res.status(201).json({ thread });
  });

  app.post('/api/threads/bulk-delete', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const parsed = BulkDeleteSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide thread IDs to delete.' });
      return;
    }
    const workspace = loadUserWorkspace(req.user!.id);
    const removeSet = new Set(parsed.data.ids);
    workspace.threads = workspace.threads.filter((t) => !removeSet.has(t.id));
    for (const id of removeSet) delete workspace.checkpoints[id];
    saveUserWorkspace(req.user!.id, workspace);
    res.json({ ok: true, threads: workspace.threads });
  });

  app.patch('/api/threads/:id', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const parsed = UpdateThreadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid thread update payload' });
      return;
    }
    const workspace = loadUserWorkspace(req.user!.id);
    const thread = workspace.threads.find((t) => t.id === req.params.id);
    if (!thread) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    if (parsed.data.title !== undefined) thread.title = parsed.data.title.trim();
    if (parsed.data.provider !== undefined) thread.provider = parsed.data.provider as ProviderId;
    if (parsed.data.model !== undefined) thread.model = parsed.data.model.trim();
    if (parsed.data.systemPrompt !== undefined) thread.systemPrompt = parsed.data.systemPrompt;
    if (parsed.data.folderId !== undefined) thread.folderId = parsed.data.folderId;
    if (parsed.data.pinned !== undefined) thread.pinned = parsed.data.pinned;
    if (parsed.data.autoTitle !== undefined) thread.autoTitle = parsed.data.autoTitle;
    thread.updatedAt = new Date().toISOString();
    saveUserWorkspace(req.user!.id, workspace);
    res.json({ thread });
  });

  app.delete('/api/threads/:id', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const workspace = loadUserWorkspace(req.user!.id);
    workspace.threads = workspace.threads.filter((t) => t.id !== req.params.id);
    delete workspace.checkpoints[req.params.id];
    saveUserWorkspace(req.user!.id, workspace);
    res.json({ ok: true });
  });

  app.post('/api/threads/:id/fork', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const parsed = ForkThreadSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid fork payload' });
      return;
    }
    const workspace = loadUserWorkspace(req.user!.id);
    const source = workspace.threads.find((t) => t.id === req.params.id);
    if (!source) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    let slice = source.messages;
    if (parsed.data.upToMessageId) {
      const idx = source.messages.findIndex((m) => m.id === parsed.data.upToMessageId);
      if (idx >= 0) slice = source.messages.slice(0, idx + 1);
    }
    const now = new Date().toISOString();
    const forked: ChatThread = {
      ...source,
      id: `thr_${crypto.randomBytes(6).toString('hex')}`,
      title: `${source.title} (Fork)`,
      pinned: false,
      messages: slice.map((m) => ({ ...m, id: `msg_${crypto.randomBytes(6).toString('hex')}` })),
      createdAt: now,
      updatedAt: now,
    };
    workspace.threads.unshift(forked);
    saveUserWorkspace(req.user!.id, workspace);
    res.status(201).json({ thread: forked });
  });

  app.post('/api/threads/:id/compact', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const workspace = loadUserWorkspace(req.user!.id);
    const thread = workspace.threads.find((t) => t.id === req.params.id);
    if (!thread) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    if (thread.messages.length <= 4) {
      res.json({ thread, compacted: false });
      return;
    }
    const summary = buildCompactSummary(thread.messages);
    thread.messages = [
      {
        id: `msg_${crypto.randomBytes(6).toString('hex')}`,
        role: 'system',
        content: summary,
        createdAt: new Date().toISOString(),
      },
      ...thread.messages.slice(-4),
    ];
    thread.updatedAt = new Date().toISOString();
    saveUserWorkspace(req.user!.id, workspace);
    res.json({ thread, compacted: true });
  });

  app.post('/api/threads/:id/arena-keep', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const parsed = ArenaKeepSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid arena selection payload' });
      return;
    }
    const workspace = loadUserWorkspace(req.user!.id);
    const thread = workspace.threads.find((t) => t.id === req.params.id);
    if (!thread) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    thread.messages = thread.messages
      .filter((m) => m.arenaGroupId !== parsed.data.arenaGroupId || m.id === parsed.data.keepMessageId)
      .map((m) => (m.id === parsed.data.keepMessageId ? { ...m, arenaGroupId: undefined } : m));
    thread.updatedAt = new Date().toISOString();
    saveUserWorkspace(req.user!.id, workspace);
    res.json({ thread });
  });

  // --- Vault (Per-user AES-256-GCM BYOK + auto-sync on save) ---

  app.get('/api/vault', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ vault: getMaskedUserSecrets(req.user!.id) });
  });

  app.put('/api/vault', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const parsed = VaultUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid vault configuration payload' });
      return;
    }
    const { secrets } = loadUserSecrets(req.user!.id);
    const next: UserSecrets = { ...secrets };
    const data = parsed.data;

    const urlChecks: Array<[string | undefined, boolean, string]> = [
      [data.customLlmUrl, Boolean(data.customLlmAllowLocal ?? next.customLlmAllowLocal), 'Custom LLM URL'],
      [data.searxngUrl, Boolean(data.searxngAllowLocal ?? next.searxngAllowLocal), 'SearXNG URL'],
      [data.wordpressUrl, Boolean(data.wordpressAllowLocal ?? next.wordpressAllowLocal), 'WordPress URL'],
    ];
    for (const [urlValue, allowLocal, label] of urlChecks) {
      if (urlValue && urlValue.trim().length > 0) {
        try {
          await validateOutboundUrl(urlValue.trim(), { allowLocal });
        } catch (err: unknown) {
          res.status(400).json({ error: `${label} rejected: ${err instanceof Error ? err.message : 'Invalid URL'}` });
          return;
        }
      }
    }

    const secretPairs: Array<[keyof UserSecrets, keyof typeof data, keyof typeof data]> = [
      ['nvidiaApiKey', 'nvidiaApiKey', 'clearNvidiaApiKey'],
      ['nvidiaApiKey2', 'nvidiaApiKey2', 'clearNvidiaApiKey2'],
      ['nvidiaApiKey3', 'nvidiaApiKey3', 'clearNvidiaApiKey3'],
      ['geminiApiKey', 'geminiApiKey', 'clearGeminiApiKey'],
      ['openaiApiKey', 'openaiApiKey', 'clearOpenaiApiKey'],
      ['anthropicApiKey', 'anthropicApiKey', 'clearAnthropicApiKey'],
      ['customLlmApiKey', 'customLlmApiKey', 'clearCustomLlmApiKey'],
      ['googleSearchKey', 'googleSearchKey', 'clearGoogleSearchKey'],
      ['bingApiKey', 'bingApiKey', 'clearBingApiKey'],
      ['braveApiKey', 'braveApiKey', 'clearBraveApiKey'],
      ['tavilyApiKey', 'tavilyApiKey', 'clearTavilyApiKey'],
      ['wordpressAppPassword', 'wordpressAppPassword', 'clearWordpressAppPassword'],
      ['hfApiKey', 'hfApiKey', 'clearHfApiKey'],
      ['cfApiToken', 'cfApiToken', 'clearCfApiToken'],
      ['togetherApiKey', 'togetherApiKey', 'clearTogetherApiKey'],
    ];
    for (const [targetKey, valueKey, clearKey] of secretPairs) {
      if (data[clearKey]) delete next[targetKey];
      else if (typeof data[valueKey] === 'string' && (data[valueKey] as string).trim()) {
        (next as Record<string, unknown>)[targetKey] = (data[valueKey] as string).trim();
      }
    }

    if (data.customLlmUrl !== undefined) next.customLlmUrl = data.customLlmUrl.trim();
    if (data.customLlmModel !== undefined) next.customLlmModel = data.customLlmModel.trim();
    if (data.customLlmAllowLocal !== undefined) next.customLlmAllowLocal = data.customLlmAllowLocal;
    if (data.searxngUrl !== undefined) next.searxngUrl = data.searxngUrl.trim();
    if (data.searxngAllowLocal !== undefined) next.searxngAllowLocal = data.searxngAllowLocal;
    if (data.googleSearchCx !== undefined) next.googleSearchCx = data.googleSearchCx.trim();
    if (data.wordpressUrl !== undefined) next.wordpressUrl = data.wordpressUrl.trim();
    if (data.wordpressUser !== undefined) next.wordpressUser = data.wordpressUser.trim();
    if (data.wordpressAllowLocal !== undefined) next.wordpressAllowLocal = data.wordpressAllowLocal;
    if (data.hfModel !== undefined) next.hfModel = data.hfModel.trim();
    if (data.clearCfAccountId) delete next.cfAccountId;
    else if (data.cfAccountId !== undefined && data.cfAccountId.trim()) next.cfAccountId = data.cfAccountId.trim();

    saveUserSecrets(req.user!.id, next);
    logSecurityEvent('vault.updated', 'info', { actorId: req.user!.id, ip: getClientIp(req) });

    // Auto-sync live model catalog whenever vault keys change
    const creds = buildProviderCredentials(next, true);
    const synced = await syncModelCatalog(req.user!.id, creds).catch(() => null);

    res.json({
      vault: getMaskedUserSecrets(req.user!.id),
      catalogSynced: Boolean(synced),
      modelCount: synced?.models.length ?? 0,
    });
  });

  app.post('/api/vault/test-url', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const parsed = TestUrlSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide a valid http/https URL.' });
      return;
    }
    try {
      const response = await safeFetch(parsed.data.url, {
        method: 'GET',
        allowLocal: Boolean(parsed.data.allowLocal),
        timeoutMs: 6000,
      });
      res.json({ ok: true, status: response.status, url: parsed.data.url });
    } catch (err: unknown) {
      logSecurityEvent('ssrf.blocked_or_failed', 'warn', {
        actorId: req.user!.id,
        ip: getClientIp(req),
        details: { url: parsed.data.url, reason: err instanceof Error ? err.message : 'Blocked' },
      });
      res.status(400).json({ error: err instanceof Error ? err.message : 'Endpoint check failed' });
    }
  });

  // --- Document Lab ---

  app.post('/api/documents/parse', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const parsed = ParseDocumentSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid document upload payload.' });
      return;
    }
    const rawName = path.basename(parsed.data.filename).slice(0, 180);
    const ext = path.extname(rawName).toLowerCase();
    const buffer = Buffer.from(parsed.data.base64, 'base64');
    if (buffer.length > MAX_ZIP_UNCOMPRESSED_BYTES) {
      res.status(413).json({ error: 'File exceeds the 15 MB safety limit.' });
      return;
    }
    try {
      let preview = '';
      let kind: 'docx' | 'yaml' | 'md' | 'txt' = 'txt';
      if (ext === '.docx') {
        await inspectZipBuffer(buffer, { maxEntries: MAX_ZIP_ENTRIES, maxBytes: MAX_ZIP_UNCOMPRESSED_BYTES });
        const extracted = await mammoth.extractRawText({ buffer });
        preview = extracted.value.slice(0, 16000);
        kind = 'docx';
      } else if (ext === '.yaml' || ext === '.yml') {
        const parsedYaml = yaml.load(buffer.toString('utf8'), { schema: yaml.JSON_SCHEMA });
        preview = JSON.stringify(parsedYaml, null, 2).slice(0, 16000);
        kind = 'yaml';
      } else if (ext === '.md') {
        preview = buffer.toString('utf8').slice(0, 16000);
        kind = 'md';
      } else if (ext === '.txt' || ext === '.csv' || ext === '.json' || ext === '.ts' || ext === '.js' || ext === '.py' || ext === '.pdf') {
        preview =
          ext === '.pdf'
            ? `[PDF uploaded: ${rawName}, ${buffer.length} bytes. Extract text or attach to a multimodal model.]`
            : buffer.toString('utf8').slice(0, 16000);
        kind = 'txt';
      } else {
        res.status(400).json({ error: 'Supported document formats: .docx, .yaml, .yml, .md, .txt, .csv, .pdf, code files.' });
        return;
      }
      const workspace = loadUserWorkspace(req.user!.id);
      const docRecord = {
        id: `doc_${crypto.randomBytes(6).toString('hex')}`,
        name: rawName,
        kind,
        sizeBytes: buffer.length,
        preview,
        createdAt: new Date().toISOString(),
      };
      workspace.documents.unshift(docRecord);
      if (workspace.documents.length > 50) workspace.documents = workspace.documents.slice(0, 50);
      saveUserWorkspace(req.user!.id, workspace);
      res.status(201).json({ document: docRecord });
    } catch (err: unknown) {
      logSecurityEvent('document.parse_rejected', 'warn', {
        actorId: req.user!.id,
        details: { filename: rawName, reason: err instanceof Error ? err.message : 'Parse error' },
      });
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to parse document' });
    }
  });

  app.delete('/api/documents/:id', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const workspace = loadUserWorkspace(req.user!.id);
    workspace.documents = workspace.documents.filter((d) => d.id !== req.params.id);
    saveUserWorkspace(req.user!.id, workspace);
    res.json({ ok: true });
  });

  // --- Mode A Export & Workspace Backup / Restore ---

  app.get('/api/export/clean-app', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res) => {
    try {
      const zipBuffer = await buildCleanAppExportZip(ROOT_DIR);
      logSecurityEvent('export.clean_app', 'info', { actorId: req.user!.id, ip: getClientIp(req), details: { bytes: zipBuffer.length } });
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="intensor-v4.0.0-clean-export.zip"');
      res.send(zipBuffer);
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Export failed' });
    }
  });

  app.get('/api/workspace/backup', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const workspace = loadUserWorkspace(req.user!.id);
      const zipBuffer = await buildWorkspaceBackupZip({
        exportedAt: new Date().toISOString(),
        version: '4.0.0',
        ownerEmail: req.user!.email,
        workspace,
      });
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="intensor-workspace-backup.zip"');
      res.send(zipBuffer);
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Backup failed' });
    }
  });

  app.post('/api/workspace/restore', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const parsed = RestoreWorkspaceSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid backup archive payload.' });
      return;
    }
    try {
      const zipBuffer = Buffer.from(parsed.data.base64, 'base64');
      const inspected = await inspectZipBuffer(zipBuffer, { maxEntries: MAX_ZIP_ENTRIES, maxBytes: MAX_ZIP_UNCOMPRESSED_BYTES });
      const wsEntry = inspected.entries.find((e) => e.name === 'workspace.json');
      if (!wsEntry) {
        res.status(400).json({ error: 'Backup archive is missing workspace.json.' });
        return;
      }
      const validated = RestoredWorkspaceSchema.safeParse(JSON.parse(wsEntry.content.toString('utf8')));
      if (!validated.success) {
        res.status(400).json({ error: 'Backup workspace.json failed schema validation.' });
        return;
      }
      const current = loadUserWorkspace(req.user!.id);
      const restored = {
        ...current,
        threads: validated.data.threads as ChatThread[],
        folders: (validated.data.folders as typeof current.folders) ?? current.folders,
        memories: (validated.data.memories as typeof current.memories) ?? current.memories,
        scratchpad: validated.data.scratchpad ?? current.scratchpad,
        documents: validated.data.documents as typeof current.documents,
        preferences: validated.data.preferences ?? current.preferences,
        updatedAt: new Date().toISOString(),
      };
      saveUserWorkspace(req.user!.id, restored);
      res.json({ workspace: restored, skipped: inspected.skipped.length });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to restore backup' });
    }
  });

  // --- App Settings (Mode B Multi-User Toggle) ---
  app.get('/api/settings/app', requireAuth, (_req: AuthenticatedRequest, res) => {
    res.json({ modeBEnabled: isModeBEnabled() });
  });

  app.patch('/api/settings/app', requireAuth, requireAdmin, requireCsrf, (req: AuthenticatedRequest, res) => {
    const parsed = z.object({ modeBEnabled: z.boolean() }).strict().safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid settings payload.' });
      return;
    }
    const modeBEnabled = setModeBEnabled(parsed.data.modeBEnabled);
    logSecurityEvent('settings.mode_b_toggled', 'info', {
      actorId: req.user!.id,
      ip: getClientIp(req),
      details: { modeBEnabled },
    });
    res.json({ modeBEnabled });
  });

  // --- Dual-Transport MCP & 1-Click Marketplace ---
  app.get('/api/mcp/info', requireAuth, (req: AuthenticatedRequest, res) => {
    const server = createIntensorMcpServer(req.user!.id);
    const configured = listPublicMcpServers(req.user!.id);
    res.json({
      name: 'intensor',
      version: '4.0.0',
      ready: Boolean(server),
      tools: ['intensor_status', 'intensor_web_search', ...WP_BRIDGE_TOOL_NAMES],
      serversCount: configured.length,
    });
  });

  app.get('/api/mcp/presets', requireAuth, (_req: AuthenticatedRequest, res) => {
    res.json({ presets: MCP_MARKETPLACE_PRESETS });
  });

  app.get('/api/mcp/servers', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ servers: listPublicMcpServers(req.user!.id) });
  });

  const McpServerUpsertSchema = z
    .object({
      id: z.string().max(80).optional(),
      presetId: z.string().max(80).optional(),
      name: z.string().min(1).max(120),
      description: z.string().max(400).optional(),
      transport: z.enum(['stdio', 'http', 'sse', 'builtin']),
      enabled: z.boolean().optional(),
      command: z.string().max(120).optional(),
      args: z.array(z.string().max(512)).max(24).optional(),
      url: z.string().max(500).optional(),
      allowLocal: z.boolean().optional(),
      authType: z.enum(['none', 'bearer', 'basic']).optional(),
      authToken: z.string().max(2000).optional(),
      clearAuthToken: z.boolean().optional(),
    })
    .strict();

  app.post('/api/mcp/servers', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const parsed = McpServerUpsertSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid MCP server configuration.' });
      return;
    }
    try {
      if ((parsed.data.transport === 'http' || parsed.data.transport === 'sse') && parsed.data.url?.trim()) {
        await validateOutboundUrl(parsed.data.url.trim(), { allowLocal: Boolean(parsed.data.allowLocal) });
      }
      const server = upsertMcpServer(req.user!.id, getMasterVaultSecret(), parsed.data);
      logSecurityEvent('mcp.server_saved', 'info', {
        actorId: req.user!.id,
        details: { id: server.id, transport: server.transport, name: server.name },
      });
      res.status(201).json({ server, servers: listPublicMcpServers(req.user!.id) });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to save MCP server.' });
    }
  });

  app.patch('/api/mcp/servers/:id', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const existing = loadUserMcpServers(req.user!.id).find((s) => s.id === req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'MCP server not found.' });
      return;
    }
    const parsed = McpServerUpsertSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid MCP update payload.' });
      return;
    }
    try {
      const nextTransport = parsed.data.transport ?? existing.transport;
      const nextUrl = parsed.data.url !== undefined ? parsed.data.url : existing.url;
      const nextAllowLocal = parsed.data.allowLocal !== undefined ? parsed.data.allowLocal : existing.allowLocal;
      if ((nextTransport === 'http' || nextTransport === 'sse') && nextUrl?.trim()) {
        await validateOutboundUrl(nextUrl.trim(), { allowLocal: Boolean(nextAllowLocal) });
      }
      const server = upsertMcpServer(req.user!.id, getMasterVaultSecret(), {
        id: existing.id,
        presetId: parsed.data.presetId ?? existing.presetId,
        name: parsed.data.name ?? existing.name,
        description: parsed.data.description ?? existing.description,
        transport: nextTransport,
        enabled: parsed.data.enabled ?? existing.enabled,
        command: parsed.data.command ?? existing.command,
        args: parsed.data.args ?? existing.args,
        url: nextUrl,
        allowLocal: nextAllowLocal,
        authType: parsed.data.authType ?? existing.authType,
        authToken: parsed.data.authToken,
        clearAuthToken: parsed.data.clearAuthToken,
      });
      res.json({ server, servers: listPublicMcpServers(req.user!.id) });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to update MCP server.' });
    }
  });

  app.delete('/api/mcp/servers/:id', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const ok = deleteMcpServer(req.user!.id, String(req.params.id));
    if (!ok) {
      res.status(404).json({ error: 'MCP server not found.' });
      return;
    }
    res.json({ ok: true, servers: listPublicMcpServers(req.user!.id) });
  });

  app.post('/api/mcp/test', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const { secrets } = loadUserSecrets(req.user!.id);
    const wpConfigured = Boolean(
      secrets.wordpressUrl?.trim() && secrets.wordpressUser?.trim() && secrets.wordpressAppPassword?.trim()
    );
    const bodyServerId = typeof req.body?.serverId === 'string' ? req.body.serverId.trim() : '';
    const servers = loadUserMcpServers(req.user!.id);
    const targets = bodyServerId ? servers.filter((s) => s.id === bodyServerId) : servers;

    if (bodyServerId && targets.length === 0) {
      res.status(404).json({ error: 'MCP server not found.' });
      return;
    }

    const results = await Promise.all(
      targets.map((srv) => testMcpServer(req.user!.id, getMasterVaultSecret(), srv, wpConfigured))
    );
    res.json({ results });
  });

  // --- Built-In Zero-Plugin WordPress & Page-Builder Bridge ---
  app.post('/api/wp/test', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const { secrets } = loadUserSecrets(req.user!.id);
    const url = (typeof req.body?.url === 'string' && req.body.url.trim()) || secrets.wordpressUrl || '';
    const username = (typeof req.body?.username === 'string' && req.body.username.trim()) || secrets.wordpressUser || '';
    const appPassword =
      (typeof req.body?.appPassword === 'string' && req.body.appPassword.trim()) || secrets.wordpressAppPassword || '';
    const allowLocal =
      typeof req.body?.allowLocal === 'boolean' ? req.body.allowLocal : Boolean(secrets.wordpressAllowLocal);

    if (!url || !username || !appPassword) {
      res.status(400).json({ error: 'WordPress Site URL, Username, and Application Password are required.' });
      return;
    }
    try {
      const detected = await detectWordPressBuilders({ url, username, appPassword, allowLocal });
      res.json({ detected, tools: WP_BRIDGE_TOOL_NAMES });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'WordPress connection check failed.' });
    }
  });

  app.get('/api/wp/backups', requireAuth, (req: AuthenticatedRequest, res) => {
    const pageId = req.query.pageId ? Number(req.query.pageId) : undefined;
    const backups = listWpBackups(req.user!.id, Number.isInteger(pageId) ? pageId : undefined);
    res.json({ backups });
  });

  app.post('/api/wp/backups/restore', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const backupId = typeof req.body?.backupId === 'string' ? req.body.backupId.trim() : '';
    if (!backupId) {
      res.status(400).json({ error: 'backupId is required.' });
      return;
    }
    const { secrets } = loadUserSecrets(req.user!.id);
    try {
      const result = await executeWpBridgeTool(
        req.user!.id,
        {
          url: secrets.wordpressUrl ?? '',
          username: secrets.wordpressUser ?? '',
          appPassword: secrets.wordpressAppPassword ?? '',
          allowLocal: Boolean(secrets.wordpressAllowLocal),
        },
        'wp_restore_page_backup',
        { backupId }
      );
      res.json(JSON.parse(result));
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Backup restore failed.' });
    }
  });

  app.post('/api/wp/tool', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const toolName = typeof req.body?.tool === 'string' ? req.body.tool.trim() : '';
    if (!isWpBridgeTool(toolName)) {
      res.status(400).json({ error: 'Unsupported WordPress Bridge tool.' });
      return;
    }
    const args = req.body?.args && typeof req.body.args === 'object' ? (req.body.args as Record<string, unknown>) : {};
    const { secrets } = loadUserSecrets(req.user!.id);
    try {
      const result = await executeWpBridgeTool(
        req.user!.id,
        {
          url: secrets.wordpressUrl ?? '',
          username: secrets.wordpressUser ?? '',
          appPassword: secrets.wordpressAppPassword ?? '',
          allowLocal: Boolean(secrets.wordpressAllowLocal),
        },
        toolName,
        args
      );
      res.json({ tool: toolName, result: JSON.parse(result) });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'WordPress tool failed.' });
    }
  });

  // --- Localhost OAuth2 Connectors (Google Workspace & Microsoft 365) ---
  function getRequestOrigin(req: Request): string {
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000').split(',')[0].trim();
    return `${proto}://${host}`;
  }

  app.get('/api/connectors', requireAuth, (req: AuthenticatedRequest, res) => {
    const connectors = listPublicConnectors(req.user!.id, getMasterVaultSecret(), getRequestOrigin(req));
    res.json({ connectors });
  });

  app.put('/api/connectors/:provider/config', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const provider = String(req.params.provider) as OAuthConnectorProvider;
    if (provider !== 'google' && provider !== 'microsoft') {
      res.status(400).json({ error: 'Unsupported connector provider.' });
      return;
    }
    const parsed = z
      .object({
        clientId: z.string().max(300).optional(),
        clientSecret: z.string().max(400).optional(),
        redirectUri: z.string().max(400).optional(),
        clearSecret: z.boolean().optional(),
      })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid connector configuration.' });
      return;
    }
    saveConnectorConfig(req.user!.id, getMasterVaultSecret(), provider, parsed.data);
    res.json({ connectors: listPublicConnectors(req.user!.id, getMasterVaultSecret(), getRequestOrigin(req)) });
  });

  app.post('/api/connectors/:provider/start', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const provider = String(req.params.provider) as OAuthConnectorProvider;
    if (provider !== 'google' && provider !== 'microsoft') {
      res.status(400).json({ error: 'Unsupported connector provider.' });
      return;
    }
    try {
      const authUrl = createOAuthAuthorizationUrl(
        req.user!.id,
        getMasterVaultSecret(),
        provider,
        getRequestOrigin(req)
      );
      res.json({ authUrl });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to start OAuth flow.' });
    }
  });

  app.get('/api/connectors/callback', async (req: Request, res: Response) => {
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const oauthErr = typeof req.query.error_description === 'string'
      ? req.query.error_description
      : typeof req.query.error === 'string'
        ? req.query.error
        : '';

    if (oauthErr) {
      res.redirect(`/?settings=connectors&oauth_error=${encodeURIComponent(oauthErr.slice(0, 160))}`);
      return;
    }
    if (!state || !code) {
      res.redirect('/?settings=connectors&oauth_error=Missing+OAuth+state+or+code');
      return;
    }
    try {
      const result = await handleOAuthCallback(state, code, getMasterVaultSecret(), getRequestOrigin(req));
      res.redirect(`/?settings=connectors&connected=${encodeURIComponent(result.provider)}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'OAuth exchange failed';
      res.redirect(`/?settings=connectors&oauth_error=${encodeURIComponent(msg.slice(0, 160))}`);
    }
  });

  app.delete('/api/connectors/:provider', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const provider = String(req.params.provider) as OAuthConnectorProvider;
    if (provider !== 'google' && provider !== 'microsoft') {
      res.status(400).json({ error: 'Unsupported connector provider.' });
      return;
    }
    disconnectConnector(req.user!.id, getMasterVaultSecret(), provider);
    res.json({ connectors: listPublicConnectors(req.user!.id, getMasterVaultSecret(), getRequestOrigin(req)) });
  });

  // --- Watermark-Free Image Studio ---
  const ImageGenSchema = z
    .object({
      provider: z.enum(['huggingface', 'cloudflare', 'together', 'pollinations']),
      prompt: z.string().min(1).max(2000),
      width: z.number().int().min(256).max(1536).optional(),
      height: z.number().int().min(256).max(1536).optional(),
      hfModel: z.string().max(180).optional(),
      model: z.string().max(180).optional(),
      seed: z.number().int().optional(),
    })
    .strict();

  app.post('/api/images/generate', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const parsed = ImageGenSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid image generation request.' });
      return;
    }
    try {
      const { secrets } = loadUserSecrets(req.user!.id);
      const imageCreds = buildImageCredentialsFromSecrets(secrets);
      const result = await generateWatermarkFreeImage({
        ...parsed.data,
        hfModel: parsed.data.hfModel || parsed.data.model,
      }, imageCreds);
      res.json(result);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Image generation failed.' });
    }
  });

  const EnhancePromptSchema = z
    .object({
      prompt: z.string().min(1).max(2000),
      provider: ProviderEnum,
      model: z.string().min(1).max(180),
    })
    .strict();

  app.post('/api/images/enhance', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const parsed = EnhancePromptSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Select a synced chat model and enter a prompt.' });
      return;
    }
    try {
      const creds = getEffectiveCredsForUser(req.user!.id);
      const enhanced = await enhanceImagePrompt({
        prompt: parsed.data.prompt,
        provider: parsed.data.provider as ChatProviderId,
        model: parsed.data.model,
        creds,
      });
      res.json({ enhanced });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Prompt enhancement failed.' });
    }
  });

  // --- Hard-Policy Agents, Progressive Skills & Prompt Templates (/prompts) ---
  app.get('/api/agents', requireAuth, (_req, res) => {
    res.json(loadAgentsStore());
  });

  app.get('/api/agents/local-skills', requireAuth, (_req, res) => {
    res.json({ localSkills: scanLocalMachineSkills(ROOT_DIR) });
  });

  app.post('/api/agents/local-skills/import', requireAuth, requireCsrf, (req, res) => {
    const schema = z.object({ id: z.string().max(60).optional(), importAll: z.boolean().optional() }).strict();
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid local skill import request.' });
      return;
    }
    const localSkills = scanLocalMachineSkills(ROOT_DIR);
    const targets = parsed.data.importAll
      ? localSkills
      : localSkills.filter((s) => s.id === parsed.data.id);
    if (targets.length === 0) {
      res.status(404).json({ error: 'No matching local Mac skill found.' });
      return;
    }
    const store = loadAgentsStore();
    const now = new Date().toISOString();
    let count = 0;
    for (const loc of targets) {
      const id = `skl_${crypto.createHash('sha256').update(loc.filePath).digest('hex').slice(0, 10)}`;
      const exists = store.skills.some((s) => s.id === id || s.name.toLowerCase() === loc.name.toLowerCase());
      if (exists) continue;
      store.skills.unshift({
        id,
        name: loc.name,
        description: loc.description,
        content: loc.content,
        triggers: loc.name.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3),
        estimatedTokens: loc.estimatedTokens,
        active: true,
        packName: loc.packName,
        sourcePath: loc.filePath,
        sourceHash: crypto.createHash('sha256').update(loc.content).digest('hex'),
        createdAt: now,
        updatedAt: now,
      });
      count++;
    }
    saveAgentsStore(store);
    res.status(201).json({ imported: count, store, localSkills: scanLocalMachineSkills(ROOT_DIR) });
  });

  app.get('/api/agents/marketplace', requireAuth, (_req, res) => {
    res.json({ items: CURATED_PLUGIN_MARKETPLACE });
  });

  app.post('/api/agents/marketplace/install', requireAuth, requireCsrf, async (req, res) => {
    const schema = z.object({ id: z.string().min(1).max(80) }).strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Marketplace item id is required.' });
      return;
    }
    const item = CURATED_PLUGIN_MARKETPLACE.find((m) => m.id === parsed.data.id);
    if (!item) {
      res.status(404).json({ error: 'Marketplace plugin not found.' });
      return;
    }
    try {
      const store = loadAgentsStore();
      if (item.githubUrl) {
        const imported = await importFromGitHubUrl(item.githubUrl, item.name);
        const counts = mergeImportedPack(store, imported);
        res.status(201).json({ packName: item.name, ...counts, store });
        return;
      }
      if (item.builtInSkill) {
        const now = new Date().toISOString();
        const id = `skl_mkt_${item.id}`;
        const sk = {
          id,
          name: item.builtInSkill.name,
          description: item.builtInSkill.description,
          content: item.builtInSkill.content,
          triggers: item.builtInSkill.triggers,
          estimatedTokens: Math.max(1, Math.ceil(item.builtInSkill.content.length / 4)),
          active: true,
          packName: `Marketplace · ${item.category}`,
          sourceHash: crypto.createHash('sha256').update(item.builtInSkill.content).digest('hex'),
          createdAt: now,
          updatedAt: now,
        };
        store.skills = [sk, ...store.skills.filter((s) => s.id !== id)];
        saveAgentsStore(store);
        res.status(201).json({ packName: item.name, installedAgents: 0, installedSkills: 1, store });
        return;
      }
      res.status(400).json({ error: 'Marketplace item has no installable payload.' });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Marketplace install failed.' });
    }
  });

  app.post('/api/agents/import/github', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const schema = z.object({ url: z.string().url().max(500), packName: z.string().max(100).optional() }).strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide a valid GitHub repository or file URL.' });
      return;
    }
    try {
      const imported = await importFromGitHubUrl(parsed.data.url, parsed.data.packName);
      const store = loadAgentsStore();
      const counts = mergeImportedPack(store, imported);
      res.status(201).json({ packName: imported.packName, ...counts, store });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'GitHub import failed.' });
    }
  });

  app.post('/api/agents/import/upload', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const schema = z
      .object({ filename: z.string().min(1).max(200), base64: z.string().min(1).max(40 * 1024 * 1024), packName: z.string().max(100).optional() })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid upload payload.' });
      return;
    }
    try {
      const buf = Buffer.from(parsed.data.base64, 'base64');
      if (buf.length > MAX_ZIP_UNCOMPRESSED_BYTES) {
        res.status(413).json({ error: 'Upload exceeds 15 MB safety limit.' });
        return;
      }
      const imported = await importFromUpload(parsed.data.filename, buf, parsed.data.packName);
      const store = loadAgentsStore();
      const counts = mergeImportedPack(store, imported);
      res.status(201).json({ packName: imported.packName, skipped: imported.skipped, ...counts, store });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Upload import failed.' });
    }
  });

  app.post('/api/agents/agent', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const schema = z
      .object({
        id: z.string().max(80).optional(),
        name: z.string().min(1).max(120),
        description: z.string().max(400).default(''),
        instructions: z.string().min(1).max(20000),
        packName: z.string().max(80).optional(),
        active: z.boolean().optional(),
        policy: z
          .object({
            mode: z.enum(['strict', 'guarded', 'plan-only']),
            allowedPaths: z.array(z.string().max(120)).max(50),
            forbiddenPaths: z.array(z.string().max(120)).max(50),
            allowedTools: z.array(z.string().max(80)).max(50),
            maxSteps: z.number().int().min(1).max(25),
            maxTokens: z.number().int().min(256).max(64000),
          })
          .optional(),
      })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid agent definition.' });
      return;
    }
    const store = loadAgentsStore();
    const now = new Date().toISOString();
    const id = parsed.data.id || `agt_${crypto.randomBytes(5).toString('hex')}`;
    const sourceHash = crypto.createHash('sha256').update(parsed.data.instructions).digest('hex');
    const existing = store.agents.find((a) => a.id === id);
    const agent = {
      id,
      name: parsed.data.name.trim(),
      description: parsed.data.description.trim(),
      instructions: parsed.data.instructions,
      policy: enforceHardPolicyDefaults(parsed.data.policy),
      active: parsed.data.active ?? existing?.active ?? true,
      packName: parsed.data.packName?.trim() || 'Custom',
      sourceHash,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    store.agents = existing ? store.agents.map((a) => (a.id === id ? agent : a)) : [agent, ...store.agents];
    saveAgentsStore(store);
    res.status(existing ? 200 : 201).json({ agent, store });
  });

  app.delete('/api/agents/agent/:id', requireAuth, requireCsrf, (req, res) => {
    const store = loadAgentsStore();
    store.agents = store.agents.filter((a) => a.id !== req.params.id);
    saveAgentsStore(store);
    res.json({ store });
  });

  app.post('/api/agents/skill', requireAuth, requireCsrf, (req, res) => {
    const schema = z
      .object({
        id: z.string().max(80).optional(),
        name: z.string().min(1).max(120),
        description: z.string().max(400).default(''),
        content: z.string().min(1).max(32000),
        packName: z.string().max(80).optional(),
        triggers: z.array(z.string().max(40)).max(20).optional(),
        active: z.boolean().optional(),
      })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid skill definition.' });
      return;
    }
    const store = loadAgentsStore();
    const now = new Date().toISOString();
    const id = parsed.data.id || `skl_${crypto.randomBytes(5).toString('hex')}`;
    const existing = store.skills.find((s) => s.id === id);
    const skill = {
      id,
      name: parsed.data.name.trim(),
      description: parsed.data.description.trim(),
      content: parsed.data.content,
      triggers: parsed.data.triggers ?? existing?.triggers ?? [parsed.data.name.toLowerCase()],
      estimatedTokens: Math.max(1, Math.ceil(parsed.data.content.length / 4)),
      active: parsed.data.active ?? existing?.active ?? true,
      packName: parsed.data.packName?.trim() || 'Custom',
      sourceHash: crypto.createHash('sha256').update(parsed.data.content).digest('hex'),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    store.skills = existing ? store.skills.map((s) => (s.id === id ? skill : s)) : [skill, ...store.skills];
    saveAgentsStore(store);
    res.status(existing ? 200 : 201).json({ skill, store });
  });

  app.patch('/api/agents/skill/:id', requireAuth, requireCsrf, (req, res) => {
    const schema = z.object({ active: z.boolean() }).strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide active boolean.' });
      return;
    }
    const store = loadAgentsStore();
    const target = store.skills.find((s) => s.id === req.params.id);
    if (!target) {
      res.status(404).json({ error: 'Skill not found.' });
      return;
    }
    target.active = parsed.data.active;
    target.updatedAt = new Date().toISOString();
    saveAgentsStore(store);
    res.json({ skill: target, store });
  });

  app.delete('/api/agents/skill/:id', requireAuth, requireCsrf, (req, res) => {
    const store = loadAgentsStore();
    store.skills = store.skills.filter((s) => s.id !== req.params.id);
    saveAgentsStore(store);
    res.json({ store });
  });

  app.delete('/api/agents/pack/:packName', requireAuth, requireCsrf, (req, res) => {
    const targetPack = decodeURIComponent(req.params.packName);
    const store = loadAgentsStore();
    store.skills = store.skills.filter((s) => (s.packName || 'Custom') !== targetPack);
    store.agents = store.agents.filter((a) => (a.packName || 'Custom') !== targetPack);
    saveAgentsStore(store);
    res.json({ store });
  });

  app.post('/api/prompts', requireAuth, requireCsrf, (req, res) => {
    const schema = z
      .object({
        id: z.string().max(80).optional(),
        title: z.string().min(1).max(120),
        category: z.string().max(60).default('General'),
        template: z.string().min(1).max(12000),
      })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid prompt template.' });
      return;
    }
    const vars = Array.from(new Set(Array.from(parsed.data.template.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)).map((m) => m[1])));
    const store = loadAgentsStore();
    const now = new Date().toISOString();
    const id = parsed.data.id || `prm_${crypto.randomBytes(5).toString('hex')}`;
    const existing = store.prompts.find((p) => p.id === id);
    const prompt = {
      id,
      title: parsed.data.title.trim(),
      category: parsed.data.category.trim() || 'General',
      template: parsed.data.template,
      variables: vars,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    store.prompts = existing ? store.prompts.map((p) => (p.id === id ? prompt : p)) : [prompt, ...store.prompts];
    saveAgentsStore(store);
    res.status(existing ? 200 : 201).json({ prompt, store });
  });

  app.delete('/api/prompts/:id', requireAuth, requireCsrf, (req, res) => {
    const store = loadAgentsStore();
    store.prompts = store.prompts.filter((p) => p.id !== req.params.id);
    saveAgentsStore(store);
    res.json({ store });
  });

  // --- Zero-DB Local Knowledge Vault (BM25/TF-IDF RAG) ---
  app.get('/api/knowledge-vault', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ folders: listUserVaultFolders(req.user!.id) });
  });

  app.post('/api/knowledge-vault/upload', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const schema = z
      .object({
        folder: z.string().min(1).max(60),
        filename: z.string().min(1).max(180),
        base64: z.string().min(1).max(40 * 1024 * 1024),
      })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid knowledge vault upload payload.' });
      return;
    }
    try {
      const rawName = path.basename(parsed.data.filename);
      const ext = path.extname(rawName).toLowerCase();
      const buf = Buffer.from(parsed.data.base64, 'base64');
      if (buf.length > MAX_ZIP_UNCOMPRESSED_BYTES) {
        res.status(413).json({ error: 'File exceeds 15 MB limit.' });
        return;
      }
      let text = '';
      if (ext === '.docx') {
        await inspectZipBuffer(buf, { maxEntries: MAX_ZIP_ENTRIES, maxBytes: MAX_ZIP_UNCOMPRESSED_BYTES });
        const extracted = await mammoth.extractRawText({ buffer: buf });
        text = extracted.value;
      } else if (ext === '.pdf') {
        // Lightweight pure-JS ASCII text extraction fallback for local PDFs without native addons
        const latin = buf.toString('latin1');
        const matches = latin.match(/\(([^()]{3,200})\)/g) ?? [];
        text = matches.map((m) => m.slice(1, -1)).join(' ').slice(0, 80000) || `PDF Document: ${rawName} (${buf.length} bytes)`;
      } else {
        text = buf.toString('utf8').slice(0, 200000);
      }
      const doc = addDocumentToVault(req.user!.id, parsed.data.folder, rawName, text, buf.length);
      res.status(201).json({ doc, folders: listUserVaultFolders(req.user!.id) });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Vault indexing failed.' });
    }
  });

  app.delete('/api/knowledge-vault/:folder/:docId', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    deleteDocumentFromVault(req.user!.id, req.params.folder, req.params.docId);
    res.json({ folders: listUserVaultFolders(req.user!.id) });
  });

  app.post('/api/knowledge-vault/query', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const schema = z.object({ folder: z.string().max(60).optional(), query: z.string().min(1).max(400) }).strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide a search query.' });
      return;
    }
    const hits = queryKnowledgeVault(req.user!.id, parsed.data.folder, parsed.data.query, 6);
    res.json({ hits });
  });

  // --- Saved Recipes (data/recipes.json) ---
  app.get('/api/recipes', requireAuth, (_req, res) => {
    res.json(loadRecipesStore());
  });

  const RecipeStepSchema = z.object({
    id: z.string().max(60).optional(),
    title: z.string().min(1).max(120),
    promptTemplate: z.string().min(1).max(8000),
    providerOverride: ProviderEnum.optional(),
    modelOverride: z.string().max(180).optional(),
    searchEnabled: z.boolean().optional(),
    enableTools: z.boolean().optional(),
    action: z.enum(['none', 'export_md', 'wp_draft']).optional(),
  });

  app.post('/api/recipes', requireAuth, requireCsrf, (req, res) => {
    const schema = z
      .object({
        id: z.string().max(80).optional(),
        name: z.string().min(1).max(120),
        description: z.string().max(400).default(''),
        steps: z.array(RecipeStepSchema).min(1).max(5),
      })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide recipe name and 1–5 valid steps.' });
      return;
    }
    const recipe = upsertRecipe(parsed.data);
    res.status(201).json({ recipe, store: loadRecipesStore() });
  });

  app.delete('/api/recipes/:id', requireAuth, requireCsrf, (req, res) => {
    deleteRecipe(req.params.id);
    res.json({ store: loadRecipesStore() });
  });

  app.post('/api/recipes/:id/run', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const schema = z
      .object({
        input: z.string().min(1).max(16000),
        provider: ProviderEnum,
        model: z.string().min(1).max(180),
      })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide input text, provider, and synced model.' });
      return;
    }
    const store = loadRecipesStore();
    const recipe = store.recipes.find((r) => r.id === req.params.id);
    if (!recipe) {
      res.status(404).json({ error: 'Recipe not found.' });
      return;
    }
    const creds = getEffectiveCredsForUser(req.user!.id);
    const stepOutputs: Array<{ stepId: string; title: string; output: string; action?: string; wpDraftUrl?: string }> = [];
    let prevOutput = '';

    try {
      for (const step of recipe.steps) {
        const prompt = renderRecipePrompt(step.promptTemplate, parsed.data.input, prevOutput);
        let sys = 'Complete the workflow step clearly and concisely in Markdown.';
        if (step.searchEnabled) {
          const rows = await runWebSearch(parsed.data.input, creds, 4);
          if (rows.length > 0) {
            sys += `\n\nSearch results:\n${rows.map((r) => `[${r.index}] ${r.title} (${r.url}): ${r.snippet}`).join('\n')}`;
          }
        }
        const activeProvider = (step.providerOverride ?? parsed.data.provider) as ChatProviderId;
        const activeModel = step.modelOverride?.trim() || parsed.data.model;
        let out = '';
        await streamChatCompletion({
          provider: activeProvider,
          model: activeModel,
          systemPrompt: sys,
          messages: [{ role: 'user', content: prompt }],
          creds,
          effort: 'med',
          signal: new AbortController().signal,
          onEvent: (ev) => {
            if (ev.type === 'done') {
              out = ev.content;
              recordUsageEvent({
                userId: req.user!.id,
                threadId: `recipe:${recipe.id}`,
                provider: ev.provider,
                model: ev.model,
                inputTokens: Math.max(1, Math.ceil((sys.length + prompt.length) / 4)),
                outputTokens: ev.outputTokens,
              });
            }
          },
        });
        prevOutput = out;
        stepOutputs.push({ stepId: step.id, title: step.title, output: out, action: step.action });
      }
      res.json({ recipeId: recipe.id, recipeName: recipe.name, stepOutputs, finalOutput: prevOutput });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Recipe run failed.' });
    }
  });

  // --- Usage & Budget Dashboard (data/usage.json) ---
  app.get('/api/usage', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json(getUsageSummary(req.user!.id));
  });

  app.put('/api/usage/rates', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const schema = z
      .object({
        rates: z.record(
          z.string().max(160),
          z.object({ inputPer1M: z.number().min(0).max(1000), outputPer1M: z.number().min(0).max(1000) })
        ),
      })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid rate table payload.' });
      return;
    }
    const store = loadUsageStore();
    store.rates = { ...store.rates, ...parsed.data.rates };
    saveUsageStore(store);
    res.json(getUsageSummary(req.user!.id, store));
  });

  app.put('/api/usage/budget', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const schema = z
      .object({ dailyUsdLimit: z.number().min(0).max(10000), monthlyUsdLimit: z.number().min(0).max(100000) })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid budget limits.' });
      return;
    }
    const store = loadUsageStore();
    store.budget = parsed.data;
    saveUsageStore(store);
    res.json(getUsageSummary(req.user!.id, store));
  });

  // --- Real Offline TSX/JSX Sandbox Compiler (esbuild) ---
  app.post('/api/sandbox/transpile', requireAuth, requireCsrf, async (req: AuthenticatedRequest, res) => {
    const schema = z
      .object({
        code: z.string().min(1).max(200_000),
        language: z.string().max(40).default('tsx'),
      })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid sandbox code payload.' });
      return;
    }
    try {
      const esbuild = await import('esbuild');
      const raw = parsed.data.code;
      // Rewrite standard React/Next/Lucide/Framer imports into local sandbox globals before esbuild compiles TS/JSX
      const lucideImported: string[] = [];
      const rewritten = raw
        .replace(/^\s*['"]use (client|server)['"];?\s*$/gm, '')
        .replace(/^\s*import\s+\{([^}]+)\}\s+from\s+['"]lucide-react['"];?\s*$/gm, (_m, names: string) => {
          for (const part of names.split(',')) {
            const clean = part.trim().split(/\s+as\s+/).pop()?.trim();
            if (clean && /^[A-Za-z_][A-Za-z0-9_]*$/.test(clean)) lucideImported.push(clean);
          }
          return '';
        })
        .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
        .replace(/^\s*import\s+['"][^'"]+['"];?\s*$/gm, '')
        .replace(/\bexport\s+default\s+function\s+([A-Za-z0-9_]+)/g, 'function $1')
        .replace(/\bexport\s+default\s+/g, 'const __DefaultExport__ = ')
        .replace(/\bexport\s+(?=(?:const|let|var|function|class|type|interface|enum)\s)/g, '');

      const iconDecls = lucideImported.map((n) => `const ${n} = Icons[${JSON.stringify(n)}];`).join('\n');
      const fnNames: string[] = [];
      const reFn = /(?:function|const|class)\s+([A-Z][A-Za-z0-9_]*)\b/g;
      let match: RegExpExecArray | null;
      while ((match = reFn.exec(rewritten)) !== null) {
        if (!fnNames.includes(match[1])) fnNames.push(match[1]);
      }
      const probe =
        fnNames.length > 0
          ? `return typeof __DefaultExport__ === 'function' ? __DefaultExport__ : (${fnNames
              .map((n) => `typeof ${n} === 'function' ? ${n} : null`)
              .join(' || ')});`
          : `return typeof __DefaultExport__ === 'function' ? __DefaultExport__ : null;`;

      const lang = parsed.data.language.toLowerCase();
      const loader: 'tsx' | 'jsx' | 'ts' | 'js' =
        lang.includes('tsx') || lang === 'typescriptreact'
          ? 'tsx'
          : lang.includes('jsx')
            ? 'jsx'
            : lang === 'ts' || lang === 'typescript'
              ? 'ts'
              : 'tsx';

      const compiled = await esbuild.transform(`${iconDecls}\n${rewritten}\n${probe}`, {
        loader,
        jsx: 'transform',
        jsxFactory: 'h',
        jsxFragment: 'Fragment',
        target: 'es2020',
      });
      res.json({ code: compiled.code, compiler: 'esbuild' });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Transpile failed.' });
    }
  });

  // --- Shared Brain CLI Handoff ---
  app.post('/api/cli/handoff', requireAuth, requireCsrf, (req: AuthenticatedRequest, res) => {
    const schema = z.object({ threadId: z.string().min(1).max(120) }).strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide a valid threadId.' });
      return;
    }
    const ws = loadUserWorkspace(req.user!.id);
    const thread = ws.threads.find((t) => t.id === parsed.data.threadId);
    if (!thread) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }
    const agents = loadAgentsStore();
    const handoff = {
      version: '4.0.0',
      threadId: thread.id,
      userId: req.user!.id,
      title: thread.title,
      provider: thread.provider,
      model: thread.model,
      memoryCount: ws.memories.length,
      activeSkills: agents.skills.filter((s) => s.active).length,
      mcpTools: ['intensor_status', 'intensor_web_search'],
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(resolveInside(DATA_DIR, 'cli-handoff.json'), handoff);
    res.json({ command: `intensor --resume ${thread.id}`, handoff });
  });

  app.use('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const isTooLarge = typeof err === 'object' && err !== null && 'type' in err && (err as { type: string }).type === 'entity.too.large';
    if (isTooLarge) {
      res.status(413).json({ error: 'Request payload exceeds allowed size limit.' });
      return;
    }
    res.status(500).json({ error: 'Internal server error' });
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: 'spa' });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve('./dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Intensor v4.0.0 listening on http://localhost:${PORT}`);
  });
}

createApp().catch((err) => {
  console.error('Failed to start Intensor server:', err);
  process.exit(1);
});
