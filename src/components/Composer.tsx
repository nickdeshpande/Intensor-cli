import { useEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import {
  Compass,
  FileText,
  Globe,
  Link2,
  Mic,
  MicOff,
  Paperclip,
  Plus,
  Send,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Square,
  Swords,
  X,
} from 'lucide-react';
import { ModelPicker } from './ModelPicker.tsx';
import { api } from '../lib/api.ts';
import type {
  CatalogModel,
  EffortLevel,
  MessageAttachment,
  PromptTemplateDef,
  ProviderId,
  SkillDef,
  TonePreset,
} from '../lib/types.ts';

export interface ComposerSubmitOptions {
  content: string;
  provider: ProviderId;
  model: string;
  secondaryProvider?: ProviderId;
  secondaryModel?: string;
  effort: EffortLevel;
  tone: TonePreset;
  autoMode: boolean;
  searchEnabled: boolean;
  scrubPii: boolean;
  architectMode: boolean;
  planMode: boolean;
  arenaMode: boolean;
  attachments: MessageAttachment[];
  slashCommand?: 'compact' | 'resume' | 'memory' | 'clear';
}

interface ComposerProps {
  models: CatalogModel[];
  configuredProviders: ProviderId[];
  selectedProvider: ProviderId;
  selectedModel: string;
  defaultEffort?: EffortLevel;
  defaultTone?: TonePreset;
  injectedDraft?: string | null;
  onConsumeInjectedDraft?: () => void;
  lastSyncedAt: string | null;
  syncing: boolean;
  isStreaming: boolean;
  attachments: MessageAttachment[];
  onAttachmentsChange: (next: MessageAttachment[]) => void;
  onSelectModel: (provider: ProviderId, model: string) => void;
  onSyncModels: () => Promise<void>;
  onTogglePinModel: (provider: ProviderId, id: string) => Promise<void>;
  onAddCustomModel: (provider: ProviderId, id: string) => Promise<void>;
  onRemoveCustomModel: (provider: ProviderId, id: string) => Promise<void>;
  onOpenVault: () => void;
  onOpenMemory: () => void;
  onOpenSandbox?: () => void;
  onExportThread?: () => void;
  onNewChat?: () => void;
  onSubmit: (opts: ComposerSubmitOptions) => Promise<void>;
  onStopStream: () => void;
}

interface SlashEntry {
  cmd: string;
  label: string;
  badge: 'Command' | 'View' | 'Prompt' | 'Skill';
  template?: string;
  skillName?: string;
}

const BUILTIN_SLASH_COMMANDS: SlashEntry[] = [
  { cmd: '/mode', label: 'Switch mode: /mode auto | plan | architect | arena | search | scrub', badge: 'Command' },
  { cmd: '/plan', label: 'Structured step-by-step execution plan (/plan <task>)', badge: 'Command' },
  { cmd: '/model', label: 'Sync or switch model: /model sync | /model <name>', badge: 'Command' },
  { cmd: '/effort', label: 'Set reasoning effort: /effort low | med | high', badge: 'Command' },
  { cmd: '/tone', label: 'Set response tone: /tone default | technical | executive | seo | concise', badge: 'Command' },
  { cmd: '/auto', label: 'Toggle Auto MCP & tool execution mode', badge: 'Command' },
  { cmd: '/search', label: 'Toggle live web search & [1] citations', badge: 'Command' },
  { cmd: '/architect', label: 'Toggle no-code PRD / TRD architecture mode', badge: 'Command' },
  { cmd: '/arena', label: 'Toggle side-by-side dual model comparison', badge: 'Command' },
  { cmd: '/scrub', label: 'Toggle PII redaction before sending', badge: 'Command' },
  { cmd: '/sandbox', label: 'Open or close live Code/TSX Sandbox', badge: 'View' },
  { cmd: '/image', label: 'Open Image Studio', badge: 'View' },
  { cmd: '/motion', label: 'Open Motion Studio', badge: 'View' },
  { cmd: '/agents', label: 'Open Agents, Skills & Marketplace', badge: 'View' },
  { cmd: '/prompts', label: 'Open Saved Prompt Templates', badge: 'View' },
  { cmd: '/recipes', label: 'Open Multi-Step Recipes', badge: 'View' },
  { cmd: '/docs', label: 'Open Document Lab', badge: 'View' },
  { cmd: '/usage', label: 'Open Usage & Budget Dashboard', badge: 'View' },
  { cmd: '/settings', label: 'Open Settings Modal', badge: 'View' },
  { cmd: '/help', label: 'Open User Guide', badge: 'View' },
  { cmd: '/new', label: 'Start a fresh conversation', badge: 'Command' },
  { cmd: '/export', label: 'Export active chat as Markdown (.md)', badge: 'Command' },
  { cmd: '/compact', label: 'Compact conversation history (~12k token threshold)', badge: 'Command' },
  { cmd: '/resume', label: 'Resume from latest saved checkpoint', badge: 'Command' },
  { cmd: '/memory', label: 'Open auto-extracted memory rules', badge: 'Command' },
  { cmd: '/vault', label: 'Open Settings & API Keys Vault', badge: 'View' },
  { cmd: '/onboarding', label: 'Launch first-run API Key & Task Onboarding wizard', badge: 'Command' },
  { cmd: '/clear', label: 'Clear composer input & attachments', badge: 'Command' },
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

interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: { results: ArrayLike<{ 0: { transcript: string } }> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

export function Composer({
  models,
  configuredProviders,
  selectedProvider,
  selectedModel,
  defaultEffort = 'med',
  defaultTone = 'default',
  injectedDraft = null,
  onConsumeInjectedDraft,
  lastSyncedAt,
  syncing,
  isStreaming,
  attachments,
  onAttachmentsChange,
  onSelectModel,
  onSyncModels,
  onTogglePinModel,
  onAddCustomModel,
  onRemoveCustomModel,
  onOpenVault,
  onOpenMemory,
  onOpenSandbox,
  onExportThread,
  onNewChat,
  onSubmit,
  onStopStream,
}: ComposerProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);

  const [draft, setDraft] = useState('');
  const [effort, setEffort] = useState<EffortLevel>(defaultEffort);
  const [tone, setTone] = useState<TonePreset>(defaultTone);
  const [autoMode, setAutoMode] = useState(false);
  const [searchEnabled, setSearchEnabled] = useState(false);
  const [scrubPii, setScrubPii] = useState(false);
  const [architectMode, setArchitectMode] = useState(false);
  const [arenaMode, setArenaMode] = useState(false);
  const [secondaryProvider, setSecondaryProvider] = useState<ProviderId>(selectedProvider);
  const [secondaryModel, setSecondaryModel] = useState<string>('');

  const [showModesMenu, setShowModesMenu] = useState(false);
  const [showFetchUrl, setShowFetchUrl] = useState(false);
  const [urlInput, setUrlInput] = useState('');
  const [fetchingUrl, setFetchingUrl] = useState(false);
  const [attachNote, setAttachNote] = useState<string | null>(null);
  const [slashNotice, setSlashNotice] = useState<string | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [listening, setListening] = useState(false);

  const [savedPrompts, setSavedPrompts] = useState<PromptTemplateDef[]>([]);
  const [activeSkills, setActiveSkills] = useState<SkillDef[]>([]);

  useEffect(() => {
    setEffort(defaultEffort);
  }, [defaultEffort]);

  useEffect(() => {
    setTone(defaultTone);
  }, [defaultTone]);

  useEffect(() => {
    if (injectedDraft) {
      setDraft(injectedDraft);
      onConsumeInjectedDraft?.();
      textareaRef.current?.focus();
    }
  }, [injectedDraft, onConsumeInjectedDraft]);

  useEffect(() => {
    let mounted = true;
    api
      .getAgentsStore()
      .then((store) => {
        if (!mounted) return;
        setSavedPrompts(store.prompts ?? []);
        setActiveSkills((store.skills ?? []).filter((s) => s.active));
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);

  const allSlashEntries = useMemo<SlashEntry[]>(() => {
    const promptEntries: SlashEntry[] = savedPrompts.map((p) => ({
      cmd: `/prompt:${p.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`,
      label: `${p.title} (${p.category})`,
      badge: 'Prompt',
      template: p.template,
    }));
    const skillEntries: SlashEntry[] = activeSkills.map((s) => ({
      cmd: `/skill:${s.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`,
      label: s.description || `Apply skill: ${s.name}`,
      badge: 'Skill',
      skillName: s.name,
    }));
    return [...BUILTIN_SLASH_COMMANDS, ...promptEntries, ...skillEntries];
  }, [savedPrompts, activeSkills]);

  const showSlashPalette = !slashDismissed && draft.startsWith('/') && !draft.includes(' ');
  const filteredSlash = useMemo(() => {
    if (!showSlashPalette) return [];
    const q = draft.toLowerCase();
    return allSlashEntries.filter(
      (s) => s.cmd.toLowerCase().startsWith(q) || s.cmd.toLowerCase().includes(q.slice(1)) || s.label.toLowerCase().includes(q.slice(1))
    );
  }, [showSlashPalette, draft, allSlashEntries]);

  const activeSlashIdx = Math.min(slashIndex, Math.max(0, filteredSlash.length - 1));

  function flashSlash(msg: string) {
    setSlashNotice(msg);
    window.setTimeout(() => setSlashNotice((prev) => (prev === msg ? null : prev)), 2600);
  }

  async function handleFileSelect(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    if (files.length === 0) return;
    setAttachNote(null);

    const added: MessageAttachment[] = [];
    for (const file of files) {
      if (file.type.startsWith('image/')) {
        const dataUrl = await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.readAsDataURL(file);
        });
        added.push({ name: file.name, mimeType: file.type, dataUrl, kind: 'image' });
      } else if (/\.(docx|pdf)$/i.test(file.name)) {
        try {
          const base64 = arrayBufferToBase64(await file.arrayBuffer());
          const res = await api.parseDocument(file.name, base64);
          added.push({
            name: file.name,
            mimeType: 'text/plain',
            dataUrl: res.document.preview,
            kind: 'text',
          });
        } catch (err: unknown) {
          setAttachNote(err instanceof Error ? err.message : `Could not parse ${file.name}`);
        }
      } else {
        const text = await file.text();
        added.push({
          name: file.name,
          mimeType: file.type || 'text/plain',
          dataUrl: text.slice(0, 18000),
          kind: 'text',
        });
      }
    }
    if (added.length > 0) {
      onAttachmentsChange([...attachments, ...added]);
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  async function handleFetchUrl() {
    if (!urlInput.trim()) return;
    setFetchingUrl(true);
    setAttachNote(null);
    try {
      const res = await api.fetchUrl(urlInput.trim(), false);
      onAttachmentsChange([
        ...attachments,
        {
          name: res.title ? `${res.title.slice(0, 32)}.txt` : 'fetched-page.txt',
          mimeType: 'text/plain',
          dataUrl: `Source URL: ${res.url}\n\n${res.text}`,
          kind: 'text',
        },
      ]);
      setUrlInput('');
      setShowFetchUrl(false);
    } catch (err: unknown) {
      setAttachNote(err instanceof Error ? err.message : 'Unable to fetch URL.');
    } finally {
      setFetchingUrl(false);
    }
  }

  function toggleVoiceMic() {
    const w = window as unknown as {
      SpeechRecognition?: new () => BrowserSpeechRecognition;
      webkitSpeechRecognition?: new () => BrowserSpeechRecognition;
    };
    const SpeechRec = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!SpeechRec) {
      setAttachNote('Voice input is not supported in this browser.');
      return;
    }
    if (listening && recognitionRef.current) {
      recognitionRef.current.stop();
      setListening(false);
      return;
    }
    const rec = new SpeechRec();
    rec.lang = 'en-US';
    rec.continuous = false;
    rec.interimResults = false;
    rec.onresult = (ev) => {
      const parts: string[] = [];
      for (let i = 0; i < ev.results.length; i++) {
        parts.push(ev.results[i][0].transcript);
      }
      setDraft((prev) => (prev ? `${prev} ${parts.join(' ')}` : parts.join(' ')));
    };
    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);
    recognitionRef.current = rec;
    setListening(true);
    rec.start();
  }

  function applySlashEntry(entry: SlashEntry) {
    if (entry.badge === 'Prompt' && entry.template) {
      setDraft(entry.template);
      setSlashIndex(0);
      setSlashDismissed(false);
      flashSlash(`Inserted prompt template: ${entry.label}`);
      textareaRef.current?.focus();
      return;
    }
    if (entry.badge === 'Skill' && entry.skillName) {
      setDraft(`Use the "${entry.skillName}" skill to help me with: `);
      setSlashIndex(0);
      setSlashDismissed(false);
      flashSlash(`Invoking skill: ${entry.skillName}`);
      textareaRef.current?.focus();
      return;
    }
    applySlashCommand(entry.cmd);
  }

  function applySlashCommand(rawInput: string) {
    const parts = rawInput.trim().split(/\s+/);
    const cmd = (parts[0] || '').toLowerCase();
    const arg = parts.slice(1).join(' ').trim().toLowerCase();
    setSlashIndex(0);
    setSlashDismissed(false);

    const dynMatch = allSlashEntries.find((e) => e.cmd === cmd && (e.badge === 'Prompt' || e.badge === 'Skill'));
    if (dynMatch) {
      applySlashEntry(dynMatch);
      return;
    }

    const viewNav: Record<string, { tab?: string; settingsTab?: string }> = {
      '/image': { tab: 'image' },
      '/motion': { tab: 'motion' },
      '/agents': { tab: 'agents' },
      '/prompts': { tab: 'prompts' },
      '/recipes': { tab: 'recipes' },
      '/docs': { tab: 'documents' },
      '/usage': { tab: 'usage' },
      '/help': { tab: 'guide' },
      '/settings': { settingsTab: 'general' },
    };
    if (viewNav[cmd]) {
      setDraft('');
      window.dispatchEvent(new CustomEvent('intensor:navigate', { detail: viewNav[cmd] }));
      return;
    }

    if (cmd === '/sandbox') {
      setDraft('');
      onOpenSandbox?.();
      return;
    }
    if (cmd === '/export') {
      setDraft('');
      if (onExportThread) {
        onExportThread();
        flashSlash('Exported conversation as Markdown (.md)');
      } else {
        flashSlash('Start a conversation before exporting.');
      }
      return;
    }
    if (cmd === '/new') {
      setDraft('');
      onNewChat?.();
      return;
    }
    if (cmd === '/clear') {
      setDraft('');
      onAttachmentsChange([]);
      flashSlash('Cleared input & attachments');
      return;
    }
    if (cmd === '/auto') {
      setAutoMode((v) => {
        const next = !v;
        flashSlash(`Auto MCP tools ${next ? 'ON' : 'OFF'}`);
        return next;
      });
      setDraft('');
      return;
    }
    if (cmd === '/search') {
      setSearchEnabled((v) => {
        const next = !v;
        flashSlash(`Web Search ${next ? 'ON' : 'OFF'}`);
        return next;
      });
      setDraft('');
      return;
    }
    if (cmd === '/scrub') {
      setScrubPii((v) => {
        const next = !v;
        flashSlash(`PII Scrubber ${next ? 'ON' : 'OFF'}`);
        return next;
      });
      setDraft('');
      return;
    }
    if (cmd === '/architect') {
      setArchitectMode((v) => {
        const next = !v;
        flashSlash(`Architect mode ${next ? 'ON' : 'OFF'}`);
        return next;
      });
      setDraft('');
      return;
    }
    if (cmd === '/arena') {
      setArenaMode((v) => {
        const next = !v;
        flashSlash(`Arena dual-model mode ${next ? 'ON' : 'OFF'}`);
        return next;
      });
      setDraft('');
      return;
    }
    if (cmd === '/mode') {
      if (!arg) {
        setDraft('/mode ');
        flashSlash('Type: /mode auto | architect | arena | search | scrub | default');
        return;
      }
      if (arg === 'auto') { setAutoMode((v) => !v); flashSlash('Toggled Auto MCP mode'); }
      else if (arg === 'architect') { setArchitectMode((v) => !v); flashSlash('Toggled Architect mode'); }
      else if (arg === 'arena') { setArenaMode((v) => !v); flashSlash('Toggled Arena mode'); }
      else if (arg === 'search') { setSearchEnabled((v) => !v); flashSlash('Toggled Web Search'); }
      else if (arg === 'scrub' || arg === 'pii') { setScrubPii((v) => !v); flashSlash('Toggled PII Scrubber'); }
      else if (arg === 'plan') { setDraft('/plan '); flashSlash('Plan mode ready — type your task after /plan'); return; }
      else if (arg === 'default' || arg === 'reset') {
        setAutoMode(false); setArchitectMode(false); setArenaMode(false); setSearchEnabled(false); setScrubPii(false);
        flashSlash('Reset all modes to Default');
      } else {
        flashSlash('Unknown mode. Use: auto, plan, architect, arena, search, scrub, default');
        return;
      }
      setDraft('');
      return;
    }
    if (cmd === '/effort') {
      if (arg === 'low' || arg === 'med' || arg === 'medium' || arg === 'high') {
        const nextEffort: EffortLevel = arg === 'medium' ? 'med' : arg;
        setEffort(nextEffort);
        setDraft('');
        flashSlash(`Reasoning effort set to ${nextEffort.toUpperCase()}`);
        return;
      }
      const order: EffortLevel[] = ['low', 'med', 'high'];
      const next = order[(order.indexOf(effort) + 1) % order.length];
      setEffort(next);
      setDraft('');
      flashSlash(`Reasoning effort set to ${next.toUpperCase()}`);
      return;
    }
    if (cmd === '/tone') {
      if (arg === 'default' || arg === 'technical' || arg === 'executive' || arg === 'seo' || arg === 'concise') {
        setTone(arg);
        setDraft('');
        flashSlash(`Tone set to ${arg}`);
        return;
      }
      const order: TonePreset[] = ['default', 'technical', 'executive', 'seo', 'concise'];
      const next = order[(order.indexOf(tone) + 1) % order.length];
      setTone(next);
      setDraft('');
      flashSlash(`Tone set to ${next}`);
      return;
    }
    if (cmd === '/model') {
      if (!arg || arg === 'sync') {
        setDraft('');
        flashSlash('Syncing live provider models...');
        void onSyncModels();
        return;
      }
      const match = models.find((m) => m.id.toLowerCase().includes(arg) || m.name.toLowerCase().includes(arg));
      if (match) {
        onSelectModel(match.provider, match.id);
        setDraft('');
        flashSlash(`Switched model to ${match.id}`);
      } else {
        flashSlash(`No synced model matching "${arg}"`);
      }
      return;
    }
    if (cmd === '/vault') {
      setDraft('');
      onOpenVault();
      return;
    }
    if (cmd === '/onboarding') {
      setDraft('');
      window.dispatchEvent(new CustomEvent('intensor:open-onboarding'));
      return;
    }
    if (cmd === '/memory') {
      setDraft('');
      onOpenMemory();
      return;
    }
    if (cmd === '/compact') {
      setDraft('');
      void onSubmit({
        content: '',
        provider: selectedProvider,
        model: selectedModel,
        effort,
        tone,
        autoMode,
        searchEnabled,
        scrubPii,
        architectMode,
        planMode: false,
        arenaMode: false,
        attachments: [],
        slashCommand: 'compact',
      });
      return;
    }
    if (cmd === '/resume') {
      setDraft('');
      void onSubmit({
        content: '',
        provider: selectedProvider,
        model: selectedModel,
        effort,
        tone,
        autoMode,
        searchEnabled,
        scrubPii,
        architectMode,
        planMode: false,
        arenaMode: false,
        attachments: [],
        slashCommand: 'resume',
      });
      return;
    }
    setDraft(`${cmd} `);
  }

  async function triggerSubmit() {
    const raw = draft.trim();
    if (!raw && attachments.length === 0) return;

    const firstToken = raw.split(/\s+/)[0]?.toLowerCase() ?? '';
    const isSlashCmd =
      allSlashEntries.some((e) => e.cmd === firstToken && firstToken !== '/plan') ||
      ['/clear', '/compact', '/resume', '/memory', '/vault', '/onboarding', '/mode', '/effort', '/tone', '/auto', '/search', '/scrub', '/architect', '/arena', '/model', '/sandbox', '/export', '/new', '/image', '/motion', '/agents', '/prompts', '/recipes', '/docs', '/usage', '/settings', '/help'].includes(firstToken);
    if (isSlashCmd) {
      applySlashCommand(raw);
      return;
    }

    const planMode = raw.toLowerCase().startsWith('/plan ');
    const cleaned = planMode ? raw.slice(6).trim() : raw;

    const currentAttachments = [...attachments];
    setDraft('');
    onAttachmentsChange([]);
    setAttachNote(null);

    const altModel =
      secondaryModel ||
      models.find((m) => m.id !== selectedModel && configuredProviders.includes(m.provider))?.id ||
      selectedModel;
    const altProvider =
      secondaryModel
        ? secondaryProvider
        : models.find((m) => m.id === altModel)?.provider ?? selectedProvider;

    await onSubmit({
      content: cleaned || 'Please inspect the attached content.',
      provider: selectedProvider,
      model: selectedModel,
      secondaryProvider: arenaMode ? altProvider : undefined,
      secondaryModel: arenaMode ? altModel : undefined,
      effort,
      tone,
      autoMode,
      searchEnabled,
      scrubPii,
      architectMode,
      planMode,
      arenaMode,
      attachments: currentAttachments,
    });
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (showSlashPalette && filteredSlash.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIndex((i) => (i + 1) % filteredSlash.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIndex((i) => (i - 1 + filteredSlash.length) % filteredSlash.length);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        const chosen = filteredSlash[activeSlashIdx];
        if (chosen) {
          if (chosen.badge === 'Prompt' || chosen.badge === 'Skill') applySlashEntry(chosen);
          else setDraft(`${chosen.cmd} `);
          setSlashIndex(0);
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashDismissed(true);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const chosen = filteredSlash[activeSlashIdx];
        if (chosen) applySlashEntry(chosen);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void triggerSubmit();
    }
  }

  const activeModeCount =
    Number(autoMode) + Number(searchEnabled) + Number(scrubPii) + Number(architectMode) + Number(arenaMode) + (effort !== 'med' ? 1 : 0) + (tone !== 'default' ? 1 : 0);

  return (
    <div className="bg-[var(--canvas)] px-4 sm:px-6 pb-4 pt-2">
      <div className="max-w-4xl mx-auto space-y-2 relative">
        {showSlashPalette && filteredSlash.length > 0 && (
          <div
            role="listbox"
            aria-label="Slash commands, prompts and skills"
            className="absolute bottom-full left-0 mb-2 w-[32rem] max-w-[94vw] rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-2xl z-50 py-1 overflow-hidden"
          >
            <div className="max-h-72 overflow-y-auto">
              {filteredSlash.slice(0, 14).map((item, idx) => {
                const active = idx === activeSlashIdx;
                return (
                  <button
                    key={`${item.badge}:${item.cmd}`}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onMouseEnter={() => setSlashIndex(idx)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applySlashEntry(item);
                    }}
                    className={`w-full text-left px-3 py-2 flex items-center justify-between gap-3 cursor-pointer transition-colors ${
                      active ? 'bg-[var(--accent)]/15 text-[var(--text)]' : 'hover:bg-[var(--surface-hover)]'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="font-mono text-xs font-semibold text-[var(--accent)] shrink-0">{item.cmd}</span>
                      <span className="text-xs text-[var(--text-muted)] truncate">{item.label}</span>
                    </div>
                    <span className="font-mono text-[10px] px-1.5 py-0.5 rounded border border-[var(--border)] text-[var(--text-muted)] shrink-0">
                      {item.badge}
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="px-3 py-1.5 border-t border-[var(--border)] text-[10px] font-mono text-[var(--text-muted)] flex items-center justify-between">
              <span>↑↓ navigate · Tab insert · Enter run</span>
              <span>Esc close</span>
            </div>
          </div>
        )}

        {slashNotice && (
          <div role="status" className="text-xs font-mono text-[var(--accent)] bg-[var(--accent)]/10 border border-[var(--accent)]/30 rounded-lg px-3 py-1.5">
            {slashNotice}
          </div>
        )}

        {showFetchUrl && (
          <div className="flex items-center gap-2 p-2 rounded-xl border border-[var(--border)] bg-[var(--surface)]">
            <Link2 className="w-4 h-4 text-[var(--text-muted)] shrink-0" />
            <input
              type="url"
              aria-label="URL to extract text from"
              placeholder="https://example.com/article"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleFetchUrl();
                } else if (e.key === 'Escape') {
                  setShowFetchUrl(false);
                }
              }}
              className="flex-1 min-w-0 bg-transparent text-xs font-mono focus:outline-none"
              autoFocus
            />
            <button
              type="button"
              disabled={fetchingUrl || !urlInput.trim()}
              onClick={() => void handleFetchUrl()}
              className="px-2.5 py-1 text-xs font-medium rounded-md bg-[var(--accent)] text-[var(--accent-ink)] disabled:opacity-50 cursor-pointer"
            >
              {fetchingUrl ? 'Fetching…' : 'Extract'}
            </button>
            <button
              type="button"
              onClick={() => setShowFetchUrl(false)}
              aria-label="Close URL extractor"
              className="p-1 rounded hover:bg-[var(--surface-hover)] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {attachments.map((att, i) => (
              <div
                key={`${att.name}-${i}`}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] text-xs font-mono"
              >
                {att.kind === 'image' ? (
                  <img src={att.dataUrl} alt={att.name} className="w-5 h-5 rounded object-cover" />
                ) : (
                  <FileText className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                )}
                <span className="max-w-[140px] truncate">{att.name}</span>
                <button
                  type="button"
                  onClick={() => onAttachmentsChange(attachments.filter((_, idx) => idx !== i))}
                  aria-label={`Remove ${att.name}`}
                  className="text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        )}

        {attachNote && (
          <p role="status" className="text-xs text-[var(--danger)] font-mono">
            {attachNote}
          </p>
        )}

        <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] focus-within:border-[var(--accent)]/60 transition-colors shadow-lg">
          <textarea
            ref={textareaRef}
            id="chat-composer"
            rows={2}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setSlashDismissed(false);
              setSlashIndex(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder="Message Intensor…  Type / for commands, prompts & skills"
            className="w-full bg-transparent px-4 pt-3.5 pb-2 text-sm text-[var(--text)] placeholder:text-[var(--text-muted)] resize-y min-h-[56px] max-h-52 focus:outline-none"
          />

          <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2.5 pt-1 border-t border-[var(--border)]/50">
            <div className="flex flex-wrap items-center gap-1.5 relative">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="image/*,.pdf,.docx,.csv,.txt,.md,.json,.yaml,.yml,.ts,.tsx,.js,.jsx,.py,.sql,.sh,.html,.css"
                onChange={(e) => void handleFileSelect(e)}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                aria-label="Attach images or documents"
                title="Attach files"
                className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                <Plus className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setShowFetchUrl((v) => !v)}
                aria-label="Fetch URL text"
                title="Extract URL"
                className={`p-1.5 rounded-lg cursor-pointer ${
                  showFetchUrl
                    ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)]'
                }`}
              >
                <Paperclip className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={toggleVoiceMic}
                aria-label={listening ? 'Stop voice dictation' : 'Start voice dictation'}
                title="Voice dictation"
                className={`p-1.5 rounded-lg cursor-pointer ${
                  listening
                    ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)]'
                }`}
              >
                {listening ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              </button>

              <button
                type="button"
                onClick={() => setShowModesMenu((v) => !v)}
                aria-expanded={showModesMenu}
                aria-label="Reasoning effort, tone and power modes"
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-lg border cursor-pointer transition-colors ${
                  activeModeCount > 0 || showModesMenu
                    ? 'border-[var(--accent)]/60 bg-[var(--accent-soft)] text-[var(--accent)] font-medium'
                    : 'border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)]'
                }`}
              >
                <SlidersHorizontal className="w-3.5 h-3.5" />
                <span>Tools</span>
                {activeModeCount > 0 && <span className="font-mono text-[10px]">({activeModeCount})</span>}
              </button>

              {searchEnabled && (
                <button type="button" onClick={() => setSearchEnabled(false)} className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] rounded-md bg-[var(--accent-soft)] text-[var(--accent)] cursor-pointer">
                  <Globe className="w-3 h-3" /> Search <X className="w-2.5 h-2.5" />
                </button>
              )}
              {autoMode && (
                <button type="button" onClick={() => setAutoMode(false)} className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] rounded-md bg-[var(--accent-soft)] text-[var(--accent)] cursor-pointer">
                  <Sparkles className="w-3 h-3" /> Auto MCP <X className="w-2.5 h-2.5" />
                </button>
              )}
              {scrubPii && (
                <button type="button" onClick={() => setScrubPii(false)} className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] rounded-md bg-[var(--accent-soft)] text-[var(--accent)] cursor-pointer">
                  <ShieldAlert className="w-3 h-3" /> PII <X className="w-2.5 h-2.5" />
                </button>
              )}
              {architectMode && (
                <button type="button" onClick={() => setArchitectMode(false)} className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] rounded-md bg-[var(--accent-soft)] text-[var(--accent)] cursor-pointer">
                  <Compass className="w-3 h-3" /> Architect <X className="w-2.5 h-2.5" />
                </button>
              )}
              {arenaMode && (
                <button type="button" onClick={() => setArenaMode(false)} className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] rounded-md bg-[var(--accent-soft)] text-[var(--accent)] cursor-pointer">
                  <Swords className="w-3 h-3" /> Arena <X className="w-2.5 h-2.5" />
                </button>
              )}

              {showModesMenu && (
                <>
                  <div className="fixed inset-0 z-30" onClick={() => setShowModesMenu(false)} aria-hidden="true" />
                  <div
                    role="dialog"
                    aria-label="Composer modes and style controls"
                    onKeyDown={(e) => { if (e.key === 'Escape') setShowModesMenu(false); }}
                    className="absolute bottom-full left-0 mb-2 w-72 rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-2xl z-40 p-3 space-y-3 text-xs"
                  >
                    <div className="grid grid-cols-2 gap-2">
                      <label className="space-y-1">
                        <span className="text-[11px] text-[var(--text-muted)]">Effort</span>
                        <select
                          aria-label="Reasoning effort"
                          value={effort}
                          onChange={(e) => setEffort(e.target.value as EffortLevel)}
                          className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1 text-xs"
                        >
                          <option value="low">Low</option>
                          <option value="med">Med</option>
                          <option value="high">High</option>
                        </select>
                      </label>
                      <label className="space-y-1">
                        <span className="text-[11px] text-[var(--text-muted)]">Tone</span>
                        <select
                          aria-label="Response tone"
                          value={tone}
                          onChange={(e) => setTone(e.target.value as TonePreset)}
                          className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1 text-xs"
                        >
                          <option value="default">Default</option>
                          <option value="technical">Technical</option>
                          <option value="executive">Executive</option>
                          <option value="seo">SEO</option>
                          <option value="concise">Concise</option>
                        </select>
                      </label>
                    </div>

                    <div className="space-y-1 border-t border-[var(--border)] pt-2">
                      {[
                        { label: 'Auto MCP Tools', desc: 'Playwright, Filesystem & WP Bridge', active: autoMode, toggle: () => setAutoMode((v) => !v), icon: Sparkles },
                        { label: 'Live Web Search', desc: 'Ground answers with [1] citations', active: searchEnabled, toggle: () => setSearchEnabled((v) => !v), icon: Globe },
                        { label: 'Scrub PII', desc: 'Redact emails, keys & cards', active: scrubPii, toggle: () => setScrubPii((v) => !v), icon: ShieldAlert },
                        { label: 'Architect Mode', desc: 'PRD/TRD blueprint without code', active: architectMode, toggle: () => setArchitectMode((v) => !v), icon: Compass },
                        { label: 'Arena Compare', desc: 'Side-by-side dual model run', active: arenaMode, toggle: () => setArenaMode((v) => !v), icon: Swords },
                      ].map((item) => {
                        const Icon = item.icon;
                        return (
                          <button
                            key={item.label}
                            type="button"
                            aria-pressed={item.active}
                            onClick={item.toggle}
                            className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-left cursor-pointer transition-colors ${
                              item.active ? 'bg-[var(--accent-soft)] text-[var(--accent)]' : 'hover:bg-[var(--surface-hover)] text-[var(--text)]'
                            }`}
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              <Icon className="w-3.5 h-3.5 shrink-0" />
                              <span className="truncate">
                                <span className="font-medium block leading-tight">{item.label}</span>
                                <span className="text-[10px] text-[var(--text-muted)] block">{item.desc}</span>
                              </span>
                            </span>
                            <span className="font-mono text-[10px] shrink-0">{item.active ? 'ON' : 'OFF'}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <ModelPicker
                models={models}
                configuredProviders={configuredProviders}
                selectedProvider={selectedProvider}
                selectedModel={selectedModel}
                lastSyncedAt={lastSyncedAt}
                syncing={syncing}
                onSelect={onSelectModel}
                onSync={onSyncModels}
                onTogglePin={onTogglePinModel}
                onAddCustom={onAddCustomModel}
                onRemoveCustom={onRemoveCustomModel}
                onOpenVault={onOpenVault}
              />

              {arenaMode && (
                <ModelPicker
                  models={models}
                  configuredProviders={configuredProviders}
                  selectedProvider={secondaryProvider}
                  selectedModel={secondaryModel || selectedModel}
                  lastSyncedAt={lastSyncedAt}
                  syncing={syncing}
                  onSelect={(p, m) => {
                    setSecondaryProvider(p);
                    setSecondaryModel(m);
                  }}
                  onSync={onSyncModels}
                  onTogglePin={onTogglePinModel}
                  onAddCustom={onAddCustomModel}
                  onRemoveCustom={onRemoveCustomModel}
                  onOpenVault={onOpenVault}
                  labelPrefix="vs"
                />
              )}

              {isStreaming ? (
                <div className="flex items-center gap-1.5 shrink-0">
                  {(draft.trim() || attachments.length > 0) && (
                    <button
                      type="button"
                      onClick={() => void triggerSubmit()}
                      aria-label="Queue follow-up message"
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl font-semibold text-xs bg-[var(--accent)] text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] cursor-pointer shrink-0"
                    >
                      <Send className="w-3.5 h-3.5" />
                      Queue
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onStopStream}
                    aria-label="Stop generating"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl font-medium text-xs border border-[var(--border)] bg-[var(--input-bg)] hover:bg-[var(--surface-hover)] cursor-pointer shrink-0"
                  >
                    <Square className="w-3.5 h-3.5" />
                    Stop
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={!draft.trim() && attachments.length === 0}
                  onClick={() => void triggerSubmit()}
                  aria-label="Send message"
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl font-semibold text-xs bg-[var(--accent)] text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-40 cursor-pointer shrink-0"
                >
                  <Send className="w-3.5 h-3.5" />
                  Send
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
