import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import {
  BookOpen,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  DollarSign,
  FileText,
  Film,
  Folder,
  FolderPlus,
  Image as ImageIcon,
  LogOut,
  Menu,
  MessageSquare,
  MessageSquarePlus,
  Check,
  Moon,
  Pencil,
  Pin,
  Search,
  Settings,
  Shield,
  Sparkles,
  StickyNote,
  Sun,
  Trash2,
  Upload,
  Workflow,
  X,
} from 'lucide-react';
import { IntensorLogo } from './components/IntensorLogo.tsx';
import { AuthScreen } from './components/AuthScreen.tsx';
import { ChatView } from './components/ChatView.tsx';
import { DocumentsView } from './components/DocumentsView.tsx';
import { MotionStudioView } from './components/MotionStudioView.tsx';
import { ImageStudioView } from './components/ImageStudioView.tsx';
import { AgentsSkillsView } from './components/AgentsSkillsView.tsx';
import { PlanRunner } from './components/PlanRunner.tsx';
import { UsageDashboardView } from './components/UsageDashboardView.tsx';
import { VaultView } from './components/VaultView.tsx';
import { UserGuideView } from './components/UserGuideView.tsx';
import { SettingsModal, type SettingsTabId } from './components/SettingsModal.tsx';
import { OnboardingModal } from './components/OnboardingModal.tsx';
import { CommandPalette } from './components/CommandPalette.tsx';
import { api, setCsrfToken } from './lib/api.ts';
import { exportThreadAsMarkdown } from './lib/exporters.ts';
import type {
  CatalogModel,
  ChatThread,
  FontScale,
  MemoryRule,
  MessageAttachment,
  ProviderId,
  PrunedModelEntry,
  PublicUser,
  ThemeMode,
  UsageSummary,
  UserWorkspace,
  WorkspaceDocumentRecord,
  WorkspaceTab,
} from './lib/types.ts';

function readLocalPref<T extends string>(key: string, fallback: T): T {
  try {
    const val = localStorage.getItem(key);
    return (val as T) || fallback;
  } catch {
    return fallback;
  }
}

export default function App() {
  const stopStreamRef = useRef<() => void>(() => {});
  const scratchpadTimerRef = useRef<number | null>(null);

  const [loading, setLoading] = useState(true);
  const [claimed, setClaimed] = useState(false);
  const [defaultEmail, setDefaultEmail] = useState('');
  const [user, setUser] = useState<PublicUser | null>(null);
  const [workspace, setWorkspace] = useState<UserWorkspace | null>(null);

  const [activeTab, setActiveTab] = useState<WorkspaceTab>(() => {
    if (typeof window === 'undefined') return 'chat';
    if (window.location.pathname === '/user-guide') return 'guide';
    if (window.location.pathname === '/image') return 'image';
    if (window.location.pathname === '/prompts') return 'prompts';
    return 'chat';
  });
  const [usageSummary, setUsageSummary] = useState<UsageSummary | null>(null);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null);
  const [threadSearch, setThreadSearch] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(false);

  // Dynamic catalog state
  const [catalogModels, setCatalogModels] = useState<CatalogModel[]>([]);
  const [prunedModels, setPrunedModels] = useState<PrunedModelEntry[]>([]);
  const [configuredProviders, setConfiguredProviders] = useState<ProviderId[]>([]);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [syncingModels, setSyncingModels] = useState(false);

  // 8-tab Settings Modal state
  const [settingsOpen, setSettingsOpen] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return new URLSearchParams(window.location.search).has('settings');
  });
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>(() => {
    if (typeof window === 'undefined') return 'general';
    const q = new URLSearchParams(window.location.search).get('settings');
    if (q === 'connectors' || q === 'providers' || q === 'search' || q === 'memory' || q === 'agents' || q === 'usage' || q === 'users') {
      return q;
    }
    return 'general';
  });

  // Sidebar power features
  const [bulkMode, setBulkMode] = useState(false);
  const [bulkSelected, setBulkSelected] = useState<string[]>([]);
  const [showFolderForm, setShowFolderForm] = useState(false);
  const [folderNameDraft, setFolderNameDraft] = useState('');
  const [folderPromptDraft, setFolderPromptDraft] = useState('');
  const [editingFolderId, setEditingFolderId] = useState<string | null>(null);
  const [showScratchpad, setShowScratchpad] = useState(false);
  const [scratchpadDraft, setScratchpadDraft] = useState('');
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [toolsNavOpen, setToolsNavOpen] = useState(false);

  // Sidebar inline thread delete confirmation & rename
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [injectedDraft, setInjectedDraft] = useState<string | null>(null);

  // Global drag-and-drop overlay
  const [dragActive, setDragActive] = useState(false);

  useEffect(() => {
    const clearDrag = () => setDragActive(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDragActive(false);
    };
    window.addEventListener('dragend', clearDrag);
    window.addEventListener('drop', clearDrag);
    window.addEventListener('blur', clearDrag);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('dragend', clearDrag);
      window.removeEventListener('drop', clearDrag);
      window.removeEventListener('blur', clearDrag);
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  const [droppedAttachments, setDroppedAttachments] = useState<MessageAttachment[]>([]);

  const [theme, setTheme] = useState<ThemeMode>(() => readLocalPref('intensor-theme', 'dark'));
  const [fontScale, setFontScale] = useState<FontScale>(() => readLocalPref('intensor-scale', 'M'));

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') root.classList.add('dark');
    else root.classList.remove('dark');
    try {
      localStorage.setItem('intensor-theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  useEffect(() => {
    document.documentElement.setAttribute('data-scale', fontScale);
    try {
      localStorage.setItem('intensor-scale', fontScale);
    } catch {
      // ignore
    }
  }, [fontScale]);

  const openSettings = useCallback((nextTab: SettingsTabId = 'general') => {
    setSettingsTab(nextTab);
    setSettingsOpen(true);
    setSidebarOpen(false);
  }, []);

  const navigateTab = useCallback((tab: WorkspaceTab) => {
    if (tab === 'vault') {
      setSettingsTab('providers');
      setSettingsOpen(true);
      setSidebarOpen(false);
      return;
    }
    setActiveTab(tab);
    setSidebarOpen(false);
    if (typeof window !== 'undefined') {
      const targetPath =
        tab === 'guide' ? '/user-guide' : tab === 'image' ? '/image' : tab === 'prompts' ? '/prompts' : '/';
      if (window.location.pathname !== targetPath) {
        window.history.pushState({}, '', targetPath);
      }
    }
  }, []);

  useEffect(() => {
    const onPop = () => {
      if (window.location.pathname === '/user-guide') setActiveTab('guide');
      else if (window.location.pathname === '/image') setActiveTab('image');
      else if (window.location.pathname === '/prompts') setActiveTab('prompts');
      else setActiveTab('chat');
    };
    window.addEventListener('popstate', onPop);
    const onOpenOnboarding = () => setOnboardingOpen(true);
    const onNavEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ tab?: WorkspaceTab; settingsTab?: SettingsTabId }>).detail;
      if (detail?.settingsTab) {
        openSettings(detail.settingsTab);
      } else if (detail?.tab) {
        navigateTab(detail.tab);
      }
    };
    window.addEventListener('intensor:open-onboarding', onOpenOnboarding);
    window.addEventListener('intensor:navigate', onNavEvent);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('intensor:open-onboarding', onOpenOnboarding);
      window.removeEventListener('intensor:navigate', onNavEvent);
    };
  }, [navigateTab, openSettings]);

  // Auto-open First-Run Onboarding when a user signs in with zero configured API keys
  useEffect(() => {
    if (!user || !workspace || !catalogLoaded) return;
    if (configuredProviders.length === 0 && !readLocalPref('intensor.onboarding.done', '')) {
      setOnboardingOpen(true);
    }
  }, [user, workspace, catalogLoaded, configuredProviders.length]);

  const loadCatalog = useCallback(async () => {
    try {
      const res = await api.getModels();
      setCatalogModels(res.models);
      setPrunedModels(res.prunedModels ?? []);
      setConfiguredProviders(res.configuredProviders);
      setLastSyncedAt(res.lastSyncedAt);
      setCatalogLoaded(true);
    } catch {
      // ignore when unauthenticated
    }
  }, []);

  const handleSyncModels = useCallback(async () => {
    setSyncingModels(true);
    try {
      const res = await api.syncModels();
      setCatalogModels(res.models);
      setPrunedModels(res.prunedModels ?? []);
      setConfiguredProviders(res.configuredProviders);
      setLastSyncedAt(res.lastSyncedAt);
    } finally {
      setSyncingModels(false);
    }
  }, []);

  async function hydrateWorkspace() {
    const [wsRes] = await Promise.all([api.getWorkspace(), loadCatalog()]);
    setWorkspace(wsRes.workspace);
    setScratchpadDraft(wsRes.workspace.scratchpad || '');
    setActiveThreadId(wsRes.workspace.threads[0]?.id ?? null);
    if (wsRes.workspace.preferences) {
      setTheme(wsRes.workspace.preferences.theme);
      setFontScale(wsRes.workspace.preferences.fontScale);
    }
    api
      .getUsage()
      .then((u) => setUsageSummary(u))
      .catch(() => {});
  }

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const status = await api.getAuthStatus();
        if (!active) return;
        setClaimed(status.claimed);
        setDefaultEmail(status.defaultEmail);
        if (status.authenticated && status.user && status.csrfToken) {
          setCsrfToken(status.csrfToken);
          setUser(status.user);
          await hydrateWorkspace();
        }
      } catch {
        // remain unauthenticated
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const handleCreateThread = useCallback(
    async (providerOverride?: ProviderId, modelOverride?: string): Promise<ChatThread> => {
      const res = await api.createThread({
        provider: providerOverride ?? workspace?.preferences.defaultProvider ?? configuredProviders[0] ?? 'nvidia',
        model: modelOverride ?? workspace?.preferences.defaultModel ?? '',
        folderId: selectedFolderId,
      });
      setWorkspace((prev) =>
        prev ? { ...prev, threads: [res.thread, ...prev.threads] } : prev
      );
      setActiveThreadId(res.thread.id);
      navigateTab('chat');
      return res.thread;
    },
    [workspace?.preferences, configuredProviders, selectedFolderId, navigateTab]
  );

  // Global keyboard shortcuts: Cmd/Ctrl+K, Cmd/Ctrl+Shift+N, Esc
  useEffect(() => {
    if (!user) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (mod && e.shiftKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        void handleCreateThread();
      } else if (e.key === 'Escape') {
        if (paletteOpen) {
          setPaletteOpen(false);
        } else {
          stopStreamRef.current();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [user, paletteOpen, handleCreateThread]);

  async function persistPreferences(nextTheme: ThemeMode, nextScale: FontScale) {
    if (!workspace) return;
    const nextPrefs = { ...workspace.preferences, theme: nextTheme, fontScale: nextScale };
    setWorkspace({ ...workspace, preferences: nextPrefs });
    try {
      await api.savePreferences(nextPrefs);
    } catch {
      // local preference already applied
    }
  }

  function handleToggleTheme() {
    const next: ThemeMode = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    void persistPreferences(next, fontScale);
  }

  function handleSetFontScale(next: FontScale) {
    setFontScale(next);
    void persistPreferences(theme, next);
  }

  async function handleAuthenticated(authedUser: PublicUser, csrfToken: string) {
    setCsrfToken(csrfToken);
    setClaimed(true);
    setUser(authedUser);
    navigateTab('chat');
    await hydrateWorkspace();
  }

  async function handleLogout() {
    try {
      await api.logout();
    } catch {
      // clear local regardless
    }
    setCsrfToken('');
    setUser(null);
    setWorkspace(null);
    setActiveThreadId(null);
    setSidebarOpen(false);
  }

  async function handleUpdateThread(
    id: string,
    patch: {
      title?: string;
      provider?: ProviderId;
      model?: string;
      systemPrompt?: string;
      folderId?: string | null;
      pinned?: boolean;
      autoTitle?: boolean;
    }
  ) {
    const res = await api.updateThread(id, patch);
    setWorkspace((prev) =>
      prev ? { ...prev, threads: prev.threads.map((t) => (t.id === id ? res.thread : t)) } : prev
    );
  }

  async function handleDeleteThread(id: string) {
    await api.deleteThread(id);
    setWorkspace((prev) => {
      if (!prev) return prev;
      const nextThreads = prev.threads.filter((t) => t.id !== id);
      if (activeThreadId === id) setActiveThreadId(nextThreads[0]?.id ?? null);
      return { ...prev, threads: nextThreads };
    });
  }

  async function handleBulkDelete() {
    if (bulkSelected.length === 0) return;
    const res = await api.bulkDeleteThreads(bulkSelected);
    setWorkspace((prev) => (prev ? { ...prev, threads: res.threads } : prev));
    if (activeThreadId && bulkSelected.includes(activeThreadId)) {
      setActiveThreadId(res.threads[0]?.id ?? null);
    }
    setBulkSelected([]);
    setBulkMode(false);
  }

  async function handleEnsureThread(provider: ProviderId, model: string): Promise<ChatThread> {
    const existing = workspace?.threads.find((t) => t.id === activeThreadId);
    if (existing) return existing;
    return handleCreateThread(provider, model);
  }

  function handleScratchpadChange(val: string) {
    setScratchpadDraft(val);
    if (scratchpadTimerRef.current) window.clearTimeout(scratchpadTimerRef.current);
    scratchpadTimerRef.current = window.setTimeout(() => {
      void api.saveScratchpad(val).catch(() => {});
    }, 500);
  }

  async function handleSaveFolder() {
    if (!folderNameDraft.trim()) return;
    if (editingFolderId) {
      const res = await api.updateFolder(editingFolderId, {
        name: folderNameDraft.trim(),
        systemPrompt: folderPromptDraft,
      });
      setWorkspace((prev) =>
        prev
          ? {
              ...prev,
              folders: prev.folders.map((f) => (f.id === editingFolderId ? res.folder : f)),
            }
          : prev
      );
    } else {
      const res = await api.createFolder(folderNameDraft.trim(), folderPromptDraft);
      setWorkspace((prev) => (prev ? { ...prev, folders: [...prev.folders, res.folder] } : prev));
    }
    setFolderNameDraft('');
    setFolderPromptDraft('');
    setEditingFolderId(null);
    setShowFolderForm(false);
  }

  // Global drag-and-drop handlers
  function handleDragOver(e: DragEvent<HTMLDivElement>) {
    if (e.dataTransfer.types.includes('Files')) {
      e.preventDefault();
      setDragActive(true);
    }
  }

  async function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragActive(false);
    const files = Array.from(e.dataTransfer.files ?? []);
    if (files.length === 0) return;

    const added: MessageAttachment[] = [];
    for (const file of files) {
      if (file.type.startsWith('image/')) {
        const dataUrl = await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.readAsDataURL(file);
        });
        added.push({ name: file.name, mimeType: file.type, dataUrl, kind: 'image' });
      } else {
        const text = await file.text();
        added.push({ name: file.name, mimeType: file.type || 'text/plain', dataUrl: text.slice(0, 18000), kind: 'text' });
      }
    }
    if (added.length > 0) {
      setDroppedAttachments(added);
      navigateTab('chat');
    }
  }

  const filteredThreads = useMemo(() => {
    let list = workspace?.threads ?? [];
    if (selectedFolderId) list = list.filter((t) => t.folderId === selectedFolderId);
    const q = threadSearch.trim().toLowerCase();
    if (q) list = list.filter((t) => t.title.toLowerCase().includes(q));
    return list;
  }, [workspace?.threads, selectedFolderId, threadSearch]);

  const pinnedThreads = useMemo(() => filteredThreads.filter((t) => t.pinned), [filteredThreads]);
  const regularThreads = useMemo(() => filteredThreads.filter((t) => !t.pinned), [filteredThreads]);

  const activeThread = useMemo(
    () => workspace?.threads.find((t) => t.id === activeThreadId) ?? null,
    [workspace?.threads, activeThreadId]
  );

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[var(--canvas)] text-[var(--text)]">
        <div className="flex items-center gap-3 text-sm text-[var(--text-muted)]">
          <IntensorLogo size={28} />
          <span>Loading workspace…</span>
        </div>
      </div>
    );
  }

  if (!user || !workspace) {
    return (
      <AuthScreen
        claimed={claimed}
        defaultEmail={defaultEmail}
        theme={theme}
        onToggleTheme={handleToggleTheme}
        onAuthenticated={(u, token) => void handleAuthenticated(u, token)}
      />
    );
  }

  const navItems: Array<{ id: WorkspaceTab; label: string; icon: typeof MessageSquare }> = [
    { id: 'chat', label: 'Chat Studio', icon: MessageSquare },
    { id: 'image', label: 'Image Studio', icon: ImageIcon },
    { id: 'motion', label: 'Motion Studio', icon: Film },
    { id: 'agents', label: 'Agents & Skills', icon: Shield },
    { id: 'prompts', label: 'Prompts', icon: Sparkles },
    { id: 'recipes', label: 'Recipes', icon: Workflow },
    { id: 'usage', label: 'Usage & Budget', icon: DollarSign },
    { id: 'documents', label: 'Document Lab', icon: FileText },
    { id: 'vault', label: 'Settings & Vault', icon: Settings },
    { id: 'guide', label: 'Help / Guide', icon: BookOpen },
  ];

  const renderThreadRow = (thread: ChatThread) => {
    const isActive = activeTab === 'chat' && activeThreadId === thread.id;
    const checked = bulkSelected.includes(thread.id);
    const isConfirmingDelete = confirmDeleteId === thread.id;
    const isRenaming = renamingThreadId === thread.id;
    return (
      <li
        key={thread.id}
        className={`group flex items-center gap-0.5 rounded-lg transition-colors ${
          isActive ? 'bg-[var(--surface-hover)]' : 'hover:bg-[var(--surface-hover)]/70'
        }`}
      >
        {bulkMode && (
          <input
            type="checkbox"
            aria-label={`Select ${thread.title}`}
            checked={checked}
            onChange={(e) =>
              setBulkSelected((prev) =>
                e.target.checked ? [...prev, thread.id] : prev.filter((id) => id !== thread.id)
              )
            }
            className="ml-1.5 w-3.5 h-3.5 accent-[#b8e27f] shrink-0"
          />
        )}
        {isRenaming ? (
          <form
            className="flex-1 flex items-center gap-1 px-1.5 py-1 min-w-0"
            onSubmit={(e) => {
              e.preventDefault();
              if (renameDraft.trim()) void handleUpdateThread(thread.id, { title: renameDraft.trim() });
              setRenamingThreadId(null);
            }}
          >
            <input
              type="text"
              aria-label="Rename conversation"
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setRenamingThreadId(null);
              }}
              autoFocus
              className="flex-1 min-w-0 rounded border border-[var(--accent)] bg-[var(--input-bg)] px-1.5 py-0.5 text-xs"
            />
            <button type="submit" aria-label="Confirm rename" className="p-1 text-[var(--accent)] cursor-pointer shrink-0">
              <Check className="w-3 h-3" />
            </button>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => {
              setConfirmDeleteId(null);
              setActiveThreadId(thread.id);
              navigateTab('chat');
            }}
            className={`flex-1 min-w-0 text-left px-2.5 py-1.5 rounded-lg text-xs truncate cursor-pointer transition-colors ${
              isActive ? 'text-[var(--text)] font-medium' : 'text-[var(--text-muted)] group-hover:text-[var(--text)]'
            }`}
          >
            {thread.title}
          </button>
        )}
        {!bulkMode && !isRenaming && (
          <div className="flex items-center gap-0.5 pr-1 shrink-0">
            {isConfirmingDelete ? (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setConfirmDeleteId(null);
                    void handleDeleteThread(thread.id);
                  }}
                  aria-label={`Confirm delete ${thread.title}`}
                  className="px-1.5 py-0.5 rounded bg-[var(--danger)] text-white text-[10px] font-semibold cursor-pointer"
                >
                  Del
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteId(null)}
                  aria-label="Cancel delete"
                  className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setRenamingThreadId(thread.id);
                    setRenameDraft(thread.title);
                    setConfirmDeleteId(null);
                  }}
                  aria-label={`Rename ${thread.title}`}
                  title="Rename"
                  className="p-1 rounded opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer"
                >
                  <Pencil className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() => void handleUpdateThread(thread.id, { pinned: !thread.pinned })}
                  aria-label={thread.pinned ? `Unpin ${thread.title}` : `Pin ${thread.title}`}
                  title={thread.pinned ? 'Unpin' : 'Pin'}
                  className={`p-1 rounded opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 cursor-pointer ${
                    thread.pinned ? 'opacity-100 text-[var(--accent)]' : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                  }`}
                >
                  <Pin className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteId(thread.id)}
                  aria-label={`Delete ${thread.title}`}
                  title="Delete conversation"
                  className="p-1 rounded opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </>
            )}
          </div>
        )}
      </li>
    );
  };

  return (
    <div
      className="h-screen flex bg-[var(--canvas)] text-[var(--text)] overflow-hidden relative"
      onDragOver={handleDragOver}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target || e.relatedTarget === null) setDragActive(false);
      }}
      onDrop={(e) => void handleDrop(e)}
    >
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>

      {/* Global Drag & Drop #b8e27f Overlay */}
      {dragActive && (
        <div className="fixed inset-4 z-50 rounded-2xl border-2 border-dashed border-[#b8e27f] bg-[#050507]/90 flex flex-col items-center justify-center pointer-events-none text-[#F4F5F7]">
          <Upload className="w-10 h-10 text-[#b8e27f] mb-3" />
          <div className="font-display text-lg font-semibold">Drop files to attach</div>
          <div className="text-xs text-[#b8e27f] font-mono mt-1">Images, PDF, DOCX, CSV, or source code</div>
        </div>
      )}

      {/* Mobile sidebar backdrop */}
      {sidebarOpen && (
        <div
          aria-hidden="true"
          onClick={() => setSidebarOpen(false)}
          className="fixed inset-0 bg-black/60 z-30 md:hidden"
        />
      )}

      {/* Left Sidebar */}
      <aside
        aria-label="Workspace navigation"
        className={`fixed md:static inset-y-0 left-0 z-40 w-[276px] shrink-0 flex flex-col border-r border-[var(--border)] bg-[var(--surface)] transition-transform duration-150 ${
          sidebarOpen ? 'translate-x-0' : '-translate-x-full md:translate-x-0'
        }`}
      >
        <div className="flex items-center justify-between px-4 py-3.5 border-b border-[var(--border)]">
          <div className="flex items-center gap-2.5 min-w-0">
            <IntensorLogo size={24} className="shrink-0" />
            <span className="font-display text-base font-semibold tracking-tight truncate">Intensor</span>
          </div>
          <button
            type="button"
            onClick={() => setSidebarOpen(false)}
            aria-label="Close navigation menu"
            className="md:hidden p-1.5 rounded-md hover:bg-[var(--surface-hover)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Quiet-Authority New Chat + Search */}
        <div className="px-3 pt-3 pb-2 space-y-2">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleCreateThread()}
              className="flex-1 inline-flex items-center gap-2 px-2.5 py-2 text-xs font-medium rounded-lg border border-[var(--border)] bg-[var(--canvas)] text-[var(--text)] hover:bg-[var(--surface-hover)] hover:border-[var(--accent)]/40 transition-colors cursor-pointer"
            >
              <MessageSquarePlus className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
              <span>New chat</span>
            </button>
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              aria-label="Open command palette"
              title="Command Palette (Cmd/Ctrl+K)"
              className="px-2.5 py-2 text-[11px] font-mono rounded-lg border border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)] cursor-pointer"
            >
              ⌘K
            </button>
          </div>
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              aria-label="Search conversations"
              placeholder="Search"
              value={threadSearch}
              onChange={(e) => setThreadSearch(e.target.value)}
              className="w-full rounded-lg bg-[var(--canvas)] border border-transparent focus:border-[var(--border)] pl-8 pr-2.5 py-1.5 text-xs placeholder:text-[var(--text-muted)] focus:outline-none"
            />
          </div>
        </div>

        {/* Scrollable Folders & Threads */}
        <div className="flex-1 overflow-y-auto px-3 py-2 space-y-4">
          {/* Project Folders */}
          <div>
            <div className="flex items-center justify-between px-1 mb-1">
              <span className="text-[11px] font-medium text-[var(--text-muted)]">Project Folders</span>
              <button
                type="button"
                onClick={() => {
                  setEditingFolderId(null);
                  setFolderNameDraft('');
                  setFolderPromptDraft('');
                  setShowFolderForm((v) => !v);
                }}
                aria-label="Create project folder"
                className="p-1 rounded hover:bg-[var(--surface-hover)] text-[var(--text-muted)] cursor-pointer"
              >
                <FolderPlus className="w-3.5 h-3.5" />
              </button>
            </div>

            {showFolderForm && (
              <div className="mb-2 p-2 rounded-lg border border-[var(--border)] bg-[var(--canvas)] space-y-1.5">
                <input
                  type="text"
                  placeholder="Folder name"
                  value={folderNameDraft}
                  onChange={(e) => setFolderNameDraft(e.target.value)}
                  className="w-full rounded border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1 text-xs"
                />
                <textarea
                  rows={2}
                  placeholder="Shared system prompt for this folder…"
                  value={folderPromptDraft}
                  onChange={(e) => setFolderPromptDraft(e.target.value)}
                  className="w-full rounded border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1 text-xs"
                />
                <div className="flex justify-end gap-1.5">
                  <button type="button" onClick={() => setShowFolderForm(false)} className="text-[11px] px-2 py-0.5 cursor-pointer">
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSaveFolder()}
                    className="text-[11px] px-2 py-0.5 rounded bg-[var(--accent)] text-[var(--accent-ink)] font-medium cursor-pointer"
                  >
                    Save
                  </button>
                </div>
              </div>
            )}

            <ul className="space-y-0.5">
              <li>
                <button
                  type="button"
                  onClick={() => setSelectedFolderId(null)}
                  className={`w-full flex items-center gap-2 px-2 py-1 rounded text-xs cursor-pointer ${
                    selectedFolderId === null ? 'bg-[var(--surface-hover)] font-medium' : 'text-[var(--text-muted)] hover:bg-[var(--surface-hover)]'
                  }`}
                >
                  <Folder className="w-3 h-3 shrink-0" />
                  All conversations
                </button>
              </li>
              {workspace.folders.map((folder) => (
                <li key={folder.id} className="group flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setSelectedFolderId(folder.id)}
                    className={`flex-1 min-w-0 flex items-center gap-2 px-2 py-1 rounded text-xs truncate cursor-pointer ${
                      selectedFolderId === folder.id
                        ? 'bg-[var(--surface-hover)] font-medium'
                        : 'text-[var(--text-muted)] hover:bg-[var(--surface-hover)]'
                    }`}
                  >
                    <Folder className="w-3 h-3 shrink-0 text-[var(--accent)]" />
                    <span className="truncate">{folder.name}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingFolderId(folder.id);
                      setFolderNameDraft(folder.name);
                      setFolderPromptDraft(folder.systemPrompt);
                      setShowFolderForm(true);
                    }}
                    aria-label={`Edit folder ${folder.name}`}
                    className="p-1 opacity-0 group-hover:opacity-100 text-[var(--text-muted)] cursor-pointer text-[10px]"
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      await api.deleteFolder(folder.id);
                      setWorkspace((prev) =>
                        prev
                          ? {
                              ...prev,
                              folders: prev.folders.filter((f) => f.id !== folder.id),
                              threads: prev.threads.map((t) =>
                                t.folderId === folder.id ? { ...t, folderId: null } : t
                              ),
                            }
                          : prev
                      );
                      if (selectedFolderId === folder.id) setSelectedFolderId(null);
                    }}
                    aria-label={`Delete folder ${folder.name}`}
                    className="p-1 opacity-0 group-hover:opacity-100 text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </li>
              ))}
            </ul>
          </div>

          {/* Pinned Chats */}
          {pinnedThreads.length > 0 && (
            <div>
              <div className="px-1 mb-1 text-[11px] font-medium text-[var(--text-muted)]">Pinned</div>
              <ul className="space-y-0.5">{pinnedThreads.map(renderThreadRow)}</ul>
            </div>
          )}

          {/* Regular Chats + Bulk Delete */}
          <div>
            <div className="flex items-center justify-between px-1 mb-1">
              <span className="text-[11px] font-medium text-[var(--text-muted)]">Conversations</span>
              <div className="flex items-center gap-1">
                {bulkMode && bulkSelected.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleBulkDelete()}
                    className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-[var(--danger-soft)] text-[var(--danger)] cursor-pointer"
                  >
                    Delete ({bulkSelected.length})
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setBulkMode((v) => !v);
                    setBulkSelected([]);
                  }}
                  aria-label="Toggle bulk delete mode"
                  className="p-1 rounded hover:bg-[var(--surface-hover)] text-[var(--text-muted)] cursor-pointer"
                >
                  <CheckSquare className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
            <ul className="space-y-0.5">
              {regularThreads.length === 0 ? (
                <li className="px-2 py-2 text-xs text-[var(--text-muted)]">
                  {threadSearch.trim()
                    ? 'No matching threads.'
                    : pinnedThreads.length > 0
                      ? 'All conversations are pinned.'
                      : 'No conversations yet.'}
                </li>
              ) : (
                regularThreads.map(renderThreadRow)
              )}
            </ul>
          </div>
        </div>

        {/* Clean Claude-Style Studios, Tools & Account Footer */}
        <div className="border-t border-[var(--border)] px-3 py-2.5 space-y-1.5">
          {/* Primary Workspace Links */}
          <nav aria-label="Workspace studios" className="space-y-0.5">
            {navItems
              .filter((n) => ['image', 'agents', 'prompts'].includes(n.id))
              .map(({ id, label, icon: Icon }) => {
                const active = activeTab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => navigateTab(id)}
                    aria-current={active ? 'page' : undefined}
                    className={`w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg text-xs cursor-pointer transition-colors ${
                      active
                        ? 'bg-[var(--accent-soft)] text-[var(--text)] font-medium'
                        : 'text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]'
                    }`}
                  >
                    <Icon className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-[var(--accent)]' : ''}`} />
                    <span className="truncate">{label}</span>
                  </button>
                );
              })}

            <button
              type="button"
              onClick={() => setToolsNavOpen((v) => !v)}
              aria-expanded={toolsNavOpen}
              className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)] cursor-pointer transition-colors"
            >
              <span className="flex items-center gap-2.5">
                {toolsNavOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                <span>More Tools</span>
              </span>
              <span className="font-mono text-[10px] opacity-60">6</span>
            </button>

            {toolsNavOpen && (
              <div className="pl-3 space-y-0.5 pt-0.5">
                {navItems
                  .filter((n) => ['motion', 'recipes', 'documents', 'usage', 'guide'].includes(n.id))
                  .map(({ id, label, icon: Icon }) => {
                    const active = activeTab === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => navigateTab(id)}
                        aria-current={active ? 'page' : undefined}
                        className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs cursor-pointer transition-colors ${
                          active
                            ? 'bg-[var(--accent-soft)] text-[var(--text)] font-medium'
                            : 'text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]'
                        }`}
                      >
                        <Icon className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-[var(--accent)]' : ''}`} />
                        <span className="truncate">{label}</span>
                      </button>
                    );
                  })}
                <button
                  type="button"
                  onClick={() => setShowScratchpad((v) => !v)}
                  aria-pressed={showScratchpad}
                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs cursor-pointer transition-colors ${
                    showScratchpad
                      ? 'bg-[var(--accent-soft)] text-[var(--accent)] font-medium'
                      : 'text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]'
                  }`}
                >
                  <StickyNote className="w-3.5 h-3.5 shrink-0" />
                  <span>Scratchpad</span>
                </button>
              </div>
            )}
          </nav>

          {/* Compact User & Settings Bar */}
          <div className="pt-2 border-t border-[var(--border)] flex items-center justify-between gap-1.5 px-1">
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-1.5">
                <span className="text-xs font-medium truncate">{user.displayName}</span>
                <span className="text-[10px] text-[var(--text-muted)] font-mono shrink-0">{user.role}</span>
              </div>
              <div className="text-[10px] text-[var(--text-muted)] font-mono truncate">{user.email}</div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => openSettings('providers')}
                aria-label="Open Settings"
                title="Settings & API Keys"
                className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                <Settings className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={handleToggleTheme}
                aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
                title="Toggle theme"
                className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
              </button>
              <button
                type="button"
                onClick={() => void handleLogout()}
                aria-label="Sign out"
                title="Sign out"
                className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        <header className={`${activeTab === 'chat' ? 'flex md:hidden' : 'flex'} items-center justify-between gap-3 px-4 sm:px-6 h-12 border-b border-[var(--border)] bg-[var(--canvas)] shrink-0`}>
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              aria-label="Open navigation menu"
              className="md:hidden p-1.5 rounded-md border border-[var(--border)] cursor-pointer"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="text-sm font-medium truncate">
              Intensor <span aria-hidden="true" className="text-[var(--text-muted)] mx-1">/</span>{' '}
              <span className="text-[var(--text-muted)]">
                {navItems.find((i) => i.id === activeTab)?.label}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {activeTab !== 'chat' && (
              <button
                type="button"
                onClick={() => navigateTab('chat')}
                className="px-2.5 py-1 text-xs rounded-md border border-[var(--border)] hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                Back to Chat
              </button>
            )}
            <div
              role="group"
              aria-label="Font size scale"
              className="inline-flex items-center p-0.5 rounded-lg border border-[var(--border)] bg-[var(--input-bg)]"
            >
              {(['S', 'M', 'L'] as const).map((scale) => (
                <button
                  key={scale}
                  type="button"
                  onClick={() => handleSetFontScale(scale)}
                  aria-pressed={fontScale === scale}
                  className={`px-2 py-0.5 text-xs font-mono rounded-md cursor-pointer ${
                    fontScale === scale
                      ? 'bg-[var(--surface)] text-[var(--text)] font-semibold'
                      : 'text-[var(--text-muted)]'
                  }`}
                >
                  {scale}
                </button>
              ))}
            </div>
          </div>
        </header>

        <main id="main-content" className="flex-1 flex min-h-0 overflow-hidden">
          <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
            {activeTab === 'chat' && (
              <ChatView
                thread={activeThread}
                folders={workspace.folders}
                memories={workspace.memories}
                models={catalogModels}
                configuredProviders={configuredProviders}
                lastSyncedAt={lastSyncedAt}
                syncingModels={syncingModels}
                lockedCodingModel={workspace.lockedCodingModel}
                droppedAttachments={droppedAttachments}
                onClearDroppedAttachments={() => setDroppedAttachments([])}
                onSyncModels={handleSyncModels}
                onTogglePinModel={async (provider, id) => {
                  const res = await api.togglePinModel(provider, id);
                  setCatalogModels(res.models);
                }}
                onAddCustomModel={async (provider, id) => {
                  const res = await api.addCustomModel(provider, id);
                  setCatalogModels(res.models);
                  setConfiguredProviders(res.configuredProviders);
                }}
                onRemoveCustomModel={async (provider, id) => {
                  const res = await api.removeCustomModel(provider, id);
                  setCatalogModels(res.models);
                }}
                onSetLockedModel={async (locked) => {
                  const res = await api.setLockedModel(locked);
                  setWorkspace((prev) =>
                    prev ? { ...prev, lockedCodingModel: res.lockedCodingModel } : prev
                  );
                }}
                onEnsureThread={handleEnsureThread}
                onThreadUpdated={(updated) =>
                  setWorkspace((prev) =>
                    prev
                      ? { ...prev, threads: prev.threads.map((t) => (t.id === updated.id ? updated : t)) }
                      : prev
                  )
                }
                onForkedThread={(forked) => {
                  setWorkspace((prev) =>
                    prev ? { ...prev, threads: [forked, ...prev.threads] } : prev
                  );
                  setActiveThreadId(forked.id);
                }}
                onUpdateThread={handleUpdateThread}
                onDeleteThread={handleDeleteThread}
                onMemoriesUpdated={(nextMemories: MemoryRule[]) =>
                  setWorkspace((prev) => (prev ? { ...prev, memories: nextMemories } : prev))
                }
                onOpenVault={() => navigateTab('vault')}
                onOpenMotion={() => navigateTab('motion')}
                onOpenUsage={() => navigateTab('usage')}
                threadCostUsd={activeThread ? (usageSummary?.byThread[activeThread.id] ?? 0) : 0}
                budgetWarning={
                  usageSummary?.dailyExceeded
                    ? `Daily budget limit reached ($${usageSummary.dailyUsd.toFixed(4)} / $${usageSummary.budget.dailyUsdLimit.toFixed(2)}).`
                    : usageSummary?.monthlyExceeded
                      ? `Monthly budget limit reached ($${usageSummary.monthlyUsd.toFixed(4)} / $${usageSummary.budget.monthlyUsdLimit.toFixed(2)}).`
                      : null
                }
                onUsageEvent={(costUsd, dailyExceeded, monthlyExceeded) => {
                  setUsageSummary((prev) =>
                    prev
                      ? {
                          ...prev,
                          dailyExceeded: dailyExceeded ?? prev.dailyExceeded,
                          monthlyExceeded: monthlyExceeded ?? prev.monthlyExceeded,
                          byThread: activeThread
                            ? { ...prev.byThread, [activeThread.id]: costUsd }
                            : prev.byThread,
                        }
                      : prev
                  );
                }}
                defaultEffort={workspace.preferences.defaultEffort ?? 'med'}
                defaultTone={workspace.preferences.defaultTone ?? 'default'}
                injectedDraft={injectedDraft}
                onConsumeInjectedDraft={() => setInjectedDraft(null)}
                onNewChat={() => void handleCreateThread()}
                onRegisterStopStream={(fn) => {
                  stopStreamRef.current = fn;
                }}
              />
            )}

            {activeTab === 'image' && (
              <ImageStudioView
                chatModels={catalogModels}
                activeProvider={activeThread?.provider ?? workspace.preferences.defaultProvider ?? configuredProviders[0] ?? 'nvidia'}
                activeModel={activeThread?.model ?? workspace.preferences.defaultModel ?? catalogModels[0]?.id ?? ''}
                onOpenSettings={() => navigateTab('vault')}
              />
            )}

            {activeTab === 'agents' && (
              <AgentsSkillsView
                initialSection="skills"
                onInsertPrompt={(text) => {
                  setInjectedDraft(text);
                  navigateTab('chat');
                }}
              />
            )}

            {activeTab === 'prompts' && (
              <AgentsSkillsView
                initialSection="prompts"
                onInsertPrompt={(text) => {
                  setInjectedDraft(text);
                  navigateTab('chat');
                }}
              />
            )}

            {activeTab === 'recipes' && (
              <PlanRunner
                chatModels={catalogModels}
                activeProvider={activeThread?.provider ?? workspace.preferences.defaultProvider ?? configuredProviders[0] ?? 'nvidia'}
                activeModel={activeThread?.model ?? workspace.preferences.defaultModel ?? catalogModels[0]?.id ?? ''}
              />
            )}

            {activeTab === 'usage' && <UsageDashboardView onUsageUpdated={setUsageSummary} />}

            {activeTab === 'documents' && (
              <DocumentsView
                documents={workspace.documents}
                onDocumentAdded={(doc: WorkspaceDocumentRecord) =>
                  setWorkspace((prev) => (prev ? { ...prev, documents: [doc, ...prev.documents] } : prev))
                }
                onDocumentDeleted={(id) =>
                  setWorkspace((prev) =>
                    prev ? { ...prev, documents: prev.documents.filter((d) => d.id !== id) } : prev
                  )
                }
              />
            )}

            {activeTab === 'motion' && <MotionStudioView theme={theme} />}

            {activeTab === 'vault' && (
              <VaultView
                user={user}
                onUserUpdated={(updated) => setUser(updated)}
                onWorkspaceRestored={(ws) => {
                  setWorkspace(ws);
                  setActiveThreadId(ws.threads[0]?.id ?? null);
                }}
                onCatalogChanged={() => void loadCatalog()}
              />
            )}

            {activeTab === 'guide' && (
              <UserGuideView
                onOpenVault={() => openSettings('providers')}
                onOpenSettings={(tab) => openSettings(tab ?? 'general')}
              />
            )}
          </div>

          <OnboardingModal
            open={onboardingOpen}
            hasAnyKey={configuredProviders.length > 0}
            onClose={() => setOnboardingOpen(false)}
            onCompleted={async (opts) => {
              setOnboardingOpen(false);
              if (opts?.memories) {
                setWorkspace((prev) => (prev ? { ...prev, memories: opts.memories! } : prev));
              }
              if (workspace && (opts?.defaultEffort || opts?.defaultTone)) {
                const nextPrefs = {
                  ...workspace.preferences,
                  defaultEffort: opts.defaultEffort ?? workspace.preferences.defaultEffort ?? 'med',
                  defaultTone: opts.defaultTone ?? workspace.preferences.defaultTone ?? 'default',
                };
                setWorkspace((prev) => (prev ? { ...prev, preferences: nextPrefs } : prev));
                await api.savePreferences(nextPrefs).catch(() => {});
              }
              await handleSyncModels();
            }}
          />

          <SettingsModal
            open={settingsOpen}
            initialTab={settingsTab}
            onClose={() => setSettingsOpen(false)}
            user={user}
            theme={theme}
            fontScale={fontScale}
            preferences={workspace.preferences}
            memories={workspace.memories}
            models={catalogModels}
            prunedModels={prunedModels}
            onPreferencesChange={async (next) => {
              setTheme(next.theme);
              setFontScale(next.fontScale);
              setWorkspace((prev) => (prev ? { ...prev, preferences: next } : prev));
              await api.savePreferences(next);
            }}
            onMemoriesUpdated={(next) =>
              setWorkspace((prev) => (prev ? { ...prev, memories: next } : prev))
            }
            onUserUpdated={(updated) => setUser(updated)}
            onWorkspaceRestored={(ws) => {
              setWorkspace(ws);
              setActiveThreadId(ws.threads[0]?.id ?? null);
            }}
            onCatalogChanged={() => void loadCatalog()}
            onUsageUpdated={setUsageSummary}
          />

          {/* Scratchpad Persistent Side Drawer */}
          {showScratchpad && (
            <aside className="w-[300px] max-w-[85vw] border-l border-[var(--border)] bg-[var(--surface)] flex flex-col shrink-0 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold">Scratchpad</span>
                <button
                  type="button"
                  onClick={() => setShowScratchpad(false)}
                  aria-label="Close scratchpad"
                  className="p-1 rounded hover:bg-[var(--surface-hover)] cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <p className="text-[11px] text-[var(--text-muted)]">Autosaves locally to your workspace.</p>
              <textarea
                aria-label="Workspace scratchpad"
                value={scratchpadDraft}
                onChange={(e) => handleScratchpadChange(e.target.value)}
                placeholder="Notes, snippets, follow-ups…"
                className="flex-1 w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] p-3 text-xs font-mono resize-none"
              />
            </aside>
          )}
        </main>
      </div>

      {/* Cmd/Ctrl+K Command Palette */}
      <CommandPalette
        open={paletteOpen}
        threads={workspace.threads}
        folders={workspace.folders}
        theme={theme}
        onClose={() => setPaletteOpen(false)}
        onNewChat={() => void handleCreateThread()}
        onSelectThread={(id) => {
          setActiveThreadId(id);
          navigateTab('chat');
        }}
        onSelectFolder={(folderId) => setSelectedFolderId(folderId)}
        onNavigate={navigateTab}
        onSyncModels={() => void handleSyncModels()}
        onToggleScratchpad={() => setShowScratchpad((v) => !v)}
        onToggleTheme={handleToggleTheme}
        onCompactActive={
          activeThread
            ? () => {
                void api.compactThread(activeThread.id).then((res) => {
                  setWorkspace((prev) =>
                    prev
                      ? { ...prev, threads: prev.threads.map((t) => (t.id === res.thread.id ? res.thread : t)) }
                      : prev
                  );
                });
              }
            : undefined
        }
        onExportActiveMd={activeThread ? () => exportThreadAsMarkdown(activeThread) : undefined}
      />
    </div>
  );
}
