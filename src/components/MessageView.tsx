import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileArchive,
  FileSpreadsheet,
  FileText,
  GitFork,
  Loader2,
  Pencil,
  Play,
  Presentation,
  RotateCcw,
  Square,
  Volume2,
  VolumeX,
  Wrench,
  Code2,
} from 'lucide-react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { MarkdownView } from './MarkdownView.tsx';
import {
  exportMessageArtifactsZip,
  exportSlidesAsPptx,
  exportTextAsDocx,
  exportThreadAsCsv,
  exportThreadAsMarkdown,
  extractCodeArtifacts,
} from '../lib/exporters.ts';
import type {
  ChatMessage,
  ChatThread,
  CheckpointRecord,
  MessageCitation,
  MessageToolEvent,
} from '../lib/types.ts';

interface MessageViewProps {
  thread: ChatThread;
  checkpoints: CheckpointRecord[];
  isStreaming: boolean;
  streamingContent: string;
  streamingReasoning: string;
  streamingModelLabel: string;
  streamingTools: MessageToolEvent[];
  streamingWarnings: string[];
  streamingCitations: MessageCitation[];
  arenaStreaming?: Array<{
    key: string;
    modelLabel: string;
    content: string;
    reasoning: string;
    tools: MessageToolEvent[];
    done: boolean;
  }>;
  elapsedSec: number;
  onEditResend: (messageId: string, newContent: string) => Promise<void>;
  onFork: (upToMessageId: string) => Promise<void>;
  onContinue: (checkpointId?: string) => Promise<void>;
  onArenaKeep: (arenaGroupId: string, keepMessageId: string) => Promise<void>;
  onPreviewHtml: (html: string) => void;
  onStopStream: () => void;
}

const CODE_EXT: Record<string, string> = {
  ts: 'ts',
  tsx: 'tsx',
  js: 'js',
  jsx: 'jsx',
  py: 'py',
  python: 'py',
  json: 'json',
  yaml: 'yaml',
  yml: 'yml',
  html: 'html',
  css: 'css',
  sh: 'sh',
  bash: 'sh',
  sql: 'sql',
  md: 'md',
};

function safeExternalHref(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
    return null;
  } catch {
    return null;
  }
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to execCommand fallback
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

async function copyRichText(markdown: string): Promise<boolean> {
  const rawHtml = marked.parse(markdown, { async: false }) as string;
  const cleanHtml = DOMPurify.sanitize(rawHtml, {
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'textarea', 'button'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'style'],
    ALLOWED_URI_REGEXP: /^(?:https?|mailto):/i,
  });
  try {
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      const item = new ClipboardItem({
        'text/html': new Blob([cleanHtml], { type: 'text/html' }),
        'text/plain': new Blob([markdown], { type: 'text/plain' }),
      });
      await navigator.clipboard.write([item]);
      return true;
    }
  } catch {
    // fall back to plain text copy
  }
  return copyTextWithFallback(markdown);
}

function downloadSnippet(code: string, lang: string, index: number, filename?: string): void {
  const ext = CODE_EXT[lang.toLowerCase()] || 'txt';
  const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename ? filename.split('/').pop() || `snippet-${index + 1}.${ext}` : `snippet-${index + 1}.${ext}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

interface ContentSegment {
  type: 'markdown' | 'code';
  content: string;
  lang?: string;
  filename?: string;
}

function detectFilenameHint(info: string, precedingText: string): string | undefined {
  const tokens = info.trim().split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    const candidate = tokens.slice(1).join(' ').replace(/^(?:file|filename|path|title)=/i, '').replace(/^["'`]|["'`]$/g, '');
    if (/^[a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+$/.test(candidate)) return candidate;
  }
  const tailLines = precedingText.trim().split(/\r?\n/).slice(-3).reverse();
  for (const line of tailLines) {
    const cleaned = line.replace(/^[#*`>\s-]+/, '').replace(/[*`:\s]+$/, '').trim();
    const m = cleaned.match(/([a-zA-Z0-9_./-]+\.(?:tsx|ts|jsx|js|mjs|cjs|json|html|htm|css|scss|py|sh|yaml|yml|md|sql|svg|env|txt))/i);
    if (m) return m[1];
  }
  return undefined;
}

function splitMarkdownSegments(raw: string): ContentSegment[] {
  const segments: ContentSegment[] = [];
  const regex = /```([^\n]*)\r?\n([\s\S]*?)(?:```|$)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    const preceding = raw.slice(lastIndex, match.index);
    if (preceding.trim()) {
      segments.push({ type: 'markdown', content: preceding });
    }
    const info = (match[1] || '').trim();
    const lang = (info.split(/\s+/)[0] || 'text').toLowerCase();
    const filename = detectFilenameHint(info, preceding);
    segments.push({ type: 'code', lang, filename, content: match[2] });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < raw.length) {
    const rest = raw.slice(lastIndex);
    if (rest.trim()) segments.push({ type: 'markdown', content: rest });
  }
  if (segments.length === 0 && raw) {
    segments.push({ type: 'markdown', content: raw });
  }
  return segments;
}

function RichAssistantContent({
  content,
  onPreviewHtml,
}: {
  content: string;
  onPreviewHtml: (html: string) => void;
}) {
  const segments = useMemo(() => splitMarkdownSegments(content), [content]);
  const [copiedBlock, setCopiedBlock] = useState<number | null>(null);

  return (
    <div className="space-y-3">
      {segments.map((seg, idx) => {
        if (seg.type === 'markdown') {
          return <MarkdownView key={idx} content={seg.content} />;
        }
        const lang = (seg.lang || 'text').toLowerCase();
        const isPreviewable = ['html', 'htm', 'svg', 'jsx', 'tsx', 'react', 'js', 'javascript', 'ts', 'typescript', 'css'].includes(lang);
        return (
          <div key={idx} className="rounded-lg border border-[var(--border)] bg-[var(--canvas)] overflow-hidden">
            <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border)] bg-[var(--surface-hover)] text-xs">
              <span className="font-mono text-[var(--text-muted)] truncate">{seg.filename ? `${seg.filename} · ${lang}` : lang}</span>
              <div className="flex items-center gap-1.5">
                {isPreviewable && (
                  <button
                    type="button"
                    onClick={() => onPreviewHtml(seg.content)}
                    aria-label={`Open ${lang} block in live sandbox`}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--accent)]/40 text-[var(--accent)] hover:bg-[var(--surface)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] cursor-pointer text-[11px]"
                  >
                    <Code2 className="w-3 h-3" />
                    Sandbox
                  </button>
                )}
                <button
                  type="button"
                  onClick={async () => {
                    const ok = await copyTextWithFallback(seg.content);
                    if (ok) {
                      setCopiedBlock(idx);
                      setTimeout(() => setCopiedBlock(null), 1500);
                    }
                  }}
                  aria-label="Copy code block"
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--border)] hover:bg-[var(--surface)] cursor-pointer text-[11px]"
                >
                  {copiedBlock === idx ? (
                    <>
                      <Check className="w-3 h-3 text-[#b8e27f]" />
                      <span className="text-[#b8e27f]">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3" />
                      Copy
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => downloadSnippet(seg.content, lang, idx, seg.filename)}
                  aria-label="Download code block"
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--border)] hover:bg-[var(--surface)] cursor-pointer text-[11px]"
                >
                  <Download className="w-3 h-3" />
                  Save
                </button>
              </div>
            </div>
            <pre className="p-3 overflow-x-auto text-xs font-mono leading-relaxed text-[var(--text)]">
              <code>{seg.content}</code>
            </pre>
          </div>
        );
      })}
    </div>
  );
}

function ReasoningDrawer({
  reasoning,
  promoted,
  defaultOpen = false,
}: {
  reasoning: string;
  promoted?: boolean;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  if (!reasoning.trim()) return null;
  return (
    <div className="w-full mb-3 border-l-2 border-[var(--border)] pl-3 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full flex items-center justify-between gap-2 px-3 py-2 text-xs text-[var(--text-muted)] hover:bg-[var(--surface-hover)] cursor-pointer"
      >
        <span className="inline-flex items-center gap-1.5 font-medium">
          {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          Reasoning trace
          {promoted && (
            <span className="font-mono text-[10px] text-[#b8e27f]">(promoted to reply)</span>
          )}
        </span>
        <span className="font-mono tabular-nums">{reasoning.length.toLocaleString()} chars</span>
      </button>
      {open && (
        <pre className="px-3 py-2.5 border-t border-[var(--border)] text-xs font-mono whitespace-pre-wrap text-[var(--text-muted)] max-h-60 overflow-y-auto leading-relaxed">
          {reasoning}
        </pre>
      )}
    </div>
  );
}

function ToolPills({ events }: { events: MessageToolEvent[] }) {
  if (events.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5 mb-2.5">
      {events.map((ev, i) => (
        <span
          key={`${ev.name}-${ev.step}-${i}`}
          className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-[var(--border)] bg-[var(--canvas)] text-[11px] font-mono text-[var(--text-muted)]"
        >
          {ev.status === 'running' ? (
            <Loader2 className="w-3 h-3 animate-spin text-[#b8e27f]" />
          ) : (
            <Wrench className="w-3 h-3 text-[var(--accent)]" />
          )}
          <span>{ev.name}</span>
          {ev.durationMs !== undefined && (
            <span className="tabular-nums opacity-75">{ev.durationMs}ms</span>
          )}
        </span>
      ))}
    </div>
  );
}

function CitationList({ citations }: { citations: MessageCitation[] }) {
  if (citations.length === 0) return null;
  return (
    <div className="mt-3 pt-3 border-t border-[var(--border)] space-y-1.5">
      <div className="text-[11px] font-medium text-[var(--text-muted)]">Sources</div>
      <ol className="space-y-1">
        {citations.map((c) => {
          const href = safeExternalHref(c.url);
          return (
            <li key={`${c.index}-${c.url}`} className="text-xs flex items-start gap-2">
              <span className="font-mono text-[var(--accent)] shrink-0">[{c.index}]</span>
              <div className="min-w-0">
                {href ? (
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-medium hover:underline inline-flex items-center gap-1 break-all"
                  >
                    {c.title}
                    <ExternalLink className="w-3 h-3 shrink-0" />
                  </a>
                ) : (
                  <span className="font-medium">{c.title}</span>
                )}
                {c.snippet && (
                  <p className="text-[var(--text-muted)] text-[11px] line-clamp-2">{c.snippet}</p>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

type GroupedItem =
  | { kind: 'single'; msg: ChatMessage }
  | { kind: 'arena'; groupId: string; msgs: ChatMessage[] };

export function MessageView({
  thread,
  checkpoints,
  isStreaming,
  streamingContent,
  streamingReasoning,
  streamingModelLabel,
  streamingTools,
  streamingWarnings,
  streamingCitations,
  arenaStreaming,
  elapsedSec,
  onEditResend,
  onFork,
  onContinue,
  onArenaKeep,
  onPreviewHtml,
  onStopStream,
}: MessageViewProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [richCopiedId, setRichCopiedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [exportOpenId, setExportOpenId] = useState<string | null>(null);
  const [toastNote, setToastNote] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, [thread.id]);

  function showToast(msg: string) {
    setToastNote(msg);
    setTimeout(() => setToastNote(null), 2000);
  }

  function toggleSpeak(msg: ChatMessage) {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      showToast('Speech synthesis unavailable in this browser.');
      return;
    }
    if (speakingId === msg.id) {
      window.speechSynthesis.cancel();
      setSpeakingId(null);
      return;
    }
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(msg.content.replace(/```[\s\S]*?```/g, 'code block omitted.'));
    utterance.onend = () => setSpeakingId(null);
    utterance.onerror = () => setSpeakingId(null);
    setSpeakingId(msg.id);
    window.speechSynthesis.speak(utterance);
  }

  const grouped = useMemo<GroupedItem[]>(() => {
    const out: GroupedItem[] = [];
    const seenArena = new Set<string>();
    for (const msg of thread.messages) {
      if (msg.arenaGroupId && msg.role === 'assistant') {
        if (seenArena.has(msg.arenaGroupId)) continue;
        seenArena.add(msg.arenaGroupId);
        const siblings = thread.messages.filter(
          (m) => m.role === 'assistant' && m.arenaGroupId === msg.arenaGroupId
        );
        if (siblings.length > 1) {
          out.push({ kind: 'arena', groupId: msg.arenaGroupId, msgs: siblings });
        } else {
          out.push({ kind: 'single', msg });
        }
      } else {
        out.push({ kind: 'single', msg });
      }
    }
    return out;
  }, [thread.messages]);

  function renderMessageCard(msg: ChatMessage, inArena = false, arenaGroupId?: string) {
    const isUser = msg.role === 'user';
    const isEditing = editingId === msg.id;
    const artifacts = !isUser ? extractCodeArtifacts(msg.content) : [];
    const matchingCheckpoint = msg.checkpointId
      ? checkpoints.find((c) => c.id === msg.checkpointId)
      : undefined;

    return (
      <article
        key={msg.id}
        className={
          isUser
            ? 'rounded-2xl bg-[var(--surface)] px-4 py-3 ml-8 sm:ml-20 border border-[var(--border)]'
            : inArena
              ? 'rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 h-full flex flex-col'
              : 'py-3 px-1 bg-transparent'
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
          <div className="flex items-center gap-2 text-xs text-[var(--text-muted)] min-w-0">
            <span className="font-semibold text-[var(--text)]">
              {isUser ? 'You' : msg.role === 'system' ? 'Context' : 'Intensor'}
            </span>
            {msg.model && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono truncate">{msg.model}</span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums shrink-0">
              {new Date(msg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </span>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {isUser ? (
              <>
                <button
                  type="button"
                  onClick={async () => {
                    const ok = await copyTextWithFallback(msg.content);
                    if (ok) {
                      setCopiedId(msg.id);
                      setTimeout(() => setCopiedId(null), 1800);
                    }
                  }}
                  aria-label="Copy prompt"
                  className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded border border-[var(--border)] hover:bg-[var(--surface)] cursor-pointer"
                >
                  {copiedId === msg.id ? (
                    <>
                      <Check className="w-3 h-3 text-[#b8e27f]" />
                      <span className="text-[#b8e27f] font-medium">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3 text-[var(--text-muted)]" />
                      <span className="text-[var(--text-muted)]">Copy</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setEditingId(msg.id);
                    setEditDraft(msg.content);
                  }}
                  aria-label="Edit prompt inline"
                  className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded border border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface)] cursor-pointer"
                >
                  <Pencil className="w-3 h-3" />
                  Edit
                </button>
              </>
            ) : (
              inArena &&
              arenaGroupId && (
                <button
                  type="button"
                  onClick={() => void onArenaKeep(arenaGroupId, msg.id)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-md bg-[#b8e27f] text-[#050507] hover:opacity-90 cursor-pointer"
                >
                  <Check className="w-3 h-3" />
                  Keep This Reply
                </button>
              )
            )}
          </div>
        </div>

        {/* Attachments preview */}
        {msg.attachments && msg.attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 mb-3">
            {msg.attachments.map((att, idx) =>
              att.kind === 'image' && att.dataUrl.startsWith('data:image/') ? (
                <img
                  key={idx}
                  src={att.dataUrl}
                  alt={att.name}
                  className="h-20 w-auto rounded-lg border border-[var(--border)] object-cover"
                />
              ) : (
                <span
                  key={idx}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[var(--border)] bg-[var(--canvas)] text-xs font-mono"
                >
                  <FileText className="w-3 h-3" />
                  {att.name}
                </span>
              )
            )}
          </div>
        )}

        {/* Inline Editor for user messages */}
        {isUser && isEditing ? (
          <div className="space-y-2.5">
            <textarea
              aria-label="Edit prompt text"
              rows={4}
              value={editDraft}
              onChange={(e) => setEditDraft(e.target.value)}
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm font-display resize-y"
              autoFocus
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingId(null)}
                className="px-3 py-1.5 text-xs font-medium rounded-md border border-[var(--border)] hover:bg-[var(--surface)] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!editDraft.trim() || isStreaming}
                onClick={async () => {
                  const text = editDraft.trim();
                  setEditingId(null);
                  await onEditResend(msg.id, text);
                }}
                className="px-3 py-1.5 text-xs font-medium rounded-md bg-[var(--accent)] text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer"
              >
                Save & Resend
              </button>
            </div>
          </div>
        ) : (
          <div className="flex-1 min-w-0">
            {!isUser && msg.toolEvents && <ToolPills events={msg.toolEvents} />}
            {!isUser && msg.reasoning && (
              <ReasoningDrawer reasoning={msg.reasoning} promoted={msg.promotedReasoning} />
            )}
            {isUser ? (
              <div className="whitespace-pre-wrap text-sm leading-relaxed">{msg.content}</div>
            ) : (
              <RichAssistantContent content={msg.content} onPreviewHtml={onPreviewHtml} />
            )}
            {!isUser && msg.citations && <CitationList citations={msg.citations} />}
          </div>
        )}

        {/* Assistant action & telemetry footer */}
        {!isUser && (
          <div className="mt-4 pt-2.5 border-t border-[var(--border)] flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-muted)]">
            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                onClick={async () => {
                  const ok = await copyTextWithFallback(msg.content);
                  if (ok) {
                    setCopiedId(msg.id);
                    setTimeout(() => setCopiedId(null), 1600);
                  }
                }}
                aria-label="Copy reply"
                className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-[var(--surface-hover)] hover:text-[var(--text)] cursor-pointer"
              >
                {copiedId === msg.id ? <Check className="w-3 h-3 text-[#b8e27f]" /> : <Copy className="w-3 h-3" />}
                {copiedId === msg.id ? 'Copied' : 'Copy'}
              </button>
              <button
                type="button"
                onClick={async () => {
                  const ok = await copyRichText(msg.content);
                  if (ok) {
                    setRichCopiedId(msg.id);
                    setTimeout(() => setRichCopiedId(null), 1600);
                  }
                }}
                aria-label="Copy rich formatted text"
                className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-[var(--surface-hover)] hover:text-[var(--text)] cursor-pointer"
              >
                {richCopiedId === msg.id ? <Check className="w-3 h-3 text-[#b8e27f]" /> : <FileText className="w-3 h-3" />}
                Rich
              </button>
              <button
                type="button"
                onClick={() => toggleSpeak(msg)}
                aria-label={speakingId === msg.id ? 'Stop reading aloud' : 'Read reply aloud'}
                className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-[var(--surface-hover)] hover:text-[var(--text)] cursor-pointer"
              >
                {speakingId === msg.id ? <VolumeX className="w-3 h-3 text-[var(--accent)]" /> : <Volume2 className="w-3 h-3" />}
                {speakingId === msg.id ? 'Stop' : 'Speak'}
              </button>

              {artifacts.length > 0 && (
                <button
                  type="button"
                  onClick={async () => {
                    const count = await exportMessageArtifactsZip(msg);
                    showToast(`Downloaded ${count} code artifact(s) as .zip`);
                  }}
                  aria-label="Download code artifacts as ZIP"
                  className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-[var(--surface-hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  <FileArchive className="w-3 h-3" />
                  ZIP ({artifacts.length})
                </button>
              )}

              <button
                type="button"
                onClick={() => void onFork(msg.id)}
                aria-label="Fork conversation from here"
                className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-[var(--surface-hover)] hover:text-[var(--text)] cursor-pointer"
              >
                <GitFork className="w-3 h-3" />
                Fork
              </button>

              {(matchingCheckpoint || (msg.id === thread.messages[thread.messages.length - 1]?.id && msg.content.length > 200)) && (
                <button
                  type="button"
                  disabled={isStreaming}
                  onClick={() => void onContinue(matchingCheckpoint?.id)}
                  aria-label="Continue from checkpoint"
                  className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-[var(--surface-hover)] hover:text-[var(--text)] cursor-pointer disabled:opacity-50"
                >
                  <Play className="w-3 h-3" />
                  Continue
                </button>
              )}

              {/* Export popover */}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setExportOpenId((curr) => (curr === msg.id ? null : msg.id))}
                  aria-label="Export message"
                  className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-[var(--surface-hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  <Download className="w-3 h-3" />
                  Export
                </button>
                {exportOpenId === msg.id && (
                  <div className="absolute bottom-full left-0 mb-1 w-36 rounded-lg border border-[var(--border)] bg-[var(--surface)] shadow-lg z-30 py-1 text-xs">
                    <button
                      type="button"
                      onClick={() => {
                        setExportOpenId(null);
                        exportThreadAsMarkdown({ ...thread, messages: [msg] });
                      }}
                      className="w-full text-left px-3 py-1.5 hover:bg-[var(--surface-hover)] flex items-center gap-2 cursor-pointer"
                    >
                      <FileText className="w-3 h-3" /> Markdown (.md)
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        setExportOpenId(null);
                        await exportTextAsDocx(thread.title, msg.content, msg.model);
                      }}
                      className="w-full text-left px-3 py-1.5 hover:bg-[var(--surface-hover)] flex items-center gap-2 cursor-pointer"
                    >
                      <FileText className="w-3 h-3" /> Word (.docx)
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        setExportOpenId(null);
                        await exportSlidesAsPptx(thread.title, msg.content);
                      }}
                      className="w-full text-left px-3 py-1.5 hover:bg-[var(--surface-hover)] flex items-center gap-2 cursor-pointer"
                    >
                      <Presentation className="w-3 h-3" /> Slides (.pptx)
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setExportOpenId(null);
                        exportThreadAsCsv(thread);
                      }}
                      className="w-full text-left px-3 py-1.5 hover:bg-[var(--surface-hover)] flex items-center gap-2 cursor-pointer"
                    >
                      <FileSpreadsheet className="w-3 h-3" /> Sheet (.csv)
                    </button>
                  </div>
                )}
              </div>
            </div>

            {msg.metrics && (
              <div className="font-mono text-[11px] tabular-nums flex items-center gap-2 text-[var(--text-muted)]">
                <span>{(msg.metrics.latencyMs / 1000).toFixed(2)}s</span>
                <span aria-hidden="true">·</span>
                <span>{msg.metrics.tokPerSec.toFixed(1)} tok/s</span>
                <span aria-hidden="true">·</span>
                <span>{msg.metrics.outputTokens} tok</span>
                <span aria-hidden="true">·</span>
                <span>${msg.metrics.estimatedCostUsd.toFixed(4)}</span>
              </div>
            )}
          </div>
        )}
      </article>
    );
  }

  return (
    <div className="space-y-5">
      {toastNote && (
        <div role="status" className="text-xs font-mono text-[#b8e27f] text-right">
          {toastNote}
        </div>
      )}

      {thread.messages.length === 0 && !isStreaming ? (
        <div className="pt-[18vh] pb-8 text-center select-none">
          <h2 className="font-display text-2xl sm:text-3xl font-medium tracking-tight text-[var(--text)]">
            What are we building?
          </h2>
          <p className="mt-2 text-sm text-[var(--text-muted)]">
            Type <code className="font-mono text-xs text-[var(--accent)]">/</code> for commands, prompts, and skills.
          </p>
        </div>
      ) : (
        grouped.map((item) => {
          if (item.kind === 'arena') {
            return (
              <div key={`arena-${item.groupId}`} className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-stretch">
                {item.msgs.map((m) => renderMessageCard(m, true, item.groupId))}
              </div>
            );
          }
          return renderMessageCard(item.msg);
        })
      )}

      {/* Interrupted checkpoints banner */}
      {!isStreaming && checkpoints.length > 0 && (
        <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="text-[var(--text-muted)]">
            {checkpoints.length} saved checkpoint{checkpoints.length === 1 ? '' : 's'} available for this thread.
          </span>
          <button
            type="button"
            onClick={() => void onContinue(checkpoints[0].id)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[var(--border)] hover:bg-[var(--surface-hover)] font-medium cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            Resume latest (/resume)
          </button>
        </div>
      )}

      {/* Active Arena Streaming */}
      {isStreaming && arenaStreaming && arenaStreaming.length > 0 ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2 text-xs text-[var(--text-muted)]">
            <span className="inline-flex items-center gap-2 animate-pulse font-medium">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[#b8e27f]" />
              Running Arena comparison &amp; waiting for models... {elapsedSec}s
            </span>
            <button
              type="button"
              onClick={onStopStream}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[var(--border)] hover:bg-[var(--surface-hover)] cursor-pointer text-[var(--text)]"
            >
              <Square className="w-3 h-3" />
              Stop (Esc)
            </button>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {arenaStreaming.map((lane) => (
              <div key={lane.key} className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
                <div className="flex items-center justify-between text-xs text-[var(--text-muted)] mb-2 font-mono">
                  <span className="truncate">{lane.modelLabel}</span>
                  <span>{lane.done ? 'done' : 'streaming…'}</span>
                </div>
                <ToolPills events={lane.tools} />
                {lane.reasoning && <ReasoningDrawer reasoning={lane.reasoning} defaultOpen={false} />}
                {lane.content ? (
                  <RichAssistantContent content={lane.content} onPreviewHtml={onPreviewHtml} />
                ) : (
                  <p className="text-xs text-[var(--text-muted)] animate-pulse">Waiting for first token…</p>
                )}
              </div>
            ))}
          </div>
        </div>
      ) : isStreaming ? (
        <article className="py-3 px-1 bg-transparent">
          <div className="flex items-center justify-between gap-2 mb-3">
            <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
              <span className="inline-flex items-center gap-2 animate-pulse font-medium text-[var(--text)]">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#b8e27f]" />
                Running prompt &amp; waiting for model... {elapsedSec}s
              </span>
              {streamingModelLabel && (
                <span className="font-mono text-[11px] truncate max-w-[200px]">{streamingModelLabel}</span>
              )}
            </div>
            <button
              type="button"
              onClick={onStopStream}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded border border-[var(--border)] hover:bg-[var(--surface-hover)] cursor-pointer"
            >
              <Square className="w-3 h-3" />
              Stop
            </button>
          </div>

          {streamingWarnings.map((w, i) => (
            <div key={i} className="mb-2 text-xs font-mono text-[var(--danger)]">
              {w}
            </div>
          ))}

          <ToolPills events={streamingTools} />
          {streamingReasoning && (
            <ReasoningDrawer reasoning={streamingReasoning} defaultOpen={false} />
          )}
          {streamingContent ? (
            <RichAssistantContent content={streamingContent} onPreviewHtml={onPreviewHtml} />
          ) : null}
          {streamingCitations.length > 0 && <CitationList citations={streamingCitations} />}
        </article>
      ) : null}
    </div>
  );
}
