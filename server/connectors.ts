import crypto from 'node:crypto';
import { getUserDir, readJsonFile, resolveInside, writeJsonAtomic } from './paths.ts';
import {
  decryptVaultPayload,
  deriveUserVaultKey,
  encryptVaultPayload,
  type EncryptedVaultEnvelope,
} from './cryptoAuth.ts';
import { safeFetch } from './ssrf.ts';
import { logSecurityEvent } from './securityLog.ts';

export type OAuthConnectorProvider = 'google' | 'microsoft';

interface StoredConnectorEntry {
  provider: OAuthConnectorProvider;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  accountEmail?: string;
  scopes?: string[];
  connectedAt?: string;
}

type ConnectorMap = Partial<Record<OAuthConnectorProvider, StoredConnectorEntry>>;

export interface PublicConnectorStatus {
  provider: OAuthConnectorProvider;
  label: string;
  services: string[];
  configured: boolean;
  connected: boolean;
  hasClientSecret: boolean;
  clientId: string;
  redirectUri: string;
  accountEmail?: string;
  scopes: string[];
  connectedAt?: string;
  expiresAt?: string;
}

interface PendingOAuthState {
  userId: string;
  provider: OAuthConnectorProvider;
  createdAt: number;
}

const pendingStates = new Map<string, PendingOAuthState>();
const STATE_TTL_MS = 10 * 60 * 1000;

const PROVIDER_META: Record<
  OAuthConnectorProvider,
  { label: string; services: string[]; scopes: string[]; authUrl: string; tokenUrl: string; envId: string; envSecret: string }
> = {
  google: {
    label: 'Google Workspace',
    services: ['Google Sheets', 'Google Docs', 'Google Drive'],
    scopes: [
      'openid',
      'email',
      'https://www.googleapis.com/auth/drive.file',
      'https://www.googleapis.com/auth/documents.readonly',
      'https://www.googleapis.com/auth/spreadsheets.readonly',
    ],
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    envId: 'GOOGLE_OAUTH_CLIENT_ID',
    envSecret: 'GOOGLE_OAUTH_CLIENT_SECRET',
  },
  microsoft: {
    label: 'Microsoft 365',
    services: ['Excel', 'OneDrive'],
    scopes: ['openid', 'email', 'offline_access', 'User.Read', 'Files.ReadWrite'],
    authUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    envId: 'M365_OAUTH_CLIENT_ID',
    envSecret: 'M365_OAUTH_CLIENT_SECRET',
  },
};

function getConnectorsFilePath(userId: string): string {
  return resolveInside(getUserDir(userId), 'connectors.enc.json');
}

function loadConnectors(userId: string, masterSecret: string): ConnectorMap {
  const envelope = readJsonFile<EncryptedVaultEnvelope>(getConnectorsFilePath(userId));
  if (!envelope) return {};
  const key = deriveUserVaultKey(masterSecret, userId);
  return decryptVaultPayload<ConnectorMap>(envelope, key) ?? {};
}

function saveConnectors(userId: string, masterSecret: string, data: ConnectorMap): void {
  const key = deriveUserVaultKey(masterSecret, userId);
  const envelope = encryptVaultPayload(data, key);
  writeJsonAtomic(getConnectorsFilePath(userId), envelope);
}

export function getDefaultCallbackUrl(fallbackOrigin?: string): string {
  const base = (process.env.APP_URL?.trim() || fallbackOrigin || 'http://localhost:3000').replace(/\/+$/, '');
  return `${base}/api/connectors/callback`;
}

export function listPublicConnectors(
  userId: string,
  masterSecret: string,
  fallbackOrigin?: string
): PublicConnectorStatus[] {
  const map = loadConnectors(userId, masterSecret);
  const defaultRedirect = getDefaultCallbackUrl(fallbackOrigin);
  return (['google', 'microsoft'] as OAuthConnectorProvider[]).map((provider) => {
    const meta = PROVIDER_META[provider];
    const entry = map[provider];
    const clientId = entry?.clientId || process.env[meta.envId]?.trim() || '';
    const hasSecret = Boolean(entry?.clientSecret || process.env[meta.envSecret]?.trim());
    return {
      provider,
      label: meta.label,
      services: meta.services,
      configured: Boolean(clientId && hasSecret),
      connected: Boolean(entry?.accessToken),
      hasClientSecret: hasSecret,
      clientId,
      redirectUri: entry?.redirectUri || defaultRedirect,
      accountEmail: entry?.accountEmail,
      scopes: entry?.scopes ?? meta.scopes,
      connectedAt: entry?.connectedAt,
      expiresAt: entry?.expiresAt,
    };
  });
}

export function saveConnectorConfig(
  userId: string,
  masterSecret: string,
  provider: OAuthConnectorProvider,
  input: { clientId?: string; clientSecret?: string; redirectUri?: string; clearSecret?: boolean }
): void {
  const map = loadConnectors(userId, masterSecret);
  const existing: StoredConnectorEntry = map[provider] ?? { provider };
  if (input.clientId !== undefined) existing.clientId = input.clientId.trim();
  if (input.clearSecret) {
    delete existing.clientSecret;
  } else if (input.clientSecret && input.clientSecret.trim()) {
    existing.clientSecret = input.clientSecret.trim();
  }
  if (input.redirectUri !== undefined) existing.redirectUri = input.redirectUri.trim();
  map[provider] = existing;
  saveConnectors(userId, masterSecret, map);
}

export function disconnectConnector(
  userId: string,
  masterSecret: string,
  provider: OAuthConnectorProvider
): void {
  const map = loadConnectors(userId, masterSecret);
  const existing = map[provider];
  if (!existing) return;
  delete existing.accessToken;
  delete existing.refreshToken;
  delete existing.expiresAt;
  delete existing.accountEmail;
  delete existing.connectedAt;
  map[provider] = existing;
  saveConnectors(userId, masterSecret, map);
  logSecurityEvent('connector.disconnected', 'info', { actorId: userId, details: { provider } });
}

function pruneStates(): void {
  const now = Date.now();
  for (const [k, v] of pendingStates.entries()) {
    if (now - v.createdAt > STATE_TTL_MS) pendingStates.delete(k);
  }
}

export function createOAuthAuthorizationUrl(
  userId: string,
  masterSecret: string,
  provider: OAuthConnectorProvider,
  fallbackOrigin?: string
): string {
  pruneStates();
  const meta = PROVIDER_META[provider];
  const map = loadConnectors(userId, masterSecret);
  const entry = map[provider];
  const clientId = entry?.clientId || process.env[meta.envId]?.trim();
  const clientSecret = entry?.clientSecret || process.env[meta.envSecret]?.trim();
  if (!clientId || !clientSecret) {
    throw new Error(`Configure ${meta.label} OAuth Client ID and Client Secret first.`);
  }
  const redirectUri = entry?.redirectUri || getDefaultCallbackUrl(fallbackOrigin);
  const state = crypto.randomBytes(24).toString('base64url');
  pendingStates.set(state, { userId, provider, createdAt: Date.now() });

  const url = new URL(meta.authUrl);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', meta.scopes.join(' '));
  url.searchParams.set('state', state);
  if (provider === 'google') {
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', 'consent');
  }
  return url.toString();
}

export async function handleOAuthCallback(
  state: string,
  code: string,
  masterSecret: string,
  fallbackOrigin?: string
): Promise<{ provider: OAuthConnectorProvider; userId: string }> {
  pruneStates();
  const record = pendingStates.get(state);
  pendingStates.delete(state); // single-use CSRF token
  if (!record) {
    throw new Error('Invalid or expired OAuth state token.');
  }
  const meta = PROVIDER_META[record.provider];
  const map = loadConnectors(record.userId, masterSecret);
  const entry: StoredConnectorEntry = map[record.provider] ?? { provider: record.provider };
  const clientId = entry.clientId || process.env[meta.envId]?.trim();
  const clientSecret = entry.clientSecret || process.env[meta.envSecret]?.trim();
  if (!clientId || !clientSecret) {
    throw new Error(`${meta.label} OAuth credentials missing.`);
  }
  const redirectUri = entry.redirectUri || getDefaultCallbackUrl(fallbackOrigin);

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
  });

  const tokenRes = await safeFetch(meta.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    allowLocal: false,
    timeoutMs: 15000,
  });
  const payload = (await tokenRes.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error_description?: string;
    error?: string;
  };
  if (!tokenRes.ok || !payload.access_token) {
    throw new Error(payload.error_description || payload.error || `Token exchange failed (HTTP ${tokenRes.status}).`);
  }

  entry.accessToken = payload.access_token;
  if (payload.refresh_token) entry.refreshToken = payload.refresh_token;
  entry.expiresAt = payload.expires_in
    ? new Date(Date.now() + payload.expires_in * 1000).toISOString()
    : undefined;
  entry.scopes = meta.scopes;
  entry.connectedAt = new Date().toISOString();
  map[record.provider] = entry;
  saveConnectors(record.userId, masterSecret, map);

  logSecurityEvent('connector.connected', 'info', {
    actorId: record.userId,
    details: { provider: record.provider },
  });
  return { provider: record.provider, userId: record.userId };
}
