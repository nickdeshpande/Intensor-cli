import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  Shield,
  Download,
  Upload,
  KeyRound,
  UserPlus,
  QrCode,
  RefreshCw,
} from 'lucide-react';
import { api, downloadProtectedFile } from '../lib/api.ts';
import type {
  MaskedUserSecrets,
  PublicUser,
  SecurityEvent,
  UserWorkspace,
} from '../lib/types.ts';

interface VaultViewProps {
  user: PublicUser;
  onUserUpdated: (user: PublicUser) => void;
  onWorkspaceRestored: (ws: UserWorkspace) => void;
  onCatalogChanged?: () => void;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function VaultView({ user, onUserUpdated, onWorkspaceRestored, onCatalogChanged }: VaultViewProps) {
  const restoreInputRef = useRef<HTMLInputElement>(null);
  const [vault, setVault] = useState<MaskedUserSecrets | null>(null);
  const [nvidiaKey, setNvidiaKey] = useState('');
  const [nvidiaKey2, setNvidiaKey2] = useState('');
  const [nvidiaKey3, setNvidiaKey3] = useState('');
  const [geminiKey, setGeminiKey] = useState('');
  const [openaiKey, setOpenaiKey] = useState('');
  const [anthropicKey, setAnthropicKey] = useState('');
  const [customLlmUrl, setCustomLlmUrl] = useState('');
  const [customLlmModel, setCustomLlmModel] = useState('');
  const [customLlmKey, setCustomLlmKey] = useState('');
  const [customLlmAllowLocal, setCustomLlmAllowLocal] = useState(false);
  const [searxngUrl, setSearxngUrl] = useState('');
  const [searxngAllowLocal, setSearxngAllowLocal] = useState(false);
  const [googleSearchKey, setGoogleSearchKey] = useState('');
  const [googleSearchCx, setGoogleSearchCx] = useState('');
  const [bingApiKey, setBingApiKey] = useState('');
  const [braveApiKey, setBraveApiKey] = useState('');
  const [tavilyApiKey, setTavilyApiKey] = useState('');
  const [wordpressUrl, setWordpressUrl] = useState('');
  const [wordpressUser, setWordpressUser] = useState('');
  const [wordpressAppPassword, setWordpressAppPassword] = useState('');
  const [wordpressAllowLocal, setWordpressAllowLocal] = useState(false);
  const [hfApiKey, setHfApiKey] = useState('');
  const [hfModel, setHfModel] = useState('black-forest-labs/FLUX.1-schnell');
  const [cfAccountId, setCfAccountId] = useState('');
  const [cfApiToken, setCfApiToken] = useState('');
  const [togetherApiKey, setTogetherApiKey] = useState('');

  // Admin Multi-User & Audit Log
  const [users, setUsers] = useState<PublicUser[]>([]);
  const [newUserEmail, setNewUserEmail] = useState('');
  const [newUserName, setNewUserName] = useState('');
  const [newUserPassword, setNewUserPassword] = useState('');
  const [newUserRole, setNewUserRole] = useState<'member' | 'admin'>('member');
  const [issuedMemberRecovery, setIssuedMemberRecovery] = useState<string | null>(null);
  const [auditEvents, setAuditEvents] = useState<SecurityEvent[]>([]);

  // TOTP enrollment for current account
  const [totpHandle, setTotpHandle] = useState('');
  const [totpQr, setTotpQr] = useState('');
  const [totpManualKey, setTotpManualKey] = useState('');
  const [totpCode, setTotpCode] = useState('');

  // Status
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [urlTestResult, setUrlTestResult] = useState<string | null>(null);

  async function loadAll() {
    try {
      const v = await api.getVault();
      setVault(v.vault);
      setCustomLlmUrl(v.vault.customLlmUrl);
      setCustomLlmModel(v.vault.customLlmModel);
      setCustomLlmAllowLocal(v.vault.customLlmAllowLocal);
      setSearxngUrl(v.vault.searxngUrl);
      setSearxngAllowLocal(v.vault.searxngAllowLocal);
      setGoogleSearchCx(v.vault.googleSearchCx || '');
      setWordpressUrl(v.vault.wordpressUrl);
      setWordpressUser(v.vault.wordpressUser);
      setWordpressAllowLocal(v.vault.wordpressAllowLocal);
      setHfModel(v.vault.hfModel || 'black-forest-labs/FLUX.1-schnell');
      setCfAccountId(v.vault.cfAccountId || '');

      if (user.role === 'admin') {
        const [uRes, lRes] = await Promise.all([api.listUsers(), api.getSecurityLog(35)]);
        setUsers(uRes.users);
        setAuditEvents(lRes.events);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to load vault data.');
    }
  }

  useEffect(() => {
    void loadAll();
  }, [user.id, user.role]);

  async function handleSaveVault(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await api.saveVault({
        nvidiaApiKey: nvidiaKey || undefined,
        nvidiaApiKey2: nvidiaKey2 || undefined,
        nvidiaApiKey3: nvidiaKey3 || undefined,
        geminiApiKey: geminiKey || undefined,
        openaiApiKey: openaiKey || undefined,
        anthropicApiKey: anthropicKey || undefined,
        customLlmUrl,
        customLlmModel,
        customLlmApiKey: customLlmKey || undefined,
        customLlmAllowLocal,
        searxngUrl,
        searxngAllowLocal,
        googleSearchKey: googleSearchKey || undefined,
        googleSearchCx,
        bingApiKey: bingApiKey || undefined,
        braveApiKey: braveApiKey || undefined,
        tavilyApiKey: tavilyApiKey || undefined,
        wordpressUrl,
        wordpressUser,
        wordpressAppPassword: wordpressAppPassword || undefined,
        wordpressAllowLocal,
        hfApiKey: hfApiKey || undefined,
        hfModel: hfModel.trim() || undefined,
        cfAccountId: cfAccountId.trim() || undefined,
        cfApiToken: cfApiToken || undefined,
        togetherApiKey: togetherApiKey || undefined,
      });
      setVault(res.vault);
      setNvidiaKey('');
      setNvidiaKey2('');
      setNvidiaKey3('');
      setGeminiKey('');
      setOpenaiKey('');
      setAnthropicKey('');
      setCustomLlmKey('');
      setGoogleSearchKey('');
      setBingApiKey('');
      setBraveApiKey('');
      setTavilyApiKey('');
      setWordpressAppPassword('');
      setHfApiKey('');
      setCfApiToken('');
      setTogetherApiKey('');
      onCatalogChanged?.();
      const syncSuffix = res.catalogSynced
        ? ` Live catalog synced (${res.modelCount ?? 0} chat models).`
        : '';
      setNotice('Encrypted BYOK vault saved to data/users/' + user.id + '/secrets.enc.json.' + syncSuffix);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to save vault.');
    } finally {
      setBusy(false);
    }
  }

  async function handleClearKey(
    field:
      | 'clearNvidiaApiKey'
      | 'clearNvidiaApiKey2'
      | 'clearNvidiaApiKey3'
      | 'clearGeminiApiKey'
      | 'clearOpenaiApiKey'
      | 'clearAnthropicApiKey'
      | 'clearCustomLlmApiKey'
      | 'clearGoogleSearchKey'
      | 'clearBingApiKey'
      | 'clearBraveApiKey'
      | 'clearTavilyApiKey'
      | 'clearHfApiKey'
      | 'clearCfApiToken'
      | 'clearTogetherApiKey'
  ) {
    setError(null);
    try {
      const res = await api.saveVault({ [field]: true });
      setVault(res.vault);
      onCatalogChanged?.();
      setNotice('Stored key removed from encrypted vault.');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to clear key.');
    }
  }

  async function handleTestEndpoint(url: string, allowLocal: boolean) {
    setUrlTestResult(null);
    setError(null);
    if (!url.trim()) {
      setError('Enter a URL first.');
      return;
    }
    try {
      const res = await api.testUrl(url.trim(), allowLocal);
      setUrlTestResult(`Reachable (HTTP ${res.status}) via SSRF-safe fetch.`);
    } catch (err: unknown) {
      setUrlTestResult(null);
      setError(err instanceof Error ? err.message : 'Endpoint rejected.');
    }
  }

  async function handleDownload(path: string, filename: string) {
    setError(null);
    setNotice(null);
    try {
      await downloadProtectedFile(path, filename);
      setNotice(`Downloaded ${filename}.`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Download failed.');
    }
  }

  async function handleRestoreFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const base64 = arrayBufferToBase64(await file.arrayBuffer());
      const res = await api.restoreWorkspace(base64);
      onWorkspaceRestored(res.workspace);
      setNotice(
        `Workspace restored (${res.workspace.threads.length} conversations). Skipped ${res.skipped} OS metadata entries.`
      );
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Restore failed.');
    } finally {
      setBusy(false);
      if (restoreInputRef.current) restoreInputRef.current.value = '';
    }
  }

  async function handleCreateUser(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setIssuedMemberRecovery(null);
    try {
      const res = await api.createUser({
        email: newUserEmail.trim(),
        displayName: newUserName.trim(),
        password: newUserPassword,
        role: newUserRole,
      });
      setUsers((prev) => [...prev, res.user]);
      setIssuedMemberRecovery(`${res.user.email}: ${res.recoveryCode}`);
      setNewUserEmail('');
      setNewUserName('');
      setNewUserPassword('');
      setNotice(`Created ${res.user.role} account ${res.user.email}.`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to create user.');
    }
  }

  async function handleStartTotp() {
    setError(null);
    try {
      const res = await api.previewTotp();
      setTotpHandle(res.totpHandle);
      setTotpQr(res.qrDataUrl);
      setTotpManualKey(res.manualKey);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to generate QR code.');
    }
  }

  async function handleConfirmTotp(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const res = await api.enableTotp(totpHandle, totpCode.trim());
      onUserUpdated(res.user);
      setTotpQr('');
      setTotpHandle('');
      setTotpCode('');
      setNotice('Authenticator app (TOTP) enabled for your account.');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not verify code.');
    }
  }

  return (
    <div className="flex-1 overflow-y-auto px-6 py-8">
      <div className="max-w-5xl mx-auto space-y-8">
        <div className="border-b border-[var(--border)] pb-5">
          <h1 className="font-display text-2xl font-semibold tracking-tight">Vault & Sharing</h1>
          <p className="text-sm text-[var(--text-muted)] mt-1">
            Per-user AES-256-GCM BYOK storage, Mode A clean app export, workspace backups, and access controls.
          </p>
        </div>

        {error && (
          <div role="alert" className="rounded-lg border border-[var(--danger)]/40 bg-[var(--danger-soft)] px-4 py-3 text-sm text-[var(--danger)]">
            {error}
          </div>
        )}
        {notice && (
          <div role="status" className="rounded-lg border border-[var(--border)] bg-[var(--accent-soft)] px-4 py-3 text-sm text-[var(--text)]">
            {notice}
          </div>
        )}

        {/* BYOK Encrypted Vault */}
        <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-6">
          <div className="flex items-center gap-2.5 mb-1">
            <KeyRound className="w-4 h-4 text-[var(--accent)]" />
            <h2 className="font-display text-lg font-semibold">Mode B — Encrypted BYOK Vault</h2>
          </div>
          <p className="text-sm text-[var(--text-muted)] mb-5">
            Keys are encrypted at rest per user in <code className="font-mono">data/users/&lt;id&gt;/secrets.enc.json</code> and never sent back in plaintext.
            {vault?.serverGeminiConfigured ? ' A server-side GEMINI_API_KEY is also configured as fallback.' : ''}
          </p>

          <form onSubmit={handleSaveVault} className="space-y-5">
            {/* NVIDIA NIM Key Pool */}
            <div className="rounded-lg border border-[var(--border)] bg-[var(--canvas)] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold">NVIDIA NIM Pool (40 RPM token-bucket + round-robin)</h3>
                  <p className="text-xs text-[var(--text-muted)]">
                    Configure up to 3 keys to rotate seamlessly on the same model when rate limits occur.
                    {vault?.envNvidiaCount ? ` ${vault.envNvidiaCount} server .env key(s) detected.` : ''}
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label htmlFor="vault-nv1" className="text-xs font-medium">NVIDIA key #1</label>
                    {vault?.hasNvidiaApiKey && (
                      <button type="button" onClick={() => void handleClearKey('clearNvidiaApiKey')} className="text-xs text-[var(--danger)] hover:underline cursor-pointer">
                        Clear
                      </button>
                    )}
                  </div>
                  <input
                    id="vault-nv1"
                    type="password"
                    autoComplete="off"
                    value={nvidiaKey}
                    onChange={(e) => setNvidiaKey(e.target.value)}
                    placeholder={vault?.hasNvidiaApiKey ? `Saved (${vault.nvidiaApiKey})` : 'nvapi-…'}
                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs font-mono"
                  />
                </div>
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label htmlFor="vault-nv2" className="text-xs font-medium">NVIDIA key #2</label>
                    {vault?.hasNvidiaApiKey2 && (
                      <button type="button" onClick={() => void handleClearKey('clearNvidiaApiKey2')} className="text-xs text-[var(--danger)] hover:underline cursor-pointer">
                        Clear
                      </button>
                    )}
                  </div>
                  <input
                    id="vault-nv2"
                    type="password"
                    autoComplete="off"
                    value={nvidiaKey2}
                    onChange={(e) => setNvidiaKey2(e.target.value)}
                    placeholder={vault?.hasNvidiaApiKey2 ? `Saved (${vault.nvidiaApiKey2})` : 'nvapi-…'}
                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs font-mono"
                  />
                </div>
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label htmlFor="vault-nv3" className="text-xs font-medium">NVIDIA key #3</label>
                    {vault?.hasNvidiaApiKey3 && (
                      <button type="button" onClick={() => void handleClearKey('clearNvidiaApiKey3')} className="text-xs text-[var(--danger)] hover:underline cursor-pointer">
                        Clear
                      </button>
                    )}
                  </div>
                  <input
                    id="vault-nv3"
                    type="password"
                    autoComplete="off"
                    value={nvidiaKey3}
                    onChange={(e) => setNvidiaKey3(e.target.value)}
                    placeholder={vault?.hasNvidiaApiKey3 ? `Saved (${vault.nvidiaApiKey3})` : 'nvapi-…'}
                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs font-mono"
                  />
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label htmlFor="vault-gemini" className="text-sm font-medium">Gemini API key</label>
                  {vault?.hasGeminiApiKey && (
                    <button type="button" onClick={() => void handleClearKey('clearGeminiApiKey')} className="text-xs text-[var(--danger)] hover:underline cursor-pointer">
                      Clear
                    </button>
                  )}
                </div>
                <input
                  id="vault-gemini"
                  type="password"
                  autoComplete="off"
                  value={geminiKey}
                  onChange={(e) => setGeminiKey(e.target.value)}
                  placeholder={vault?.hasGeminiApiKey ? `Saved (${vault.geminiApiKey})` : 'AIza…'}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm font-mono"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label htmlFor="vault-openai" className="text-sm font-medium">OpenAI API key</label>
                  {vault?.hasOpenaiApiKey && (
                    <button type="button" onClick={() => void handleClearKey('clearOpenaiApiKey')} className="text-xs text-[var(--danger)] hover:underline cursor-pointer">
                      Clear
                    </button>
                  )}
                </div>
                <input
                  id="vault-openai"
                  type="password"
                  autoComplete="off"
                  value={openaiKey}
                  onChange={(e) => setOpenaiKey(e.target.value)}
                  placeholder={vault?.hasOpenaiApiKey ? `Saved (${vault.openaiApiKey})` : 'sk-…'}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm font-mono"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label htmlFor="vault-anthropic" className="text-sm font-medium">Anthropic API key</label>
                  {vault?.hasAnthropicApiKey && (
                    <button type="button" onClick={() => void handleClearKey('clearAnthropicApiKey')} className="text-xs text-[var(--danger)] hover:underline cursor-pointer">
                      Clear
                    </button>
                  )}
                </div>
                <input
                  id="vault-anthropic"
                  type="password"
                  autoComplete="off"
                  value={anthropicKey}
                  onChange={(e) => setAnthropicKey(e.target.value)}
                  placeholder={vault?.hasAnthropicApiKey ? `Saved (${vault.anthropicApiKey})` : 'sk-ant-…'}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm font-mono"
                />
              </div>
            </div>

            {/* Custom LLM / Local Opt-in SSRF-safe */}
            <div className="border-t border-[var(--border)] pt-5 space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="md:col-span-2">
                  <label htmlFor="vault-custom-url" className="block text-sm font-medium mb-1.5">
                    Custom OpenAI-compatible LLM URL (Ollama / LM Studio)
                  </label>
                  <div className="flex gap-2">
                    <input
                      id="vault-custom-url"
                      type="url"
                      value={customLlmUrl}
                      onChange={(e) => setCustomLlmUrl(e.target.value)}
                      placeholder="http://127.0.0.1:11434"
                      className="flex-1 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => void handleTestEndpoint(customLlmUrl, customLlmAllowLocal)}
                      className="px-3 py-2 text-xs font-medium rounded-lg border border-[var(--border)] hover:bg-[var(--surface-hover)] cursor-pointer whitespace-nowrap"
                    >
                      Test URL
                    </button>
                  </div>
                </div>
                <div>
                  <label htmlFor="vault-custom-model" className="block text-sm font-medium mb-1.5">
                    Default custom model
                  </label>
                  <input
                    id="vault-custom-model"
                    type="text"
                    value={customLlmModel}
                    onChange={(e) => setCustomLlmModel(e.target.value)}
                    placeholder="llama3.2"
                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm font-mono"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-end">
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label htmlFor="vault-custom-key" className="text-sm font-medium">Custom LLM API key (optional)</label>
                    {vault?.hasCustomLlmApiKey && (
                      <button type="button" onClick={() => void handleClearKey('clearCustomLlmApiKey')} className="text-xs text-[var(--danger)] hover:underline cursor-pointer">
                        Clear
                      </button>
                    )}
                  </div>
                  <input
                    id="vault-custom-key"
                    type="password"
                    autoComplete="off"
                    value={customLlmKey}
                    onChange={(e) => setCustomLlmKey(e.target.value)}
                    placeholder={vault?.hasCustomLlmApiKey ? `Saved (${vault.customLlmApiKey})` : 'Optional bearer key'}
                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm font-mono"
                  />
                </div>
                <label className="flex items-center gap-2.5 text-sm cursor-pointer pb-2">
                  <input
                    type="checkbox"
                    checked={customLlmAllowLocal}
                    onChange={(e) => setCustomLlmAllowLocal(e.target.checked)}
                    className="w-4 h-4 accent-[var(--accent)]"
                  />
                  <span>Allow localhost / LAN (cloud metadata stays blocked)</span>
                </label>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="vault-searxng" className="block text-sm font-medium mb-1.5">
                    SearXNG URL (optional)
                  </label>
                  <input
                    id="vault-searxng"
                    type="url"
                    value={searxngUrl}
                    onChange={(e) => setSearxngUrl(e.target.value)}
                    placeholder="https://search.example.com"
                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm font-mono"
                  />
                  <label className="flex items-center gap-2 text-xs text-[var(--text-muted)] mt-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={searxngAllowLocal}
                      onChange={(e) => setSearxngAllowLocal(e.target.checked)}
                      className="w-3.5 h-3.5 accent-[var(--accent)]"
                    />
                    Opt-in local SearXNG address
                  </label>
                </div>

                <div>
                  <label htmlFor="vault-wp" className="block text-sm font-medium mb-1.5">
                    WordPress URL (optional)
                  </label>
                  <input
                    id="vault-wp"
                    type="url"
                    value={wordpressUrl}
                    onChange={(e) => setWordpressUrl(e.target.value)}
                    placeholder="https://blog.example.com"
                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm font-mono"
                  />
                  <label className="flex items-center gap-2 text-xs text-[var(--text-muted)] mt-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={wordpressAllowLocal}
                      onChange={(e) => setWordpressAllowLocal(e.target.checked)}
                      className="w-3.5 h-3.5 accent-[var(--accent)]"
                    />
                    Opt-in local WordPress address
                  </label>
                </div>
              </div>

              {/* Search Engine API Keys */}
              <div className="border-t border-[var(--border)] pt-4 space-y-3">
                <h3 className="text-sm font-semibold">Web Search Engines (optional — DuckDuckGo fallback built-in)</h3>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="vault-tavily" className="text-xs font-medium">Tavily API key</label>
                      {vault?.hasTavilyApiKey && (
                        <button type="button" onClick={() => void handleClearKey('clearTavilyApiKey')} className="text-xs text-[var(--danger)] hover:underline cursor-pointer">Clear</button>
                      )}
                    </div>
                    <input
                      id="vault-tavily"
                      type="password"
                      autoComplete="off"
                      value={tavilyApiKey}
                      onChange={(e) => setTavilyApiKey(e.target.value)}
                      placeholder={vault?.hasTavilyApiKey ? 'Saved' : 'tvly-…'}
                      className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="vault-brave" className="text-xs font-medium">Brave Search API key</label>
                      {vault?.hasBraveApiKey && (
                        <button type="button" onClick={() => void handleClearKey('clearBraveApiKey')} className="text-xs text-[var(--danger)] hover:underline cursor-pointer">Clear</button>
                      )}
                    </div>
                    <input
                      id="vault-brave"
                      type="password"
                      autoComplete="off"
                      value={braveApiKey}
                      onChange={(e) => setBraveApiKey(e.target.value)}
                      placeholder={vault?.hasBraveApiKey ? 'Saved' : 'BSA…'}
                      className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="vault-bing" className="text-xs font-medium">Bing Search API key</label>
                      {vault?.hasBingApiKey && (
                        <button type="button" onClick={() => void handleClearKey('clearBingApiKey')} className="text-xs text-[var(--danger)] hover:underline cursor-pointer">Clear</button>
                      )}
                    </div>
                    <input
                      id="vault-bing"
                      type="password"
                      autoComplete="off"
                      value={bingApiKey}
                      onChange={(e) => setBingApiKey(e.target.value)}
                      placeholder={vault?.hasBingApiKey ? 'Saved' : 'Ocp-Apim key'}
                      className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label htmlFor="vault-gsearch" className="text-xs font-medium">Google CSE key</label>
                        {vault?.hasGoogleSearchKey && (
                          <button type="button" onClick={() => void handleClearKey('clearGoogleSearchKey')} className="text-xs text-[var(--danger)] hover:underline cursor-pointer">Clear</button>
                        )}
                      </div>
                      <input
                        id="vault-gsearch"
                        type="password"
                        autoComplete="off"
                        value={googleSearchKey}
                        onChange={(e) => setGoogleSearchKey(e.target.value)}
                        placeholder={vault?.hasGoogleSearchKey ? 'Saved' : 'AIza…'}
                        className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-2 text-xs font-mono"
                      />
                    </div>
                    <div>
                      <label htmlFor="vault-gcx" className="block text-xs font-medium mb-1">Google CX ID</label>
                      <input
                        id="vault-gcx"
                        type="text"
                        value={googleSearchCx}
                        onChange={(e) => setGoogleSearchCx(e.target.value)}
                        placeholder="Search Engine ID"
                        className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-2 text-xs font-mono"
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* Image Studio API Keys */}
              <div className="border-t border-[var(--border)] pt-4 space-y-3">
                <h3 className="text-sm font-semibold">Watermark-Free Image Studio Providers (Pollinations works with zero keys)</h3>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="vault-hf" className="text-xs font-medium">Hugging Face API key</label>
                      {vault?.hasHfApiKey && (
                        <button type="button" onClick={() => void handleClearKey('clearHfApiKey')} className="text-xs text-[var(--danger)] hover:underline cursor-pointer">Clear</button>
                      )}
                    </div>
                    <input
                      id="vault-hf"
                      type="password"
                      autoComplete="off"
                      value={hfApiKey}
                      onChange={(e) => setHfApiKey(e.target.value)}
                      placeholder={vault?.hasHfApiKey ? 'Saved' : 'hf_…'}
                      className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label htmlFor="vault-hf-model" className="block text-xs font-medium mb-1">Hugging Face default model</label>
                    <input
                      id="vault-hf-model"
                      type="text"
                      value={hfModel}
                      onChange={(e) => setHfModel(e.target.value)}
                      placeholder="black-forest-labs/FLUX.1-schnell"
                      className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label htmlFor="vault-cf-id" className="block text-xs font-medium mb-1">Cloudflare Account ID</label>
                    <input
                      id="vault-cf-id"
                      type="text"
                      value={cfAccountId}
                      onChange={(e) => setCfAccountId(e.target.value)}
                      placeholder="32-char Account ID"
                      className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="vault-cf-token" className="text-xs font-medium">Cloudflare Workers AI Token</label>
                      {vault?.hasCfApiToken && (
                        <button type="button" onClick={() => void handleClearKey('clearCfApiToken')} className="text-xs text-[var(--danger)] hover:underline cursor-pointer">Clear</button>
                      )}
                    </div>
                    <input
                      id="vault-cf-token"
                      type="password"
                      autoComplete="off"
                      value={cfApiToken}
                      onChange={(e) => setCfApiToken(e.target.value)}
                      placeholder={vault?.hasCfApiToken ? 'Saved' : 'Workers AI Bearer token'}
                      className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div className="md:col-span-2">
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="vault-together" className="text-xs font-medium">Together AI API key</label>
                      {vault?.hasTogetherApiKey && (
                        <button type="button" onClick={() => void handleClearKey('clearTogetherApiKey')} className="text-xs text-[var(--danger)] hover:underline cursor-pointer">Clear</button>
                      )}
                    </div>
                    <input
                      id="vault-together"
                      type="password"
                      autoComplete="off"
                      value={togetherApiKey}
                      onChange={(e) => setTogetherApiKey(e.target.value)}
                      placeholder={vault?.hasTogetherApiKey ? 'Saved' : 'Together AI key'}
                      className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs font-mono"
                    />
                  </div>
                </div>
              </div>

              {urlTestResult && (
                <p className="text-xs font-mono text-[var(--accent)]">{urlTestResult}</p>
              )}
            </div>

            <div className="flex items-center justify-between pt-2">
              <span className="text-xs text-[var(--text-muted)] font-mono">
                {vault?.updatedAt ? `Last encrypted save: ${new Date(vault.updatedAt).toLocaleString()}` : 'Not saved yet'}
              </span>
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-[var(--accent)] text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-60 cursor-pointer"
              >
                {busy ? 'Encrypting...' : 'Save encrypted vault'}
              </button>
            </div>
          </form>
        </section>

        {/* Export, Sharing & Backup / Restore */}
        <section className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-6 space-y-4">
            <h2 className="font-display text-lg font-semibold">Workspace Backup & Restore</h2>
            <p className="text-sm text-[var(--text-muted)]">
              Archive your threads, document previews, and theme preferences as a <code className="font-mono">.zip</code>. Restore validates entries against zip-slip, symlinks, and zip bombs (500 entries / 15 MB).
            </p>
            <div className="flex flex-wrap gap-3">
              <button
                type="button"
                onClick={() => void handleDownload('/api/workspace/backup', 'intensor-workspace-backup.zip')}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-[var(--border)] bg-[var(--input-bg)] hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                <Download className="w-4 h-4" />
                Backup (.zip)
              </button>
              <input
                ref={restoreInputRef}
                type="file"
                accept=".zip"
                onChange={(e) => void handleRestoreFile(e)}
                className="hidden"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => restoreInputRef.current?.click()}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-[var(--border)] bg-[var(--input-bg)] hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                <Upload className="w-4 h-4" />
                Restore (.zip)
              </button>
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-6 space-y-4">
            <h2 className="font-display text-lg font-semibold">Mode A — Clean App Export</h2>
            <p className="text-sm text-[var(--text-muted)]">
              Download a shareable source bundle with <code className="font-mono">.env</code>, <code className="font-mono">data/</code>, <code className="font-mono">node_modules/</code>, and secrets stripped automatically.
            </p>
            {user.role === 'admin' ? (
              <button
                type="button"
                onClick={() => void handleDownload('/api/export/clean-app', 'intensor-v4.0.0-clean-export.zip')}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-[var(--accent)] text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] cursor-pointer"
              >
                <Download className="w-4 h-4" />
                Export clean app (.zip)
              </button>
            ) : (
              <p className="text-xs text-[var(--text-muted)]">Administrator access required for clean app exports.</p>
            )}
          </div>
        </section>

        {/* Account TOTP enrollment */}
        <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Shield className="w-4 h-4 text-[var(--accent)]" />
              <h2 className="font-display text-lg font-semibold">Account Authenticator (TOTP)</h2>
            </div>
            <span className="text-xs font-mono text-[var(--text-muted)]">
              {user.totpEnabled ? 'Enabled' : 'Not enabled'}
            </span>
          </div>

          {!user.totpEnabled && (
            <>
              {!totpQr ? (
                <button
                  type="button"
                  onClick={() => void handleStartTotp()}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-sm font-medium rounded-lg border border-[var(--border)] bg-[var(--input-bg)] hover:bg-[var(--surface-hover)] cursor-pointer"
                >
                  <QrCode className="w-4 h-4" />
                  Set up authenticator app
                </button>
              ) : (
                <form onSubmit={handleConfirmTotp} className="flex flex-col sm:flex-row gap-4 items-start">
                  <img
                    src={totpQr}
                    alt="Authenticator setup QR code"
                    className="w-36 h-36 rounded-lg border border-[var(--border)] bg-white p-1 shrink-0"
                  />
                  <div className="space-y-3 flex-1 min-w-0">
                    <code className="block font-mono text-xs break-all rounded-md border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5">
                      {totpManualKey}
                    </code>
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        aria-label="6-digit authenticator verification code"
                        placeholder="6-digit code"
                        value={totpCode}
                        onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        className="w-40 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm font-mono tracking-widest"
                      />
                      <button
                        type="submit"
                        className="px-4 py-2 text-sm font-medium rounded-lg bg-[var(--accent)] text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] cursor-pointer"
                      >
                        Verify & enable
                      </button>
                    </div>
                  </div>
                </form>
              )}
            </>
          )}
        </section>

        {/* Admin: Multi-user management & security.log */}
        {user.role === 'admin' && (
          <section className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-5 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-6 space-y-4">
              <div className="flex items-center gap-2">
                <UserPlus className="w-4 h-4 text-[var(--accent)]" />
                <h2 className="font-display text-lg font-semibold">Workspace users</h2>
              </div>
              <ul className="divide-y divide-[var(--border)] text-sm">
                {users.map((u) => (
                  <li key={u.id} className="py-2.5 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-medium truncate">{u.displayName}</div>
                      <div className="text-xs text-[var(--text-muted)] font-mono truncate">
                        {u.email} · {u.role}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>

              {issuedMemberRecovery && (
                <div className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] p-3 text-xs font-mono break-all">
                  One-time recovery code: {issuedMemberRecovery}
                </div>
              )}

              <form onSubmit={handleCreateUser} className="space-y-3 border-t border-[var(--border)] pt-4">
                <input
                  type="email"
                  required
                  aria-label="New user email"
                  placeholder="member@example.com"
                  value={newUserEmail}
                  onChange={(e) => setNewUserEmail(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm"
                />
                <input
                  type="text"
                  required
                  aria-label="New user display name"
                  placeholder="Display name"
                  value={newUserName}
                  onChange={(e) => setNewUserName(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm"
                />
                <div className="flex gap-2">
                  <input
                    type="password"
                    required
                    minLength={8}
                    aria-label="Temporary password"
                    placeholder="Password (8+)"
                    value={newUserPassword}
                    onChange={(e) => setNewUserPassword(e.target.value)}
                    className="flex-1 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm"
                  />
                  <select
                    aria-label="New user role"
                    value={newUserRole}
                    onChange={(e) => setNewUserRole(e.target.value as 'member' | 'admin')}
                    className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-2 text-sm"
                  >
                    <option value="member">Member</option>
                    <option value="admin">Admin</option>
                  </select>
                </div>
                <button
                  type="submit"
                  className="w-full py-2 px-3 text-sm font-medium rounded-lg border border-[var(--border)] bg-[var(--input-bg)] hover:bg-[var(--surface-hover)] cursor-pointer"
                >
                  Add BYOK user
                </button>
              </form>
            </div>

            <div className="lg:col-span-7 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-6 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="font-display text-lg font-semibold">Security audit log</h2>
                <button
                  type="button"
                  onClick={() => void api.getSecurityLog(35).then((r) => setAuditEvents(r.events))}
                  aria-label="Refresh security log"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded border border-[var(--border)] hover:bg-[var(--surface-hover)] cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Refresh
                </button>
              </div>
              <div className="border border-[var(--border)] rounded-lg overflow-auto max-h-96">
                <table className="w-full text-xs">
                  <thead className="bg-[var(--surface-hover)] text-left border-b border-[var(--border)]">
                    <tr>
                      <th className="py-2 px-3 font-medium">Time</th>
                      <th className="py-2 px-3 font-medium">Event</th>
                      <th className="py-2 px-3 font-medium">Level</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)] font-mono">
                    {auditEvents.length === 0 ? (
                      <tr>
                        <td colSpan={3} className="py-4 px-3 text-[var(--text-muted)]">
                          No events recorded yet.
                        </td>
                      </tr>
                    ) : (
                      auditEvents.map((ev, i) => (
                        <tr key={`${ev.timestamp}-${i}`}>
                          <td className="py-2 px-3 whitespace-nowrap text-[var(--text-muted)] tabular-nums">
                            {new Date(ev.timestamp).toLocaleTimeString()}
                          </td>
                          <td className="py-2 px-3 break-all">{ev.event}</td>
                          <td
                            className={`py-2 px-3 whitespace-nowrap ${
                              ev.level === 'warn' || ev.level === 'error'
                                ? 'text-[var(--danger)]'
                                : 'text-[var(--text-muted)]'
                            }`}
                          >
                            {ev.level}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              <p className="text-xs text-[var(--text-muted)]">
                Appended to <code className="font-mono">./data/security.log</code>. Passwords, API keys, tokens, and cookies are automatically redacted.
              </p>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
