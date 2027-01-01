import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  BookOpen,
  Brain,
  Check,
  Code2,
  Copy,
  Download,
  Film,
  Lock,
  Minimize2,
  MoreHorizontal,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import { IntensorLogo } from './IntensorLogo.tsx';
import { MessageView } from './MessageView.tsx';
import { Composer, type ComposerSubmitOptions } from './Composer.tsx';
import { ArtifactSandbox } from './ArtifactSandbox.tsx';
import { KnowledgeVaultDrawer } from './KnowledgeVaultDrawer.tsx';
import { api, streamChatRequest, type StreamEventPayload } from '../lib/api.ts';
import { exportThreadAsMarkdown } from '../lib/exporters.ts';
import { scrubPii } from '../utils/piiScrubber.ts';
import type {
  CatalogModel,
  ChatThread,
  CheckpointRecord,
  MemoryRule,
  MessageAttachment,
  MessageCitation,
  MessageToolEvent,
  ProjectFolder,
  ProviderId,
} from '../lib/types.ts';

interface ChatViewProps {
  thread: ChatThread | null;
  folders: ProjectFolder[];
  memories: MemoryRule[];
  models: CatalogModel[];
  configuredProviders: ProviderId[];
  lastSyncedAt: string | null;
  syncingModels: boolean;
  lockedCodingModel: { provider: ProviderId; model: string } | null;
  droppedAttachments: MessageAttachment[];
  onClearDroppedAttachments: () => void;
  onSyncModels: () => Promise<void>;
  onTogglePinModel: (provider: ProviderId, id: string) => Promise<void>;
  onAddCustomModel: (provider: ProviderId, id: string) => Promise<void>;
  onRemoveCustomModel: (provider: ProviderId, id: string) => Promise<void>;
  onSetLockedModel: (locked: { provider: ProviderId; model: string } | null) => Promise<void>;
  onEnsureThread: (provider: ProviderId, model: string) => Promise<ChatThread>;
  onThreadUpdated: (thread: ChatThread) => void;
  onForkedThread: (thread: ChatThread) => void;
  onUpdateThread: (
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
  ) => Promise<void>;
  onDeleteThread: (id: string) => Promise<void>;
  onMemoriesUpdated: (memories: MemoryRule[]) => void;
  onOpenVault: () => void;
  onOpenMotion: () => void;
  onOpenUsage?: () => void;
  threadCostUsd?: number;
  budgetWarning?: string | null;
  defaultEffort?: 'low' | 'med' | 'high';
  defaultTone?: 'default' | 'technical' | 'executive' | 'seo' | 'concise';
  injectedDraft?: string | null;
  onConsumeInjectedDraft?: () => void;
  onNewChat?: () => void;
  onUsageEvent?: (costUsd: number, dailyExceeded?: boolean, monthlyExceeded?: boolean) => void;
  onRegisterStopStream: (fn: () => void) => void;
}

const RECIPES = [
  {
    title: 'Security Code Audit',
    prompt: 'Review this code for authz, injection, SSRF, and secret-handling defects. List prioritized fixes with exact lines.',
  },
  {
    title: 'PRD & TRD Architect',
    prompt: '/plan Draft a concise PRD and TRD covering goals, non-goals, data schema, trust boundaries, API routes, and abuse cases.',
  },
  {
    title: 'Executive Briefing',
    prompt: 'Summarize the key risks, tradeoffs, and recommended next steps in 5 bullet points for leadership.',
  },
  {
    title: 'Benchmark & Compare',
    prompt: 'Compare latency, cost, reliability, and edge-case failure modes between two approaches in a compact Markdown table.',
  },
];

interface ArenaLaneState {
  key: string;
  modelLabel: string;
  content: string;
  reasoning: string;
  tools: MessageToolEvent[];
  done: boolean;
}

export function ChatView({
  thread,
  folders,
  memories,
  models,
  configuredProviders,
  lastSyncedAt,
  syncingModels,
  lockedCodingModel,
  droppedAttachments,
  onClearDroppedAttachments,
  onSyncModels,
  onTogglePinModel,
  onAddCustomModel,
  onRemoveCustomModel,
  onSetLockedModel,
  onEnsureThread,
  onThreadUpdated,
  onForkedThread,
  onUpdateThread,
  onDeleteThread,
  onMemoriesUpdated,
  onOpenVault,
  onOpenMotion,
  onOpenUsage,
  threadCostUsd = 0,
  budgetWarning = null,
  defaultEffort = 'med',
  defaultTone = 'default',
  injectedDraft = null,
  onConsumeInjectedDraft,
  onNewChat,
  onUsageEvent,
  onRegisterStopStream,
}: ChatViewProps) {
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const abortControllersRef = useRef<AbortController[]>([]);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [queuedPrompts, setQueuedPrompts] = useState<ComposerSubmitOptions[]>([]);

  const [selectedProvider, setSelectedProvider] = useState<ProviderId>(
    lockedCodingModel?.provider ?? thread?.provider ?? configuredProviders[0] ?? 'nvidia'
  );
  const [selectedModel, setSelectedModel] = useState<string>(
    lockedCodingModel?.model ?? thread?.model ?? ''
  );

  const [attachments, setAttachments] = useState<MessageAttachment[]>([]);
  const [checkpoints, setCheckpoints] = useState<CheckpointRecord[]>([]);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [showPromptEditor, setShowPromptEditor] = useState(false);
  const [promptDraft, setPromptDraft] = useState('');

  // Drawers & Modals
  const [showCliModal, setShowCliModal] = useState(false);
  const [cliCommand, setCliCommand] = useState('intensor');
  const [cliCopied, setCliCopied] = useState(false);
  const [cliHandoffNote, setCliHandoffNote] = useState('');
  const [showRecipes, setShowRecipes] = useState(false);
  const [showMemoryDrawer, setShowMemoryDrawer] = useState(false);
  const [showVaultDrawer, setShowVaultDrawer] = useState(false);
  const [showMoreMenu, setShowMoreMenu] = useState(false);
  const [newMemoryText, setNewMemoryText] = useState('');
  const [sandboxArtifact, setSandboxArtifact] = useState<{
    code: string;
    language: string;
    title?: string;
    previousCode?: string;
  } | null>(null);

  // Streaming state
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [streamingContent, setStreamingContent] = useState('');
  const [streamingReasoning, setStreamingReasoning] = useState('');
  const [streamingModelLabel, setStreamingModelLabel] = useState('');
  const [streamingTools, setStreamingTools] = useState<MessageToolEvent[]>([]);
  const [streamingWarnings, setStreamingWarnings] = useState<string[]>([]);
  const [streamingCitations, setStreamingCitations] = useState<MessageCitation[]>([]);
  const [arenaStreaming, setArenaStreaming] = useState<ArenaLaneState[]>([]);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  // Sync dropped attachments from global drag-and-drop overlay
  useEffect(() => {
    if (droppedAttachments.length > 0) {
      setAttachments((prev) => [...prev, ...droppedAttachments]);
      onClearDroppedAttachments();
    }
  }, [droppedAttachments, onClearDroppedAttachments]);

  // Keep selected provider/model aligned with active thread or locked model
  useEffect(() => {
    if (lockedCodingModel) {
      setSelectedProvider(lockedCodingModel.provider);
      setSelectedModel(lockedCodingModel.model);
      return;
    }
    if (thread) {
      setSelectedProvider(thread.provider);
      setSelectedModel(thread.model || '');
      setTitleDraft(thread.title);
      setPromptDraft(thread.systemPrompt);
      setEditingTitle(false);
    } else if (configuredProviders.length > 0 && !configuredProviders.includes(selectedProvider)) {
      setSelectedProvider(configuredProviders[0]);
      setSelectedModel('');
    }
  }, [thread?.id, lockedCodingModel?.provider, lockedCodingModel?.model, configuredProviders.join(',')]);

  // Auto-pick first synced model for selected provider if blank
  useEffect(() => {
    if (!selectedModel && models.length > 0) {
      const candidate =
        models.find((m) => m.provider === selectedProvider && configuredProviders.includes(m.provider)) ||
        models.find((m) => configuredProviders.includes(m.provider));
      if (candidate) {
        setSelectedProvider(candidate.provider);
        setSelectedModel(candidate.id);
      }
    }
  }, [models, selectedModel, selectedProvider, configuredProviders]);

  // Load checkpoints for active thread
  useEffect(() => {
    if (!thread) {
      setCheckpoints([]);
      return;
    }
    let active = true;
    api
      .getCheckpoints(thread.id)
      .then((res) => {
        if (active) setCheckpoints(res.checkpoints);
      })
      .catch(() => {
        if (active) setCheckpoints([]);
      });
    return () => {
      active = false;
    };
  }, [thread?.id]);

  // Elapsed timer during streaming
  useEffect(() => {
    if (!isStreaming) {
      setElapsedSec(0);
      return;
    }
    const start = Date.now();
    const timer = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - start) / 1000));
    }, 500);
    return () => window.clearInterval(timer);
  }, [isStreaming]);

  useEffect(() => {
    if (!showScrollDown) {
      bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [thread?.messages.length, streamingContent, showScrollDown]);

  // Auto-dispatch next queued prompt once streaming finishes
  useEffect(() => {
    if (!isStreaming && queuedPrompts.length > 0) {
      const [next, ...rest] = queuedPrompts;
      setQueuedPrompts(rest);
      void handleComposerSubmit(next);
    }
  }, [isStreaming, queuedPrompts.length]);

  function stopStream() {
    for (const c of abortControllersRef.current) {
      c.abort();
    }
    abortControllersRef.current = [];
    setIsStreaming(false);
    setArenaStreaming([]);
  }

  useEffect(() => {
    onRegisterStopStream(stopStream);
  }, [onRegisterStopStream]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowMoreMenu(false);
        setShowCliModal(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  function toggleLatestSandbox() {
    setSandboxArtifact((prev) => {
      if (prev) return null;
      const msgs = thread?.messages ?? [];
      let found: { lang: string; code: string } | null = null;
      for (let i = msgs.length - 1; i >= 0 && !found; i--) {
        const m = msgs[i];
        if (m.role !== 'assistant') continue;
        const matches = Array.from(m.content.matchAll(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g));
        for (let j = matches.length - 1; j >= 0; j--) {
          const lang = (matches[j][1] || 'html').toLowerCase();
          const code = matches[j][2].trim();
          if (['tsx', 'jsx', 'html', 'htm', 'svg', 'react', 'js', 'javascript', 'ts', 'typescript', 'css'].includes(lang)) {
            found = { lang, code };
            break;
          }
        }
        if (!found && matches.length > 0) {
          found = { lang: (matches[matches.length - 1][1] || 'html').toLowerCase(), code: matches[matches.length - 1][2].trim() };
        }
      }
      if (found) {
        return { title: `Live Sandbox (${found.lang.toUpperCase()})`, language: found.lang, code: found.code };
      }
      return {
        title: 'Live Sandbox',
        language: 'html',
        code: '<!doctype html><html><body style="font-family:system-ui,sans-serif;padding:24px;background:#0b0c10;color:#f4f5f7"><h2 style="color:#b8e27f">Intensor Sandbox</h2><p>No code blocks in this conversation yet. Generate HTML, SVG, React, or Next.js code and click <b>Sandbox</b> to preview live.</p></body></html>',
      };
    });
  }

  function flashStatus(msg: string) {
    setStatusNote(msg);
    setTimeout(() => setStatusNote(null), 2600);
  }

  async function refreshThread(id: string) {
    try {
      const res = await api.getWorkspace();
      const updated = res.workspace.threads.find((t) => t.id === id);
      if (updated) onThreadUpdated(updated);
      onMemoriesUpdated(res.workspace.memories);
      const cp = await api.getCheckpoints(id);
      setCheckpoints(cp.checkpoints);
    } catch {
      // ignore transient refresh failure
    }
  }

  async function runSingleStream(params: {
    activeThread: ChatThread;
    content: string;
    provider: ProviderId;
    model: string;
    effort?: ComposerSubmitOptions['effort'];
    tone?: ComposerSubmitOptions['tone'];
    autoMode?: boolean;
    searchEnabled?: boolean;
    scrubPii?: boolean;
    architectMode?: boolean;
    planMode?: boolean;
    attachments?: MessageAttachment[];
    editFromMessageId?: string;
    resumeCheckpointId?: string;
    continueFromLast?: boolean;
  }) {
    const controller = new AbortController();
    abortControllersRef.current = [controller];

    setIsStreaming(true);
    setStreamError(null);
    setStreamingContent('');
    setStreamingReasoning('');
    setStreamingModelLabel(`${params.provider}/${params.model.split('/').slice(-1)[0]}`);
    setStreamingTools([]);
    setStreamingWarnings([]);
    setStreamingCitations([]);
    setArenaStreaming([]);

    const piiResult = params.scrubPii ? scrubPii(params.content) : null;
    const finalContent = piiResult ? piiResult.text : params.content;
    if (piiResult && piiResult.redactions > 0) {
      flashStatus(`Scrubbed ${piiResult.redactions} PII item(s)`);
    }

    try {
      await streamChatRequest({
        threadId: params.activeThread.id,
        content: finalContent,
        provider: params.provider,
        model: params.model,
        effort: params.effort,
        tone: params.tone,
        autoMode: params.autoMode,
        searchEnabled: params.searchEnabled,
        scrubPii: params.scrubPii,
        architectMode: params.architectMode,
        planMode: params.planMode,
        attachments: params.attachments,
        editFromMessageId: params.editFromMessageId,
        resumeCheckpointId: params.resumeCheckpointId,
        continueFromLast: params.continueFromLast,
        signal: controller.signal,
        onEvent: (ev: StreamEventPayload) => {
          if (ev.type === 'meta' && ev.model) {
            setStreamingModelLabel(`${ev.provider ?? params.provider}/${ev.model.split('/').slice(-1)[0]}`);
          } else if (ev.type === 'reasoning' && ev.delta) {
            setStreamingReasoning((prev) => prev + ev.delta);
          } else if (ev.type === 'content' && ev.delta) {
            setStreamingContent((prev) => prev + ev.delta);
          } else if (ev.type === 'tool_start' && ev.name) {
            setStreamingTools((prev) => [
              ...prev,
              { name: ev.name!, step: ev.step ?? prev.length + 1, status: 'running', argsPreview: ev.argsPreview },
            ]);
          } else if (ev.type === 'tool_done' && ev.name) {
            setStreamingTools((prev) =>
              prev.map((t) =>
                t.name === ev.name && t.step === (ev.step ?? t.step)
                  ? { ...t, status: 'done', durationMs: ev.durationMs }
                  : t
              )
            );
          } else if (ev.type === 'citations' && ev.citations) {
            setStreamingCitations(ev.citations);
          } else if (ev.type === 'warning' && typeof ev.message === 'string') {
            setStreamingWarnings((prev) => [...prev, ev.message as string]);
          } else if (ev.type === 'error' && ev.error) {
            setStreamError(ev.error);
          } else if (ev.type === 'done') {
            if (ev.memories) onMemoriesUpdated(ev.memories);
            if (typeof ev.threadCostUsd === 'number') {
              onUsageEvent?.(ev.threadCostUsd, ev.dailyExceeded, ev.monthlyExceeded);
            }
          }
        },
      });
      await refreshThread(params.activeThread.id);
    } catch (err: unknown) {
      if ((err as { name?: string })?.name !== 'AbortError') {
        setStreamError(err instanceof Error ? err.message : 'Stream failed.');
      }
      await refreshThread(params.activeThread.id);
    } finally {
      setIsStreaming(false);
      abortControllersRef.current = [];
    }
  }

  async function runArenaStream(activeThread: ChatThread, opts: ComposerSubmitOptions) {
    const arenaGroupId = `arena-${Date.now()}`;
    const p1 = opts.provider;
    const m1 = opts.model;
    const p2 = opts.secondaryProvider ?? opts.provider;
    const m2 = opts.secondaryModel ?? opts.model;
    const finalContent = opts.scrubPii ? scrubPii(opts.content).text : opts.content;

    const c1 = new AbortController();
    const c2 = new AbortController();
    abortControllersRef.current = [c1, c2];

    setIsStreaming(true);
    setStreamError(null);
    setArenaStreaming([
      { key: 'lane-1', modelLabel: `${p1}/${m1.split('/').slice(-1)[0]}`, content: '', reasoning: '', tools: [], done: false },
      { key: 'lane-2', modelLabel: `${p2}/${m2.split('/').slice(-1)[0]}`, content: '', reasoning: '', tools: [], done: false },
    ]);

    const updateLane = (key: string, fn: (lane: ArenaLaneState) => ArenaLaneState) => {
      setArenaStreaming((prev) => prev.map((l) => (l.key === key ? fn(l) : l)));
    };

    const runLane = async (
      key: string,
      provider: ProviderId,
      model: string,
      signal: AbortSignal,
      skipUserAppend: boolean
    ) => {
      try {
        await streamChatRequest({
          threadId: activeThread.id,
          content: finalContent,
          provider,
          model,
          effort: opts.effort,
          tone: opts.tone,
          searchEnabled: opts.searchEnabled,
          scrubPii: opts.scrubPii,
          architectMode: opts.architectMode,
          planMode: opts.planMode,
          arenaGroupId,
          skipUserAppend,
          attachments: skipUserAppend ? undefined : opts.attachments,
          signal,
          onEvent: (ev) => {
            if (ev.type === 'reasoning' && ev.delta) {
              updateLane(key, (l) => ({ ...l, reasoning: l.reasoning + ev.delta }));
            } else if (ev.type === 'content' && ev.delta) {
              updateLane(key, (l) => ({ ...l, content: l.content + ev.delta }));
            } else if (ev.type === 'tool_start' && ev.name) {
              updateLane(key, (l) => ({
                ...l,
                tools: [...l.tools, { name: ev.name!, step: ev.step ?? l.tools.length + 1, status: 'running' }],
              }));
            } else if (ev.type === 'tool_done' && ev.name) {
              updateLane(key, (l) => ({
                ...l,
                tools: l.tools.map((t) =>
                  t.name === ev.name && t.step === (ev.step ?? t.step)
                    ? { ...t, status: 'done', durationMs: ev.durationMs }
                    : t
                ),
              }));
            } else if (ev.type === 'error' && ev.error) {
              setStreamError(ev.error);
            }
          },
        });
      } finally {
        updateLane(key, (l) => ({ ...l, done: true }));
      }
    };

    try {
      await Promise.allSettled([
        runLane('lane-1', p1, m1, c1.signal, false),
        runLane('lane-2', p2, m2, c2.signal, true),
      ]);
      await refreshThread(activeThread.id);
    } finally {
      setIsStreaming(false);
      setArenaStreaming([]);
      abortControllersRef.current = [];
    }
  }

  async function handleComposerSubmit(opts: ComposerSubmitOptions) {
    if (opts.slashCommand === 'compact') {
      if (!thread) return;
      const res = await api.compactThread(thread.id);
      onThreadUpdated(res.thread);
      flashStatus(res.compacted ? 'Thread compacted' : 'Thread already compact');
      return;
    }

    if (opts.slashCommand === 'resume') {
      if (!thread) return;
      const latest = checkpoints[0];
      if (!latest) {
        flashStatus('No saved checkpoints found');
        return;
      }
      const lastAssistant = [...thread.messages].reverse().find((m) => m.role === 'assistant');
      const tail = lastAssistant?.content ? lastAssistant.content.slice(-500) : '';
      await runSingleStream({
        activeThread: thread,
        content: tail
          ? `Continue directly from the exact character where your previous message stopped. Do NOT repeat any already-written code or text. Resume immediately after:\n\n\`\`\`\n${tail}\n\`\`\``
          : 'Continue exactly from the checkpoint above without repeating prior output.',
        provider: opts.provider,
        model: opts.model,
        resumeCheckpointId: latest.id,
      });
      return;
    }

    if (isStreaming) {
      setQueuedPrompts((prev) => [...prev, opts]);
      flashStatus('Prompt queued — will run automatically when current reply finishes');
      return;
    }

    if (!opts.model) {
      setStreamError('No model selected. Configure a provider key in Vault & Sharing and sync models.');
      return;
    }

    // Auto-create chat on Enter even if thread === null
    const activeThread = await onEnsureThread(opts.provider, opts.model);

    if (opts.arenaMode) {
      await runArenaStream(activeThread, opts);
    } else {
      await runSingleStream({
        activeThread,
        content: opts.content,
        provider: opts.provider,
        model: opts.model,
        effort: opts.effort,
        tone: opts.tone,
        autoMode: opts.autoMode,
        searchEnabled: opts.searchEnabled,
        scrubPii: opts.scrubPii,
        architectMode: opts.architectMode,
        planMode: opts.planMode,
        attachments: opts.attachments,
      });
    }
  }

  const activeFolder = thread?.folderId ? folders.find((f) => f.id === thread.folderId) : undefined;
  const isLocked =
    Boolean(lockedCodingModel) &&
    lockedCodingModel?.provider === selectedProvider &&
    lockedCodingModel?.model === selectedModel;

  return (
    <div className="flex-1 flex flex-col min-h-0 relative">
      {/* Single Clean Header */}
      <div className="flex items-center justify-between gap-2 px-4 sm:px-6 h-12 border-b border-[var(--border)] bg-[var(--canvas)] shrink-0">
        <div className="min-w-0 flex-1 flex items-center gap-2.5">
          {thread ? (
            editingTitle ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void onUpdateThread(thread.id, { title: titleDraft.trim() || thread.title });
                  setEditingTitle(false);
                }}
              >
                <input
                  type="text"
                  aria-label="Conversation title"
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onBlur={() => {
                    void onUpdateThread(thread.id, { title: titleDraft.trim() || thread.title });
                    setEditingTitle(false);
                  }}
                  autoFocus
                  className="font-display text-sm font-semibold rounded border border-[var(--border)] bg-[var(--input-bg)] px-2 py-0.5"
                />
              </form>
            ) : (
              <button
                type="button"
                onClick={() => setEditingTitle(true)}
                className="font-display text-sm font-semibold truncate hover:text-[var(--accent)] cursor-pointer text-left max-w-[240px]"
              >
                {thread.title}
              </button>
            )
          ) : (
            <span className="font-display text-sm font-semibold">New conversation</span>
          )}

          {/* Locked coding model badge */}
          <button
            type="button"
            onClick={() => {
              if (isLocked) {
                void onSetLockedModel(null);
                flashStatus('Coding model unlocked');
              } else if (selectedModel) {
                void onSetLockedModel({ provider: selectedProvider, model: selectedModel });
                flashStatus('Coding model locked');
              }
            }}
            title={isLocked ? 'Unlock coding model' : 'Lock current model as coding default'}
            className={`hidden sm:inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-mono rounded-md border cursor-pointer shrink-0 ${
              isLocked
                ? 'border-[#b8e27f] bg-[var(--accent-soft)] text-[var(--text)]'
                : 'border-[var(--border)] text-[var(--text-muted)] hover:bg-[var(--surface-hover)]'
            }`}
          >
            {isLocked ? <Lock className="w-3 h-3 text-[#b8e27f]" /> : <Unlock className="w-3 h-3" />}
            {lockedCodingModel ? lockedCodingModel.model.split('/').slice(-1)[0] : 'Lock model'}
          </button>

          {activeFolder && (
            <span className="hidden md:inline text-[11px] font-mono text-[var(--text-muted)] truncate">
              / {activeFolder.name}
            </span>
          )}

          {threadCostUsd > 0 && (
            <button
              type="button"
              onClick={onOpenUsage}
              title="Open Usage & Budget Dashboard"
              className="hidden sm:inline-flex items-center px-2 py-0.5 text-[11px] font-mono rounded-md border border-[var(--border)] bg-[var(--canvas)] text-[var(--accent)] hover:border-[var(--accent)] cursor-pointer shrink-0"
            >
              ${threadCostUsd.toFixed(4)}
            </button>
          )}

          {statusNote && (
            <span role="status" className="text-xs font-mono text-[#b8e27f] shrink-0">
              {statusNote}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0 relative">
          <button
            type="button"
            onClick={() => setShowVaultDrawer((v) => !v)}
            aria-label="Knowledge Vault"
            aria-pressed={showVaultDrawer}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg cursor-pointer transition-colors ${
              showVaultDrawer
                ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)]'
            }`}
          >
            <BookOpen className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Vault</span>
          </button>

          <button
            type="button"
            onClick={toggleLatestSandbox}
            aria-label="Toggle Code/TSX Sandbox"
            aria-pressed={Boolean(sandboxArtifact)}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg cursor-pointer transition-colors ${
              sandboxArtifact
                ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)]'
            }`}
          >
            <Code2 className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Sandbox</span>
          </button>

          <button
            type="button"
            onClick={() => setShowMoreMenu((v) => !v)}
            aria-label="Conversation actions"
            aria-expanded={showMoreMenu}
            aria-haspopup="menu"
            className={`inline-flex items-center justify-center p-1.5 rounded-lg cursor-pointer transition-colors ${
              showMoreMenu
                ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)]'
            }`}
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>

          {showMoreMenu && (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setShowMoreMenu(false)} aria-hidden="true" />
              <div
                role="menu"
                aria-label="Conversation actions menu"
                className="absolute right-0 top-full mt-1.5 w-56 rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-2xl z-40 py-1.5 text-xs"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={async () => {
                    setShowMoreMenu(false);
                    setCliCopied(false);
                    setCliHandoffNote('');
                    setShowCliModal(true);
                    if (thread) {
                      try {
                        const res = await api.createCliHandoff(thread.id);
                        setCliCommand(res.command);
                        setCliHandoffNote(`Wrote data/cli-handoff.json (${res.handoff.activeSkills} active skills, ${res.handoff.memoryCount} memory rules)`);
                      } catch {
                        setCliCommand(`intensor --resume ${thread.id}`);
                      }
                    } else {
                      setCliCommand('node bin/intensor.mjs --status');
                    }
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 text-left hover:bg-[var(--surface-hover)] cursor-pointer"
                >
                  <Terminal className="w-3.5 h-3.5 text-[var(--accent)]" />
                  <span>Open in CLI (Handoff)</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setShowMoreMenu(false);
                    setShowMemoryDrawer((v) => !v);
                  }}
                  className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left hover:bg-[var(--surface-hover)] cursor-pointer"
                >
                  <span className="flex items-center gap-2.5">
                    <Brain className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                    Memory Rules
                  </span>
                  <span className="font-mono text-[10px] text-[var(--text-muted)]">{memories.length}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setShowMoreMenu(false);
                    setShowRecipes((v) => !v);
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 text-left hover:bg-[var(--surface-hover)] cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  <span>Quick Prompt Recipes</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setShowMoreMenu(false);
                    onOpenMotion();
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 text-left hover:bg-[var(--surface-hover)] cursor-pointer"
                >
                  <Film className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  <span>Motion Studio</span>
                </button>
                {thread && (
                  <>
                    <div className="my-1 border-t border-[var(--border)]" />
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowMoreMenu(false);
                        setShowPromptEditor((v) => !v);
                      }}
                      className="w-full flex items-center gap-2.5 px-3 py-2 text-left hover:bg-[var(--surface-hover)] cursor-pointer"
                    >
                      <SlidersHorizontal className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                      <span>System Prompt &amp; Folder</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={async () => {
                        setShowMoreMenu(false);
                        const res = await api.compactThread(thread.id);
                        onThreadUpdated(res.thread);
                        flashStatus(res.compacted ? 'Compacted' : 'Already short');
                      }}
                      className="w-full flex items-center gap-2.5 px-3 py-2 text-left hover:bg-[var(--surface-hover)] cursor-pointer"
                    >
                      <Minimize2 className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                      <span>Compact Context</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowMoreMenu(false);
                        exportThreadAsMarkdown(thread);
                      }}
                      className="w-full flex items-center gap-2.5 px-3 py-2 text-left hover:bg-[var(--surface-hover)] cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                      <span>Export Markdown (.md)</span>
                    </button>
                    <div className="my-1 border-t border-[var(--border)]" />
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowMoreMenu(false);
                        void onDeleteThread(thread.id);
                      }}
                      className="w-full flex items-center gap-2.5 px-3 py-2 text-left text-[var(--danger)] hover:bg-[var(--danger-soft)] cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Delete Conversation</span>
                    </button>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {budgetWarning && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 px-4 sm:px-6 py-1.5 border-b border-amber-500/40 bg-amber-500/10 text-xs text-amber-400"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            {budgetWarning}
          </span>
          {onOpenUsage && (
            <button type="button" onClick={onOpenUsage} className="underline font-medium cursor-pointer shrink-0">
              Usage Dashboard
            </button>
          )}
        </div>
      )}

      {/* Thread system prompt & folder assignment */}
      {thread && showPromptEditor && (
        <div className="px-6 py-3 border-b border-[var(--border)] bg-[var(--canvas)] space-y-2">
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <label htmlFor="thread-folder-select" className="font-medium">Project Folder</label>
            <select
              id="thread-folder-select"
              value={thread.folderId ?? ''}
              onChange={(e) =>
                void onUpdateThread(thread.id, { folderId: e.target.value || null })
              }
              className="rounded border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1 text-xs"
            >
              <option value="">None</option>
              {folders.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          </div>
          <div className="flex gap-2">
            <textarea
              rows={2}
              value={promptDraft}
              onChange={(e) => setPromptDraft(e.target.value)}
              placeholder="Thread-specific system prompt (appended after folder prompt & memory rules)"
              className="flex-1 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs"
            />
            <button
              type="button"
              onClick={() => {
                void onUpdateThread(thread.id, { systemPrompt: promptDraft });
                setShowPromptEditor(false);
                flashStatus('Prompt saved');
              }}
              className="px-3 py-2 text-xs font-medium rounded-lg bg-[var(--accent)] text-[var(--accent-ink)] self-start cursor-pointer"
            >
              Save
            </button>
          </div>
        </div>
      )}

      {/* Recipes strip */}
      {showRecipes && (
        <div className="px-6 py-3 border-b border-[var(--border)] bg-[var(--canvas)] grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
          {RECIPES.map((r) => (
            <button
              key={r.title}
              type="button"
              onClick={async () => {
                setShowRecipes(false);
                const t = await onEnsureThread(selectedProvider, selectedModel);
                if (!selectedModel) {
                  setStreamError('Configure a provider key and sync models before running a recipe.');
                  return;
                }
                await runSingleStream({
                  activeThread: t,
                  content: r.prompt,
                  provider: selectedProvider,
                  model: selectedModel,
                });
              }}
              className="text-left p-2.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-hover)] cursor-pointer"
            >
              <div className="text-xs font-semibold mb-0.5">{r.title}</div>
              <div className="text-[11px] text-[var(--text-muted)] line-clamp-2">{r.prompt}</div>
            </button>
          ))}
        </div>
      )}

      {/* Main Split: Messages + Optional Memory / Sandbox Drawer */}
      <div className="flex-1 flex min-h-0 overflow-hidden relative">
        <div
          ref={scrollContainerRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
            setShowScrollDown(distFromBottom > 160);
          }}
          className="flex-1 min-w-0 overflow-y-auto px-4 sm:px-6 py-6"
        >
          <div className="max-w-4xl mx-auto space-y-5">
            {!thread ? (
              <div className="py-16 text-center">
                <IntensorLogo size={48} className="mx-auto mb-4" />
                <h1 className="font-display text-2xl font-semibold tracking-tight mb-2">
                  Command-line intelligence, accelerated.
                </h1>
                <p className="text-sm text-[var(--text-muted)] max-w-md mx-auto mb-5">
                  Press Enter in the composer below to auto-create a thread. Sync live models from NVIDIA NIM, OpenAI, Anthropic, Gemini, or your custom server.
                </p>
                {configuredProviders.length === 0 && (
                  <button
                    type="button"
                    onClick={onOpenVault}
                    className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-[var(--accent)] text-[var(--accent-ink)] cursor-pointer"
                  >
                    Configure BYOK Keys
                  </button>
                )}
              </div>
            ) : (
              <MessageView
                thread={thread}
                checkpoints={checkpoints}
                isStreaming={isStreaming}
                streamingContent={streamingContent}
                streamingReasoning={streamingReasoning}
                streamingModelLabel={streamingModelLabel}
                streamingTools={streamingTools}
                streamingWarnings={streamingWarnings}
                streamingCitations={streamingCitations}
                arenaStreaming={arenaStreaming}
                elapsedSec={elapsedSec}
                onEditResend={async (messageId, newContent) => {
                  await runSingleStream({
                    activeThread: thread,
                    content: newContent,
                    provider: selectedProvider,
                    model: selectedModel,
                    editFromMessageId: messageId,
                  });
                }}
                onFork={async (upToMessageId) => {
                  const res = await api.forkThread(thread.id, upToMessageId);
                  onForkedThread(res.thread);
                  flashStatus('Forked conversation');
                }}
                onContinue={async (checkpointId) => {
                  const lastAssistant = [...thread.messages].reverse().find((m) => m.role === 'assistant');
                  const tail = lastAssistant?.content ? lastAssistant.content.slice(-500) : '';
                  await runSingleStream({
                    activeThread: thread,
                    content: tail
                      ? `Continue directly from the exact character where your previous message stopped. Do NOT repeat any already-written code or text. Resume immediately after:\n\n\`\`\`\n${tail}\n\`\`\``
                      : 'Continue seamlessly from where you stopped without repeating prior output.',
                    provider: selectedProvider,
                    model: selectedModel,
                    resumeCheckpointId: checkpointId,
                    continueFromLast: !checkpointId,
                  });
                }}
                onArenaKeep={async (arenaGroupId, keepMessageId) => {
                  const res = await api.arenaKeepReply(thread.id, arenaGroupId, keepMessageId);
                  onThreadUpdated(res.thread);
                  flashStatus('Kept selected Arena reply');
                }}
                onPreviewHtml={(code) =>
                  setSandboxArtifact((prev) => {
                    const trimmed = code.trim();
                    const lang = /^<svg\b/i.test(trimmed) ? 'svg' : /^(<!doctype|<html|<div|<section|<main|<h[1-6]|<p\b|<body)/i.test(trimmed) ? 'html' : 'tsx';
                    return {
                      title: `Live Sandbox (${lang.toUpperCase()})`,
                      language: lang,
                      code,
                      previousCode: prev?.code,
                    };
                  })
                }
                onStopStream={stopStream}
              />
            )}

            {streamError && (
              <div
                role="alert"
                className="rounded-lg border border-[var(--danger)]/40 bg-[var(--danger-soft)] px-4 py-3 text-sm text-[var(--danger)] flex flex-wrap items-center justify-between gap-2"
              >
                <span>{streamError}</span>
                <div className="flex items-center gap-3 text-xs">
                  <button type="button" onClick={onOpenVault} className="underline cursor-pointer">
                    Open Vault
                  </button>
                  <button type="button" onClick={() => setStreamError(null)} className="underline cursor-pointer">
                    Dismiss
                  </button>
                </div>
              </div>
            )}

            <div ref={bottomRef} />
          </div>
        </div>

        {/* Code / TSX Live Sandbox Drawer */}
        {sandboxArtifact && (
          <ArtifactSandbox artifact={sandboxArtifact} onClose={() => setSandboxArtifact(null)} />
        )}

        {/* Zero-DB Local Knowledge Vault Drawer */}
        {showVaultDrawer && (
          <KnowledgeVaultDrawer
            activeFolderName={activeFolder?.name || 'general'}
            onClose={() => setShowVaultDrawer(false)}
          />
        )}

        {/* Memory Rules Drawer */}
        {showMemoryDrawer && (
          <aside className="w-[320px] max-w-[85vw] border-l border-[var(--border)] bg-[var(--surface)] flex flex-col shrink-0 p-4 space-y-3 overflow-y-auto">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold">Memory Rules</h2>
              <button
                type="button"
                onClick={() => setShowMemoryDrawer(false)}
                aria-label="Close memory drawer"
                className="p-1 rounded hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <p className="text-xs text-[var(--text-muted)]">
              Rules auto-extracted when you say &ldquo;remember that…&rdquo; or &ldquo;always…&rdquo;, injected into every prompt.
            </p>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!newMemoryText.trim()) return;
                const res = await api.addMemory(newMemoryText.trim());
                onMemoriesUpdated(res.memories);
                setNewMemoryText('');
              }}
              className="flex gap-1.5"
            >
              <input
                type="text"
                placeholder="Add rule…"
                value={newMemoryText}
                onChange={(e) => setNewMemoryText(e.target.value)}
                className="flex-1 rounded-md border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 text-xs"
              />
              <button
                type="submit"
                className="px-2.5 py-1.5 rounded-md bg-[var(--accent)] text-[var(--accent-ink)] text-xs font-medium cursor-pointer"
              >
                Add
              </button>
            </form>
            <ul className="space-y-1.5">
              {memories.length === 0 ? (
                <li className="text-xs text-[var(--text-muted)]">No memory rules saved yet.</li>
              ) : (
                memories.map((m) => (
                  <li
                    key={m.id}
                    className="flex items-start justify-between gap-2 p-2 rounded-md border border-[var(--border)] bg-[var(--canvas)] text-xs"
                  >
                    <span className="break-words">{m.text}</span>
                    <button
                      type="button"
                      onClick={async () => {
                        const res = await api.deleteMemory(m.id);
                        onMemoriesUpdated(res.memories);
                      }}
                      aria-label="Delete memory rule"
                      className="text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer shrink-0"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </li>
                ))
              )}
            </ul>
          </aside>
        )}
      </div>

      {showScrollDown && (
        <button
          type="button"
          onClick={() => {
            bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
            setShowScrollDown(false);
          }}
          aria-label="Scroll to bottom"
          title="Scroll to bottom"
          className="absolute bottom-36 right-6 z-30 inline-flex items-center justify-center w-9 h-9 rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] shadow-xl hover:border-[var(--accent)] hover:text-[var(--accent)] cursor-pointer transition-colors"
        >
          <ArrowDown className="w-4 h-4" />
        </button>
      )}

      {queuedPrompts.length > 0 && (
        <div className="px-4 sm:px-6 pt-1 bg-[var(--canvas)]">
          <div className="max-w-4xl mx-auto flex flex-wrap items-center gap-1.5">
            {queuedPrompts.map((qp, idx) => (
              <span
                key={idx}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-[var(--accent)]/40 bg-[var(--accent-soft)] text-xs text-[var(--text)] max-w-xs"
              >
                <span className="font-mono text-[10px] text-[var(--accent)] shrink-0">Queued #{idx + 1}</span>
                <span className="truncate">{qp.content}</span>
                <button
                  type="button"
                  onClick={() => setQueuedPrompts((prev) => prev.filter((_, i) => i !== idx))}
                  aria-label="Remove queued prompt"
                  className="text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer shrink-0"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Bottom Composer */}
      <Composer
        models={models}
        configuredProviders={configuredProviders}
        selectedProvider={selectedProvider}
        selectedModel={selectedModel}
        defaultEffort={defaultEffort}
        defaultTone={defaultTone}
        injectedDraft={injectedDraft}
        onConsumeInjectedDraft={onConsumeInjectedDraft}
        lastSyncedAt={lastSyncedAt}
        syncing={syncingModels}
        isStreaming={isStreaming}
        attachments={attachments}
        onAttachmentsChange={setAttachments}
        onSelectModel={(p, m) => {
          setSelectedProvider(p);
          setSelectedModel(m);
          if (thread) void onUpdateThread(thread.id, { provider: p, model: m });
        }}
        onSyncModels={onSyncModels}
        onTogglePinModel={onTogglePinModel}
        onAddCustomModel={onAddCustomModel}
        onRemoveCustomModel={onRemoveCustomModel}
        onOpenVault={onOpenVault}
        onOpenMemory={() => setShowMemoryDrawer(true)}
        onOpenSandbox={toggleLatestSandbox}
        onExportThread={thread ? () => exportThreadAsMarkdown(thread) : undefined}
        onNewChat={onNewChat}
        onSubmit={handleComposerSubmit}
        onStopStream={stopStream}
      />

      {/* Open in CLI Modal (Shared Brain Handoff) */}
      {showCliModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60"
          onClick={() => setShowCliModal(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Open in Intensor CLI"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3"
          >
            <div className="flex items-center justify-between">
              <h2 className="font-display text-base font-semibold">Open in Intensor CLI</h2>
              <button type="button" onClick={() => setShowCliModal(false)} className="p-1 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-[var(--text-muted)]">
              Shared Brain handoff syncs threads, memory rules, active skills, and MCP tools via <code className="font-mono">./data/cli-handoff.json</code>.
            </p>
            <div className="flex items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--canvas)] px-3 py-2">
              <code className="flex-1 truncate font-mono text-xs text-[var(--accent)]">{cliCommand}</code>
              <button
                type="button"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(cliCommand);
                  } catch {
                    const ta = document.createElement('textarea');
                    ta.value = cliCommand;
                    document.body.appendChild(ta);
                    ta.select();
                    document.execCommand('copy');
                    ta.remove();
                  }
                  setCliCopied(true);
                  setTimeout(() => setCliCopied(false), 2000);
                }}
                className="inline-flex items-center gap-1 rounded border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1 text-[11px] font-medium cursor-pointer shrink-0"
              >
                {cliCopied ? <Check className="w-3 h-3 text-[#b8e27f]" /> : <Copy className="w-3 h-3" />}
                {cliCopied ? 'Copied' : 'Copy'}
              </button>
            </div>
            {cliHandoffNote && (
              <p className="font-mono text-[11px] text-[var(--text-muted)]">{cliHandoffNote}</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
