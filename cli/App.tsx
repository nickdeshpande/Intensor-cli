import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import crypto from 'node:crypto';
import { findRequestedSkills, findSkillByName, fitSkillText, installWarnings, isFilePath, MAX_SKILL_CHARS, selectRelevantSkills, USE_SKILL_TOOL } from '../server/llmHarness.ts';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Box, Static, Text, render, useApp, useInput } from 'ink';
import type { ChatProviderId } from '../server/modelCatalog.ts';
import {
  CLI_VERSION,
  addCliCustomModel,
  formatKeysSummary,
  getCliConfiguredProviders,
  loadCliConfig,
  resolveCliCredentials,
  runCliChatStream,
  saveCliConfig,
  syncCliModels,
  type CliApprovalMode,
  type CliCatalogModel,
  type CliEffort,
  type CliMessage,
} from './config.ts';
import { checkHtmlEdit } from './htmlCheck.ts';
import { checkTurn, requestedLibraries } from './requirements.ts';
import { checkLimit } from './checkLimit.ts';
import { parseProposal, PROPOSE_CHANGES_TOOL, scopeBlock } from './scopeLock.ts';
import { arrangeModels, loadModelStatus, runModelCheck, STATE_BADGE } from './modelCheck.ts';
import {
  CURATED_PLUGIN_MARKETPLACE,
  applyEditFile,
  applyWriteFile,
  buildUnifiedDiff,
  discoverMultiPathSkills,
  expandAtFileReferences,
  extractDraggedImageAttachments,
  getWorkspaceToolDefinitions,
  installCliPlugin,
  installMarketplacePluginCli,
  isWorkspaceTool,
  listAllResumableSessions,
  listPatchRecords,
  listWorkspaceFiles,
  loadCliPromptHistory,
  loadProjectInstructionFiles,
  saveCliPromptHistory,
  loadResumableSession,
  readWorkspaceFile,
  resolveWorkspacePath,
  pageText,
  copyAttachment,
  COPY_ATTACHMENT_TOOL,
  rewindPatch,
  runWorkspaceCommand,
  startBackgroundCommand,
  saveCliSession,
  scanRepositoryMap,
  searchWorkspaceFiles,
  toggleCliSkillEnabled,
  type CliSessionRecord,
  type DiffLine,
  type DiscoveredSkill,
  type UnifiedDiff,
  readSkillText,
} from './workspace.ts';
import {
  CLI_MCP_PRESETS,
  CliMcpManager,
  loadMergedCliMcpConfigs,
  getWordPressDesignSkillPrompt,
  removeCliMcpServer,
  saveCliWpBridgeCredentials,
  upsertCliMcpServer,
  type CliMcpTransport,
} from './mcp.ts';

const h = React.createElement;
let pendingExitResumeBanner = '';
const DISABLE_MOUSE_SEQ = '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l';
const ENABLE_MOUSE_SEQ = '\x1b[?1000h\x1b[?1006h';

function disableTerminalMouse(): void {
  try {
    if (process.stdout.isTTY) {
      process.stdout.write(DISABLE_MOUSE_SEQ);
    }
  } catch {
    // ignore
  }
}

process.on('exit', () => {
  disableTerminalMouse();
  if (pendingExitResumeBanner) {
    try {
      fs.writeSync(1, pendingExitResumeBanner);
    } catch {
      process.stdout.write(pendingExitResumeBanner);
    }
    pendingExitResumeBanner = '';
  }
});
process.on('SIGTERM', () => {
  disableTerminalMouse();
  process.exit(0);
});

function getInstallDir(): string {
  try {
    const rawFile = fileURLToPath(import.meta.url);
    const realFile = fs.existsSync(rawFile) ? fs.realpathSync(rawFile) : rawFile;
    return path.resolve(path.dirname(realFile), '..');
  } catch {
    return process.cwd();
  }
}

type LogTone = 'banner' | 'user' | 'assistant' | 'reasoning' | 'tool' | 'info' | 'warn' | 'error' | 'diff';

interface StaticLogEntry {
  id: string;
  tone: LogTone;
  title?: string;
  text: string;
  diff?: UnifiedDiff;
}

interface PendingApproval {
  id: string;
  toolName: string;
  summary: string;
  diff?: UnifiedDiff;
  /** Asked every time, so "always allow" is not offered. */
  once?: boolean;
  resolve: (decision: 'y' | 'a' | 'n') => void;
}

interface WpWizardState {
  step: 'url' | 'username' | 'password' | 'allowLocal';
  url: string;
  username: string;
  appPassword: string;
}

function copyTextToClipboard(text: string): boolean {
  const cmd =
    process.platform === 'darwin'
      ? { bin: 'pbcopy', args: [] }
      : process.platform === 'win32'
        ? { bin: 'clip', args: [] }
        : { bin: 'xclip', args: ['-selection', 'clipboard'] };
  try {
    const res = spawnSync(cmd.bin, cmd.args, { input: text, stdio: ['pipe', 'ignore', 'ignore'] });
    return res.status === 0;
  } catch {
    return false;
  }
}

function readLocalWorkspaceStatus(installDir: string) {
  const authPath = path.join(installDir, 'data', 'auth.json');
  const logPath = path.join(installDir, 'data', 'security.log');
  const agentsPath = path.join(installDir, 'data', 'agents-store.json');
  let claimed = false;
  let userCount = 0;
  let auditLines = 0;
  let activeSkills = 0;

  try {
    if (fs.existsSync(authPath)) {
      const parsed = JSON.parse(fs.readFileSync(authPath, 'utf8')) as { claimed?: boolean; users?: unknown[] };
      claimed = Boolean(parsed.claimed);
      userCount = Array.isArray(parsed.users) ? parsed.users.length : 0;
    }
  } catch {
    // ignore
  }
  try {
    if (fs.existsSync(logPath)) {
      const c = fs.readFileSync(logPath, 'utf8').trim();
      auditLines = c ? c.split('\n').length : 0;
    }
  } catch {
    // ignore
  }
  try {
    if (fs.existsSync(agentsPath)) {
      const parsed = JSON.parse(fs.readFileSync(agentsPath, 'utf8')) as { skills?: Array<{ active?: boolean }> };
      activeSkills = Array.isArray(parsed.skills) ? parsed.skills.filter((s) => s.active).length : 0;
    }
  } catch {
    // ignore
  }

  let configuredMcpServers = 0;
  try {
    const usersDir = path.join(installDir, 'data', 'users');
    if (fs.existsSync(usersDir)) {
      for (const uid of fs.readdirSync(usersDir)) {
        const p = path.join(usersDir, uid, 'mcp-servers.json');
        if (fs.existsSync(p)) {
          const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as { servers?: unknown[] };
          if (Array.isArray(parsed.servers)) configuredMcpServers += parsed.servers.length;
        }
      }
    }
  } catch {
    // ignore
  }

  return {
    claimed,
    userCount,
    auditLines,
    activeSkills,
    configuredMcpServers,
    wpBridgeTools: 15,
  };
}

function buildSystemPrompt(opts: {
  workspaceRoot: string;
  mode: CliApprovalMode;
  instructionPrompt: string;
  skills: DiscoveredSkill[];
  hasWpTools: boolean;
  hasPlaywright: boolean;
  query: string;
}): string {
  const parts = [
    `You are Intensor Code v${CLI_VERSION}, a fast local-first terminal coding and WordPress design assistant.`,
    `Workspace root: ${opts.workspaceRoot}`,
    `Current mode: ${opts.mode.toUpperCase()} (${opts.mode === 'plan' ? 'read-only planning; do not mutate files or run commands' : opts.mode === 'ask' ? 'ask approval before edits/commands' : 'auto-approve workspace edits'}).`,
    'Before write_file or edit_file, call propose_changes with every file you will change, and change only what the user asked for.',
    'Do only what was asked: no extra features, styling, files or markup. Before saying you are done, check each requirement against your code, say which you could not verify, and mention unresolved warnings. Never mark looks, layout, animation or responsiveness as done or ✅: you cannot see the page, so write "not verified".',
    'After creating or changing app code, offer to install and build it with run_command, unless the user said not to run commands.',
    'Be concise, direct, and grounded in tool output. Never fabricate file contents or command output. Change existing files with small edit_file calls (replace_all=true for repeats); use write_file only for new files. Execute tools immediately rather than ending a turn with "Let me...". Before claiming any frontend or web task is done, run npm run build (or vite build) to confirm zero errors and verify every imported CSS/Tailwind dependency actually exists in package.json.',
  ];
  if (opts.instructionPrompt) parts.push(opts.instructionPrompt);
  if (opts.hasWpTools) {
    parts.push(getWordPressDesignSkillPrompt(opts.hasPlaywright));
  }
  const available = opts.skills.filter((s) => s.enabled !== false);
  const requested = findRequestedSkills(available, opts.query).found;
  for (const s of requested) {
    parts.push(`## Skill: ${s.name} (requested by user; follow it only within the scope of the request)\n${fitSkillText(readSkillText(s))}`);
  }
  const enabledSkills = requested.length > 0 ? [] : selectRelevantSkills(available, opts.query);
  if (enabledSkills.length > 0) {
    const skillIndex = enabledSkills
      .map((s) => `- ${s.name}: ${s.description.slice(0, 120)}`)
      .join('\n');
    parts.push(`## Relevant Skills (${enabledSkills.length}) - load one with use_skill if the request needs it\n${skillIndex}`);
  }
  return parts.join('\n\n');
}

function renderTerminalMarkdown(text: string): React.ReactElement {
  const lines = (text || '').replace(/\r\n/g, '\n').split('\n');
  let inCode = false;
  return h(
    Box,
    { flexDirection: 'column' },
    ...lines.map((rawLine, idx) => {
      const trimmed = rawLine.trim();
      if (trimmed.startsWith('```')) {
        inCode = !inCode;
        return h(Text, { key: `md-${idx}`, color: '#4b5563' }, inCode ? '┌─ ' + (trimmed.slice(3) || 'code') : '└─');
      }
      if (inCode) {
        return h(Text, { key: `md-${idx}`, color: '#b8e27f' }, `│ ${rawLine}`);
      }
      if (/^#{1,3}\s+/.test(trimmed)) {
        return h(
          Text,
          { key: `md-${idx}`, bold: true, color: 'white' },
          trimmed.replace(/^#{1,3}\s+/, '').replace(/\*\*/g, '')
        );
      }
      // Clean inline **bold** and `code` formatting
      const cleaned = rawLine
        .replace(/^(\s*)[-*]\s+/, '$1• ')
        .replace(/\*\*([^*]+)\*\*/g, '$1');
      if (cleaned.includes('`')) {
        const parts = cleaned.split(/(`[^`]+`)/g);
        return h(
          Text,
          { key: `md-${idx}`, color: 'white' },
          ...parts.map((part, pIdx) =>
            part.startsWith('`') && part.endsWith('`')
              ? h(Text, { key: `c-${pIdx}`, color: '#b8e27f' }, part.slice(1, -1))
              : part
          )
        );
      }
      return h(Text, { key: `md-${idx}`, color: 'white' }, cleaned);
    })
  );
}

function renderDiffLines(diff: UnifiedDiff): React.ReactElement {
  return h(
    Box,
    { flexDirection: 'column', marginTop: 0 },
    h(
      Text,
      { bold: true, color: '#b8e27f' },
      `${diff.isNewFile ? 'NEW' : 'DIFF'} ${diff.filePath} (+${diff.added} / -${diff.removed})`
    ),
    ...diff.lines.map((line: DiffLine, idx: number) =>
      h(
        Text,
        {
          key: `dl-${idx}`,
          color: line.kind === 'add' ? 'green' : line.kind === 'remove' ? 'red' : 'gray',
        },
        `${line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '} ${line.text}`
      )
    )
  );
}

interface CliProps {
  workspaceRoot: string;
  installDir: string;
  initialSession?: CliSessionRecord | null;
}

function IntensorCodeApp({ workspaceRoot, installDir, initialSession }: CliProps): React.ReactElement {
  const { exit } = useApp();
  const initialCfg = useMemo(() => loadCliConfig(), []);
  const initialCreds = useMemo(() => resolveCliCredentials(initialCfg, workspaceRoot, installDir), [initialCfg, workspaceRoot, installDir]);
  const initialProviders = useMemo(() => getCliConfiguredProviders(initialCreds), [initialCreds]);

  const [provider, setProvider] = useState<ChatProviderId>(
    initialSession?.provider && ['nvidia', 'huggingface', 'openai', 'anthropic', 'gemini', 'custom'].includes(initialSession.provider)
      ? (initialSession.provider as ChatProviderId)
      : initialCfg.defaultProvider ?? initialProviders[0] ?? 'nvidia'
  );
  const [model, setModel] = useState<string>(initialSession?.model ?? initialCfg.defaultModel ?? '');
  const [effort, setEffort] = useState<CliEffort>(initialCfg.effort ?? 'med');
  const [mode, setMode] = useState<CliApprovalMode>(initialCfg.mode ?? 'ask');
  const [catalog, setCatalog] = useState<CliCatalogModel[]>([]);
  const [sessionId, setSessionId] = useState<string>(
    initialSession?.id ?? `cli_${crypto.randomBytes(4).toString('hex')}`
  );
  const [sessionTitle, setSessionTitle] = useState<string>(initialSession?.title ?? 'New CLI Session');
  const [messages, setMessages] = useState<CliMessage[]>(initialSession?.messages ?? []);
  const [totalIn, setTotalIn] = useState<number>(initialSession?.totalInputTokens ?? 0);
  const [totalOut, setTotalOut] = useState<number>(initialSession?.totalOutputTokens ?? 0);
  const [totalCost, setTotalCost] = useState<number>(initialSession?.totalCostUsd ?? 0);
  const [mcpCount, setMcpCount] = useState<number>(0);
  const [mcpToolCount, setMcpToolCount] = useState<number>(0);
  const [hasWpSkill, setHasWpSkill] = useState<boolean>(false);
  const [hasPlaywright, setHasPlaywright] = useState<boolean>(false);

  const [input, setInput] = useState<string>('');
  const [cursor, setCursor] = useState<number>(0);
  const [history, setHistory] = useState<string[]>(() => loadCliPromptHistory());
  const [historyIdx, setHistoryIdx] = useState<number>(-1);
  const [spinFrame, setSpinFrame] = useState<number>(0);
  const [busyElapsedSec, setBusyElapsedSec] = useState<number>(0);
  const [thinkingChars, setThinkingChars] = useState<number>(0);
  const [busy, setBusy] = useState<boolean>(false);
  const [liveStatus, setLiveStatus] = useState<string>('');
  const [liveStream, setLiveStream] = useState<string>('');
  const [approval, setApproval] = useState<PendingApproval | null>(null);
  const [wpWizard, setWpWizard] = useState<WpWizardState | null>(null);
  const [onboarding, setOnboarding] = useState<{
    step: 'provider' | 'customUrl' | 'key' | 'task';
    providerIdx: number;
    provider: 'nvidia' | 'huggingface' | 'openai' | 'anthropic' | 'gemini' | 'custom';
    customUrl: string;
    keyDraft: string;
    taskIdx: number;
  } | null>(() =>
    initialProviders.length === 0
      ? { step: 'provider', providerIdx: 0, provider: 'nvidia', customUrl: '', keyDraft: '', taskIdx: 0 }
      : null
  );
  const [slashIdx, setSlashIdx] = useState<number>(0);
  type PickerOption = {
    id: string;
    label: string;
    description?: string;
    detail?: string;
    badge?: string;
    enabled?: boolean;
    provider?: ChatProviderId;
    tab?: string;
  };
  const [picker, setPicker] = useState<{
    kind: 'model' | 'mode' | 'effort' | 'skills' | 'plugins' | 'resume' | 'mcp' | 'settings';
    title: string;
    tabs?: string[];
    activeTabIdx?: number;
    filter: string;
    selectedIdx: number;
    options: PickerOption[];
  } | null>(null);

  const SLASH_MENU = useMemo(
    () => [
      { cmd: '/model', desc: 'Interactive model picker (↑↓ + type to filter, or /model sync)', immediate: true },
      { cmd: '/model sync', desc: 'Refresh the model list from your providers', immediate: true },
      { cmd: '/model test', desc: 'Check which NVIDIA models reply and use tools', immediate: true },
      { cmd: '/mcp', desc: 'Connect / disconnect Playwright, Filesystem & WordPress MCP', immediate: true },
      { cmd: '/mode', desc: 'Switch approval mode: ask / plan / auto', immediate: true },
      { cmd: '/effort', desc: 'Set reasoning effort: low / med / high', immediate: true },
      { cmd: '/skills', desc: 'Browse & toggle Mac/workspace skills (Discover | Installed | Marketplaces)', immediate: true },
      { cmd: '/plugins', desc: 'Open Claude-style Plugins & Marketplace manager', immediate: true },
      { cmd: '/resume', desc: 'Resume a CLI or Web App (Shared Brain) session', immediate: true },
      { cmd: '/onboarding', desc: 'Launch interactive first-run API Key & Task setup wizard', immediate: true },
      { cmd: '/keys', desc: 'View configured BYOK keys or set: /keys set <provider> <key>', immediate: true },
      { cmd: '/plan', desc: 'Switch to read-only PLAN mode', immediate: true },
      { cmd: '/diff', desc: 'Show latest workspace file diff', immediate: true },
      { cmd: '/patches', desc: 'List saved file rollback patches', immediate: true },
      { cmd: '/rewind', desc: 'Undo last file patch (or double-Esc)', immediate: true },
      { cmd: '/usage', desc: 'Status, Config, Usage & Stats tabbed view', immediate: true },
      { cmd: '/config', desc: 'Interactive CLI settings & toggles', immediate: true },
      { cmd: '/stats', desc: 'Session token & USD cost stats', immediate: true },
      { cmd: '/compact', desc: 'Compact older conversation messages', immediate: true },
      { cmd: '/copy', desc: 'Copy last assistant reply to clipboard', immediate: true },
      { cmd: '/clear', desc: 'Clear screen and conversation history', immediate: true },
      { cmd: '/context', desc: 'Inspect context window usage (messages, skills, MCP)', immediate: true },
      { cmd: '/fork', desc: 'Fork current CLI session into a new branch (/branch)', immediate: true },
      { cmd: '/cost', desc: 'Show session token & cost usage', immediate: true },
      { cmd: '/export', desc: 'Export conversation transcript to .intensor/export.md', immediate: true },
      { cmd: '/init', desc: 'Create starter INTENSOR.md rules in this workspace', immediate: true },
      { cmd: '/rename ', desc: 'Rename current session: /rename <title>', immediate: false },
      { cmd: '/plugin', desc: 'Open Plugins manager or install: /plugin <path|url>', immediate: true },
      { cmd: '/help', desc: 'Show all commands and keyboard shortcuts', immediate: true },
      { cmd: '/exit', desc: 'Close MCP servers and exit', immediate: true },
    ],
    []
  );

  const lastEscRef = useRef<number>(0);
  const activeAbortRef = useRef<AbortController | null>(null);
  const alwaysAllowedToolsRef = useRef<Set<string>>(new Set());
  const mcpRef = useRef<CliMcpManager>(new CliMcpManager(installDir));
  const lastAssistantRef = useRef<string>('');
  const lastDiffRef = useRef<UnifiedDiff | null>(null);

  const projectRules = useMemo(() => loadProjectInstructionFiles(workspaceRoot), [workspaceRoot]);
  const [skills, setSkills] = useState<DiscoveredSkill[]>(() => discoverMultiPathSkills(workspaceRoot, installDir));
  const combinedSlashMenu = useMemo(() => {
    const seen = new Set(SLASH_MENU.map((m) => m.cmd.trim()));
    const skillCmds: Array<{ cmd: string; desc: string; immediate: boolean; isSkill?: boolean; skillName?: string }> = [];
    for (const s of skills) {
      if (s.enabled === false) continue;
      const slug = s.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-|-$/g, '');
      if (!slug || slug.length < 2) continue;
      const key = `/${slug}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const cleanDesc = (s.description || '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/[`#]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 72);
      skillCmds.push({
        cmd: `${key} `,
        desc: `(${s.source.replace(/^.*\//, '')}) ${cleanDesc}`,
        immediate: false,
        isSkill: true,
        skillName: s.name,
      });
      if (skillCmds.length >= 80) break;
    }
    return [...SLASH_MENU, ...skillCmds];
  }, [SLASH_MENU, skills]);

  const nextLogId = useRef<number>(1);
  const makeEntry = useCallback((tone: LogTone, text: string, title?: string, diff?: UnifiedDiff): StaticLogEntry => {
    const id = `log_${nextLogId.current++}`;
    return { id, tone, text, title, diff };
  }, []);

  const [redrawNonce, setRedrawNonce] = useState(0);
  const [logs, setLogs] = useState<StaticLogEntry[]>(() => {
    const boot: StaticLogEntry[] = [
      {
        id: 'banner_0',
        tone: 'banner',
        title: `Intensor Code v${CLI_VERSION}`,
        text: [
          `${initialProviders.length > 0 ? initialProviders.join(', ') : 'no keys'}`,
          workspaceRoot,
          initialSession
            ? `Resumed ${initialSession.title} (${initialSession.messages.length} msgs) · ${skills.length} skills`
            : `${skills.length} skills loaded · /help for commands · /effort to tune reasoning`,
        ].join('\n'),
      },
    ];
    return boot;
  });

  const appendLog = useCallback(
    (tone: LogTone, text: string, title?: string, diff?: UnifiedDiff) => {
      setLogs((prev) => {
        // Esc handler and request catch both report cancellation; keep one
        if (text === 'Request cancelled' && prev[prev.length - 1]?.text === text) return prev;
        const next = [...prev, makeEntry(tone, text, title, diff)];
        return next.length > 150 ? next.slice(next.length - 150) : next;
      });
    },
    [makeEntry]
  );

  // Enable SGR 1006 terminal mouse wheel & click ONLY while a modal picker is open
  // (keeps normal terminal text selection/copy untouched during regular chat)
  useEffect(() => {
    const activeModal = Boolean(picker);
    if (!activeModal || !process.stdout.isTTY || !process.stdin.isTTY) {
      disableTerminalMouse();
      return;
    }
    try {
      process.stdout.write(ENABLE_MOUSE_SEQ);
    } catch {
      return;
    }
    const onRawData = (buf: Buffer | string) => {
      const str = typeof buf === 'string' ? buf : buf.toString('utf8');
      // Parse SGR mouse press/wheel events: ESC [ < b ; x ; y M
      const matches = str.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g);
      for (const m of matches) {
        const btn = Number(m[1]);
        const kind = m[4];
        if (kind !== 'M') continue; // press/wheel only
        if (btn === 64) {
          // Wheel Up
          setPicker((p) => {
            if (!p) return null;
            const curTab = p.tabs && p.tabs.length > 0 ? p.tabs[p.activeTabIdx ?? 0] : undefined;
            const scoped = curTab ? p.options.filter((o) => o.tab === curTab) : p.options;
            const q = p.filter.trim().toLowerCase();
            const len = q ? scoped.filter((o) => o.label.toLowerCase().includes(q) || (o.detail && o.detail.toLowerCase().includes(q)) || (o.description && o.description.toLowerCase().includes(q))).length : scoped.length;
            if (len === 0) return p;
            return { ...p, selectedIdx: (p.selectedIdx - 1 + len) % len };
          });
        } else if (btn === 65) {
          // Wheel Down
          setPicker((p) => {
            if (!p) return null;
            const curTab = p.tabs && p.tabs.length > 0 ? p.tabs[p.activeTabIdx ?? 0] : undefined;
            const scoped = curTab ? p.options.filter((o) => o.tab === curTab) : p.options;
            const q = p.filter.trim().toLowerCase();
            const len = q ? scoped.filter((o) => o.label.toLowerCase().includes(q) || (o.detail && o.detail.toLowerCase().includes(q)) || (o.description && o.description.toLowerCase().includes(q))).length : scoped.length;
            if (len === 0) return p;
            return { ...p, selectedIdx: (p.selectedIdx + 1) % len };
          });
        } else if (btn === 2) {
          // Right-click closes dialog
          setPicker(null);
        } else if (btn === 0) {
          // Left-click switches tab if clicked near top header, otherwise advances cleanly
          const clickY = Number(m[3]);
          if (clickY <= 8) {
            setPicker((p) =>
              p && p.tabs && p.tabs.length > 1
                ? { ...p, activeTabIdx: ((p.activeTabIdx ?? 0) + 1) % p.tabs.length, selectedIdx: 0, filter: '' }
                : p
            );
          }
        }
      }
    };
    process.stdin.on('data', onRawData);
    return () => {
      process.stdin.off('data', onRawData);
      disableTerminalMouse();
    };
  }, [Boolean(picker)]);

  // Sync models & connect MCP servers on startup
  useEffect(() => {
    let mounted = true;
    const bootCtrl = new AbortController();

    (async () => {
      const creds = resolveCliCredentials(undefined, workspaceRoot, installDir);
      if (getCliConfiguredProviders(creds).length > 0) {
        const res = await syncCliModels(creds, bootCtrl.signal);
        if (!mounted) return;
        setCatalog(res.models);
        if (!model && res.models.length > 0) {
          const picked = res.models.find((m) => m.provider === provider) ?? res.models[0];
          setProvider(picked.provider);
          setModel(picked.id);
        }
        const newCount = res.models.filter((m) => m.isNew).length;
        appendLog(
          'info',
          `Synced ${res.models.length} live chat models (${newCount} [NEW]).${Object.keys(res.errors).length > 0 ? ` Errors: ${Object.keys(res.errors).join(', ')}` : ''}`
        );
      }

      appendLog('info', 'MCP lazy mode active (fast boot). Type /mcp to connect Playwright, Filesystem, or WordPress tools.');
    })().catch(() => {
      // ignore startup cancel
    });

    return () => {
      mounted = false;
      bootCtrl.abort();
      void mcpRef.current.closeAll();
    };
  }, []); // run once

  const persistSession = useCallback(
    (nextMessages: CliMessage[], nextTitle = sessionTitle, inTok = totalIn, outTok = totalOut, cost = totalCost) => {
      if (nextMessages.length === 0) return;
      saveCliSession(workspaceRoot, {
        id: sessionId,
        title: nextTitle,
        provider,
        model,
        workspaceRoot,
        source: 'cli',
        updatedAt: new Date().toISOString(),
        messages: nextMessages,
        totalInputTokens: inTok,
        totalOutputTokens: outTok,
        totalCostUsd: cost,
      });
    },
    [workspaceRoot, sessionId, sessionTitle, provider, model, totalIn, totalOut, totalCost]
  );

  const exitWithResumeBanner = useCallback(async () => {
    try {
      // Only persist sessions that actually have messages (never save 0-message empty sessions)
      if (messages.length > 0) {
        saveCliSession(workspaceRoot, {
          id: sessionId,
          title: sessionTitle,
          provider,
          model,
          workspaceRoot,
          source: 'cli',
          updatedAt: new Date().toISOString(),
          messages,
          totalInputTokens: totalIn,
          totalOutputTokens: totalOut,
          totalCostUsd: totalCost,
        });
        pendingExitResumeBanner = `\nResume this session with: intensor --resume ${sessionId}\n`;
      } else {
        pendingExitResumeBanner = '';
      }
    } catch {
      // ignore save error on exit
    }
    disableTerminalMouse();
    await mcpRef.current.closeAll().catch(() => {});
    exit();
  }, [workspaceRoot, sessionId, sessionTitle, provider, model, messages, totalIn, totalOut, totalCost, exit]);

  const buildPluginsPickerOptions = useCallback((): PickerOption[] => {
    const refreshed = discoverMultiPathSkills(workspaceRoot, installDir);
    setSkills(refreshed);
    const installedNames = new Set(refreshed.map((s) => s.name.toLowerCase()));

    const discoverOpts: PickerOption[] = CURATED_PLUGIN_MARKETPLACE.map((item) => ({
      id: `mkt:${item.id}`,
      tab: 'Discover',
      label: item.name,
      detail: `${item.author} · ${item.category}`,
      description: item.description,
      badge: installedNames.has(item.id.toLowerCase()) || installedNames.has(item.name.toLowerCase()) ? 'INSTALLED' : item.githubUrl ? 'GITHUB' : 'OFFLINE',
      enabled: installedNames.has(item.id.toLowerCase()),
    }));

    const installedOpts: PickerOption[] = refreshed.map((s) => ({
      id: `skill:${s.name}`,
      tab: 'Installed',
      label: s.name,
      detail: s.source,
      description: s.description || s.filePath,
      badge: s.enabled === false ? 'OFF' : 'ON',
      enabled: s.enabled !== false,
    }));

    const marketplaceOpts: PickerOption[] = [
      {
        id: 'mkt:emilkowalski-skills',
        tab: 'Marketplaces',
        label: 'emilkowalski/skills',
        detail: 'GitHub · Design & UI',
        description: 'Install Emil Kowalski UI & animation skills directly into ~/.intensor/plugins/',
      },
      {
        id: 'mkt:obra-superpowers',
        tab: 'Marketplaces',
        label: 'obra/superpowers',
        detail: 'GitHub · Workflows',
        description: 'Install Superpowers debugging, TDD & verification skills into ~/.intensor/plugins/',
      },
      {
        id: 'mkt:anthropics-skills',
        tab: 'Marketplaces',
        label: 'anthropics/skills',
        detail: 'GitHub · Official',
        description: 'Install Anthropic official SKILL.md pack into ~/.intensor/plugins/',
      },
      {
        id: 'mkt:nextjs-app-router-pro',
        tab: 'Marketplaces',
        label: 'Intensor Built-in: Next.js App Router Pro',
        detail: 'Offline Pack',
        description: 'Zero-network install for Next.js App Router, Tailwind & WCAG AA rules',
      },
      {
        id: 'mkt:wordpress-builder-pro',
        tab: 'Marketplaces',
        label: 'Intensor Built-in: WordPress Elementor & WPBakery Pro',
        detail: 'Offline Pack',
        description: 'Zero-network install for safe WP REST bridge & page builder layouts',
      },
    ];

    return [...discoverOpts, ...installedOpts, ...marketplaceOpts];
  }, [workspaceRoot, installDir]);

  // Skills and libraries named in the current request, shown with the file list for approval.
  const requestRef = useRef({ query: '', skills: [] as string[], libraries: [] as string[] });
  // Commands run since the last file edit, so a model cannot keep probing without reporting back.
  const checksRef = useRef(0);
  // Files the user approved for the current turn; null until propose_changes is approved.
  const scopeLockRef = useRef<Set<string> | null>(null);
  const attachedRef = useRef<Set<string>>(new Set());
  // Content of each file before this turn's first edit, to re-check HTML at the end.
  const editedRef = useRef<Map<string, string>>(new Map());

  const requestApproval = useCallback(
    (toolName: string, summary: string, diff?: UnifiedDiff, mustAsk = false): Promise<'y' | 'a' | 'n'> => {
      if (!mustAsk && (mode === 'auto' || alwaysAllowedToolsRef.current.has(toolName))) {
        return Promise.resolve('y');
      }
      return new Promise((resolve) => {
        setApproval({
          id: `apr_${Date.now()}`,
          toolName,
          summary,
          diff,
          once: mustAsk,
          resolve: (decision) => {
            if (decision === 'a' && !mustAsk) alwaysAllowedToolsRef.current.add(toolName);
            setApproval(null);
            resolve(decision);
          },
        });
      });
    },
    [mode]
  );

  const executeTool = useCallback(
    async (name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string> => {
      if (signal.aborted) throw new Error('Request cancelled');

      if (name === 'propose_changes') {
        if (mode === 'plan') {
          return JSON.stringify({ error: 'Blocked in PLAN mode (read-only). Describe the plan in your reply instead.' });
        }
        const proposal = parseProposal(workspaceRoot, args);
        if (!proposal) return JSON.stringify({ error: 'List at least one file with a path and a reason.' });
        const { skills: used, libraries } = requestRef.current;
        const plan = `Files to change:\n${proposal.summary}\nSkills: ${used.join(', ') || 'none'}\nLibraries you asked for: ${libraries.join(', ') || 'none'}`;
        const decision = await requestApproval(name, plan, undefined, true);
        if (decision === 'n') {
          appendLog('warn', 'Plan rejected');
          return JSON.stringify({ error: 'User rejected the file list. Do not write; ask what to change.' });
        }
        scopeLockRef.current = proposal.paths;
        appendLog('tool', `Scope locked to:\n${proposal.summary}`);
        return JSON.stringify({ ok: true, approved: [...proposal.paths] });
      }

      if (name === 'copy_attachment') {
        if (mode === 'plan') return JSON.stringify({ error: 'Blocked in PLAN mode (read-only).' });
        const to = String(args.to ?? '');
        const blocked = isFilePath(to) ? scopeBlock(workspaceRoot, scopeLockRef.current, to) : 'to must be a file path.';
        if (blocked) return JSON.stringify({ error: blocked });
        const from = String(args.from ?? '');
        const decision = await requestApproval(name, `Copy ${from} to ${to}`);
        if (decision === 'n') return JSON.stringify({ error: 'User denied the copy.' });
        try {
          copyAttachment(workspaceRoot, attachedRef.current, from, to);
        } catch (err) {
          return JSON.stringify({ error: err instanceof Error ? err.message : 'Copy failed.' });
        }
        appendLog('tool', `Copied image to ${to}`);
        return JSON.stringify({ ok: true, path: to });
      }

      if (name === 'use_skill') {
        const wanted = String(args.name ?? '');
        const skill = findSkillByName(skills.filter((s) => s.enabled !== false), wanted);
        if (!skill) return JSON.stringify({ error: `Skill not found: ${wanted}` });
        const text = readSkillText(skill);
        if (!requestRef.current.skills.includes(skill.name)) requestRef.current.skills.push(skill.name);
        appendLog('tool', `Loaded skill ${skill.name}${text.length > MAX_SKILL_CHARS ? ' (truncated)' : ''}`);
        return fitSkillText(text);
      }

      if (isWorkspaceTool(name)) {
        if (name === 'list_files') {
          const files = listWorkspaceFiles(workspaceRoot, String(args.dir ?? '.'), Number(args.maxEntries ?? 200));
          return JSON.stringify({ files });
        }
        if (name === 'read_file') {
          return pageText(readWorkspaceFile(workspaceRoot, String(args.path ?? ''), 2 * 1024 * 1024), Number(args.offset ?? 0));
        }
        if (name === 'search_files') {
          const hits = searchWorkspaceFiles(workspaceRoot, String(args.query ?? ''), Number(args.maxHits ?? 40));
          return JSON.stringify({ hits });
        }
        if (name === 'write_file' || name === 'edit_file') {
          if (mode === 'plan') {
            return JSON.stringify({ error: 'Blocked in PLAN mode (read-only). Press Shift+Tab to switch to Ask or Auto.' });
          }
          const relPath = String(args.path ?? '');
          if (!isFilePath(relPath)) {
            appendLog('warn', `Rejected ${name}: the model put file content in the file name`);
            return JSON.stringify({ error: 'path must be only a file path. Put the file text in content (write_file) or oldText/newText (edit_file).' });
          }
          const blocked = scopeBlock(workspaceRoot, scopeLockRef.current, relPath);
          if (blocked) {
            appendLog('warn', `Blocked ${name} on ${relPath} (scope lock)`);
            return JSON.stringify({ error: blocked });
          }
          let previewDiff: UnifiedDiff;
          let before = '';
          let rewrite = false;
          if (name === 'write_file') {
            let fullPath: string;
            try {
              fullPath = resolveWorkspacePath(workspaceRoot, relPath, true);
            } catch (err) {
              return JSON.stringify({ error: err instanceof Error ? err.message : 'Path blocked by workspace jail.' });
            }
            const prev = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, 'utf8') : '';
            before = prev;
            rewrite = prev.length > 0;
            previewDiff = buildUnifiedDiff(prev, String(args.content ?? ''), relPath);
          } else {
            const prev = readWorkspaceFile(workspaceRoot, relPath, 200_000);
            const oldText = String(args.oldText ?? '');
            const newText = String(args.newText ?? '');
            if (!oldText || !prev.includes(oldText)) {
              return JSON.stringify({ error: `Target snippet not found in ${relPath}.` });
            }
            before = prev;
            previewDiff = buildUnifiedDiff(prev, prev.replace(oldText, newText), relPath);
          }
          lastDiffRef.current = previewDiff;
          const decision = await requestApproval(
            name,
            rewrite ? `FULL REWRITE of existing file ${relPath}` : `${name}: ${relPath}`,
            previewDiff,
            rewrite
          );
          if (decision === 'n') {
            appendLog('warn', `Denied ${name} on ${relPath}`);
            return JSON.stringify({ error: 'User denied file modification.' });
          }
          const applied =
            name === 'write_file'
              ? applyWriteFile(workspaceRoot, relPath, String(args.content ?? ''))
              : applyEditFile(
                  workspaceRoot,
                  relPath,
                  String(args.oldText ?? ''),
                  String(args.newText ?? ''),
                  'edit_file',
                  Boolean(args.replace_all)
                );
          appendLog('diff', `Applied patch ${applied.patch.id} to ${relPath}`, `${name}: ${relPath}`, applied.diff);
          const after = fs.readFileSync(resolveWorkspacePath(workspaceRoot, relPath, false), 'utf8');
          if (!editedRef.current.has(relPath)) editedRef.current.set(relPath, before);
          checksRef.current = 0;
          const warnings = checkHtmlEdit(workspaceRoot, relPath, before, after);
          if (warnings.length > 0) appendLog('warn', `Check ${relPath}:\n${warnings.join('\n')}\nUndo with /rewind.`);
          return JSON.stringify({
            ok: true,
            patchId: applied.patch.id,
            path: relPath,
            added: applied.diff.added,
            removed: applied.diff.removed,
            ...(warnings.length > 0 ? { warnings, note: 'Your edit introduced these problems. Fix them with edit_file.' } : {}),
          });
        }
        if (name === 'run_command') {
          if (mode === 'plan') {
            return JSON.stringify({ error: 'Blocked in PLAN mode (read-only). Press Shift+Tab to switch to Ask or Auto.' });
          }
          const cmd = String(args.command ?? '').trim();
          checksRef.current += 1;
          const stop = checkLimit(checksRef.current);
          if (stop) {
            appendLog('warn', 'Stopped repeated checks. Asking the model to report what it found.');
            return JSON.stringify({ error: stop });
          }
          const decision = await requestApproval('run_command', `Run command: ${cmd}`, undefined, scopeLockRef.current !== null);
          if (decision === 'n') {
            appendLog('warn', `Denied command: ${cmd}`);
            return JSON.stringify({ error: 'User denied command execution.' });
          }
          const isBg =
            Boolean(args.background) ||
            (!/\bcreate\b/i.test(cmd) && /\b(next\s+dev|npm\s+run\s+dev|yarn\s+dev|pnpm\s+dev|vite\s+dev|vite\s+--|nodemon)\b/i.test(cmd));
          if (isBg) {
            const bg = await startBackgroundCommand(workspaceRoot, cmd, typeof args.port === 'number' ? args.port : undefined);
            appendLog('tool', `$ ${cmd}\n${bg.preview}`, bg.url ? `dev server (${bg.url})` : `background pid ${bg.pid}`);
            return JSON.stringify(bg);
          }
          const out = await runWorkspaceCommand(workspaceRoot, cmd, { signal, timeoutMs: /\b(npm|pnpm|yarn|bun)\s+(i|install|add|ci)\b|create-next-app/.test(cmd) ? 600_000 : 120_000, allowShell: true });
          const npmWarnings = installWarnings(`${out.stderr}\n${out.stdout}`);
          if (npmWarnings.length > 0) appendLog('warn', npmWarnings.join('\n'));
          const summary = out.exitCode === 0 ? 'exit 0' : `exit ${out.exitCode}${out.timedOut ? ' (timed out)' : ''}`;
          const preview = [out.stderr.trim(), out.stdout.trim()].filter(Boolean).join('\n').slice(0, 240);
          appendLog(
            out.exitCode === 0 ? 'tool' : 'warn',
            preview ? `$ ${cmd}\n${preview}` : `$ ${cmd} (${summary})`,
            `run_command (${summary})`
          );
          return JSON.stringify({
            command: cmd,
            exitCode: out.exitCode,
            timedOut: out.timedOut,
            stdout: out.stdout.slice(0, 8000),
            stderr: out.stderr.slice(0, 4000),
            ...(npmWarnings.length > 0 ? { warnings: npmWarnings, note: 'Act on these or tell the user about them.' } : {}),
          });
        }
      }

      if (mcpRef.current.hasTool(name)) {
        const raw = await mcpRef.current.callTool(name, args, signal);
        return raw
          .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{200,}/g, '[image-base64-omitted]')
          .replace(/[A-Za-z0-9+/=]{1500,}/g, '[binary-base64-omitted]');
      }

      return JSON.stringify({ error: `Unknown tool: ${name}` });
    },
    [workspaceRoot, mode, requestApproval, appendLog, skills]
  );

  const connectMcpServers = useCallback(async () => {
    setBusy(true);
    setLiveStatus('Connecting MCP servers...');
    try {
      const statuses = await mcpRef.current.connectAll();
      const online = statuses.filter((s) => s.status === 'online');
      setMcpCount(online.length);
      setMcpToolCount(mcpRef.current.getTools().length);
      const wpActive = mcpRef.current.hasWordPressTools();
      const pwActive = mcpRef.current.hasPlaywrightTools();
      setHasWpSkill(wpActive);
      setHasPlaywright(pwActive);
      appendLog(
        online.length > 0 ? 'info' : 'warn',
        statuses.length === 0
          ? 'No enabled MCP servers configured. Add one in Web Settings → Connectors & MCP or /mcp add-wp.'
          : `MCP connected: ${online.length}/${statuses.length} servers · ${mcpRef.current.getTools().length} tools${wpActive ? ' · WP-Skill' : ''}${pwActive ? ' · Playwright' : ''}`
      );
    } finally {
      setBusy(false);
      setLiveStatus('');
    }
  }, [appendLog]);

  const handleSlashCommand = useCallback(
    async (raw: string) => {
      const [cmdRaw, ...rest] = raw.trim().split(/\s+/);
      const cmd = cmdRaw.toLowerCase() === '/key' ? '/keys' : cmdRaw.toLowerCase();
      const arg = rest.join(' ').trim();

      if (cmd === '/model' && !arg) {
        if (catalog.length === 0) {
          appendLog('info', 'No synced models yet. Run /model sync or configure /keys first.');
          return;
        }
        const status = loadModelStatus();
        const shown = arrangeModels(catalog, status, model);
        const activeIdx = Math.max(0, shown.findIndex((m) => m.id === model && m.provider === provider));
        setPicker({
          kind: 'model',
          title: `Select Model (${shown.length} of ${catalog.length} synced — type to filter, ↑↓ navigate, Enter select, Esc close)`,
          filter: '',
          selectedIdx: activeIdx,
          options: shown.map((m) => {
            const checked = m.provider === 'nvidia' ? status[m.id] : undefined;
            return {
              id: m.id,
              provider: m.provider,
              label: m.id,
              detail: checked ? `${m.provider} · ${STATE_BADGE[checked.state]}` : m.provider,
              badge: m.id === model && m.provider === provider ? 'ACTIVE' : m.isNew ? 'NEW' : undefined,
            };
          }),
        });
        return;
      }

      if (cmd === '/mode' && !arg) {
        const opts = [
          { id: 'ask', label: 'ASK', detail: 'Confirm before file edits or shell commands', badge: mode === 'ask' ? 'ACTIVE' : undefined },
          { id: 'plan', label: 'PLAN', detail: 'Read-only planning and analysis', badge: mode === 'plan' ? 'ACTIVE' : undefined },
          { id: 'auto', label: 'AUTO', detail: 'Auto-approve workspace edits & MCP tools', badge: mode === 'auto' ? 'ACTIVE' : undefined },
        ];
        setPicker({ kind: 'mode', title: 'Approval Mode (↑↓ select, Enter apply, Esc close)', filter: '', selectedIdx: Math.max(0, opts.findIndex((o) => o.id === mode)), options: opts });
        return;
      }

      if (cmd === '/effort' && !arg) {
        const opts = [
          { id: 'low', label: 'LOW', detail: 'Fastest responses, lighter reasoning', badge: effort === 'low' ? 'ACTIVE' : undefined },
          { id: 'med', label: 'MED', detail: 'Balanced speed and depth', badge: effort === 'med' ? 'ACTIVE' : undefined },
          { id: 'high', label: 'HIGH', detail: 'Deepest reasoning trace', badge: effort === 'high' ? 'ACTIVE' : undefined },
        ];
        setPicker({ kind: 'effort', title: 'Reasoning Effort (↑↓ select, Enter apply, Esc close)', filter: '', selectedIdx: Math.max(0, opts.findIndex((o) => o.id === effort)), options: opts });
        return;
      }

      if ((cmd === '/skills' || cmd === '/plugins' || cmd === '/plugin') && !arg) {
        const opts = buildPluginsPickerOptions();
        const startTab = cmd === '/skills' ? 1 : 0; // /skills opens Installed first; /plugins opens Discover first
        setPicker({
          kind: 'plugins',
          title: 'Plugins',
          tabs: ['Discover', 'Installed', 'Marketplaces'],
          activeTabIdx: startTab,
          filter: '',
          selectedIdx: 0,
          options: opts,
        });
        return;
      }

      if (cmd === '/resume' && !arg) {
        const sessions = listAllResumableSessions(workspaceRoot, installDir).filter((s) => s.messages.length > 0);
        if (sessions.length === 0) {
          appendLog('info', 'No saved CLI or Web App sessions found yet. Send a message to save a session.');
          return;
        }
        setPicker({
          kind: 'resume',
          title: 'Resume Session (last 10)',
          filter: '',
          selectedIdx: 0,
          options: sessions.slice(0, 10).map((s, idx) => ({
            id: s.id,
            label: `${idx === 0 ? '[LATEST] ' : ''}${s.title || s.id}`,
            detail: `${s.messages.length} msgs · ${s.source}`,
            description: `${s.id}${s.workspaceRoot ? ` · ${path.basename(s.workspaceRoot)}` : ''} · ${new Date(s.updatedAt).toLocaleString()}`,
            badge: s.source === 'cli' ? 'CLI' : 'WEB',
          })),
        });
        return;
      }

      if (cmd === '/mcp' && (!arg || arg === 'connect')) {
        if (arg === 'connect') {
          await connectMcpServers();
          return;
        }
        const liveStatuses = mcpRef.current.getStatuses();
        const mergedConfigs = loadMergedCliMcpConfigs(installDir);
        const liveMap = new Map(liveStatuses.map((s) => [s.name, s]));
        const configuredOpts: PickerOption[] =
          mergedConfigs.length > 0
            ? mergedConfigs.map((cfg) => {
                const st = liveMap.get(cfg.name);
                return {
                  id: `cfg:${cfg.name}`,
                  tab: 'Configured',
                  label: cfg.name,
                  detail: `${cfg.transport} · ${cfg.source ?? 'cli'}`,
                  description: st
                    ? `${st.status.toUpperCase()} · ${st.toolCount} tools${st.error ? ` (${st.error})` : ''}`
                    : 'Standby (press Enter to connect all MCP servers)',
                  badge: st?.status === 'online' ? 'ONLINE' : 'STANDBY',
                  enabled: st?.status === 'online',
                };
              })
            : [
                {
                  id: 'act:none',
                  tab: 'Configured',
                  label: 'No MCP servers configured yet',
                  description: 'Switch to Marketplace tab (→) to install Playwright, Filesystem, GitHub, or WordPress Bridge.',
                },
              ];

        const marketOpts: PickerOption[] = Object.entries(CLI_MCP_PRESETS).map(([presetId, preset]) => ({
          id: `preset:${presetId}`,
          tab: 'Marketplace',
          label: presetId,
          detail: preset.transport,
          description: preset.description,
          badge: mergedConfigs.some((c) => c.name.toLowerCase() === presetId.toLowerCase()) ? 'INSTALLED' : 'ADD',
        }));

        const actionOpts: PickerOption[] = [
          { id: 'act:connect', tab: 'Actions', label: 'Connect all configured MCP servers', description: 'Attach Playwright, Filesystem & remote servers now' },
          { id: 'act:disconnect', tab: 'Actions', label: 'Disconnect all MCP servers', description: 'Close background headless browser & stdio child processes cleanly' },
          { id: 'act:add-wp', tab: 'Actions', label: 'Setup Built-in WordPress Bridge', description: 'Interactive wizard for Site URL + Application Password (15 tools)' },
          { id: 'act:status', tab: 'Actions', label: 'Print detailed MCP status', description: 'Log all configured servers and connected tool counts' },
        ];

        setPicker({
          kind: 'mcp',
          title: 'MCP Servers',
          tabs: ['Configured', 'Marketplace', 'Actions'],
          activeTabIdx: 0,
          filter: '',
          selectedIdx: 0,
          options: [...configuredOpts, ...marketOpts, ...actionOpts],
        });
        return;
      }

      if (cmd === '/onboarding') {
        setOnboarding({ step: 'provider', providerIdx: 0, provider: 'nvidia', customUrl: '', keyDraft: '', taskIdx: 0 });
        return;
      }

      if (cmd === '/exit' || cmd === '/quit') {
        await exitWithResumeBanner();
        return;
      }

      if (cmd === '/help') {
        appendLog(
          'info',
          [
            '/keys                         Show masked keys or set: /keys set <provider> <value>',
            '/model [sync|<id>]            List synced models ([NEW]), sync live, or select/add ID',
            '/effort <low|med|high>        Set reasoning effort',
            '/mode <ask|plan|auto>         Switch approval mode (or Shift+Tab)',
            '/plan                         Shortcut for /mode plan',
            '/skills                       List discovered multi-path skills',
            '/plugin <path|url>            Install skill/plugin into ~/.intensor/plugins/',
            '/mcp [add|add-wp|remove|test|reconnect]  Manage Dual-Transport MCP & WP Bridge',
            '/diff                         Show latest file diff',
            '/patches                      List saved rollback patches',
            '/rewind [patchId]             Undo last file patch (or double-Esc when idle)',
            '/init                         Create starter INTENSOR.md in workspace',
            '/copy                         Copy last assistant reply to clipboard',
            '/resume [threadId]            List or resume Shared Brain / CLI sessions',
            '/rename <title>               Rename current session',
            '/stats                        Show token & USD cost summary',
            '/compact                      Summarize conversation context in-place',
            '/clear                        Clear active chat message history',
            '/exit                         Close MCP connections and exit',
            'Tips: @path/to/file expands context · !cmd runs shell command · Esc cancels stream',
          ].join('\n'),
          'Intensor Code v4.0 Commands'
        );
        return;
      }

      if (cmd === '/clear') {
        process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
        setMessages([]);
        setLiveStream('');
        setLogs((prev) => {
          const banner = prev.find((item) => item.tone === 'banner');
          const notice = makeEntry('info', 'Conversation history cleared. (Tip: press Ctrl+L to redraw if VS Code Cmd+K clears the screen.)');
          return banner ? [banner, notice] : [notice];
        });
        setRedrawNonce((n) => n + 1);
        return;
      }

      if (cmd === '/context') {
        const msgChars = messages.reduce((sum, m) => sum + (m.content?.length || 0), 0);
        const estTok = Math.ceil(msgChars / 4);
        const activeSkillsCount = skills.filter((s) => s.enabled !== false).length;
        appendLog(
          'info',
          `Model: ${provider}/${model || 'unset'}\nMessages: ${messages.length} (~${estTok.toLocaleString()} tokens)\nActive skills: ${activeSkillsCount} / ${skills.length}\nMCP servers: ${mcpCount} online (${mcpToolCount} tools)\nSession total: ${(totalIn + totalOut).toLocaleString()} tok ($${totalCost.toFixed(5)})`,
          'Context Window'
        );
        return;
      }

      if (cmd === '/fork' || cmd === '/branch') {
        const newId = `cli_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const forkTitle = `${sessionTitle} (fork)`;
        setSessionId(newId);
        setSessionTitle(forkTitle);
        persistSession(messages, forkTitle, totalIn, totalOut, totalCost);
        appendLog('info', `Forked session into ${newId}. Resume later with: intensor --resume ${newId}`);
        return;
      }

      if (cmd === '/cost') {
        void handleSlashCommand('/usage');
        return;
      }

      if (cmd === '/export') {
        const outDir = path.join(workspaceRoot, '.intensor');
        fs.mkdirSync(outDir, { recursive: true });
        const outPath = path.join(outDir, `export-${sessionId}.md`);
        const md = [
          `# Intensor Session: ${sessionTitle}`,
          `Model: ${provider}/${model} · Session: ${sessionId}`,
          '',
          ...messages.map((m) => `## ${m.role.toUpperCase()}\n\n${m.content}\n`),
        ].join('\n');
        fs.writeFileSync(outPath, md, 'utf8');
        appendLog('info', `Exported transcript to ${outPath}`);
        return;
      }

      if (cmd === '/compact') {
        if (messages.length <= 4) {
          appendLog('info', 'Conversation is already compact.');
          return;
        }
        const summary = messages
          .slice(0, -4)
          .map((m) => `${m.role}: ${m.content.replace(/\s+/g, ' ').slice(0, 140)}`)
          .join('\n');
        const next: CliMessage[] = [
          { role: 'system', content: `Compacted earlier context:\n${summary.slice(0, 2000)}` },
          ...messages.slice(-4),
        ];
        setMessages(next);
        persistSession(next);
        appendLog('info', `Compacted ${messages.length - 4} older messages into context summary.`);
        return;
      }

      if (cmd === '/usage' || cmd === '/config' || cmd === '/status') {
        const startIdx = cmd === '/config' ? 1 : cmd === '/usage' ? 2 : 0;
        const st = readLocalWorkspaceStatus(installDir);
        const cfgOpts: PickerOption[] = [
          { id: 'st:version', tab: 'Status', label: 'Version', detail: `Intensor Code v${CLI_VERSION}` },
          { id: 'st:workspace', tab: 'Status', label: 'Workspace', detail: workspaceRoot },
          { id: 'st:model', tab: 'Status', label: 'Active model', detail: `${provider}/${model || 'unset'}` },
          { id: 'st:skills', tab: 'Status', label: 'Discovered skills', detail: `${skills.filter((s) => s.enabled !== false).length} active / ${skills.length} total` },
          { id: 'st:mcp', tab: 'Status', label: 'MCP servers', detail: `${mcpCount} online (${mcpToolCount} tools) · ${st.configuredMcpServers} configured` },
          { id: 'st:session', tab: 'Status', label: 'Session ID', detail: sessionId },
          { id: 'cfg:mode', tab: 'Config', label: 'Approval mode', detail: mode, description: 'Press Enter to cycle ask -> plan -> auto' },
          { id: 'cfg:effort', tab: 'Config', label: 'Reasoning effort', detail: effort, description: 'Press Enter to cycle low -> med -> high' },
          { id: 'cfg:compact', tab: 'Config', label: 'Auto-compact', detail: 'true' },
          { id: 'cfg:mcp-lazy', tab: 'Config', label: 'MCP lazy boot', detail: 'true' },
          { id: 'cfg:wp-bridge', tab: 'Config', label: 'Built-in WP Bridge tools', detail: `${st.wpBridgeTools}` },
          { id: 'usg:in', tab: 'Usage', label: 'Input tokens', detail: totalIn.toLocaleString() },
          { id: 'usg:out', tab: 'Usage', label: 'Output tokens', detail: totalOut.toLocaleString() },
          { id: 'usg:cost', tab: 'Usage', label: 'Session cost (USD)', detail: `$${totalCost.toFixed(6)}` },
          { id: 'usg:provider', tab: 'Usage', label: 'Billing tier', detail: provider === 'nvidia' || provider === 'huggingface' ? 'Free ($0.00)' : 'BYOK metered' },
          { id: 'sts:msgs', tab: 'Stats', label: 'Messages in session', detail: String(messages.length) },
          { id: 'sts:patches', tab: 'Stats', label: 'Rollback patches saved', detail: String(listPatchRecords(workspaceRoot).length) },
          { id: 'sts:audit', tab: 'Stats', label: 'Security audit events', detail: String(st.auditLines) },
        ];
        setPicker({
          kind: 'settings',
          title: '',
          tabs: ['Status', 'Config', 'Usage', 'Stats'],
          activeTabIdx: startIdx,
          filter: '',
          selectedIdx: 0,
          options: cfgOpts,
        });
        return;
      }

      if (cmd === '/stats') {
        appendLog(
          'info',
          `Session: ${sessionTitle} (${sessionId})\nProvider: ${provider} · Model: ${model || 'unset'}\nInput tokens: ${totalIn.toLocaleString()} · Output tokens: ${totalOut.toLocaleString()}\nEstimated cost: $${totalCost.toFixed(6)}\nMessages: ${messages.length} · Patches: ${listPatchRecords(workspaceRoot).length}`,
          'Usage & Cost Stats'
        );
        return;
      }

      if (cmd === '/rename') {
        if (!arg) {
          appendLog('warn', 'Usage: /rename <new title>');
          return;
        }
        setSessionTitle(arg);
        persistSession(messages, arg);
        appendLog('info', `Renamed session to "${arg}".`);
        return;
      }

      if (cmd === '/copy') {
        if (!lastAssistantRef.current) {
          appendLog('warn', 'No assistant reply to copy yet.');
          return;
        }
        const ok = copyTextToClipboard(lastAssistantRef.current);
        appendLog(ok ? 'info' : 'warn', ok ? 'Copied last reply to clipboard.' : 'Clipboard utility unavailable on this system.');
        return;
      }

      if (cmd === '/plan') {
        setMode('plan');
        appendLog('info', 'Switched to PLAN mode (read-only).');
        return;
      }

      if (cmd === '/mode') {
        if (arg === 'ask' || arg === 'plan' || arg === 'auto') {
          setMode(arg);
          const cfg = loadCliConfig();
          saveCliConfig({ ...cfg, mode: arg });
          appendLog('info', `Approval mode set to ${arg.toUpperCase()}.`);
        } else {
          appendLog('warn', `Current mode: ${mode.toUpperCase()}. Usage: /mode <ask|plan|auto>`);
        }
        return;
      }

      if (cmd === '/effort') {
        if (arg === 'low' || arg === 'med' || arg === 'high') {
          setEffort(arg);
          const cfg = loadCliConfig();
          saveCliConfig({ ...cfg, effort: arg });
          appendLog('info', `Reasoning effort set to ${arg.toUpperCase()}.`);
        } else {
          appendLog('warn', `Current effort: ${effort}. Usage: /effort <low|med|high>`);
        }
        return;
      }

      if (cmd === '/keys') {
        const sub = rest[0]?.toLowerCase();
        if (sub === 'set' && rest[1] && rest[2]) {
          const target = rest[1].toLowerCase();
          const val = rest.slice(2).join(' ').trim();
          const cfg = loadCliConfig();
          if (target === 'nvidia') {
            cfg.nvidiaKeys = Array.from(new Set([...(cfg.nvidiaKeys ?? []), val]));
          } else if (target === 'huggingface' || target === 'hf') cfg.hfApiKey = val;
          else if (target === 'openai') cfg.openaiApiKey = val;
          else if (target === 'anthropic') cfg.anthropicApiKey = val;
          else if (target === 'gemini') cfg.geminiApiKey = val;
          else if (target === 'custom_url') cfg.customLlmUrl = val;
          else if (target === 'custom_key') cfg.customLlmApiKey = val;
          else {
            appendLog('warn', 'Providers: nvidia, huggingface, openai, anthropic, gemini, custom_url, custom_key');
            return;
          }
          saveCliConfig(cfg);
          appendLog('info', `Saved ${target} key to ~/.intensor/config.json (mode 0600). Run /model sync to refresh.`);
          return;
        }
        const creds = resolveCliCredentials(undefined, workspaceRoot, installDir);
        appendLog(
          'info',
          [
            ...formatKeysSummary(creds),
            '',
            'Tip: Add a key anytime with /keys set <provider> <apiKey>',
            '     Example: /keys set gemini AIzaSy...  (then run /model sync)',
          ].join('\n'),
          'Configured BYOK Keys'
        );
        return;
      }

      if (cmd === '/model') {
        if (arg === 'test') {
          const creds = resolveCliCredentials(undefined, workspaceRoot, installDir);
          const ids = catalog.filter((m) => m.provider === 'nvidia').map((m) => m.id);
          if (ids.length === 0 || creds.nvidiaKeys.length === 0) {
            appendLog('warn', 'No NVIDIA models to test. Configure a key with /keys, then run /model sync.');
            return;
          }
          const ctrl = new AbortController();
          activeAbortRef.current = ctrl;
          setBusy(true);
          setLiveStatus(`Testing models 0/${ids.length}`);
          try {
            const status = await runModelCheck(ids, creds.nvidiaKeys, ctrl.signal, (id, state, done) => {
              setLiveStatus(`Testing models ${done}/${ids.length}`);
              appendLog('info', `${STATE_BADGE[state]}  ${id}`);
            });
            const passed = ids.filter((id) => status[id]?.state === 'ok').length;
            appendLog('info', ctrl.signal.aborted ? 'Model test cancelled; finished results are saved.' : `Model test done: ${passed}/${ids.length} passed. Open /model to see them.`);
          } finally {
            activeAbortRef.current = null;
            setBusy(false);
            setLiveStatus('');
          }
          return;
        }
        if (arg === 'sync') {
          const creds = resolveCliCredentials(undefined, workspaceRoot, installDir);
          const res = await syncCliModels(creds);
          setCatalog(res.models);
          if (!model && res.models.length > 0) {
            setProvider(res.models[0].provider);
            setModel(res.models[0].id);
          }
          appendLog('info', `Synced ${res.models.length} live chat models (${res.models.filter((m) => m.isNew).length} [NEW]).`);
          return;
        }
        if (arg) {
          const matched = catalog.find((m) => m.id === arg || m.id.endsWith(`/${arg}`));
          const nextProvider = matched?.provider ?? provider;
          const nextModel = matched?.id ?? arg;
          if (!matched) {
            addCliCustomModel(nextProvider, nextModel);
          }
          setProvider(nextProvider);
          setModel(nextModel);
          const cfg = loadCliConfig();
          saveCliConfig({ ...cfg, defaultProvider: nextProvider, defaultModel: nextModel });
          appendLog('info', `Active model set to ${nextProvider} / ${nextModel}${matched ? '' : ' (added as custom)'}`);
          return;
        }
        if (catalog.length === 0) {
          appendLog('info', 'No synced models yet. Configure a key with /keys or .env, then run /model sync.');
          return;
        }
        const lines = catalog.slice(0, 35).map(
          (m) => `${m.id === model && m.provider === provider ? '●' : '○'} [${m.provider}] ${m.id}${m.isNew ? ' [NEW]' : ''}${m.isCustom ? ' [CUSTOM]' : ''}`
        );
        if (catalog.length > 35) lines.push(`... +${catalog.length - 35} more`);
        appendLog('info', lines.join('\n'), `Live Models (${catalog.length})`);
        return;
      }

      if (cmd === '/skills') {
        const refreshed = discoverMultiPathSkills(workspaceRoot, installDir);
        setSkills(refreshed);
        const lines = refreshed.map((s) => `- ${s.name} (${s.source}): ${s.description.slice(0, 90)}`);
        if (hasWpSkill) {
          lines.unshift('★ WordPress Page Builder Design Skill (AUTO-ACTIVE)');
        }
        appendLog('info', lines.length > 0 ? lines.join('\n') : 'No external skills found.', `Skills (${refreshed.length + (hasWpSkill ? 1 : 0)})`);
        return;
      }

      if (cmd === '/plugin') {
        if (!arg) {
          appendLog('warn', 'Usage: /plugin <local-path.md|.json|.zip | https://url>');
          return;
        }
        try {
          const installed = await installCliPlugin(arg);
          setSkills(discoverMultiPathSkills(workspaceRoot, installDir));
          appendLog('info', `Installed ${installed.filesInstalled} file(s) from ${installed.packName} into ${installed.targetDir}`);
        } catch (err) {
          appendLog('error', err instanceof Error ? err.message : 'Plugin install failed.');
        }
        return;
      }

      if (cmd === '/init') {
        const target = path.join(workspaceRoot, 'INTENSOR.md');
        if (fs.existsSync(target)) {
          appendLog('info', 'INTENSOR.md already exists in this workspace.');
          return;
        }
        const content = [
          '# INTENSOR.md',
          '',
          'Project conventions, architecture notes, and safety rules loaded automatically by Intensor Code v4.0.',
          '',
          '- Keep changes minimal and strictly typed.',
          '- Run `npx tsc --noEmit` and `npm test` after edits.',
          '',
        ].join('\n');
        const res = applyWriteFile(workspaceRoot, 'INTENSOR.md', content, '/init');
        appendLog('diff', `Created INTENSOR.md (patch ${res.patch.id})`, 'Initialized INTENSOR.md', res.diff);
        return;
      }

      if (cmd === '/diff') {
        if (!lastDiffRef.current) {
          appendLog('info', 'No diff recorded in this session yet.');
          return;
        }
        appendLog('diff', `Latest diff for ${lastDiffRef.current.filePath}`, 'Latest Diff', lastDiffRef.current);
        return;
      }

      if (cmd === '/patches') {
        const patches = listPatchRecords(workspaceRoot);
        if (patches.length === 0) {
          appendLog('info', 'No rollback patches saved in .intensor/patches/.');
          return;
        }
        appendLog(
          'info',
          patches.slice(0, 20).map((p) => `${p.id}  ${p.filePath} (+${p.added}/-${p.removed})  ${p.createdAt}`).join('\n'),
          `Saved Patches (${patches.length})`
        );
        return;
      }

      if (cmd === '/rewind') {
        try {
          const { restored } = rewindPatch(workspaceRoot, arg || undefined);
          appendLog('info', `Rewound ${restored.filePath} (patch ${restored.id}).`);
        } catch (err) {
          appendLog('error', err instanceof Error ? err.message : 'Rewind failed.');
        }
        return;
      }

      if (cmd === '/resume') {
        const allSessions = listAllResumableSessions(workspaceRoot, installDir);
        if (!arg) {
          if (allSessions.length === 0) {
            appendLog('info', 'No saved sessions found.');
            return;
          }
          const top10 = allSessions.slice(0, 10);
          setPicker({
            kind: 'resume',
            title: 'Resume Session (last 10)',
            filter: '',
            selectedIdx: 0,
            options: top10.map((s, idx) => ({
              id: s.id,
              label: `${idx === 0 ? '[LATEST] ' : ''}${s.title.slice(0, 48)}`,
              detail: `${s.id} · ${s.messages.length} msgs · ${s.source}`,
              description: `Updated ${new Date(s.updatedAt).toLocaleString()}`,
            })),
          });
          return;
        }
        const found = loadResumableSession(workspaceRoot, arg, installDir);
        if (!found) {
          appendLog('error', `Session "${arg}" not found.`);
          return;
        }
        const newerSessions = allSessions.filter((s) => s.id !== found.id && s.updatedAt > found.updatedAt);
        let resumedMsgs = [...found.messages];
        if (newerSessions.length > 0) {
          const latest = newerSessions[0];
          const recentPatches = listPatchRecords(workspaceRoot)
            .filter((p) => p.createdAt > found.updatedAt)
            .slice(0, 10)
            .map((p) => p.filePath);
          const uniqueChanged = Array.from(new Set(recentPatches));
          const driftNote = [
            `[Workspace Drift Notice] You resumed an older session (${found.id}, updated ${found.updatedAt}).`,
            `${newerSessions.length} newer session(s) ran after this point (latest: "${latest.title}" · ${latest.id}).`,
            uniqueChanged.length > 0
              ? `Files modified since this session: ${uniqueChanged.join(', ')}. Inspect current workspace files before editing so you do not overwrite newer work.`
              : 'Inspect current workspace files before editing to account for any changes made in newer sessions.',
          ].join(' ');
          resumedMsgs = [...resumedMsgs, { role: 'system', content: driftNote }];
          appendLog('warn', driftNote, 'Workspace Drift Detected');
        }
        setSessionId(found.id);
        setSessionTitle(found.title);
        setMessages(resumedMsgs);
        if (found.provider && ['nvidia', 'huggingface', 'openai', 'anthropic', 'gemini', 'custom'].includes(found.provider)) {
          setProvider(found.provider as ChatProviderId);
        }
        if (found.model) setModel(found.model);
        appendLog('info', `Resumed "${found.title}" (${found.id} · ${found.messages.length} messages from ${found.source}).`);
        const recent = found.messages.slice(-6);
        for (const msg of recent) {
          if (msg.role === 'user') appendLog('user', msg.content.slice(0, 600));
          else if (msg.role === 'assistant') appendLog('assistant', msg.content.slice(0, 1200));
        }
        return;
      }

      if (cmd === '/mcp') {
        const sub = rest[0]?.toLowerCase();
        if (!sub || sub === 'list') {
          const live = mcpRef.current.getStatuses();
          const merged = loadMergedCliMcpConfigs(installDir);
          const lines =
            live.length > 0
              ? live.map((s) => `${s.status === 'online' ? '●' : '○'} ${s.name} [${s.transport}] (${s.status}) · ${s.toolCount} tools${s.error ? ` — ${s.error}` : ''}`)
              : merged.length > 0
                ? merged.map((s) => `○ ${s.name} [${s.transport}] (standby — run /mcp connect)`)
                : ['No MCP servers configured.'];
          lines.push(`Presets: ${Object.keys(CLI_MCP_PRESETS).join(', ')}`);
          appendLog('info', lines.join('\n'), `MCP Servers (${Math.max(live.length, merged.length)})`);
          return;
        }

        if (sub === 'add-wp') {
          setWpWizard({ step: 'url', url: '', username: '', appPassword: '' });
          return;
        }

        if (sub === 'add') {
          const nameOrPreset = rest[1];
          if (!nameOrPreset) {
            appendLog('warn', `Usage: /mcp add <preset|name> [url|stdio-cmd] [args...] · Presets: ${Object.keys(CLI_MCP_PRESETS).join(', ')}`);
            return;
          }
          try {
            const preset = CLI_MCP_PRESETS[nameOrPreset.toLowerCase()];
            if (preset) {
              const overrideUrl = rest[2];
              const authToken = rest[3];
              if (preset.transport === 'builtin') {
                setWpWizard({ step: 'url', url: '', username: '', appPassword: '' });
                return;
              }
              upsertCliMcpServer({
                name: nameOrPreset.toLowerCase(),
                transport: preset.transport,
                command: preset.command,
                args: preset.args,
                url: overrideUrl ?? preset.url,
                authType: authToken ? 'bearer' : 'none',
                authToken,
              });
            } else {
              const target = rest[2] ?? '';
              if (/^https?:\/\//i.test(target)) {
                const transport: CliMcpTransport = target.includes('/sse') ? 'sse' : 'http';
                upsertCliMcpServer({
                  name: nameOrPreset,
                  transport,
                  url: target,
                  authType: rest[3] ? 'bearer' : 'none',
                  authToken: rest[3],
                });
              } else {
                upsertCliMcpServer({
                  name: nameOrPreset,
                  transport: 'stdio',
                  command: target || 'npx',
                  args: rest.slice(3),
                });
              }
            }
            const statuses = await mcpRef.current.connectAll();
            setMcpCount(statuses.filter((s) => s.status === 'online').length);
            setMcpToolCount(mcpRef.current.getTools().length);
            setHasWpSkill(mcpRef.current.hasWordPressTools());
            setHasPlaywright(mcpRef.current.hasPlaywrightTools());
            appendLog('info', `Added MCP server "${nameOrPreset}" and reconnected.`);
          } catch (err) {
            appendLog('error', err instanceof Error ? err.message : 'Failed to add MCP server.');
          }
          return;
        }

        if (sub === 'remove' && rest[1]) {
          const ok = removeCliMcpServer(rest[1]);
          await mcpRef.current.connectAll();
          setMcpCount(mcpRef.current.getStatuses().filter((s) => s.status === 'online').length);
          setMcpToolCount(mcpRef.current.getTools().length);
          setHasWpSkill(mcpRef.current.hasWordPressTools());
          appendLog(ok ? 'info' : 'warn', ok ? `Removed MCP server "${rest[1]}".` : `Server "${rest[1]}" not found in ~/.intensor/mcp.json.`);
          return;
        }

        if (sub === 'test') {
          const targetName = rest[1];
          const targets = targetName ? [targetName] : mcpRef.current.getStatuses().map((s) => s.name);
          if (targets.length === 0) {
            appendLog('info', 'No MCP servers configured to test.');
            return;
          }
          const results: string[] = [];
          for (const t of targets) {
            const r = await mcpRef.current.testServer(t);
            results.push(`${r.status === 'online' ? 'PASS' : r.status.toUpperCase()} ${r.name} [${r.transport}] · ${r.toolCount} tools${r.error ? ` — ${r.error}` : ''}`);
          }
          appendLog('info', results.join('\n'), 'MCP Test Results');
          return;
        }

        if (sub === 'reconnect') {
          const statuses = await mcpRef.current.connectAll();
          setMcpCount(statuses.filter((s) => s.status === 'online').length);
          setMcpToolCount(mcpRef.current.getTools().length);
          setHasWpSkill(mcpRef.current.hasWordPressTools());
          setHasPlaywright(mcpRef.current.hasPlaywrightTools());
          appendLog('info', `Reconnected ${statuses.filter((s) => s.status === 'online').length}/${statuses.length} MCP servers.`);
          return;
        }

        appendLog('warn', 'Usage: /mcp [list|add|add-wp|remove|test|reconnect]');
        return;
      }

      const matchedSkill = skills.find(
        (s) => s.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-|-$/g, '') === cmd.slice(1)
      );
      if (matchedSkill) {
        const task = arg || `Apply the "${matchedSkill.name}" skill to this workspace.`;
        setInput(`Use the ${matchedSkill.name} skill: ${task}`);
        setCursor(`Use the ${matchedSkill.name} skill: ${task}`.length);
        appendLog('info', `Loaded skill "${matchedSkill.name}" (${matchedSkill.source}). Press Enter to send.`);
        return;
      }
      appendLog('warn', `Unknown command "${cmd}". Type /help for commands.`);
    },
    [
      exit,
      appendLog,
      messages,
      persistSession,
      sessionTitle,
      sessionId,
      provider,
      model,
      totalIn,
      totalOut,
      totalCost,
      workspaceRoot,
      mode,
      effort,
      catalog,
      installDir,
      hasWpSkill,
    ]
  );

  const handleSubmit = useCallback(
    async (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) return;

      // Handle interactive /mcp add-wp wizard steps
      if (wpWizard) {
        setInput('');
        setCursor(0);
        if (wpWizard.step === 'url') {
          setWpWizard({ ...wpWizard, url: line, step: 'username' });
          return;
        }
        if (wpWizard.step === 'username') {
          setWpWizard({ ...wpWizard, username: line, step: 'password' });
          return;
        }
        if (wpWizard.step === 'password') {
          setWpWizard({ ...wpWizard, appPassword: line, step: 'allowLocal' });
          return;
        }
        const allowLocal = /^y/i.test(line);
        try {
          saveCliWpBridgeCredentials({
            url: wpWizard.url,
            username: wpWizard.username,
            appPassword: wpWizard.appPassword,
            allowLocal,
          });
          setWpWizard(null);
          const statuses = await mcpRef.current.connectAll();
          setMcpCount(statuses.filter((s) => s.status === 'online').length);
          setMcpToolCount(mcpRef.current.getTools().length);
          setHasWpSkill(mcpRef.current.hasWordPressTools());
          setHasPlaywright(mcpRef.current.hasPlaywrightTools());
          appendLog('info', `Saved encrypted WordPress Bridge for ${wpWizard.url} and activated 15 native wp_* tools + WP Page Builder Design Skill.`);
        } catch (err) {
          setWpWizard(null);
          appendLog('error', err instanceof Error ? err.message : 'Failed to save WordPress credentials.');
        }
        return;
      }

      setHistory((prev) => {
        const next = [line, ...prev.filter((item) => item !== line)].slice(0, 100);
        saveCliPromptHistory(next);
        return next;
      });
      setHistoryIdx(-1);
      setInput('');
      setCursor(0);

      if (line.startsWith('/')) {
        await handleSlashCommand(line);
        return;
      }

      // Direct shell escape (!cmd)
      if (line.startsWith('!')) {
        const shellCmd = line.slice(1).trim();
        if (!shellCmd) return;
        appendLog('user', line);
        const ctrl = new AbortController();
        activeAbortRef.current = ctrl;
        setBusy(true);
        setLiveStatus(`Running !${shellCmd}`);
        const res = await runWorkspaceCommand(workspaceRoot, shellCmd, {
          signal: ctrl.signal,
          timeoutMs: 60_000,
          allowShell: true,
        });
        activeAbortRef.current = null;
        setBusy(false);
        setLiveStatus('');
        if (res.aborted) {
          appendLog('warn', 'Request cancelled');
          return;
        }
        const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n') || `(exit ${res.exitCode})`;
        appendLog(res.exitCode === 0 ? 'tool' : 'error', combined, `! ${shellCmd} (exit ${res.exitCode})`);
        return;
      }

      // Normal AI prompt turn (with drag-and-drop image vision + @file expansion)
      const dragged = extractDraggedImageAttachments(line);
      const expanded = expandAtFileReferences(workspaceRoot, dragged.cleanedInput);
      if (expanded.errors.length > 0) {
        appendLog('warn', `@file warnings: ${expanded.errors.join('; ')}`);
      }
      const attLabels = [
        ...expanded.expandedFiles.map((f) => `@${f}`),
        ...dragged.images.map((img) => `🖼 ${img.name}`),
      ];
      appendLog('user', dragged.cleanedInput || line, attLabels.length > 0 ? `You (${attLabels.join(', ')})` : 'You');

      const creds = resolveCliCredentials(undefined, workspaceRoot, installDir);
      let activeProvider = provider;
      let activeModel = model;
      if (!activeModel) {
        const synced = catalog[0];
        if (synced) {
          activeProvider = synced.provider;
          activeModel = synced.id;
          setProvider(activeProvider);
          setModel(activeModel);
        } else {
          appendLog('error', 'No active model configured. Run /keys set <provider> <key> and /model sync.');
          return;
        }
      }

      for (const img of dragged.images) attachedRef.current.add(img.path);
      editedRef.current.clear();
      const userMsg: CliMessage = {
        role: 'user',
        content: expanded.prompt,
        ...(dragged.images.length > 0 ? { images: dragged.images } : {}),
      };
      const nextHistory = [...messages, userMsg];
      setMessages(nextHistory);
      const nextTitle = messages.length === 0 ? line.slice(0, 48) : sessionTitle;
      if (messages.length === 0) setSessionTitle(nextTitle);

      const ctrl = new AbortController();
      activeAbortRef.current = ctrl;
      setBusy(true);
      setLiveStream('');
      setLiveStatus('');
      setThinkingChars(0);

      const asked = findRequestedSkills(skills.filter((s) => s.enabled !== false), expanded.prompt);
      if (asked.found.length > 0) {
        appendLog('info', `Loaded skills: ${asked.found.map((s) => readSkillText(s).length > MAX_SKILL_CHARS ? `${s.name} (truncated)` : s.name).join(', ')}`);
      }
      if (asked.ambiguous.length > 0) appendLog('warn', `Several skills match; use the full name.\n${asked.ambiguous.join('\n')}`);
      if (asked.missing.length > 0) appendLog('warn', `Skill not found: ${asked.missing.join(', ')} (see /skills)`);
      requestRef.current = { query: expanded.prompt, skills: asked.found.map((s) => s.name), libraries: requestedLibraries(expanded.prompt) };
      const systemPrompt = buildSystemPrompt({
        workspaceRoot,
        mode,
        instructionPrompt: projectRules.combinedPrompt,
        skills,
        query: expanded.prompt,
        hasWpTools: mcpRef.current.hasWordPressTools(),
        hasPlaywright: mcpRef.current.hasPlaywrightTools(),
      });

      const nativeTools = getWorkspaceToolDefinitions();
      const blockedMcpFsTools = new Set([
        ...nativeTools.map((t) => t.function.name),
        'list_directory',
        'list_directory_with_sizes',
        'list_allowed_directories',
        'directory_tree',
        'read_text_file',
        'read_media_file',
        'read_multiple_files',
        'create_directory',
        'move_file',
        'get_file_info',
      ]);
      const mcpTools = mcpRef.current
        .getToolDefinitions()
        .filter((t) => !blockedMcpFsTools.has(t.function.name))
        .filter((t) => !/^browser_/.test(t.function.name) || /browser|screenshot|playwright|page|site|https?:|\bui\b|design|preview|wordpress/i.test(
          nextHistory.filter((m) => m.role === 'user').slice(-3).map((m) => m.content).join(' ')
        ));
      scopeLockRef.current = null;
      checksRef.current = 0;
      const tools = [...nativeTools, PROPOSE_CHANGES_TOOL, ...(attachedRef.current.size > 0 ? [COPY_ATTACHMENT_TOOL] : []), ...mcpTools, ...(skills.length > 0 ? [USE_SKILL_TOOL] : [])];

      const readBurst = { read: 0, list: 0, search: 0 };
      const flushReadBurst = () => {
        const parts: string[] = [];
        if (readBurst.read > 0) parts.push(`Read ${readBurst.read} file${readBurst.read === 1 ? '' : 's'}`);
        if (readBurst.list > 0) parts.push(`Listed ${readBurst.list} dir${readBurst.list === 1 ? '' : 's'}`);
        if (readBurst.search > 0) parts.push(`Searched ${readBurst.search}x`);
        if (parts.length > 0) {
          appendLog('tool', parts.join(' · '));
          readBurst.read = 0;
          readBurst.list = 0;
          readBurst.search = 0;
        }
      };

      try {
        const result = await runCliChatStream({
          provider: activeProvider,
          model: activeModel,
          systemPrompt,
          messages: nextHistory,
          creds,
          effort,
          tools,
          executeTool,
          signal: ctrl.signal,
          callbacks: {
            onContent: (delta) => {
              setLiveStatus('');
              setLiveStream((prev) => prev + delta);
            },
            onActivity: (chars) => setThinkingChars((prev) => prev + chars),
            onReasoning: (delta) => {
              setLiveStatus('');
              setThinkingChars((prev) => prev + delta.length);
            },
            onStepText: (stepText) => {
              flushReadBurst();
              setLiveStream('');
              appendLog('info', stepText);
            },
            onWarning: (msg) => {
              flushReadBurst();
              appendLog('warn', msg);
            },
            onToolStart: ({ name, step }) => {
              if (name !== 'read_file' && name !== 'list_files' && name !== 'search_files') {
                flushReadBurst();
              }
              setLiveStatus(`step ${step}: running ${name}...`);
            },
            onToolDone: ({ name, durationMs }) => {
              setLiveStatus('');
              setThinkingChars(0);
              setLiveStream('');
              if (name === 'read_file') readBurst.read += 1;
              else if (name === 'list_files') readBurst.list += 1;
              else if (name === 'search_files') readBurst.search += 1;
              else if (name !== 'run_command' && name !== 'use_skill' && name !== 'propose_changes' && name !== 'copy_attachment') {
                appendLog('tool', `${name} completed in ${durationMs}ms`);
              }
            },
          },
        });
        flushReadBurst();
        // Shown by Intensor itself, so it appears even if the model says nothing about it.
        for (const [file, original] of editedRef.current) {
          try {
            const left = checkHtmlEdit(workspaceRoot, file, original, fs.readFileSync(resolveWorkspacePath(workspaceRoot, file, false), 'utf8'));
            if (left.length > 0) appendLog('warn', `Still unresolved in ${file}:\n${left.join('\n')}`);
          } catch {
            // the file was removed
          }
        }
        try {
          const notes = checkTurn(workspaceRoot, requestRef.current.query, [...editedRef.current.keys()]);
          if (notes.length > 0) appendLog('warn', notes.join('\n'));
        } catch {
          // a check must never break the turn
        }

        activeAbortRef.current = null;
        setBusy(false);
        setLiveStatus('');
        setLiveStream('');

        const finalText = result.content || '(empty response)';
        lastAssistantRef.current = finalText;
        const assistantMsg: CliMessage = { role: 'assistant', content: finalText };
        const updatedMsgs = [...nextHistory, assistantMsg];
        setMessages(updatedMsgs);

        const nextIn = totalIn + result.inputTokens;
        const nextOut = totalOut + result.outputTokens;
        const nextCost = Number((totalCost + result.costUsd).toFixed(6));
        setTotalIn(nextIn);
        setTotalOut(nextOut);
        setTotalCost(nextCost);
        persistSession(updatedMsgs, nextTitle, nextIn, nextOut, nextCost);

        if (result.promotedReasoning) {
          appendLog(
            'warn',
            'Model hit its reasoning limit before emitting a final response. Try a shorter prompt or lower /effort.',
            `${activeModel} · ${result.outputTokens} tok · ${(result.latencyMs / 1000).toFixed(1)}s`
          );
        } else {
          appendLog(
            'assistant',
            finalText,
            `${activeModel} · ${result.outputTokens} tok · $${result.costUsd.toFixed(5)} · ${(result.latencyMs / 1000).toFixed(1)}s`
          );
        }
      } catch (err) {
        activeAbortRef.current = null;
        setBusy(false);
        setLiveStatus('');
        setLiveStream('');
        if (ctrl.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          appendLog('warn', 'Request cancelled');
        } else {
          const message = err instanceof Error ? err.message : 'Request failed.';
          appendLog('error', message);
          if (/\(5\d\d\)|connection to .* dropped|content safety/i.test(message)) {
            const tested = loadModelStatus();
            const others = Object.keys(tested).filter((id) => tested[id].state === 'ok' && id !== model).slice(0, 3);
            appendLog('info', `This came from the provider, not your project. Try again later${others.length ? `, or switch with /model ${others.join(' | ')}` : ''}.`);
          }
        }
      }
    },
    [
      wpWizard,
      handleSlashCommand,
      appendLog,
      workspaceRoot,
      installDir,
      provider,
      model,
      catalog,
      messages,
      sessionTitle,
      mode,
      projectRules,
      skills,
      effort,
      executeTool,
      totalIn,
      totalOut,
      totalCost,
      persistSession,
    ]
  );

  useEffect(() => {
    if (!busy) {
      setBusyElapsedSec(0);
      setThinkingChars(0);
      return;
    }
    if (approval) {
      return;
    }
    const started = Date.now();
    const spinTimer = setInterval(() => {
      setSpinFrame((f) => (f + 1) % 10);
      setBusyElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 500);
    return () => clearInterval(spinTimer);
  }, [busy, approval]);

  useInput((ch, key) => {
    if (key.ctrl && ch.toLowerCase() === 'l') {
      process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
      setRedrawNonce((n) => n + 1);
      return;
    }
    // Ignore raw SGR mouse escape sequences so they never type into search/input
    if (ch && /^\[?<\d+;\d+;\d+[Mm]/.test(ch)) return;

    // Ctrl+C saves session, closes all MCP connections cleanly, and exits with resume ID
    if (key.ctrl && ch === 'c') {
      activeAbortRef.current?.abort();
      void exitWithResumeBanner();
      return;
    }

    // First-run / /onboarding interactive keyboard wizard
    if (onboarding) {
      const ONB_PROVIDERS: Array<{ id: 'nvidia' | 'huggingface' | 'openai' | 'anthropic' | 'gemini' | 'custom'; label: string; hint: string }> = [
        { id: 'nvidia', label: 'NVIDIA NIM (Free Endpoint — Recommended)', hint: 'Get key at build.nvidia.com' },
        { id: 'huggingface', label: 'Hugging Face Router (Free Chat Backup)', hint: 'hf_...' },
        { id: 'openai', label: 'OpenAI', hint: 'sk-...' },
        { id: 'anthropic', label: 'Anthropic Claude', hint: 'sk-ant-...' },
        { id: 'gemini', label: 'Google Gemini', hint: 'AIza...' },
        { id: 'custom', label: 'Custom OpenAI-Compatible URL', hint: 'Ollama / OpenRouter / Groq' },
      ];
      const ONB_TASKS = [
        { label: 'Full-Stack & Next.js Engineering', effort: 'med' as CliEffort },
        { label: 'WordPress, Elementor & SEO Automation', effort: 'med' as CliEffort },
        { label: 'Research, Strategy & Architecture', effort: 'high' as CliEffort },
        { label: 'Fast Terminal & Quick Answers', effort: 'low' as CliEffort },
      ];
      if (key.escape) {
        setOnboarding(null);
        appendLog('info', 'Onboarding skipped. Run /onboarding or /keys anytime to configure keys.');
        return;
      }
      if (onboarding.step === 'provider') {
        if (key.upArrow) {
          setOnboarding((o) => (o ? { ...o, providerIdx: (o.providerIdx - 1 + ONB_PROVIDERS.length) % ONB_PROVIDERS.length } : null));
          return;
        }
        if (key.downArrow) {
          setOnboarding((o) => (o ? { ...o, providerIdx: (o.providerIdx + 1) % ONB_PROVIDERS.length } : null));
          return;
        }
        if (key.return) {
          const chosen = ONB_PROVIDERS[onboarding.providerIdx];
          setOnboarding((o) =>
            o ? { ...o, provider: chosen.id, step: chosen.id === 'custom' ? 'customUrl' : 'key', keyDraft: '' } : null
          );
          return;
        }
        return;
      }
      if (onboarding.step === 'customUrl') {
        if (key.return) {
          if (!onboarding.customUrl.trim()) return;
          setOnboarding((o) => (o ? { ...o, step: 'key', keyDraft: '' } : null));
          return;
        }
        if (key.backspace || key.delete) {
          setOnboarding((o) => (o ? { ...o, customUrl: o.customUrl.slice(0, -1) } : null));
          return;
        }
        if (ch && !key.ctrl && !key.meta) {
          setOnboarding((o) => (o ? { ...o, customUrl: o.customUrl + ch } : null));
        }
        return;
      }
      if (onboarding.step === 'key') {
        if (key.return) {
          const val = onboarding.keyDraft.trim();
          if (val || onboarding.provider === 'custom') {
            const cfg = loadCliConfig();
            if (onboarding.provider === 'nvidia' && val) {
              cfg.nvidiaKeys = Array.from(new Set([...(cfg.nvidiaKeys ?? []), val]));
            } else if (onboarding.provider === 'huggingface' && val) cfg.hfApiKey = val;
            else if (onboarding.provider === 'openai' && val) cfg.openaiApiKey = val;
            else if (onboarding.provider === 'anthropic' && val) cfg.anthropicApiKey = val;
            else if (onboarding.provider === 'gemini' && val) cfg.geminiApiKey = val;
            else if (onboarding.provider === 'custom') {
              cfg.customLlmUrl = onboarding.customUrl.trim();
              if (val) cfg.customLlmApiKey = val;
            }
            cfg.defaultProvider = onboarding.provider;
            saveCliConfig(cfg);
          }
          setOnboarding((o) => (o ? { ...o, step: 'task' } : null));
          return;
        }
        if (key.backspace || key.delete) {
          setOnboarding((o) => (o ? { ...o, keyDraft: o.keyDraft.slice(0, -1) } : null));
          return;
        }
        if (ch && !key.ctrl && !key.meta) {
          setOnboarding((o) => (o ? { ...o, keyDraft: o.keyDraft + ch } : null));
        }
        return;
      }
      if (onboarding.step === 'task') {
        if (key.upArrow) {
          setOnboarding((o) => (o ? { ...o, taskIdx: (o.taskIdx - 1 + ONB_TASKS.length) % ONB_TASKS.length } : null));
          return;
        }
        if (key.downArrow) {
          setOnboarding((o) => (o ? { ...o, taskIdx: (o.taskIdx + 1) % ONB_TASKS.length } : null));
          return;
        }
        if (key.return) {
          const chosenTask = ONB_TASKS[onboarding.taskIdx];
          const chosenProv = onboarding.provider;
          const cfg = loadCliConfig();
          saveCliConfig({ ...cfg, effort: chosenTask.effort, defaultProvider: chosenProv });
          setEffort(chosenTask.effort);
          setProvider(chosenProv);
          setOnboarding(null);
          appendLog('info', `Setup saved (${chosenProv} · ${chosenTask.label}). Syncing live models...`);
          void (async () => {
            const nextCreds = resolveCliCredentials(undefined, workspaceRoot, installDir);
            const res = await syncCliModels(nextCreds);
            setCatalog(res.models);
            if (res.models.length > 0) {
              const pick = res.models.find((m) => m.provider === chosenProv) ?? res.models[0];
              setProvider(pick.provider);
              setModel(pick.id);
              appendLog('info', `Ready! Synced ${res.models.length} models. Active: ${pick.provider}/${pick.id}`);
            }
          })();
          return;
        }
        return;
      }
    }

    // Pending approval prompt handling
    if (approval) {
      const low = ch.toLowerCase();
      if (low === 'y') approval.resolve('y');
      else if (low === 'a') approval.resolve('a');
      else if (low === 'n' || key.escape) approval.resolve('n');
      return;
    }

    // Cancel active request/stream immediately on single Esc
    if (key.escape) {
      if (picker) {
        setPicker(null);
        return;
      }
      if (input.startsWith('/')) {
        setInput('');
        setCursor(0);
        setSlashIdx(0);
        return;
      }
      if (wpWizard) {
        setWpWizard(null);
        setInput('');
        setCursor(0);
        appendLog('warn', 'WordPress Bridge setup cancelled.');
        return;
      }
      if (busy && activeAbortRef.current) {
        activeAbortRef.current.abort();
        activeAbortRef.current = null;
        setBusy(false);
        setLiveStatus('');
        setLiveStream('');
        appendLog('warn', 'Request cancelled');
        return;
      }
      // Double-Esc when idle triggers rewind
      const now = Date.now();
      if (now - lastEscRef.current < 500) {
        lastEscRef.current = 0;
        void handleSlashCommand('/rewind');
      } else {
        lastEscRef.current = now;
      }
      return;
    }

    // Shift+Tab cycles approval modes: Ask -> Plan -> Auto
    if (key.shift && key.tab) {
      const order: CliApprovalMode[] = ['ask', 'plan', 'auto'];
      const next = order[(order.indexOf(mode) + 1) % order.length];
      setMode(next);
      return;
    }

    if (busy) return;

    // Interactive tabbed picker modal navigation (Claude-style: ←→/Tab switch tabs, Space toggle, ↑↓ move, Enter select/install, Esc back)
    if (picker) {
      const currentTab = picker.tabs && picker.tabs.length > 0 ? picker.tabs[picker.activeTabIdx ?? 0] : undefined;
      const tabScoped = currentTab ? picker.options.filter((o) => o.tab === currentTab) : picker.options;
      const q = picker.filter.trim().toLowerCase();
      const filtered = q
        ? tabScoped.filter(
            (o) =>
              o.label.toLowerCase().includes(q) ||
              (o.detail && o.detail.toLowerCase().includes(q)) ||
              (o.description && o.description.toLowerCase().includes(q))
          )
        : tabScoped;

      if (key.escape) {
        setPicker(null);
        return;
      }
      if (picker.tabs && picker.tabs.length > 1 && (key.leftArrow || key.rightArrow || key.tab)) {
        const delta = key.leftArrow ? -1 : 1;
        setPicker((p) =>
          p && p.tabs
            ? { ...p, activeTabIdx: ((p.activeTabIdx ?? 0) + delta + p.tabs.length) % p.tabs.length, selectedIdx: 0, filter: '' }
            : null
        );
        return;
      }
      if (key.upArrow) {
        if (filtered.length > 0) {
          setPicker((p) => (p ? { ...p, selectedIdx: (p.selectedIdx - 1 + filtered.length) % filtered.length } : null));
        }
        return;
      }
      if (key.downArrow) {
        if (filtered.length > 0) {
          setPicker((p) => (p ? { ...p, selectedIdx: (p.selectedIdx + 1) % filtered.length } : null));
        }
        return;
      }
      if (key.pageUp) {
        if (filtered.length > 0) {
          setPicker((p) => (p ? { ...p, selectedIdx: Math.max(0, p.selectedIdx - 5) } : null));
        }
        return;
      }
      if (key.pageDown) {
        if (filtered.length > 0) {
          setPicker((p) => (p ? { ...p, selectedIdx: Math.min(filtered.length - 1, p.selectedIdx + 5) } : null));
        }
        return;
      }
      // Space toggles installed skills ON/OFF right inside the dialog
      if (ch === ' ' && !picker.filter && picker.kind === 'plugins') {
        const chosen = filtered[Math.min(picker.selectedIdx, Math.max(0, filtered.length - 1))];
        if (chosen && chosen.id.startsWith('skill:')) {
          const sName = chosen.id.slice(6);
          const nowOn = toggleCliSkillEnabled(sName, installDir);
          const refreshedOpts = buildPluginsPickerOptions();
          setPicker((p) => (p ? { ...p, options: refreshedOpts } : null));
          appendLog('info', `Skill "${sName}" ${nowOn ? 'ENABLED' : 'DISABLED'}.`);
          return;
        }
      }
      if (key.return) {
        const chosen = filtered[Math.min(picker.selectedIdx, Math.max(0, filtered.length - 1))];
        const kind = picker.kind;
        if (!chosen) {
          setPicker(null);
          return;
        }
        const keepOpenInSettings = kind === 'settings' && (chosen.id === 'cfg:mode' || chosen.id === 'cfg:effort');
        if (!keepOpenInSettings) {
          setPicker(null);
        }
        if (kind === 'model') {
          const nextProv = chosen.provider ?? provider;
          setProvider(nextProv);
          setModel(chosen.id);
          const cfg = loadCliConfig();
          saveCliConfig({ ...cfg, defaultProvider: nextProv, defaultModel: chosen.id });
          appendLog('info', `Active model set to ${nextProv} / ${chosen.id}`);
        } else if (kind === 'mode') {
          const mVal = chosen.id as CliApprovalMode;
          setMode(mVal);
          const cfg = loadCliConfig();
          saveCliConfig({ ...cfg, mode: mVal });
          appendLog('info', `Approval mode set to ${mVal.toUpperCase()}.`);
        } else if (kind === 'effort') {
          const eVal = chosen.id as CliEffort;
          setEffort(eVal);
          const cfg = loadCliConfig();
          saveCliConfig({ ...cfg, effort: eVal });
          appendLog('info', `Reasoning effort set to ${eVal.toUpperCase()}.`);
        } else if (kind === 'plugins' || kind === 'skills') {
          if (chosen.id.startsWith('mkt:')) {
            const mktId = chosen.id.slice(4);
            setBusy(true);
            setLiveStatus(`Installing ${chosen.label}...`);
            void installMarketplacePluginCli(mktId)
              .then((res) => {
                setSkills(discoverMultiPathSkills(workspaceRoot, installDir));
                appendLog('info', `Installed "${res.packName}" (${res.filesInstalled} file(s)) into ${res.targetDir}`);
              })
              .catch((err) => {
                appendLog('error', err instanceof Error ? err.message : 'Marketplace install failed.');
              })
              .finally(() => {
                setBusy(false);
                setLiveStatus('');
              });
          } else if (chosen.id.startsWith('skill:')) {
            const sName = chosen.id.slice(6);
            appendLog('info', `${sName} (${chosen.detail || 'local'})\n${chosen.description || ''}`, 'Skill Details');
          }
        } else if (kind === 'settings') {
          if (chosen.id === 'cfg:mode') {
            const order: CliApprovalMode[] = ['ask', 'plan', 'auto'];
            const next = order[(order.indexOf(mode) + 1) % order.length];
            setMode(next);
            const cfg = loadCliConfig();
            saveCliConfig({ ...cfg, mode: next });
            setPicker((p) =>
              p
                ? { ...p, options: p.options.map((o) => (o.id === 'cfg:mode' ? { ...o, detail: next } : o)) }
                : null
            );
          } else if (chosen.id === 'cfg:effort') {
            const order: CliEffort[] = ['low', 'med', 'high'];
            const next = order[(order.indexOf(effort) + 1) % order.length];
            setEffort(next);
            const cfg = loadCliConfig();
            saveCliConfig({ ...cfg, effort: next });
            setPicker((p) =>
              p
                ? { ...p, options: p.options.map((o) => (o.id === 'cfg:effort' ? { ...o, detail: next } : o)) }
                : null
            );
          }
        } else if (kind === 'resume') {
          void handleSlashCommand(`/resume ${chosen.id}`);
        } else if (kind === 'mcp') {
          if (chosen.id === 'act:connect' || chosen.id.startsWith('cfg:')) {
            void connectMcpServers();
          } else if (chosen.id === 'act:disconnect') {
            void mcpRef.current.closeAll().then(() => {
              setMcpCount(0);
              setMcpToolCount(0);
              setHasWpSkill(false);
              setHasPlaywright(false);
              appendLog('info', 'Disconnected all MCP servers.');
            });
          } else if (chosen.id === 'act:add-wp') {
            void handleSlashCommand('/mcp add-wp');
          } else if (chosen.id === 'act:status') {
            void handleSlashCommand('/mcp list');
          } else if (chosen.id.startsWith('preset:')) {
            const presetName = chosen.id.slice(7);
            void handleSlashCommand(`/mcp add ${presetName}`);
          }
        }
        return;
      }
      if (key.backspace || key.delete) {
        setPicker((p) => (p ? { ...p, filter: p.filter.slice(0, -1), selectedIdx: 0 } : null));
        return;
      }
      if (ch && !key.ctrl && !key.meta) {
        setPicker((p) => (p ? { ...p, filter: p.filter + ch, selectedIdx: 0 } : null));
      }
      return;
    }

    // Live slash-command autocomplete navigation when typing /...
    const slashQuery = !wpWizard && historyIdx === -1 && input.startsWith('/') && !input.includes(' ') ? input.toLowerCase() : '';
    const slashMatches = slashQuery ? combinedSlashMenu.filter((m) => m.cmd.trim().startsWith(slashQuery)) : [];

    if (slashMatches.length > 0) {
      if (key.upArrow) {
        setSlashIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (key.downArrow) {
        setSlashIdx((i) => (i + 1) % slashMatches.length);
        return;
      }
      if (key.tab) {
        const pick = slashMatches[Math.min(slashIdx, slashMatches.length - 1)];
        setInput(pick.cmd);
        setCursor(pick.cmd.length);
        setSlashIdx(0);
        return;
      }
      if (key.return) {
        const pick = slashMatches[Math.min(slashIdx, slashMatches.length - 1)];
        setSlashIdx(0);
        if (pick.immediate) {
          setInput('');
          setCursor(0);
          void handleSubmit(pick.cmd.trim());
        } else {
          setInput(pick.cmd);
          setCursor(pick.cmd.length);
        }
        return;
      }
    }

    // Submit
    if (key.return) {
      setSlashIdx(0);
      void handleSubmit(input);
      return;
    }

    // Line editing shortcuts
    if (key.ctrl && ch === 'l') {
      setLiveStream('');
      setLiveStatus('Scrollback refreshed.');
      return;
    }
    if (key.ctrl && ch === 'a') {
      setCursor(0);
      return;
    }
    if (key.ctrl && ch === 'e') {
      setCursor(input.length);
      return;
    }
    if (key.ctrl && ch === 'u') {
      setInput(input.slice(cursor));
      setCursor(0);
      return;
    }
    if (key.ctrl && ch === 'w') {
      const left = input.slice(0, cursor).replace(/\s+$/, '');
      const cut = left.lastIndexOf(' ') + 1;
      setInput(left.slice(0, cut) + input.slice(cursor));
      setCursor(cut);
      return;
    }

    if (key.home) {
      setCursor(0);
      return;
    }
    if (key.end) {
      setCursor(input.length);
      return;
    }
    if ((key.meta || key.ctrl) && key.leftArrow) {
      const left = input.slice(0, cursor).replace(/\s+$/, '');
      const idx = left.lastIndexOf(' ');
      setCursor(idx >= 0 ? idx + 1 : 0);
      return;
    }
    if ((key.meta || key.ctrl) && key.rightArrow) {
      const right = input.slice(cursor);
      const m = right.match(/^\s*\S+/);
      setCursor(m ? cursor + m[0].length : input.length);
      return;
    }
    if (key.leftArrow || (key.meta && ch === 'b')) {
      if (key.meta) {
        const before = input.slice(0, cursor);
        const m = before.match(/\S+\s*$/);
        setCursor(m ? cursor - m[0].length : 0);
      } else {
        setCursor((c) => Math.max(0, c - 1));
      }
      return;
    }
    if (key.rightArrow || (key.meta && ch === 'f')) {
      if (key.meta) {
        const after = input.slice(cursor);
        const m = after.match(/^\s*\S+/);
        setCursor(m ? cursor + m[0].length : input.length);
      } else {
        setCursor((c) => Math.min(input.length, c + 1));
      }
      return;
    }
    if (key.upArrow) {
      if (history.length > 0) {
        const nextIdx = Math.min(history.length - 1, historyIdx + 1);
        setHistoryIdx(nextIdx);
        setInput(history[nextIdx]);
        setCursor(history[nextIdx].length);
      }
      return;
    }
    if (key.downArrow) {
      if (historyIdx > 0) {
        const nextIdx = historyIdx - 1;
        setHistoryIdx(nextIdx);
        setInput(history[nextIdx]);
        setCursor(history[nextIdx].length);
      } else {
        setHistoryIdx(-1);
        setInput('');
        setCursor(0);
      }
      return;
    }

    if (key.backspace || key.delete) {
      setHistoryIdx(-1);
      if (cursor > 0) {
        if (key.meta) {
          const before = input.slice(0, cursor);
          const m = before.match(/\S+\s*$/);
          const nextCursor = m ? cursor - m[0].length : 0;
          setInput(input.slice(0, nextCursor) + input.slice(cursor));
          setCursor(nextCursor);
        } else {
          setInput(input.slice(0, cursor - 1) + input.slice(cursor));
          setCursor(cursor - 1);
        }
      }
      return;
    }

    if (ch === '?' && input === '' && !key.ctrl && !key.meta) {
      void handleSlashCommand('/help');
      return;
    }
    if (ch && !key.ctrl && !key.meta) {
      const text = ch.replace(/\r\n?/g, '\n');
      setHistoryIdx(-1);
      setInput(input.slice(0, cursor) + text + input.slice(cursor));
      setCursor(cursor + text.length);
    }
  });

  const displayInput = wpWizard?.step === 'password' ? '•'.repeat(input.length) : input;
  const promptLabel = wpWizard
    ? wpWizard.step === 'url'
      ? 'WP Site URL > '
      : wpWizard.step === 'username'
        ? 'WP Username > '
        : wpWizard.step === 'password'
          ? 'WP App Password (masked) > '
          : 'Allow localhost/LAN? (y/n) > '
    : `${mode.toUpperCase()} > `;

  return h(
    Box,
    { flexDirection: 'column' },
    h(
      Static<StaticLogEntry>,
      {
        key: `static-${redrawNonce}`,
        items: logs,
        children: (item: StaticLogEntry) => {
          if (item.tone === 'banner') {
            return h(
              Box,
              {
                key: item.id,
                flexDirection: 'column',
                marginBottom: 1,
                paddingX: 1,
              },
              h(
                Box,
                { gap: 1 },
                h(Text, { bold: true, color: '#b8e27f' }, '◢◣'),
                h(Text, { bold: true, color: 'white' }, item.title ?? `Intensor Code v${CLI_VERSION}`),
                h(Text, { color: 'gray' }, '· Local-first BYOK Workspace')
              ),
              h(Text, { color: 'gray' }, item.text)
            );
          }
          const color =
            item.tone === 'user'
              ? '#b8e27f'
              : item.tone === 'error'
                ? 'red'
                : item.tone === 'warn'
                  ? 'yellow'
                  : item.tone === 'tool'
                    ? 'cyan'
                    : item.tone === 'info'
                      ? 'gray'
                      : 'white';
          const isUser = item.tone === 'user';
          const isInfo = item.tone === 'info' || item.tone === 'warn';
          return h(
            Box,
            { key: item.id, flexDirection: 'column', marginBottom: 1, paddingX: 1 },
            item.title && !isUser ? h(Text, { bold: true, color }, item.title) : null,
            item.diff
              ? renderDiffLines(item.diff)
              : isUser
                ? h(Text, { bold: true, color: '#b8e27f' }, `❯ ${item.text}`)
                : isInfo && !item.title
                  ? h(Text, { color: item.tone === 'warn' ? 'yellow' : 'gray' }, `  └ ${item.text}`)
                  : item.tone === 'assistant'
                    ? renderTerminalMarkdown(item.text)
                    : h(Text, { color }, item.text)
          );
        },
      }
    ),
    approval
      ? h(
          Box,
          {
            flexDirection: 'column',
            borderStyle: 'single',
            borderColor: 'yellow',
            paddingX: 1,
            marginBottom: 1,
          },
          h(Text, { bold: true, color: 'yellow' }, `Approval Required: ${approval.summary}`),
          approval.diff ? renderDiffLines(approval.diff) : null,
          h(Text, { color: 'white' }, approval.once ? '[y] Approve   [n] Reject' : '[y] Approve once   [a] Always allow this tool   [n] Deny')
        )
      : null,
    busy
      ? h(
          Box,
          { flexDirection: 'column', marginBottom: 1 },
          h(
            Text,
            { color: 'cyan' },
            `${['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'][spinFrame]} ${liveStatus || (liveStream ? `Streaming (${liveStream.length.toLocaleString()} chars)` : thinkingChars > 0 ? `Thinking (${thinkingChars.toLocaleString()} chars)` : `Waiting for server...${busyElapsedSec >= 30 ? ' no reply yet, possibly queued at the provider. You can keep waiting, or press Esc and try /model' : ''}`)} · ${busyElapsedSec}s (Esc to cancel)`
          ),
          liveStream ? h(Text, { color: 'white' }, liveStream.slice(-800)) : null
        )
      : null,
    onboarding
      ? (() => {
          const provs = [
            'NVIDIA NIM (Free Endpoint — build.nvidia.com)',
            'Hugging Face Router (Free — hf_...)',
            'OpenAI (sk-...)',
            'Anthropic Claude (sk-ant-...)',
            'Google Gemini (AIza...)',
            'Custom OpenAI-Compatible URL (Ollama / OpenRouter / Groq)',
          ];
          const tasks = [
            'Full-Stack & Next.js Engineering (Med effort)',
            'WordPress, Elementor & SEO Automation (Med effort)',
            'Research, Strategy & Architecture (High effort)',
            'Fast Terminal & Quick Answers (Low effort)',
          ];
          return h(
            Box,
            { flexDirection: 'column', borderStyle: 'round', borderColor: '#b8e27f', paddingX: 2, paddingY: 1, marginBottom: 1 },
            h(Text, { bold: true, color: '#b8e27f' }, 'Intensor Code — First-Run Onboarding'),
            onboarding.step === 'provider'
              ? h(
                  Box,
                  { flexDirection: 'column', marginTop: 1 },
                  h(Text, { color: 'white' }, 'Step 1/3 · Choose your AI provider (keys saved locally in ~/.intensor/config.json):'),
                  ...provs.map((label, i) =>
                    h(
                      Text,
                      { key: label, bold: i === onboarding.providerIdx, color: i === onboarding.providerIdx ? '#b8e27f' : 'gray' },
                      `${i === onboarding.providerIdx ? '❯ ● ' : '  ○ '}${label}`
                    )
                  ),
                  h(Box, { marginTop: 1 }, h(Text, { color: 'gray' }, '↑↓ choose · Enter continue · Esc skip'))
                )
              : onboarding.step === 'customUrl'
                ? h(
                    Box,
                    { flexDirection: 'column', marginTop: 1 },
                    h(Text, { color: 'white' }, 'Step 2/3 · Enter your Custom OpenAI-Compatible Base URL:'),
                    h(
                      Box,
                      { borderStyle: 'single', borderColor: '#374151', paddingX: 1, marginTop: 1 },
                      h(Text, { color: 'white' }, onboarding.customUrl || 'https://openrouter.ai/api/v1')
                    ),
                    h(Box, { marginTop: 1 }, h(Text, { color: 'gray' }, 'Type or paste URL · Enter continue · Esc skip'))
                  )
                : onboarding.step === 'key'
                  ? h(
                      Box,
                      { flexDirection: 'column', marginTop: 1 },
                      h(Text, { color: 'white' }, `Step 2/3 · Paste your ${onboarding.provider.toUpperCase()} API Key (masked):`),
                      h(
                        Box,
                        { borderStyle: 'single', borderColor: '#374151', paddingX: 1, marginTop: 1 },
                        h(
                          Text,
                          { color: onboarding.keyDraft ? '#b8e27f' : 'gray' },
                          onboarding.keyDraft ? '•'.repeat(Math.min(40, onboarding.keyDraft.length)) : 'Paste API key and press Enter...'
                        )
                      ),
                      h(Box, { marginTop: 1 }, h(Text, { color: 'gray' }, 'Saved locally (chmod 0600) · Enter save · Esc skip'))
                    )
                  : h(
                      Box,
                      { flexDirection: 'column', marginTop: 1 },
                      h(Text, { color: 'white' }, 'Step 3/3 · Select your primary workflow focus:'),
                      ...tasks.map((label, i) =>
                        h(
                          Text,
                          { key: label, bold: i === onboarding.taskIdx, color: i === onboarding.taskIdx ? '#b8e27f' : 'gray' },
                          `${i === onboarding.taskIdx ? '❯ ● ' : '  ○ '}${label}`
                        )
                      ),
                      h(Box, { marginTop: 1 }, h(Text, { color: 'gray' }, '↑↓ choose · Enter finish & sync models · Esc skip'))
                    )
          );
        })()
      : null,
    picker
      ? (() => {
          const currentTab = picker.tabs && picker.tabs.length > 0 ? picker.tabs[picker.activeTabIdx ?? 0] : undefined;
          const tabScoped = currentTab ? picker.options.filter((o) => o.tab === currentTab) : picker.options;
          const q = picker.filter.trim().toLowerCase();
          const filtered = q
            ? tabScoped.filter(
                (o) =>
                  o.label.toLowerCase().includes(q) ||
                  (o.detail && o.detail.toLowerCase().includes(q)) ||
                  (o.description && o.description.toLowerCase().includes(q))
              )
            : tabScoped;
          const safeIdx = Math.min(picker.selectedIdx, Math.max(0, filtered.length - 1));
          const winSize = 6;
          const start = Math.max(0, Math.min(safeIdx - Math.floor(winSize / 2), Math.max(0, filtered.length - winSize)));
          const visible = filtered.slice(start, start + winSize);
          return h(
            Box,
            { flexDirection: 'column', borderStyle: 'single', borderTop: true, borderBottom: false, borderLeft: false, borderRight: false, borderColor: '#4b5563', paddingX: 1, marginBottom: 1 },
            h(
              Box,
              { gap: 2, marginBottom: 1 },
              h(Text, { bold: true, color: 'white' }, picker.title),
              ...(picker.tabs
                ? picker.tabs.map((tName, tIdx) => {
                    const isTabActive = tIdx === (picker.activeTabIdx ?? 0);
                    return h(
                      Text,
                      {
                        key: tName,
                        bold: isTabActive,
                        color: isTabActive ? '#050507' : 'gray',
                        backgroundColor: isTabActive ? '#b8e27f' : undefined,
                      },
                      ` ${tName} `
                    );
                  })
                : []),
              h(Text, { color: 'gray' }, `(${filtered.length === 0 ? 0 : safeIdx + 1}/${filtered.length})`)
            ),
            h(
              Box,
              { borderStyle: 'single', borderColor: '#374151', paddingX: 1, marginBottom: 1 },
              h(Text, { color: picker.filter ? 'white' : 'gray' }, `⌕ ${picker.filter || 'Search...'}`)
            ),
            ...(visible.length === 0
              ? [h(Text, { key: 'empty', color: 'yellow' }, '  No matching items')]
              : visible.map((opt, idx) => {
                  const absIdx = start + idx;
                  const active = absIdx === safeIdx;
                  const bullet = opt.enabled === true ? '●' : '○';
                  return h(
                    Box,
                    { key: `${opt.id}_${absIdx}`, flexDirection: 'column', marginBottom: opt.description ? 1 : 0 },
                    h(
                      Box,
                      { gap: 1 },
                      h(
                        Text,
                        { bold: active, color: active ? '#b8e27f' : 'white' },
                        `${active ? '❯' : ' '} ${bullet} ${opt.label}`
                      ),
                      opt.detail ? h(Text, { color: 'gray' }, `· ${opt.detail}`) : null,
                      opt.badge
                        ? h(
                            Text,
                            { color: opt.badge === 'ON' || opt.badge === 'ONLINE' || opt.badge === 'ACTIVE' || opt.badge === 'INSTALLED' ? '#b8e27f' : 'gray' },
                            `[${opt.badge}]`
                          )
                        : null
                    ),
                    opt.description
                      ? h(Text, { color: 'gray' }, `    ${opt.description.slice(0, 96)}`)
                      : null
                  );
                })),
            start + winSize < filtered.length ? h(Text, { color: 'gray' }, `  ↓ ${filtered.length - (start + winSize)} more below`) : null,
            h(
              Box,
              { marginTop: 1 },
              h(
                Text,
                { color: 'gray' },
                picker.tabs
                  ? 'type to search · ↑↓/scroll navigate · ←→/Tab tab · Space toggle · Enter select · Esc/right-click back'
                  : 'type to search · ↑↓ navigate · Enter select · Esc back'
              )
            )
          );
        })()
      : null,
    !onboarding && !picker
      ? h(
          Box,
          { flexDirection: 'column' },
          h(
            Box,
            { borderStyle: 'single', borderTop: true, borderBottom: true, borderLeft: false, borderRight: false, borderColor: mode === 'plan' ? 'cyan' : '#374151', paddingX: 1 },
            h(Text, { bold: true, color: '#b8e27f' }, wpWizard ? promptLabel : '❯ '),
            busy
              ? h(
                  Text,
                  { color: 'gray' },
                  `${['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'][spinFrame]} working (${busyElapsedSec}s · Esc to cancel)`
                )
              : displayInput
                ? h(
                    Text,
                    { color: 'white' },
                    displayInput.slice(0, cursor),
                    h(Text, { backgroundColor: '#b8e27f', color: '#050507' }, displayInput[cursor] ?? ' '),
                    displayInput.slice(cursor + 1)
                  )
                : h(
                    Text,
                    { color: 'gray' },
                    h(Text, { backgroundColor: '#b8e27f', color: '#050507' }, ' '),
                    'Try "@package.json", "!git status", or type / for commands...'
                  )
          ),
          !input.startsWith('/')
            ? h(
                Box,
                { justifyContent: 'space-between', paddingX: 1 },
                h(
                  Text,
                  { color: mode === 'plan' ? 'cyan' : 'gray' },
                  `? shortcuts · ${mode === 'plan' ? 'plan mode (read-only)' : mode === 'auto' ? 'auto-accept' : 'ask mode'} (Shift+Tab)`
                ),
                h(
                  Text,
                  { color: mcpCount > 0 ? '#b8e27f' : 'gray' },
                  `${(model || provider).split('/').pop()} · ${effort} effort · ${skills.length} skills · ${mcpCount} MCP${hasPlaywright ? '+PW' : ''} · ${(totalIn + totalOut).toLocaleString()} tok`
                )
              )
            : null
        )
      : null,
    !onboarding && !picker && !busy && !approval && !wpWizard && input.startsWith('/') && !input.includes(' ')
      ? (() => {
          const matches = combinedSlashMenu.filter((m) => m.cmd.trim().startsWith(input.toLowerCase()));
          if (matches.length === 0) return null;
          const safeIdx = Math.min(slashIdx, matches.length - 1);
          const win = 7;
          const start = Math.max(0, Math.min(safeIdx - Math.floor(win / 2), Math.max(0, matches.length - win)));
          const visible = matches.slice(start, start + win);
          return h(
            Box,
            { flexDirection: 'column', paddingX: 1, marginTop: 0 },
            ...visible.map((m, i) => {
              const active = start + i === safeIdx;
              return h(
                Box,
                { key: `${m.cmd}_${start + i}`, gap: 2 },
                h(
                  Text,
                  { bold: active, color: active ? '#b8e27f' : 'gray' },
                  m.cmd.trim().padEnd(22, ' ')
                ),
                h(Text, { color: active ? 'white' : 'gray' }, m.desc.slice(0, 76))
              );
            })
          );
        })()
      : null
  );
}

// --- Entrypoint & CLI Flags ---

const args = process.argv.slice(2);
const workspaceRoot = process.cwd();
const installDir = getInstallDir();

if (args.includes('--version') || args.includes('-v')) {
  console.log(`intensor v${CLI_VERSION}`);
  process.exit(0);
}

if (args.includes('--help') || args.includes('-h')) {
  console.log(`Intensor Code v${CLI_VERSION} — Command-line intelligence, accelerated.`);
  console.log('Usage: intensor [--version] [--help] [--status] [--resume <threadId>] [-c] [-p "query"] [scan]');
  process.exit(0);
}

if (args[0] === 'scan') {
  const result = scanRepositoryMap(workspaceRoot);
  console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  process.exit(0);
}

if (args.includes('--status')) {
  const s = readLocalWorkspaceStatus(installDir);
  console.log(JSON.stringify({ app: 'Intensor', version: CLI_VERSION, ...s }, null, 2));
  process.exit(0);
}

const pIdx = args.indexOf('-p');
if (pIdx >= 0) {
  const query = args.slice(pIdx + 1).join(' ').trim();
  if (!query) {
    console.error('Usage: intensor -p "your query"');
    process.exit(1);
  }
  const cfg = loadCliConfig();
  const creds = resolveCliCredentials(cfg, workspaceRoot, installDir);
  const mcp = new CliMcpManager(installDir);
  const ctrl = new AbortController();
  process.once('SIGINT', () => ctrl.abort());
  try {
    await mcp.connectAll();
    let provider = cfg.defaultProvider ?? getCliConfiguredProviders(creds)[0] ?? 'nvidia';
    let model = cfg.defaultModel ?? '';
    if (!model) {
      const synced = await syncCliModels(creds, ctrl.signal);
      if (synced.models.length > 0) {
        provider = synced.models[0].provider;
        model = synced.models[0].id;
      }
    }
    if (!model) {
      throw new Error('No configured provider/model found. Set API key in ~/.intensor/config.json or .env.');
    }
    const rules = loadProjectInstructionFiles(workspaceRoot);
    const expanded = expandAtFileReferences(workspaceRoot, query);
    const res = await runCliChatStream({
      provider,
      model,
      systemPrompt: buildSystemPrompt({
        workspaceRoot,
        mode: 'plan',
        instructionPrompt: rules.combinedPrompt,
        skills: discoverMultiPathSkills(workspaceRoot, installDir),
        query,
        hasWpTools: mcp.hasWordPressTools(),
        hasPlaywright: mcp.hasPlaywrightTools(),
      }),
      messages: [{ role: 'user', content: expanded.prompt }],
      creds,
      effort: cfg.effort ?? 'med',
      tools: mcp.getToolDefinitions(),
      executeTool: (name, tArgs, sig) => mcp.callTool(name, tArgs, sig),
      signal: ctrl.signal,
    });
    console.log(res.content);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    await mcp.closeAll();
  }
  process.exit();
}

let initialSession: CliSessionRecord | null = null;
const resumeIdx = args.indexOf('--resume');
const resumeId = resumeIdx >= 0 ? args[resumeIdx + 1] : undefined;

if (resumeId) {
  initialSession = loadResumableSession(workspaceRoot, resumeId, installDir);
  if (!initialSession && process.stdout.isTTY === false) {
    console.error(`Thread ${resumeId} not found in Shared Brain or .intensor/sessions/`);
    process.exit(1);
  }
  if (initialSession && process.stdout.isTTY === false) {
    console.log(
      JSON.stringify(
        {
          app: 'Intensor',
          version: CLI_VERSION,
          resumed: initialSession.id,
          title: initialSession.title,
          source: initialSession.source,
          messages: initialSession.messages.length,
        },
        null,
        2
      )
    );
    process.exit(0);
  }
} else if (args.includes('-c')) {
  const all = listAllResumableSessions(workspaceRoot, installDir);
  initialSession = all[0] ?? null;
}

const instance = render(h(IntensorCodeApp, { workspaceRoot, installDir, initialSession }));
void instance.waitUntilExit().then(() => {
  process.exit(0);
});
