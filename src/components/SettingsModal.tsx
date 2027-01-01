import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  Activity,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  Download,
  Globe,
  KeyRound,
  Link2,
  Loader2,
  Moon,
  Plug,
  Plus,
  QrCode,
  RefreshCw,
  RotateCcw,
  Shield,
  Sliders,
  Sun,
  Trash2,
  Upload,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { api, downloadProtectedFile } from '../lib/api.ts';
import type {
  CatalogModel,
  EffortLevel,
  FontScale,
  MaskedUserSecrets,
  McpAuthType,
  McpMarketplacePreset,
  McpTestResult,
  McpTransportType,
  MemoryRule,
  OAuthConnectorProvider,
  ProviderId,
  PrunedModelEntry,
  PublicConnectorStatus,
  PublicMcpServerConfig,
  PublicUser,
  SecurityEvent,
  ThemeMode,
  TonePreset,
  UsageSummary,
  UserPreferences,
  UserWorkspace,
  WpBackupSummary,
  WpBuilderDetection,
} from '../lib/types.ts';
import { AgentsSkillsView } from './AgentsSkillsView.tsx';
import { UsageDashboardView } from './UsageDashboardView.tsx';

export type SettingsTabId =
  | 'general'
  | 'providers'
  | 'search'
  | 'memory'
  | 'agents'
  | 'connectors'
  | 'usage'
  | 'users';

interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTabId;
  onClose: () => void;
  user: PublicUser;
  theme: ThemeMode;
  fontScale: FontScale;
  preferences: UserPreferences;
  memories: MemoryRule[];
  models: CatalogModel[];
  prunedModels: PrunedModelEntry[];
  onPreferencesChange: (next: UserPreferences) => Promise<void> | void;
  onMemoriesUpdated: (next: MemoryRule[]) => void;
  onUserUpdated: (user: PublicUser) => void;
  onWorkspaceRestored: (ws: UserWorkspace) => void;
  onCatalogChanged: () => void;
  onUsageUpdated: (summary: UsageSummary) => void;
}

const TABS: Array<{ id: SettingsTabId; label: string; icon: typeof Sliders }> = [
  { id: 'general', label: 'General & Appearance', icon: Sliders },
  { id: 'providers', label: 'Providers & Keys', icon: KeyRound },
  { id: 'search', label: 'Web Search', icon: Globe },
  { id: 'memory', label: 'Memory & Prompts', icon: Brain },
  { id: 'agents', label: 'Agents & Skills', icon: Bot },
  { id: 'connectors', label: 'Connectors & MCP', icon: Plug },
  { id: 'usage', label: 'Usage & Budget', icon: Activity },
  { id: 'users', label: 'Users & Backup', icon: Users },
];

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function SettingsModal({
  open,
  initialTab = 'general',
  onClose,
  user,
  theme,
  fontScale,
  preferences,
  memories,
  models,
  prunedModels,
  onPreferencesChange,
  onMemoriesUpdated,
  onUserUpdated,
  onWorkspaceRestored,
  onCatalogChanged,
  onUsageUpdated,
}: SettingsModalProps) {
  const [tab, setTab] = useState<SettingsTabId>(initialTab);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Vault state (Tabs 2, 3, 6)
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
  const [hfApiKey, setHfApiKey] = useState('');
  const [hfModel, setHfModel] = useState('black-forest-labs/FLUX.1-schnell');
  const [cfAccountId, setCfAccountId] = useState('');
  const [cfApiToken, setCfApiToken] = useState('');
  const [togetherApiKey, setTogetherApiKey] = useState('');
  const [urlTestResult, setUrlTestResult] = useState<string | null>(null);

  // Custom Model Manager (Tab 2)
  const [customModelProvider, setCustomModelProvider] = useState<ProviderId>('nvidia');
  const [customModelId, setCustomModelId] = useState('');
  const [customModelLabel, setCustomModelLabel] = useState('');

  // Search keys (Tab 3)
  const [searchEngine, setSearchEngine] = useState('auto');
  const [searxngUrl, setSearxngUrl] = useState('');
  const [searxngAllowLocal, setSearxngAllowLocal] = useState(false);
  const [googleSearchKey, setGoogleSearchKey] = useState('');
  const [googleSearchCx, setGoogleSearchCx] = useState('');
  const [bingApiKey, setBingApiKey] = useState('');
  const [braveApiKey, setBraveApiKey] = useState('');
  const [tavilyApiKey, setTavilyApiKey] = useState('');

  // Memory (Tab 4)
  const [memoryDraft, setMemoryDraft] = useState('');

  // WordPress Bridge (Tab 6)
  const [wordpressUrl, setWordpressUrl] = useState('');
  const [wordpressUser, setWordpressUser] = useState('');
  const [wordpressAppPassword, setWordpressAppPassword] = useState('');
  const [wordpressAllowLocal, setWordpressAllowLocal] = useState(false);
  const [wpDetect, setWpDetect] = useState<WpBuilderDetection | null>(null);
  const [wpBackups, setWpBackups] = useState<WpBackupSummary[]>([]);

  // MCP Marketplace & Servers (Tab 6)
  const [presets, setPresets] = useState<McpMarketplacePreset[]>([]);
  const [mcpServers, setMcpServers] = useState<PublicMcpServerConfig[]>([]);
  const [mcpResults, setMcpResults] = useState<Record<string, McpTestResult>>({});
  const [mcpTestingId, setMcpTestingId] = useState<string | null>(null);
  const [newMcpName, setNewMcpName] = useState('');
  const [newMcpTransport, setNewMcpTransport] = useState<McpTransportType>('http');
  const [newMcpCommand, setNewMcpCommand] = useState('npx');
  const [newMcpArgs, setNewMcpArgs] = useState('-y @modelcontextprotocol/server-fetch');
  const [newMcpUrl, setNewMcpUrl] = useState('');
  const [newMcpAllowLocal, setNewMcpAllowLocal] = useState(false);
  const [newMcpAuthType, setNewMcpAuthType] = useState<McpAuthType>('none');
  const [newMcpAuthToken, setNewMcpAuthToken] = useState('');

  // OAuth2 Connectors (Tab 6)
  const [connectors, setConnectors] = useState<PublicConnectorStatus[]>([]);
  const [oauthDrafts, setOauthDrafts] = useState<Record<OAuthConnectorProvider, { clientId: string; clientSecret: string; redirectUri: string }>>({
    google: { clientId: '', clientSecret: '', redirectUri: '' },
    microsoft: { clientId: '', clientSecret: '', redirectUri: '' },
  });

  // Users, Mode B & Backup (Tab 8)
  const restoreInputRef = useRef<HTMLInputElement>(null);
  const [modeBEnabled, setModeBEnabled] = useState(true);
  const [users, setUsers] = useState<PublicUser[]>([]);
  const [auditEvents, setAuditEvents] = useState<SecurityEvent[]>([]);
  const [newUserEmail, setNewUserEmail] = useState('');
  const [newUserName, setNewUserName] = useState('');
  const [newUserPassword, setNewUserPassword] = useState('');
  const [newUserRole, setNewUserRole] = useState<'member' | 'admin'>('member');
  const [issuedRecovery, setIssuedRecovery] = useState<string | null>(null);
  const [totpHandle, setTotpHandle] = useState('');
  const [totpQr, setTotpQr] = useState('');
  const [totpManualKey, setTotpManualKey] = useState('');
  const [totpCode, setTotpCode] = useState('');

  useEffect(() => {
    if (open && initialTab) setTab(initialTab);
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  async function loadAllData() {
    try {
      const [vRes, pRes, sRes, cRes, appRes, wpBkRes] = await Promise.all([
        api.getVault(),
        api.getMcpPresets(),
        api.getMcpServers(),
        api.getConnectors(),
        api.getAppSettings(),
        api.getWpBackups(),
      ]);
      const v = vRes.vault;
      setVault(v);
      setCustomLlmUrl(v.customLlmUrl);
      setCustomLlmModel(v.customLlmModel);
      setCustomLlmAllowLocal(v.customLlmAllowLocal);
      setHfModel(v.hfModel || 'black-forest-labs/FLUX.1-schnell');
      setCfAccountId(v.cfAccountId || '');
      setSearxngUrl(v.searxngUrl);
      setSearxngAllowLocal(v.searxngAllowLocal);
      setGoogleSearchCx(v.googleSearchCx || '');
      setWordpressUrl(v.wordpressUrl);
      setWordpressUser(v.wordpressUser);
      setWordpressAllowLocal(v.wordpressAllowLocal);

      setPresets(pRes.presets);
      setMcpServers(sRes.servers);
      setConnectors(cRes.connectors);
      setOauthDrafts({
        google: {
          clientId: cRes.connectors.find((c) => c.provider === 'google')?.clientId ?? '',
          clientSecret: '',
          redirectUri: cRes.connectors.find((c) => c.provider === 'google')?.redirectUri ?? '',
        },
        microsoft: {
          clientId: cRes.connectors.find((c) => c.provider === 'microsoft')?.clientId ?? '',
          clientSecret: '',
          redirectUri: cRes.connectors.find((c) => c.provider === 'microsoft')?.redirectUri ?? '',
        },
      });
      setModeBEnabled(appRes.modeBEnabled);
      setWpBackups(wpBkRes.backups);

      if (user.role === 'admin') {
        const [uRes, lRes] = await Promise.all([api.listUsers(), api.getSecurityLog(25)]);
        setUsers(uRes.users);
        setAuditEvents(lRes.events);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to load settings.');
    }
  }

  useEffect(() => {
    if (open) {
      setNotice(null);
      setError(null);
      void loadAllData();
    }
  }, [open, user.id, user.role]);

  if (!open) return null;

  async function saveVaultPatch(patch: Parameters<typeof api.saveVault>[0], successMsg: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.saveVault(patch);
      setVault(res.vault);
      onCatalogChanged();
      const extra = res.catalogSynced ? ` Synced ${res.modelCount ?? 0} chat models.` : '';
      setNotice(`${successMsg}${extra}`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to save settings.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveProviders(e: FormEvent) {
    e.preventDefault();
    await saveVaultPatch(
      {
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
        hfApiKey: hfApiKey || undefined,
        hfModel: hfModel.trim() || undefined,
        cfAccountId: cfAccountId.trim() || undefined,
        cfApiToken: cfApiToken || undefined,
        togetherApiKey: togetherApiKey || undefined,
      },
      'Provider keys saved & encrypted per user.'
    );
    setNvidiaKey('');
    setNvidiaKey2('');
    setNvidiaKey3('');
    setGeminiKey('');
    setOpenaiKey('');
    setAnthropicKey('');
    setCustomLlmKey('');
    setHfApiKey('');
    setCfApiToken('');
    setTogetherApiKey('');
  }

  async function handleSaveSearch(e: FormEvent) {
    e.preventDefault();
    await saveVaultPatch(
      {
        searxngUrl,
        searxngAllowLocal,
        googleSearchKey: googleSearchKey || undefined,
        googleSearchCx,
        bingApiKey: bingApiKey || undefined,
        braveApiKey: braveApiKey || undefined,
        tavilyApiKey: tavilyApiKey || undefined,
      },
      'Web search settings saved.'
    );
    setGoogleSearchKey('');
    setBingApiKey('');
    setBraveApiKey('');
    setTavilyApiKey('');
  }

  async function handleSaveWordPress(e: FormEvent) {
    e.preventDefault();
    await saveVaultPatch(
      {
        wordpressUrl,
        wordpressUser,
        wordpressAppPassword: wordpressAppPassword || undefined,
        wordpressAllowLocal,
      },
      'WordPress Bridge credentials encrypted.'
    );
    setWordpressAppPassword('');
  }

  async function handleInstallPreset(preset: McpMarketplacePreset) {
    setError(null);
    setNotice(null);
    try {
      const res = await api.saveMcpServer({
        presetId: preset.id,
        name: preset.name,
        description: preset.description,
        transport: preset.transport,
        enabled: true,
        command: preset.command,
        args: preset.args,
        url: preset.url,
        authType: preset.requiresAuth ? 'bearer' : 'none',
      });
      setMcpServers(res.servers);
      setNotice(`Installed ${preset.name} (${preset.transport}).`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : `Failed to install ${preset.name}.`);
    }
  }

  async function handleTestMcp(serverId?: string) {
    setMcpTestingId(serverId ?? '__all__');
    setError(null);
    try {
      const res = await api.testMcpServers(serverId);
      setMcpResults((prev) => {
        const next = { ...prev };
        for (const r of res.results) next[r.serverId] = r;
        return next;
      });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'MCP test failed.');
    } finally {
      setMcpTestingId(null);
    }
  }

  async function handleAddCustomMcp(e: FormEvent) {
    e.preventDefault();
    if (!newMcpName.trim()) return;
    setError(null);
    try {
      const res = await api.saveMcpServer({
        name: newMcpName.trim(),
        transport: newMcpTransport,
        enabled: true,
        command: newMcpTransport === 'stdio' ? newMcpCommand.trim() : undefined,
        args:
          newMcpTransport === 'stdio'
            ? newMcpArgs
                .trim()
                .split(/\s+/)
                .filter(Boolean)
            : undefined,
        url: newMcpTransport === 'http' || newMcpTransport === 'sse' ? newMcpUrl.trim() : undefined,
        allowLocal: newMcpAllowLocal,
        authType: newMcpAuthType,
        authToken: newMcpAuthToken.trim() || undefined,
      });
      setMcpServers(res.servers);
      setNewMcpName('');
      setNewMcpUrl('');
      setNewMcpAuthToken('');
      setNotice(`Saved MCP server "${res.server.name}".`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save MCP server.');
    }
  }

  async function handleRestoreZip(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const base64 = arrayBufferToBase64(await file.arrayBuffer());
      const res = await api.restoreWorkspace(base64);
      onWorkspaceRestored(res.workspace);
      setNotice(`Workspace restored (${res.skipped} OS metadata entries skipped).`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Restore failed.');
    } finally {
      setBusy(false);
    }
  }

  const customModels = models.filter((m) => m.isCustom);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-2 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-label="Intensor Settings"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-2xl md:flex-row"
      >
        {/* Left Navigation Sidebar */}
        <aside className="flex shrink-0 flex-col border-b border-[var(--border)] bg-[var(--surface)] md:w-64 md:border-b-0 md:border-r">
          <div className="flex items-center justify-between border-b border-[var(--border)] px-4 py-3.5">
            <div>
              <h2 className="font-display text-base font-semibold">Settings</h2>
              <p className="font-mono text-[11px] text-[var(--text-muted)]">Intensor v4.0.0</p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close settings"
              className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)] md:hidden cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <nav
            role="tablist"
            aria-orientation="vertical"
            className="flex gap-1 overflow-x-auto p-2 md:flex-col md:overflow-y-auto"
            aria-label="Settings sections"
          >
            {TABS.map(({ id, label, icon: Icon }, idx) => {
              const active = tab === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => {
                    setTab(id);
                    setNotice(null);
                    setError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
                      e.preventDefault();
                      setTab(TABS[(idx + 1) % TABS.length].id);
                    } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
                      e.preventDefault();
                      setTab(TABS[(idx - 1 + TABS.length) % TABS.length].id);
                    }
                  }}
                  className={`flex shrink-0 items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs font-medium transition-colors cursor-pointer ${
                    active
                      ? 'bg-[var(--accent-soft)] text-[var(--text)] border border-[var(--accent)]/40'
                      : 'border border-transparent text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]'
                  }`}
                >
                  <Icon className={`h-4 w-4 shrink-0 ${active ? 'text-[var(--accent)]' : ''}`} />
                  <span className="truncate">{label}</span>
                </button>
              );
            })}
          </nav>
        </aside>

        {/* Right Main Pane */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--surface)] px-5 py-3">
            <h3 className="font-display text-sm font-semibold">{TABS.find((t) => t.id === tab)?.label}</h3>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close settings modal"
              className="rounded-lg border border-[var(--border)] p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)] cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-5 space-y-5">
            {notice && (
              <div role="status" className="flex items-center gap-2 rounded-lg border border-[var(--accent)]/50 bg-[var(--accent-soft)] px-3.5 py-2 text-xs text-[var(--accent)]">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>{notice}</span>
              </div>
            )}
            {error && (
              <div role="alert" className="rounded-lg border border-[var(--danger)]/50 bg-[var(--danger-soft)] px-3.5 py-2 text-xs text-[var(--danger)]">
                {error}
              </div>
            )}

            {/* TAB 1: General & Appearance */}
            {tab === 'general' && (
              <div className="space-y-6 max-w-2xl">
                <section className="space-y-4 pb-5 border-b border-[var(--border)]">
                  <h4 className="text-sm font-semibold">Appearance</h4>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="text-xs font-medium">Theme</div>
                      <div className="text-[11px] text-[var(--text-muted)]">High-contrast dark or crisp daylight canvas (zero blur).</div>
                    </div>
                    <div className="flex gap-1.5">
                      {(['dark', 'light'] as ThemeMode[]).map((m) => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => void onPreferencesChange({ ...preferences, theme: m })}
                          className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs capitalize cursor-pointer ${
                            theme === m
                              ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-ink)] font-medium'
                              : 'border-[var(--border)] bg-[var(--input-bg)] text-[var(--text-muted)]'
                          }`}
                        >
                          {m === 'dark' ? <Moon className="h-3.5 w-3.5" /> : <Sun className="h-3.5 w-3.5" />}
                          {m}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="text-xs font-medium">Font Scale</div>
                      <div className="text-[11px] text-[var(--text-muted)]">Base prose size (M = 15.5px).</div>
                    </div>
                    <div className="flex gap-1.5">
                      {(['S', 'M', 'L'] as FontScale[]).map((s) => (
                        <button
                          key={s}
                          type="button"
                          onClick={() => void onPreferencesChange({ ...preferences, fontScale: s })}
                          className={`rounded-lg border px-3.5 py-1.5 text-xs font-mono cursor-pointer ${
                            fontScale === s
                              ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-ink)] font-semibold'
                              : 'border-[var(--border)] bg-[var(--input-bg)] text-[var(--text-muted)]'
                          }`}
                        >
                          {s}
                        </button>
                      ))}
                    </div>
                  </div>
                </section>

                <section className="space-y-3 pb-5 border-b border-[var(--border)]">
                  <h4 className="text-sm font-semibold">Chat Defaults</h4>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <label className="space-y-1">
                      <span className="text-[var(--text-muted)]">Default Reasoning Effort</span>
                      <select
                        value={preferences.defaultEffort ?? 'med'}
                        onChange={(e) =>
                          void onPreferencesChange({ ...preferences, defaultEffort: e.target.value as EffortLevel })
                        }
                        className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5"
                      >
                        <option value="low">Low</option>
                        <option value="med">Medium</option>
                        <option value="high">High</option>
                      </select>
                    </label>
                    <label className="space-y-1">
                      <span className="text-[var(--text-muted)]">Default Tone Preset</span>
                      <select
                        value={preferences.defaultTone ?? 'default'}
                        onChange={(e) =>
                          void onPreferencesChange({ ...preferences, defaultTone: e.target.value as TonePreset })
                        }
                        className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5"
                      >
                        <option value="default">Default</option>
                        <option value="technical">Technical</option>
                        <option value="executive">Executive</option>
                        <option value="seo">SEO</option>
                        <option value="concise">Concise</option>
                      </select>
                    </label>
                  </div>
                  <div className="flex flex-wrap gap-4 pt-1 text-xs">
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={preferences.autoTitle !== false}
                        onChange={(e) => void onPreferencesChange({ ...preferences, autoTitle: e.target.checked })}
                      />
                      Auto-title new chats
                    </label>
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={preferences.enterToSend !== false}
                        onChange={(e) => void onPreferencesChange({ ...preferences, enterToSend: e.target.checked })}
                      />
                      Enter sends message (Shift+Enter newline)
                    </label>
                  </div>
                </section>

                <section className="space-y-2 pt-2">
                  <h4 className="text-sm font-semibold">Keyboard Shortcuts</h4>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                    {[
                      ['Cmd / Ctrl + K', 'Command Palette'],
                      ['Cmd / Ctrl + Shift + N', 'New Chat'],
                      ['Esc', 'Stop Stream / Close Modal'],
                      ['/', 'Slash Commands (/plan, /compact)'],
                    ].map(([k, v]) => (
                      <div key={k} className="flex items-center justify-between rounded-lg border border-[var(--border)] bg-[var(--canvas)] px-3 py-2">
                        <span className="font-mono text-[var(--accent)]">{k}</span>
                        <span className="text-[var(--text-muted)]">{v}</span>
                      </div>
                    ))}
                  </div>
                </section>
              </div>
            )}

            {/* TAB 2: Providers & Keys */}
            {tab === 'providers' && (
              <div className="space-y-6">
                <form onSubmit={handleSaveProviders} className="space-y-4">
                  <div className="space-y-3 pb-5 border-b border-[var(--border)]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h4 className="text-sm font-semibold">NVIDIA NIM Key Pool (40 RPM Round-Robin)</h4>
                        <p className="text-[11px] text-[var(--text-muted)]">
                          Up to 3 keys encrypted per user. Server .env fallback: {vault?.envNvidiaCount ?? 0} key(s).
                        </p>
                      </div>
                      <button
                        type="submit"
                        disabled={busy}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-semibold text-[var(--accent-ink)] cursor-pointer disabled:opacity-50"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        Save &amp; Sync
                      </button>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 text-xs">
                      {[
                        { label: 'Key 1 (NVIDIA_API_KEY)', val: nvidiaKey, set: setNvidiaKey, has: vault?.hasNvidiaApiKey, field: 'clearNvidiaApiKey' as const },
                        { label: 'Key 2 (_2)', val: nvidiaKey2, set: setNvidiaKey2, has: vault?.hasNvidiaApiKey2, field: 'clearNvidiaApiKey2' as const },
                        { label: 'Key 3 (_3)', val: nvidiaKey3, set: setNvidiaKey3, has: vault?.hasNvidiaApiKey3, field: 'clearNvidiaApiKey3' as const },
                      ].map((slot) => (
                        <div key={slot.label} className="space-y-1">
                          <div className="flex justify-between">
                            <span className="text-[var(--text-muted)]">{slot.label}</span>
                            {slot.has && (
                              <button
                                type="button"
                                onClick={() => void saveVaultPatch({ [slot.field]: true }, 'Key cleared.')}
                                className="text-[10px] text-[var(--danger)] hover:underline cursor-pointer"
                              >
                                Clear
                              </button>
                            )}
                          </div>
                          <input
                            type="password"
                            value={slot.val}
                            onChange={(e) => slot.set(e.target.value)}
                            placeholder={slot.has ? 'Saved (enter to rotate)' : 'nvapi-...'}
                            className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                          />
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="pt-4 border-t border-[var(--border)] grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                    {[
                      { label: 'OpenAI API Key', val: openaiKey, set: setOpenaiKey, has: vault?.hasOpenaiApiKey || vault?.serverOpenAiConfigured, clear: 'clearOpenaiApiKey' as const, ph: 'sk-...' },
                      { label: 'Anthropic API Key', val: anthropicKey, set: setAnthropicKey, has: vault?.hasAnthropicApiKey || vault?.serverAnthropicConfigured, clear: 'clearAnthropicApiKey' as const, ph: 'sk-ant-...' },
                      { label: 'Google Gemini API Key', val: geminiKey, set: setGeminiKey, has: vault?.hasGeminiApiKey || vault?.serverGeminiConfigured, clear: 'clearGeminiApiKey' as const, ph: 'AIza...' },
                    ].map((p) => (
                      <div key={p.label} className="space-y-1">
                        <div className="flex justify-between">
                          <span className="font-medium">{p.label}</span>
                          {p.has && (
                            <button
                              type="button"
                              onClick={() => void saveVaultPatch({ [p.clear]: true }, `${p.label} cleared.`)}
                              className="text-[10px] text-[var(--danger)] hover:underline cursor-pointer"
                            >
                              Clear
                            </button>
                          )}
                        </div>
                        <input
                          type="password"
                          value={p.val}
                          onChange={(e) => p.set(e.target.value)}
                          placeholder={p.has ? 'Configured' : p.ph}
                          className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                        />
                      </div>
                    ))}
                  </div>

                  <div className="space-y-3 pt-4 border-t border-[var(--border)] text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h4 className="text-sm font-semibold">Custom OpenAI-Compatible URL</h4>
                      <button
                        type="button"
                        onClick={async () => {
                          if (!customLlmUrl.trim()) return;
                          setUrlTestResult('Testing...');
                          try {
                            const r = await api.testUrl(customLlmUrl.trim(), customLlmAllowLocal);
                            setUrlTestResult(`HTTP ${r.status} (${r.ok ? 'OK' : 'Error'})`);
                          } catch (err: unknown) {
                            setUrlTestResult(err instanceof Error ? err.message : 'Blocked');
                          }
                        }}
                        className="rounded-md border border-[var(--border)] px-2.5 py-1 hover:bg-[var(--surface-hover)] cursor-pointer"
                      >
                        Test URL
                      </button>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                      <input
                        value={customLlmUrl}
                        onChange={(e) => setCustomLlmUrl(e.target.value)}
                        placeholder="http://localhost:11434/v1"
                        className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                      />
                      <input
                        value={customLlmModel}
                        onChange={(e) => setCustomLlmModel(e.target.value)}
                        placeholder="Default model ID (optional)"
                        className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                      />
                      <input
                        type="password"
                        value={customLlmKey}
                        onChange={(e) => setCustomLlmKey(e.target.value)}
                        placeholder={vault?.hasCustomLlmApiKey ? 'Key saved' : 'Bearer key (optional)'}
                        className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-4">
                      <label className="inline-flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={customLlmAllowLocal}
                          onChange={(e) => setCustomLlmAllowLocal(e.target.checked)}
                        />
                        Allow localhost / LAN (cloud metadata always blocked)
                      </label>
                      {urlTestResult && <span className="font-mono text-[var(--accent)]">{urlTestResult}</span>}
                    </div>
                  </div>

                  <div className="space-y-4 pt-4 border-t border-[var(--border)] text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h4 className="text-sm font-semibold">Watermark-Free Image Studio Keys</h4>
                        <p className="text-[11px] text-[var(--text-muted)]">
                          Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell) is free-tier & watermark-free once both fields below are saved.
                        </p>
                      </div>
                      <button
                        type="submit"
                        disabled={busy}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] text-[var(--accent-ink)] px-3 py-1.5 font-semibold hover:opacity-90 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] cursor-pointer"
                      >
                        <KeyRound className="w-3.5 h-3.5" />
                        Save Image Keys
                      </button>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between">
                          <label htmlFor="vault-cf-account-id" className="font-medium">
                            Cloudflare Account ID {vault?.hasCfAccountId && <span className="text-[var(--accent)] ml-1">● Saved</span>}
                          </label>
                          {vault?.hasCfAccountId && (
                            <button
                              type="button"
                              onClick={() => void saveVaultPatch({ clearCfAccountId: true }, 'Cloudflare Account ID cleared.')}
                              className="text-[10px] text-[var(--danger)] hover:underline cursor-pointer"
                            >
                              Clear
                            </button>
                          )}
                        </div>
                        <input
                          id="vault-cf-account-id"
                          value={cfAccountId}
                          onChange={(e) => setCfAccountId(e.target.value)}
                          placeholder="e.g. a1b2c3d4e5f67890..."
                          className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono focus:outline-none focus:border-[var(--accent)]"
                        />
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between">
                          <label htmlFor="vault-cf-api-token" className="font-medium">
                            Cloudflare API Token {vault?.hasCfApiToken && <span className="text-[var(--accent)] ml-1">● Saved</span>}
                          </label>
                          {vault?.hasCfApiToken && (
                            <button
                              type="button"
                              onClick={() => void saveVaultPatch({ clearCfApiToken: true }, 'Cloudflare API Token cleared.')}
                              className="text-[10px] text-[var(--danger)] hover:underline cursor-pointer"
                            >
                              Clear
                            </button>
                          )}
                        </div>
                        <input
                          id="vault-cf-api-token"
                          type="password"
                          value={cfApiToken}
                          onChange={(e) => setCfApiToken(e.target.value)}
                          placeholder={vault?.hasCfApiToken ? 'Configured (enter new token to replace)' : 'Workers AI API Token'}
                          className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono focus:outline-none focus:border-[var(--accent)]"
                        />
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between">
                          <label htmlFor="vault-hf-token" className="font-medium">
                            Hugging Face Token {vault?.hasHfApiKey && <span className="text-[var(--accent)] ml-1">● Saved</span>}
                          </label>
                          {vault?.hasHfApiKey && (
                            <button
                              type="button"
                              onClick={() => void saveVaultPatch({ clearHfApiKey: true }, 'Hugging Face token cleared.')}
                              className="text-[10px] text-[var(--danger)] hover:underline cursor-pointer"
                            >
                              Clear
                            </button>
                          )}
                        </div>
                        <input
                          id="vault-hf-token"
                          type="password"
                          value={hfApiKey}
                          onChange={(e) => setHfApiKey(e.target.value)}
                          placeholder={vault?.hasHfApiKey ? 'Configured' : 'hf_...'}
                          className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono focus:outline-none focus:border-[var(--accent)]"
                        />
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between">
                          <label htmlFor="vault-together-key" className="font-medium">
                            Together AI API Key {vault?.hasTogetherApiKey && <span className="text-[var(--accent)] ml-1">● Saved</span>}
                          </label>
                          {vault?.hasTogetherApiKey && (
                            <button
                              type="button"
                              onClick={() => void saveVaultPatch({ clearTogetherApiKey: true }, 'Together AI key cleared.')}
                              className="text-[10px] text-[var(--danger)] hover:underline cursor-pointer"
                            >
                              Clear
                            </button>
                          )}
                        </div>
                        <input
                          id="vault-together-key"
                          type="password"
                          value={togetherApiKey}
                          onChange={(e) => setTogetherApiKey(e.target.value)}
                          placeholder={vault?.hasTogetherApiKey ? 'Configured' : 'Together API key'}
                          className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono focus:outline-none focus:border-[var(--accent)]"
                        />
                      </div>
                    </div>

                    <div className="space-y-1">
                      <label htmlFor="vault-hf-model" className="font-medium text-[var(--text-muted)]">
                        Optional Hugging Face Image Model Override
                      </label>
                      <input
                        id="vault-hf-model"
                        value={hfModel}
                        onChange={(e) => setHfModel(e.target.value)}
                        placeholder="black-forest-labs/FLUX.1-schnell"
                        className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono focus:outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                  </div>
                </form>

                {/* Custom / Paid Model Manager */}
                <section className="space-y-3 pt-4 border-t border-[var(--border)] text-xs">
                  <h4 className="text-sm font-semibold">Custom / Paid Model Manager</h4>
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (!customModelId.trim()) return;
                      try {
                        await api.addCustomModel(customModelProvider, customModelId.trim(), customModelLabel.trim() || undefined);
                        setCustomModelId('');
                        setCustomModelLabel('');
                        onCatalogChanged();
                        setNotice('Custom model added to catalog.');
                      } catch (err: unknown) {
                        setError(err instanceof Error ? err.message : 'Unable to add model.');
                      }
                    }}
                    className="flex flex-wrap gap-2"
                  >
                    <select
                      value={customModelProvider}
                      onChange={(e) => setCustomModelProvider(e.target.value as ProviderId)}
                      className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5"
                    >
                      <option value="nvidia">NVIDIA NIM</option>
                      <option value="huggingface">Hugging Face Router</option>
                      <option value="openai">OpenAI</option>
                      <option value="anthropic">Anthropic</option>
                      <option value="gemini">Gemini</option>
                      <option value="custom">Custom</option>
                    </select>
                    <input
                      value={customModelId}
                      onChange={(e) => setCustomModelId(e.target.value)}
                      placeholder="Model ID (e.g. gpt-5-pro)"
                      className="flex-1 min-w-[180px] rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                    />
                    <input
                      value={customModelLabel}
                      onChange={(e) => setCustomModelLabel(e.target.value)}
                      placeholder="Display label (optional)"
                      className="flex-1 min-w-[140px] rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5"
                    />
                    <button
                      type="submit"
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-3 py-1.5 font-semibold text-[var(--accent-ink)] cursor-pointer"
                    >
                      <Plus className="h-3.5 w-3.5" /> Add
                    </button>
                  </form>
                  {customModels.length > 0 && (
                    <div className="space-y-1.5">
                      {customModels.map((m) => (
                        <div key={`${m.provider}::${m.id}`} className="flex items-center justify-between rounded-lg border border-[var(--border)] bg-[var(--canvas)] px-3 py-1.5">
                          <span className="font-mono">
                            <span className="text-[var(--accent)]">{m.provider}</span> / {m.id}
                          </span>
                          <button
                            type="button"
                            onClick={async () => {
                              await api.removeCustomModel(m.provider, m.id);
                              onCatalogChanged();
                            }}
                            className="text-[var(--danger)] hover:underline cursor-pointer"
                          >
                            Remove
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {/* Pruned Retired Models */}
                <section className="space-y-2 pt-4 border-t border-[var(--border)] text-xs">
                  <h4 className="text-sm font-semibold">Auto-Pruned Models (HTTP 404 / 410)</h4>
                  {prunedModels.length === 0 ? (
                    <p className="text-[var(--text-muted)]">No retired models have been pruned yet.</p>
                  ) : (
                    <div className="space-y-1.5">
                      {prunedModels.map((pm) => (
                        <div key={`${pm.provider}::${pm.id}`} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--canvas)] px-3 py-1.5">
                          <span className="font-mono">
                            {pm.provider}/{pm.id}{' '}
                            <span className="text-[var(--text-muted)]">({pm.reason})</span>
                          </span>
                          <button
                            type="button"
                            onClick={async () => {
                              await api.restorePrunedModel(pm.provider as ProviderId, pm.id);
                              onCatalogChanged();
                              setNotice(`Restored ${pm.id}.`);
                            }}
                            className="inline-flex items-center gap-1 rounded border border-[var(--border)] px-2 py-0.5 hover:border-[var(--accent)] cursor-pointer"
                          >
                            <RotateCcw className="h-3 w-3" /> Restore
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )}

            {/* TAB 3: Web Search */}
            {tab === 'search' && (
              <form onSubmit={handleSaveSearch} className="max-w-2xl space-y-4 text-xs">
                <section className="space-y-3 pb-5 border-b border-[var(--border)]">
                  <h4 className="text-sm font-semibold">Search Engine &amp; Keys</h4>
                  <label className="block space-y-1">
                    <span className="text-[var(--text-muted)]">Preferred Search Engine</span>
                    <select
                      value={searchEngine}
                      onChange={(e) => setSearchEngine(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5"
                    >
                      <option value="auto">Auto (uses first configured engine, then DuckDuckGo fallback)</option>
                      <option value="searxng">SearXNG (Self-Hosted)</option>
                      <option value="google">Google Custom Search</option>
                      <option value="bing">Bing Search API</option>
                      <option value="brave">Brave Search API</option>
                      <option value="tavily">Tavily AI Search</option>
                    </select>
                  </label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                    <input
                      value={searxngUrl}
                      onChange={(e) => setSearxngUrl(e.target.value)}
                      placeholder="SearXNG URL (e.g. http://localhost:8080)"
                      className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                    />
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input type="checkbox" checked={searxngAllowLocal} onChange={(e) => setSearxngAllowLocal(e.target.checked)} />
                      Allow local SearXNG URL
                    </label>
                    <input
                      type="password"
                      value={googleSearchKey}
                      onChange={(e) => setGoogleSearchKey(e.target.value)}
                      placeholder={vault?.hasGoogleSearchKey ? 'Google Key saved' : 'Google Search API Key'}
                      className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                    />
                    <input
                      value={googleSearchCx}
                      onChange={(e) => setGoogleSearchCx(e.target.value)}
                      placeholder="Google CSE Engine ID (CX)"
                      className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                    />
                    <input
                      type="password"
                      value={bingApiKey}
                      onChange={(e) => setBingApiKey(e.target.value)}
                      placeholder={vault?.hasBingApiKey ? 'Bing Key saved' : 'Bing Search API Key'}
                      className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                    />
                    <input
                      type="password"
                      value={braveApiKey}
                      onChange={(e) => setBraveApiKey(e.target.value)}
                      placeholder={vault?.hasBraveApiKey ? 'Brave Key saved' : 'Brave Search API Key'}
                      className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                    />
                    <input
                      type="password"
                      value={tavilyApiKey}
                      onChange={(e) => setTavilyApiKey(e.target.value)}
                      placeholder={vault?.hasTavilyApiKey ? 'Tavily Key saved' : 'Tavily API Key'}
                      className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={busy}
                    className="rounded-lg bg-[var(--accent)] px-4 py-1.5 font-semibold text-[var(--accent-ink)] cursor-pointer disabled:opacity-50"
                  >
                    Save Search Settings
                  </button>
                </section>
              </form>
            )}

            {/* TAB 4: Memory & Prompts */}
            {tab === 'memory' && (
              <div className="space-y-6">
                <section className="space-y-3 pt-4 border-t border-[var(--border)] text-xs">
                  <h4 className="text-sm font-semibold">Persistent Memory Rules ({memories.length})</h4>
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (!memoryDraft.trim()) return;
                      const res = await api.addMemory(memoryDraft.trim());
                      onMemoriesUpdated(res.memories);
                      setMemoryDraft('');
                    }}
                    className="flex gap-2"
                  >
                    <input
                      value={memoryDraft}
                      onChange={(e) => setMemoryDraft(e.target.value)}
                      placeholder="Add durable preference (e.g. Always use TypeScript strict mode)"
                      className="flex-1 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-1.5"
                    />
                    <button type="submit" className="rounded-lg bg-[var(--accent)] px-3 py-1.5 font-semibold text-[var(--accent-ink)] cursor-pointer">
                      Add Rule
                    </button>
                  </form>
                  <div className="space-y-1.5">
                    {memories.length === 0 ? (
                      <p className="text-[var(--text-muted)]">No memory rules saved yet.</p>
                    ) : (
                      memories.map((m) => (
                        <div key={m.id} className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--canvas)] px-3 py-2">
                          <span>{m.text}</span>
                          <button
                            type="button"
                            onClick={async () => {
                              const res = await api.deleteMemory(m.id);
                              onMemoriesUpdated(res.memories);
                            }}
                            aria-label="Delete memory rule"
                            className="text-[var(--danger)] cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </section>
                <div className="rounded-xl border border-[var(--border)] bg-[var(--canvas)] overflow-hidden">
                  <AgentsSkillsView initialSection="prompts" />
                </div>
              </div>
            )}

            {/* TAB 5: Agents & Skills */}
            {tab === 'agents' && (
              <div className="rounded-xl border border-[var(--border)] bg-[var(--canvas)] overflow-hidden">
                <AgentsSkillsView initialSection="skills" />
              </div>
            )}

            {/* TAB 6: Connectors & MCP */}
            {tab === 'connectors' && (
              <div className="space-y-6 text-xs">
                {/* 1-Click MCP Marketplace */}
                <section className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h4 className="text-sm font-semibold">1-Click MCP Marketplace</h4>
                      <p className="text-[var(--text-muted)]">Dual-transport stdio &amp; Remote Streamable HTTP/SSE presets.</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleTestMcp()}
                      disabled={mcpTestingId !== null || mcpServers.length === 0}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 font-medium hover:border-[var(--accent)] cursor-pointer disabled:opacity-50"
                    >
                      {mcpTestingId === '__all__' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                      Test All Tools
                    </button>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                    {presets.map((preset) => {
                      const installed = mcpServers.some((s) => s.presetId === preset.id);
                      return (
                        <div key={preset.id} className="flex flex-col justify-between gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
                          <div className="space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-[var(--text)]">{preset.name}</span>
                              <span className="font-mono text-[10px] uppercase rounded border border-[var(--border)] px-1.5 py-0.5 text-[var(--accent)]">
                                {preset.transport}
                              </span>
                            </div>
                            <p className="text-[11px] text-[var(--text-muted)]">{preset.description}</p>
                            {preset.url && <div className="font-mono text-[10px] text-[var(--text-muted)] truncate">{preset.url}</div>}
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleInstallPreset(preset)}
                            className={`rounded-lg px-2.5 py-1.5 text-[11px] font-medium cursor-pointer ${
                              installed
                                ? 'border border-[var(--accent)]/40 bg-[var(--accent-soft)] text-[var(--accent)]'
                                : 'bg-[var(--accent)] text-[var(--accent-ink)]'
                            }`}
                          >
                            {installed ? 'Installed · Re-add' : '1-Click Install'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </section>

                {/* Configured MCP Servers + Test Tools */}
                <section className="space-y-3 pb-5 border-b border-[var(--border)]">
                  <h4 className="text-sm font-semibold">Configured MCP Servers ({mcpServers.length})</h4>
                  {mcpServers.length === 0 ? (
                    <p className="text-[var(--text-muted)]">Install a preset above or add a custom stdio / http / sse server below.</p>
                  ) : (
                    <div className="space-y-2.5">
                      {mcpServers.map((srv) => {
                        const result = mcpResults[srv.id];
                        return (
                          <div key={srv.id} className="rounded-lg border border-[var(--border)] bg-[var(--canvas)] p-3 space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="font-semibold truncate">{srv.name}</span>
                                <span className="font-mono text-[10px] uppercase rounded border border-[var(--border)] px-1.5 py-0.5 text-[var(--text-muted)]">
                                  {srv.transport}
                                </span>
                                {result && (
                                  <span
                                    className={`font-mono text-[10px] rounded px-1.5 py-0.5 ${
                                      result.status === 'online'
                                        ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                                        : 'bg-[var(--danger-soft)] text-[var(--danger)]'
                                    }`}
                                  >
                                    {result.status} · {result.tools.length} tools · {result.latencyMs}ms
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => void handleTestMcp(srv.id)}
                                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] px-2.5 py-1 hover:border-[var(--accent)] cursor-pointer"
                                >
                                  {mcpTestingId === srv.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                                  Test Tools
                                </button>
                                <button
                                  type="button"
                                  onClick={async () => {
                                    const res = await api.deleteMcpServer(srv.id);
                                    setMcpServers(res.servers);
                                  }}
                                  aria-label={`Remove ${srv.name}`}
                                  className="rounded-md border border-[var(--border)] p-1 text-[var(--danger)] hover:bg-[var(--danger-soft)] cursor-pointer"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </div>
                            <div className="font-mono text-[10px] text-[var(--text-muted)] truncate">
                              {srv.transport === 'stdio' ? `${srv.command ?? ''} ${(srv.args ?? []).join(' ')}` : srv.url || 'Built-in zero-plugin REST bridge'}
                            </div>
                            {result?.error && <div className="text-[11px] text-[var(--danger)]">{result.error}</div>}
                            {result && result.tools.length > 0 && (
                              <div className="flex flex-wrap gap-1 pt-1">
                                {result.tools.map((t) => (
                                  <span
                                    key={t.name}
                                    title={t.description}
                                    className="font-mono text-[10px] rounded border border-[var(--border)] bg-[var(--surface)] px-1.5 py-0.5 text-[var(--accent)]"
                                  >
                                    {t.name}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Add Custom stdio/http/sse Server */}
                  <form onSubmit={handleAddCustomMcp} className="border-t border-[var(--border)] pt-3 space-y-2.5">
                    <div className="font-semibold">Add Custom MCP Server (stdio / http / sse)</div>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                      <input
                        value={newMcpName}
                        onChange={(e) => setNewMcpName(e.target.value)}
                        placeholder="Server Name"
                        required
                        className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5"
                      />
                      <select
                        value={newMcpTransport}
                        onChange={(e) => setNewMcpTransport(e.target.value as McpTransportType)}
                        className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5"
                      >
                        <option value="http">Remote Streamable HTTP</option>
                        <option value="sse">Remote SSE</option>
                        <option value="stdio">Local stdio</option>
                      </select>
                      {newMcpTransport === 'stdio' ? (
                        <select
                          value={newMcpCommand}
                          onChange={(e) => setNewMcpCommand(e.target.value)}
                          className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                        >
                          <option value="npx">npx</option>
                          <option value="node">node</option>
                          <option value="uvx">uvx</option>
                          <option value="python3">python3</option>
                        </select>
                      ) : (
                        <select
                          value={newMcpAuthType}
                          onChange={(e) => setNewMcpAuthType(e.target.value as McpAuthType)}
                          className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5"
                        >
                          <option value="none">No Auth Header</option>
                          <option value="bearer">Bearer Token</option>
                          <option value="basic">Basic Auth</option>
                        </select>
                      )}
                    </div>
                    {newMcpTransport === 'stdio' ? (
                      <input
                        value={newMcpArgs}
                        onChange={(e) => setNewMcpArgs(e.target.value)}
                        placeholder="Arguments (e.g. -y @playwright/mcp@latest --headless)"
                        className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                      />
                    ) : (
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                        <input
                          value={newMcpUrl}
                          onChange={(e) => setNewMcpUrl(e.target.value)}
                          placeholder="https://mcp.wpbakery.com"
                          className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                        />
                        {newMcpAuthType !== 'none' && (
                          <input
                            type="password"
                            value={newMcpAuthToken}
                            onChange={(e) => setNewMcpAuthToken(e.target.value)}
                            placeholder={newMcpAuthType === 'basic' ? 'user:password' : 'Bearer token'}
                            className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                          />
                        )}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      {newMcpTransport !== 'stdio' ? (
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                          <input type="checkbox" checked={newMcpAllowLocal} onChange={(e) => setNewMcpAllowLocal(e.target.checked)} />
                          Allow local/LAN endpoint
                        </label>
                      ) : (
                        <span className="text-[var(--text-muted)]">Runs with shell:false and command allow-list.</span>
                      )}
                      <button type="submit" className="rounded-lg bg-[var(--accent)] px-3.5 py-1.5 font-semibold text-[var(--accent-ink)] cursor-pointer">
                        Add Server
                      </button>
                    </div>
                  </form>
                </section>

                {/* Built-In Zero-Plugin WordPress Bridge */}
                <section className="space-y-3 pb-5 border-b border-[var(--border)]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h4 className="text-sm font-semibold">Built-In WordPress &amp; Page-Builder Bridge</h4>
                      <p className="text-[var(--text-muted)]">
                        Zero-plugin REST bridge exposing 15 native MCP tools (Elementor, WPBakery, Gutenberg, CSS &amp; auto-backups).
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={async () => {
                        setError(null);
                        try {
                          const res = await api.testWordPressBridge({
                            url: wordpressUrl || undefined,
                            username: wordpressUser || undefined,
                            appPassword: wordpressAppPassword || undefined,
                            allowLocal: wordpressAllowLocal,
                          });
                          setWpDetect(res.detected);
                          setNotice(`Connected to ${res.detected.siteUrl} (${res.tools.length} WP tools ready).`);
                        } catch (err: unknown) {
                          setError(err instanceof Error ? err.message : 'WordPress test failed.');
                        }
                      }}
                      className="rounded-lg border border-[var(--border)] px-3 py-1.5 hover:border-[var(--accent)] cursor-pointer"
                    >
                      Detect Builders
                    </button>
                  </div>
                  <form onSubmit={handleSaveWordPress} className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                    <input
                      value={wordpressUrl}
                      onChange={(e) => setWordpressUrl(e.target.value)}
                      placeholder="https://yoursite.com"
                      className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                    />
                    <input
                      value={wordpressUser}
                      onChange={(e) => setWordpressUser(e.target.value)}
                      placeholder="WordPress username"
                      className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5"
                    />
                    <input
                      type="password"
                      value={wordpressAppPassword}
                      onChange={(e) => setWordpressAppPassword(e.target.value)}
                      placeholder={vault?.hasWordpressAppPassword ? 'App Password saved' : 'Application Password'}
                      className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                    />
                    <label className="inline-flex items-center gap-2 cursor-pointer md:col-span-2">
                      <input type="checkbox" checked={wordpressAllowLocal} onChange={(e) => setWordpressAllowLocal(e.target.checked)} />
                      Allow local WordPress dev URL (e.g. http://localhost:8888)
                    </label>
                    <button type="submit" disabled={busy} className="rounded-lg bg-[var(--accent)] px-3 py-1.5 font-semibold text-[var(--accent-ink)] cursor-pointer">
                      Save WP Bridge
                    </button>
                  </form>
                  {wpDetect && (
                    <div className="rounded-lg border border-[var(--border)] bg-[var(--canvas)] p-3 flex flex-wrap gap-2 items-center">
                      <span className="font-mono text-[var(--text-muted)]">Theme: {wpDetect.activeTheme || 'Unknown'}</span>
                      {Object.entries(wpDetect.builders).map(([name, active]) => (
                        <span
                          key={name}
                          className={`rounded px-1.5 py-0.5 font-mono text-[10px] uppercase ${
                            active ? 'bg-[var(--accent-soft)] text-[var(--accent)]' : 'border border-[var(--border)] text-[var(--text-muted)]'
                          }`}
                        >
                          {name}: {active ? 'yes' : 'no'}
                        </span>
                      ))}
                    </div>
                  )}
                  {wpBackups.length > 0 && (
                    <div className="space-y-1.5 pt-1">
                      <div className="font-medium text-[var(--text-muted)]">Recent Auto-Backups (data/wp-backups/)</div>
                      {wpBackups.slice(0, 5).map((bk) => (
                        <div key={bk.backupId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--canvas)] px-3 py-1.5">
                          <span className="font-mono">
                            Page #{bk.pageId} · {bk.title} ({bk.reason})
                          </span>
                          <button
                            type="button"
                            onClick={async () => {
                              await api.restoreWpBackup(bk.backupId);
                              setNotice(`Restored backup ${bk.backupId}.`);
                            }}
                            className="text-[var(--accent)] hover:underline cursor-pointer"
                          >
                            Restore
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {/* Localhost OAuth2 Connectors (Google Workspace & Microsoft 365) */}
                <section className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {connectors.map((conn) => {
                    const draft = oauthDrafts[conn.provider];
                    return (
                      <div key={conn.provider} className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <div>
                            <h4 className="text-sm font-semibold">{conn.label}</h4>
                            <p className="text-[11px] text-[var(--text-muted)]">{conn.services.join(' · ')}</p>
                          </div>
                          <span
                            className={`rounded px-2 py-0.5 font-mono text-[10px] ${
                              conn.connected
                                ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                                : 'border border-[var(--border)] text-[var(--text-muted)]'
                            }`}
                          >
                            {conn.connected ? 'Connected' : 'Disconnected'}
                          </span>
                        </div>
                        <div className="space-y-1.5">
                          <input
                            value={draft.clientId}
                            onChange={(e) =>
                              setOauthDrafts((prev) => ({
                                ...prev,
                                [conn.provider]: { ...prev[conn.provider], clientId: e.target.value },
                              }))
                            }
                            placeholder="OAuth Client ID"
                            className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                          />
                          <input
                            type="password"
                            value={draft.clientSecret}
                            onChange={(e) =>
                              setOauthDrafts((prev) => ({
                                ...prev,
                                [conn.provider]: { ...prev[conn.provider], clientSecret: e.target.value },
                              }))
                            }
                            placeholder={conn.hasClientSecret ? 'Client Secret saved' : 'OAuth Client Secret'}
                            className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono"
                          />
                          <input
                            value={draft.redirectUri}
                            onChange={(e) =>
                              setOauthDrafts((prev) => ({
                                ...prev,
                                [conn.provider]: { ...prev[conn.provider], redirectUri: e.target.value },
                              }))
                            }
                            placeholder="Callback URI (/api/connectors/callback)"
                            className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono text-[11px]"
                          />
                        </div>
                        <div className="flex flex-wrap gap-2 pt-1">
                          <button
                            type="button"
                            onClick={async () => {
                              const res = await api.saveConnectorConfig(conn.provider, {
                                clientId: draft.clientId,
                                clientSecret: draft.clientSecret || undefined,
                                redirectUri: draft.redirectUri,
                              });
                              setConnectors(res.connectors);
                              setOauthDrafts((prev) => ({
                                ...prev,
                                [conn.provider]: { ...prev[conn.provider], clientSecret: '' },
                              }));
                              setNotice(`Saved ${conn.label} OAuth settings.`);
                            }}
                            className="rounded-lg border border-[var(--border)] px-2.5 py-1 hover:border-[var(--accent)] cursor-pointer"
                          >
                            Save Config
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                const res = await api.startConnectorOAuth(conn.provider);
                                window.location.assign(res.authUrl);
                              } catch (err: unknown) {
                                setError(err instanceof Error ? err.message : 'Unable to start OAuth.');
                              }
                            }}
                            className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 py-1 font-semibold text-[var(--accent-ink)] cursor-pointer"
                          >
                            <Link2 className="h-3 w-3" /> Connect
                          </button>
                          {conn.connected && (
                            <button
                              type="button"
                              onClick={async () => {
                                const res = await api.disconnectConnector(conn.provider);
                                setConnectors(res.connectors);
                                setNotice(`Disconnected ${conn.label}.`);
                              }}
                              className="rounded-lg border border-[var(--danger)]/40 px-2.5 py-1 text-[var(--danger)] cursor-pointer"
                            >
                              Disconnect
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </section>
              </div>
            )}

            {/* TAB 7: Usage & Budget */}
            {tab === 'usage' && <UsageDashboardView onUsageUpdated={onUsageUpdated} />}

            {/* TAB 8: Users & Backup */}
            {tab === 'users' && (
              <div className="space-y-5 text-xs">
                <section className="pb-4 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h4 className="text-sm font-semibold">Mode B — Multi-User Workspace</h4>
                    <p className="text-[var(--text-muted)]">Allow additional isolated user accounts on this local instance.</p>
                  </div>
                  <button
                    type="button"
                    disabled={user.role !== 'admin'}
                    onClick={async () => {
                      const res = await api.updateAppSettings(!modeBEnabled);
                      setModeBEnabled(res.modeBEnabled);
                      setNotice(`Mode B ${res.modeBEnabled ? 'enabled' : 'disabled'}.`);
                    }}
                    className={`rounded-lg border px-3.5 py-1.5 font-semibold cursor-pointer disabled:opacity-50 ${
                      modeBEnabled
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'border-[var(--border)] bg-[var(--input-bg)] text-[var(--text-muted)]'
                    }`}
                  >
                    {modeBEnabled ? 'Enabled' : 'Disabled'}
                  </button>
                </section>

                <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div className="rounded-lg border border-[var(--border)] bg-[var(--canvas)] p-3 space-y-2">
                    <div className="font-semibold">Workspace Backup (.zip)</div>
                    <p className="text-[11px] text-[var(--text-muted)]">Export your threads, folders, memories, and scratchpad.</p>
                    <button
                      type="button"
                      onClick={() => void downloadProtectedFile('/api/workspace/backup', 'intensor-workspace-backup.zip')}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 font-semibold text-[var(--accent-ink)] cursor-pointer"
                    >
                      <Download className="h-3.5 w-3.5" /> Download Backup
                    </button>
                  </div>
                  <div className="rounded-lg border border-[var(--border)] bg-[var(--canvas)] p-3 space-y-2">
                    <div className="font-semibold">Restore Workspace (.zip)</div>
                    <p className="text-[11px] text-[var(--text-muted)]">Zip-slip/bomb checked (500 entries / 15MB).</p>
                    <input ref={restoreInputRef} type="file" accept=".zip" className="hidden" onChange={handleRestoreZip} />
                    <button
                      type="button"
                      onClick={() => restoreInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] px-3 py-1.5 hover:border-[var(--accent)] cursor-pointer"
                    >
                      <Upload className="h-3.5 w-3.5" /> Upload Backup
                    </button>
                  </div>
                  <div className="rounded-lg border border-[var(--border)] bg-[var(--canvas)] p-3 space-y-2">
                    <div className="font-semibold">Mode A — Clean App Export</div>
                    <p className="text-[11px] text-[var(--text-muted)]">Portable app .zip excluding .env, data/, and keys.</p>
                    <button
                      type="button"
                      disabled={user.role !== 'admin'}
                      onClick={() => void downloadProtectedFile('/api/export/clean-app', 'intensor-v4.0.0-clean-export.zip')}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] px-3 py-1.5 hover:border-[var(--accent)] cursor-pointer disabled:opacity-50"
                    >
                      <Shield className="h-3.5 w-3.5" /> Export Clean App
                    </button>
                  </div>
                </section>

                {/* TOTP Enrollment */}
                <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <h4 className="text-sm font-semibold">Two-Factor Authenticator (TOTP)</h4>
                    <span className="font-mono text-[11px] text-[var(--accent)]">
                      {user.totpEnabled ? 'Active' : 'Not enabled'}
                    </span>
                  </div>
                  {!totpQr ? (
                    <button
                      type="button"
                      onClick={async () => {
                        const res = await api.previewTotp(user.email);
                        setTotpHandle(res.totpHandle);
                        setTotpQr(res.qrDataUrl);
                        setTotpManualKey(res.manualKey);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] px-3 py-1.5 hover:border-[var(--accent)] cursor-pointer"
                    >
                      <QrCode className="h-3.5 w-3.5" /> Enroll / Rotate TOTP QR
                    </button>
                  ) : (
                    <div className="flex flex-wrap items-center gap-4">
                      <img src={totpQr} alt="TOTP QR code" className="h-28 w-28 rounded-lg bg-white p-1" />
                      <div className="space-y-2">
                        <div className="font-mono text-[11px] text-[var(--text-muted)]">Key: {totpManualKey}</div>
                        <div className="flex gap-2">
                          <input
                            value={totpCode}
                            onChange={(e) => setTotpCode(e.target.value)}
                            placeholder="6-digit code"
                            className="w-32 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1 font-mono"
                          />
                          <button
                            type="button"
                            onClick={async () => {
                              const res = await api.enableTotp(totpHandle, totpCode);
                              onUserUpdated(res.user);
                              setTotpQr('');
                              setTotpCode('');
                              setNotice('TOTP enabled.');
                            }}
                            className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-3 py-1 font-semibold text-[var(--accent-ink)] cursor-pointer"
                          >
                            <Check className="h-3.5 w-3.5" /> Confirm
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </section>

                {user.role === 'admin' && (
                  <section className="space-y-3 pb-5 border-b border-[var(--border)]">
                    <h4 className="text-sm font-semibold">Manage Users ({users.length})</h4>
                    <form
                      onSubmit={async (e) => {
                        e.preventDefault();
                        try {
                          const res = await api.createUser({
                            email: newUserEmail,
                            displayName: newUserName,
                            password: newUserPassword,
                            role: newUserRole,
                          });
                          setUsers((prev) => [...prev, res.user]);
                          setIssuedRecovery(res.recoveryCode);
                          setNewUserEmail('');
                          setNewUserName('');
                          setNewUserPassword('');
                        } catch (err: unknown) {
                          setError(err instanceof Error ? err.message : 'Unable to create user.');
                        }
                      }}
                      className="grid grid-cols-1 sm:grid-cols-4 gap-2"
                    >
                      <input value={newUserEmail} onChange={(e) => setNewUserEmail(e.target.value)} placeholder="email@domain.com" required className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5" />
                      <input value={newUserName} onChange={(e) => setNewUserName(e.target.value)} placeholder="Display name" required className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5" />
                      <input type="password" value={newUserPassword} onChange={(e) => setNewUserPassword(e.target.value)} placeholder="Initial password" required className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5" />
                      <div className="flex gap-1.5">
                        <select value={newUserRole} onChange={(e) => setNewUserRole(e.target.value as 'member' | 'admin')} className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1.5">
                          <option value="member">member</option>
                          <option value="admin">admin</option>
                        </select>
                        <button type="submit" className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 py-1.5 font-semibold text-[var(--accent-ink)] cursor-pointer">
                          <UserPlus className="h-3.5 w-3.5" /> Add
                        </button>
                      </div>
                    </form>
                    {issuedRecovery && (
                      <div className="rounded-lg border border-[var(--accent)]/50 bg-[var(--accent-soft)] px-3 py-2 font-mono text-[var(--accent)]">
                        One-time recovery code: {issuedRecovery}
                      </div>
                    )}
                    <div className="space-y-1">
                      {users.map((u) => (
                        <div key={u.id} className="flex items-center justify-between rounded-lg border border-[var(--border)] bg-[var(--canvas)] px-3 py-1.5">
                          <span>
                            <strong>{u.displayName}</strong> ({u.email})
                          </span>
                          <span className="font-mono text-[10px] uppercase text-[var(--accent)]">{u.role}</span>
                        </div>
                      ))}
                    </div>
                    {auditEvents.length > 0 && (
                      <div className="pt-2 space-y-1">
                        <div className="font-semibold text-[var(--text-muted)]">Recent Security Events</div>
                        <div className="max-h-36 overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--canvas)] p-2 font-mono text-[10px] space-y-1">
                          {auditEvents.map((ev, i) => (
                            <div key={i} className="flex justify-between gap-2">
                              <span className="text-[var(--accent)]">{ev.event}</span>
                              <span className="text-[var(--text-muted)]">{ev.timestamp.slice(0, 19).replace('T', ' ')}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </section>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
