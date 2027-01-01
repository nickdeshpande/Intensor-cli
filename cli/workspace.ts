import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { assertNoSymlink, resolveInside } from '../server/paths.ts';
import { safeFetch } from '../server/ssrf.ts';
import { inspectZipBuffer } from '../server/zipUtils.ts';
import { CURATED_PLUGIN_MARKETPLACE, importFromGitHubUrl, type MarketplacePluginItem } from '../server/agents.ts';
import type { StreamToolDefinition } from '../server/chatStream.ts';
import {
  ensureCliDir,
  getCliHomeDir,
  getCliPluginsDir,
  readCliJson,
  writeCliJsonAtomic,
  type CliMessage,
} from './config.ts';

export const ALWAYS_BLOCKED_SEGMENTS = new Set([
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
  '.git',
  'node_modules',
  '.vault-key',
]);

export const ALWAYS_BLOCKED_REL_PATHS = ['data/auth.json', 'data/.vault-key'];

export interface DiffLine {
  kind: 'context' | 'add' | 'remove';
  text: string;
}

export interface UnifiedDiff {
  filePath: string;
  added: number;
  removed: number;
  lines: DiffLine[];
  isNewFile: boolean;
}

export interface PatchRecord {
  id: string;
  filePath: string;
  reason: string;
  existedBefore: boolean;
  previousContent: string;
  newContent: string;
  added: number;
  removed: number;
  createdAt: string;
}

export interface DiscoveredSkill {
  id: string;
  name: string;
  description: string;
  source: string;
  filePath: string;
  content: string;
  enabled?: boolean;
}

export { CURATED_PLUGIN_MARKETPLACE, type MarketplacePluginItem };

export interface CliSessionRecord {
  id: string;
  title: string;
  provider?: string;
  model?: string;
  workspaceRoot?: string;
  source: 'cli' | 'webapp-chats' | 'webapp-workspace';
  updatedAt: string;
  messages: CliMessage[];
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
}

export function normalizeRelPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

export function isSensitivePath(relPath: string, forWrite: boolean): string | null {
  const norm = normalizeRelPath(relPath);
  if (!norm || norm.includes('\0')) return 'Invalid empty or null-byte path.';
  const parts = norm.split('/');
  if (parts.includes('..')) return 'Parent directory traversal is blocked.';
  if (path.isAbsolute(relPath)) return 'Absolute paths are blocked outside the workspace.';

  for (const blocked of ALWAYS_BLOCKED_REL_PATHS) {
    if (norm === blocked || norm.startsWith(`${blocked}/`)) {
      return `Access to protected path "${blocked}" is blocked.`;
    }
  }

  for (const seg of parts) {
    if (seg === '.git' || seg === '.vault-key') {
      return `Access to "${seg}" is blocked.`;
    }
    if (forWrite && (seg === '.env' || seg === '.env.local' || seg === '.env.production' || seg === '.env.development')) {
      return `Modifying "${seg}" is blocked by workspace safety policy.`;
    }
  }
  return null;
}

export function resolveWorkspacePath(workspaceRoot: string, relPath: string, forWrite: boolean): string {
  let effectivePath = relPath.trim();
  if (path.isAbsolute(effectivePath)) {
    const absRoot = path.resolve(workspaceRoot);
    const absTarget = path.resolve(effectivePath);
    if (absTarget === absRoot) {
      effectivePath = '.';
    } else if (absTarget.startsWith(`${absRoot}${path.sep}`)) {
      effectivePath = path.relative(absRoot, absTarget);
    }
  }
  const check = isSensitivePath(effectivePath, forWrite);
  if (check) throw new Error(check);
  const resolved = resolveInside(workspaceRoot, effectivePath);
  assertNoSymlink(resolved);
  return resolved;
}

export function buildUnifiedDiff(oldText: string, newText: string, filePath: string): UnifiedDiff {
  const isNewFile = oldText.length === 0 && newText.length > 0;
  const splitLines = (text: string): string[] => {
    if (!text) return [];
    const norm = text.replace(/\r\n/g, '\n');
    const trimmed = norm.endsWith('\n') ? norm.slice(0, -1) : norm;
    return trimmed.length === 0 ? [] : trimmed.split('\n');
  };
  const a = splitLines(oldText);
  const b = splitLines(newText);

  // Compact prefix/suffix diff with middle hunk (fast & memory-safe on 4GB RAM)
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const lines: DiffLine[] = [];
  const ctxBefore = Math.max(0, start - 2);
  for (let i = ctxBefore; i < start; i++) {
    lines.push({ kind: 'context', text: a[i] });
  }
  let removed = 0;
  for (let i = start; i <= endA; i++) {
    lines.push({ kind: 'remove', text: a[i] });
    removed++;
  }
  let added = 0;
  for (let i = start; i <= endB; i++) {
    lines.push({ kind: 'add', text: b[i] });
    added++;
  }
  const ctxAfter = Math.min(a.length - 1, endA + 2);
  for (let i = endA + 1; i <= ctxAfter; i++) {
    lines.push({ kind: 'context', text: a[i] });
  }

  const cappedLines = lines.length > 80 ? [...lines.slice(0, 80), { kind: 'context' as const, text: `... (${lines.length - 80} more diff lines)` }] : lines;
  return { filePath, added, removed, lines: cappedLines, isNewFile };
}

function getPatchesDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.intensor', 'patches');
}

export function savePatchRecord(
  workspaceRoot: string,
  entry: Omit<PatchRecord, 'id' | 'createdAt' | 'added' | 'removed'>
): PatchRecord {
  const dir = getPatchesDir(workspaceRoot);
  ensureCliDir(dir);
  const diff = buildUnifiedDiff(entry.previousContent, entry.newContent, entry.filePath);
  // Never repeat a timestamp, so undo order stays correct for edits made in the same millisecond.
  lastPatchTime = Math.max(Date.now(), lastPatchTime + 1);
  const id = `pch_${lastPatchTime}_${crypto.randomBytes(3).toString('hex')}`;
  const record: PatchRecord = {
    id,
    filePath: normalizeRelPath(entry.filePath),
    reason: entry.reason,
    existedBefore: entry.existedBefore,
    previousContent: entry.previousContent,
    newContent: entry.newContent,
    added: diff.added,
    removed: diff.removed,
    createdAt: new Date(lastPatchTime).toISOString(),
  };
  writeCliJsonAtomic(path.join(dir, `${id}.json`), record, 0o600);
  return record;
}

let lastPatchTime = 0;

export function listPatchRecords(workspaceRoot: string): PatchRecord[] {
  const dir = getPatchesDir(workspaceRoot);
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => f.startsWith('pch_') && f.endsWith('.json'));
  const out: PatchRecord[] = [];
  for (const f of files) {
    const rec = readCliJson<PatchRecord>(path.join(dir, f));
    if (rec?.id) out.push(rec);
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function rewindPatch(workspaceRoot: string, patchId?: string): { restored: PatchRecord } {
  const patches = listPatchRecords(workspaceRoot);
  if (patches.length === 0) {
    throw new Error('No saved patches available to rewind.');
  }
  const target = patchId ? patches.find((p) => p.id === patchId) : patches[0];
  if (!target) {
    throw new Error(`Patch ${patchId} not found.`);
  }
  const fullPath = resolveWorkspacePath(workspaceRoot, target.filePath, true);
  if (target.existedBefore) {
    ensureCliDir(path.dirname(fullPath));
    fs.writeFileSync(fullPath, target.previousContent, 'utf8');
  } else if (fs.existsSync(fullPath)) {
    fs.unlinkSync(fullPath);
  }
  const patchFile = path.join(getPatchesDir(workspaceRoot), `${target.id}.json`);
  try {
    fs.unlinkSync(patchFile);
  } catch {
    // ignore
  }
  return { restored: target };
}

export function listWorkspaceFiles(workspaceRoot: string, relDir = '.', maxEntries = 200): string[] {
  const base = relDir === '.' || !relDir.trim() ? workspaceRoot : resolveWorkspacePath(workspaceRoot, relDir, false);
  if (!fs.existsSync(base)) return [];
  const results: string[] = [];

  const walk = (dir: string, depth: number) => {
    if (results.length >= maxEntries || depth > 8) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= maxEntries) return;
      if (ent.isSymbolicLink()) continue;
      if (ALWAYS_BLOCKED_SEGMENTS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = normalizeRelPath(path.relative(workspaceRoot, full));
      if (ALWAYS_BLOCKED_REL_PATHS.some((b) => rel === b || rel.startsWith(`${b}/`))) continue;
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else {
        results.push(rel);
      }
    }
  };

  walk(base, 0);
  return results.sort();
}

export function readWorkspaceFile(workspaceRoot: string, relPath: string, maxChars = 40_000): string {
  const full = resolveWorkspacePath(workspaceRoot, relPath, false);
  if (!fs.existsSync(full)) throw new Error(`File not found: ${relPath}`);
  const stat = fs.lstatSync(full);
  if (stat.isDirectory()) throw new Error(`Path is a directory: ${relPath}`);
  if (stat.size > 2 * 1024 * 1024) throw new Error(`File too large (${stat.size} bytes): ${relPath}`);
  const raw = fs.readFileSync(full, 'utf8');
  if (raw.length > maxChars) {
    return `${raw.slice(0, maxChars)}\n... [truncated ${raw.length - maxChars} chars]`;
  }
  return raw;
}

/** One chunk of a file, small enough to pass the tool-result cap, with where to continue. */
export function pageText(text: string, offset = 0, size = 11_500): string {
  const start = Math.max(0, Math.floor(offset) || 0);
  const end = start + size;
  if (start === 0 && end >= text.length) return text;
  const more = end < text.length ? ` Call read_file with offset=${end} for more.` : ' End of file.';
  return `${text.slice(start, end)}\n... [characters ${start}-${Math.min(end, text.length)} of ${text.length}.${more}]`;
}

export function searchWorkspaceFiles(workspaceRoot: string, query: string, maxHits = 50): Array<{ file: string; line: number; text: string }> {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const files = listWorkspaceFiles(workspaceRoot, '.', 500);
  const hits: Array<{ file: string; line: number; text: string }> = [];
  for (const rel of files) {
    if (hits.length >= maxHits) break;
    if (/\.(png|jpg|jpeg|gif|webp|woff2?|ttf|eot|zip|pdf|ico|mp4|webm|lock)$/i.test(rel)) continue;
    try {
      const full = resolveWorkspacePath(workspaceRoot, rel, false);
      const stat = fs.lstatSync(full);
      if (stat.size > 512 * 1024) continue;
      const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(needle)) {
          hits.push({ file: rel, line: i + 1, text: lines[i].trim().slice(0, 180) });
          if (hits.length >= maxHits) break;
        }
      }
    } catch {
      // skip unreadable file
    }
  }
  return hits;
}

export function applyWriteFile(
  workspaceRoot: string,
  relPath: string,
  content: string,
  reason = 'write_file'
): { patch: PatchRecord; diff: UnifiedDiff } {
  const full = resolveWorkspacePath(workspaceRoot, relPath, true);
  const existed = fs.existsSync(full);
  const prev = existed ? fs.readFileSync(full, 'utf8') : '';
  const patch = savePatchRecord(workspaceRoot, {
    filePath: relPath,
    reason,
    existedBefore: existed,
    previousContent: prev,
    newContent: content,
  });
  ensureCliDir(path.dirname(full));
  fs.writeFileSync(full, content, 'utf8');
  return { patch, diff: buildUnifiedDiff(prev, content, normalizeRelPath(relPath)) };
}

export function applyEditFile(
  workspaceRoot: string,
  relPath: string,
  oldText: string,
  newText: string,
  reason = 'edit_file',
  replaceAll = false
): { patch: PatchRecord; diff: UnifiedDiff } {
  const full = resolveWorkspacePath(workspaceRoot, relPath, true);
  if (!fs.existsSync(full)) throw new Error(`File not found: ${relPath}`);
  const prev = fs.readFileSync(full, 'utf8');
  if (!oldText || !prev.includes(oldText)) {
    throw new Error(`Target snippet not found in ${relPath}.`);
  }
  if (oldText === newText) {
    throw new Error(`No-op edit skipped: oldText and newText are identical in ${relPath}.`);
  }
  const updated = replaceAll ? prev.split(oldText).join(newText) : prev.replace(oldText, newText);
  if (updated === prev) {
    throw new Error(`No changes produced in ${relPath}.`);
  }
  const patch = savePatchRecord(workspaceRoot, {
    filePath: relPath,
    reason,
    existedBefore: true,
    previousContent: prev,
    newContent: updated,
  });
  fs.writeFileSync(full, updated, 'utf8');
  return { patch, diff: buildUnifiedDiff(prev, updated, normalizeRelPath(relPath)) };
}

export function runWorkspaceCommand(
  workspaceRoot: string,
  commandLine: string,
  options: { signal?: AbortSignal; timeoutMs?: number; allowShell?: boolean } = {}
): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean; aborted: boolean }> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxBytes = 32_768;

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const child = (() => {
      if (options.allowShell) {
        const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
        const args = process.platform === 'win32' ? ['/d', '/s', '/c', commandLine] : ['-c', commandLine];
        return spawn(shell, args, { cwd: workspaceRoot, stdio: ['ignore', 'pipe', 'pipe'] });
      }
      const tokens = commandLine.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
      if (tokens.length === 0) {
        throw new Error('Empty command.');
      }
      const cleaned = tokens.map((t) => t.replace(/^(['"])(.*)\1$/, '$2'));
      return spawn(cleaned[0], cleaned.slice(1), { cwd: workspaceRoot, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    })();

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ stdout, stderr, exitCode: code, timedOut, aborted });
    };

    const onAbort = () => {
      aborted = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      finish(130);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(124);
    }, timeoutMs);

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < maxBytes) stdout += chunk.toString('utf8').slice(0, maxBytes - stdout.length);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < maxBytes) stderr += chunk.toString('utf8').slice(0, maxBytes - stderr.length);
    });
    child.on('error', (err) => {
      stderr += `\n${err.message}`;
      finish(1);
    });
    child.on('close', (code) => finish(code ?? 0));
  });
}

export function startBackgroundCommand(
  workspaceRoot: string,
  commandLine: string,
  port?: number
): Promise<{ pid: number; started: boolean; url?: string; preview: string }> {
  return new Promise((resolve) => {
    const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', commandLine] : ['-c', commandLine];
    const child = spawn(shell, args, {
      cwd: workspaceRoot,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const onData = (chunk: Buffer) => {
      if (output.length < 4000) output += chunk.toString('utf8');
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);

    const detectedPort =
      port ||
      Number(commandLine.match(/(?:-p|--port|PORT=)[\s=]*(\d{4,5})/)?.[1] || 0) ||
      undefined;

    setTimeout(() => {
      try {
        child.stdout?.off('data', onData);
        child.stderr?.off('data', onData);
        child.unref();
      } catch {
        // ignore
      }
      const urlMatch = output.match(/https?:\/\/(?:localhost|127\.0\.0\.1):\d+/i);
      const url = urlMatch?.[0] || (detectedPort ? `http://localhost:${detectedPort}` : undefined);
      resolve({
        pid: child.pid ?? 0,
        started: Boolean(child.pid && !child.killed && child.exitCode === null),
        url,
        preview: output.trim().slice(0, 500) || (url ? `Background server started at ${url}` : 'Background process started.'),
      });
    }, 3500);
  });
}

export function extractDraggedImageAttachments(input: string): {
  cleanedInput: string;
  images: Array<{ name: string; dataUrl: string; path: string }>;
} {
  const images: Array<{ name: string; dataUrl: string; path: string }> = [];
  const mimeMap: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
  };
  const pathRegex = /(['"])([^'"]+\.(?:png|jpe?g|webp|gif))\1|(\/(?:[^\s'"]|\\ )+\.(?:png|jpe?g|webp|gif))/gi;
  let cleaned = input;
  const matches = Array.from(input.matchAll(pathRegex));
  for (const m of matches) {
    const rawPath = (m[2] || m[3] || '').replace(/\\ /g, ' ').trim();
    if (!rawPath) continue;
    try {
      if (!fs.existsSync(rawPath)) continue;
      const stat = fs.statSync(rawPath);
      if (!stat.isFile() || stat.size === 0 || stat.size > 6 * 1024 * 1024) continue;
      const ext = path.extname(rawPath).toLowerCase();
      const mime = mimeMap[ext];
      if (!mime) continue;
      const b64 = fs.readFileSync(rawPath).toString('base64');
      images.push({ name: path.basename(rawPath), path: path.resolve(rawPath), dataUrl: `data:${mime};base64,${b64}` });
      cleaned = cleaned.replace(m[0], `[Attached image: ${path.basename(rawPath)} (file: ${path.resolve(rawPath)})]`);
    } catch {
      // ignore unreadable image path
    }
  }
  return { cleanedInput: cleaned.trim(), images };
}

export const COPY_ATTACHMENT_TOOL = {
  type: 'function' as const,
  function: {
    name: 'copy_attachment',
    description: 'Copies an image the user attached into the workspace so a page can use it. List the destination in propose_changes first.',
    parameters: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string', description: 'Path inside the workspace' } }, required: ['from', 'to'] },
  },
};

export function copyAttachment(workspaceRoot: string, attached: Set<string>, from: string, to: string): string {
  if (!attached.has(path.resolve(from))) throw new Error('Only images the user attached can be copied.');
  if (!/\.(png|jpe?g|webp|gif)$/i.test(to)) throw new Error('The destination must be an image file name.');
  const dest = resolveWorkspacePath(workspaceRoot, to, true);
  if (fs.existsSync(dest)) throw new Error(`${to} already exists. Choose another name.`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.resolve(from), dest);
  return to;
}

export function getWorkspaceToolDefinitions(): StreamToolDefinition[] {
  return [
    {
      type: 'function',
      function: {
        name: 'list_files',
        description: 'Lists files inside the current workspace directory (jailed, skips node_modules and .git).',
        parameters: {
          type: 'object',
          properties: {
            dir: { type: 'string', description: 'Relative subdirectory (default ".")' },
            maxEntries: { type: 'number' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Reads a UTF-8 file inside the workspace. Large files come in chunks; pass offset to read the next one.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, offset: { type: 'number', description: 'Character position to start at' } },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'search_files',
        description: 'Searches text across workspace files and returns matching file/line hits.',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string' }, maxHits: { type: 'number' } },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'write_file',
        description: 'Creates or overwrites a workspace file (requires approval in Ask/Plan mode; auto-saves rollback patch).',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, content: { type: 'string' } },
          required: ['path', 'content'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'edit_file',
        description: 'Replaces a snippet inside an existing workspace file (set replace_all=true to replace all occurrences; auto-saves rollback patch). For 3+ scattered edits in one file, use write_file instead.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            oldText: { type: 'string' },
            newText: { type: 'string' },
            replace_all: { type: 'boolean', description: 'Replace every occurrence of oldText in the file' },
          },
          required: ['path', 'oldText', 'newText'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'run_command',
        description: 'Runs a shell, install, build, or test command in the workspace (120s timeout). Set background=true to start a dev server and return its URL.',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string' },
            background: { type: 'boolean', description: 'Set true for long-running dev servers (e.g. npm run dev -- -p 3001)' },
            port: { type: 'number', description: 'Optional port number when background=true' },
          },
          required: ['command'],
        },
      },
    },
  ];
}

export function isWorkspaceTool(name: string): boolean {
  return ['list_files', 'read_file', 'search_files', 'write_file', 'edit_file', 'run_command'].includes(name);
}

export function expandAtFileReferences(workspaceRoot: string, input: string): {
  prompt: string;
  expandedFiles: string[];
  errors: string[];
} {
  const expandedFiles: string[] = [];
  const errors: string[] = [];
  const matches = Array.from(input.matchAll(/(?:^|\s)@([A-Za-z0-9_./-]+)/g), (m) => m[1]);
  const seen = new Set<string>();
  const blocks: string[] = [];

  for (const rel of matches) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    try {
      const content = readWorkspaceFile(workspaceRoot, rel, 12_000);
      expandedFiles.push(rel);
      blocks.push(`<attached_file path="${rel}">\n${content}\n</attached_file>`);
    } catch (err) {
      errors.push(`${rel}: ${err instanceof Error ? err.message : 'Unable to read'}`);
    }
  }

  return {
    prompt: blocks.length > 0 ? `${input}\n\n${blocks.join('\n\n')}` : input,
    expandedFiles,
    errors,
  };
}

export function loadProjectInstructionFiles(workspaceRoot: string): {
  filesLoaded: string[];
  combinedPrompt: string;
} {
  const candidates = ['INTENSOR.md', 'CLAUDE.md', 'AGENTS.md'];
  const loaded: string[] = [];
  const sections: string[] = [];

  for (const rel of candidates) {
    const full = path.join(workspaceRoot, rel);
    try {
      if (!fs.existsSync(full) || fs.lstatSync(full).isSymbolicLink()) continue;
      const text = fs.readFileSync(full, 'utf8').trim();
      if (!text) continue;
      loaded.push(rel);
      sections.push(`## Project Instructions (${rel})\n${text.slice(0, 8000)}`);
    } catch {
      // skip unreadable file
    }
  }

  return { filesLoaded: loaded, combinedPrompt: sections.join('\n\n') };
}

export function getDisabledCliSkillsPath(): string {
  return path.join(getCliHomeDir(), 'disabled-skills.json');
}

export function loadDisabledCliSkills(): Set<string> {
  const raw = readCliJson<{ disabled?: string[] }>(getDisabledCliSkillsPath());
  return new Set(Array.isArray(raw?.disabled) ? raw!.disabled.map((s) => String(s).toLowerCase()) : []);
}

export function toggleCliSkillEnabled(skillName: string, _installDir?: string): boolean {
  const key = skillName.trim().toLowerCase();
  const disabled = loadDisabledCliSkills();
  let nowEnabled: boolean;
  if (disabled.has(key)) {
    disabled.delete(key);
    nowEnabled = true;
  } else {
    disabled.add(key);
    nowEnabled = false;
  }
  writeCliJsonAtomic(getDisabledCliSkillsPath(), { disabled: Array.from(disabled) }, 0o600);
  return nowEnabled;
}

/** Full skill file; the indexed `content` is only a short preview. */
/** Skill instructions often point at their own scripts relative to a project; point them at the installed folder. */
function locateSkillFiles(text: string, filePath: string): string {
  if (path.basename(filePath).toLowerCase() !== 'skill.md') return text;
  const dir = path.dirname(filePath);
  const name = path.basename(dir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const own = new RegExp(`(?<![\\w/~.-])\\.(?:agents|claude|codex)/skills/${name}/`, 'g');
  return `This skill's folder is ${dir}. Its scripts and reference files are there, not in the project.\n\n${text.replace(own, () => `${dir}/`)}`;
}

export function readSkillText(skill: { filePath: string; content: string }): string {
  try {
    return locateSkillFiles(fs.readFileSync(skill.filePath, 'utf8').trim(), skill.filePath);
  } catch {
    return skill.content;
  }
}

export function discoverMultiPathSkills(workspaceRoot: string, installDir?: string): DiscoveredSkill[] {
  const home = os.homedir();
  const disabled = loadDisabledCliSkills();
  const roots: Array<{ dir: string; source: string }> = [
    { dir: path.join(home, '.claude', 'skills'), source: '~/.claude/skills' },
    { dir: path.join(home, '.claude', 'plugins'), source: '~/.claude/plugins' },
    { dir: path.join(home, '.claude', 'commands'), source: '~/.claude/commands' },
    { dir: path.join(home, '.claude', 'agents'), source: '~/.claude/agents' },
    { dir: path.join(home, '.agents', 'skills'), source: '~/.agents/skills' },
    { dir: path.join(home, '.codex', 'skills'), source: '~/.codex/skills' },
    { dir: path.join(home, '.cursor', 'skills'), source: '~/.cursor/skills' },
    { dir: getCliPluginsDir(), source: '~/.intensor/plugins' },
    { dir: path.join(getCliHomeDir(), 'skills'), source: '~/.intensor/skills' },
    { dir: path.join(workspaceRoot, '.intensor', 'skills'), source: 'workspace/.intensor/skills' },
    { dir: path.join(workspaceRoot, '.claude', 'skills'), source: 'workspace/.claude/skills' },
    { dir: path.join(workspaceRoot, '.claude', 'commands'), source: 'workspace/.claude/commands' },
    { dir: path.join(workspaceRoot, '.claude', 'agents'), source: 'workspace/.claude/agents' },
    { dir: path.join(workspaceRoot, '.agents', 'skills'), source: 'workspace/.agents/skills' },
    { dir: path.join(workspaceRoot, '.codex', 'skills'), source: 'workspace/.codex/skills' },
    { dir: path.join(workspaceRoot, '.impeccable'), source: 'workspace/.impeccable' },
  ];
  if (installDir) {
    roots.push({ dir: path.join(installDir, 'data', 'skills'), source: 'data/skills' });
  }

  const found: DiscoveredSkill[] = [];
  const seenFiles = new Set<string>();
  const seenNames = new Set<string>();
  const visitedDirs = new Set<string>();

  const walk = (dir: string, source: string, depth: number) => {
    if (depth > 7 || !fs.existsSync(dir)) return;
    let realDir = dir;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === '.DS_Store') continue;
      const full = path.join(dir, ent.name);
      let stat: fs.Stats;
      try {
        // Safely follow symlinks created by Claude Code / npx skills installers (guarded by visitedDirs realpath set)
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(full, source, depth + 1);
      } else if (stat.isFile() && stat.size > 0 && stat.size <= 250_000) {
        const lower = ent.name.toLowerCase();
        // Loose .md files count only as commands, agents, or single-file skills; not docs inside a skill or plugin.
        const root = roots.find((r) => r.source === source)!.dir;
        const relDirs = path.relative(root, dir).split(path.sep);
        const isSkillFile =
          lower === 'skill.md' ||
          lower.endsWith('.skill.md') ||
          (lower.endsWith('.md') &&
            lower !== 'readme.md' &&
            lower !== 'license.md' &&
            lower !== 'changelog.md' &&
            (depth === 0 ||
              source.endsWith('/commands') ||
              source.endsWith('/agents') ||
              relDirs.includes('commands') ||
              relDirs.includes('agents') ||
              (source === '~/.intensor/plugins' && depth === 1)));
        if (!isSkillFile) continue;

        let realFile = full;
        try {
          realFile = fs.realpathSync(full);
        } catch {
          realFile = full;
        }
        if (seenFiles.has(realFile)) continue;
        seenFiles.add(realFile);

        try {
          const content = fs.readFileSync(realFile, 'utf8').trim();
          if (!content) continue;
          const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1] ?? '';
          const nameMatch = /^name:\s*(.+)$/m.exec(front);
          // Block form (`description: |` or `>`) keeps its text on the indented lines below.
          const block = /^description:[ \t]*[|>][+-]?[ \t]*\r?\n((?:(?:[ \t]+.*)?(?:\r?\n|$))+)/m.exec(front);
          const descMatch = block ? [block[0], block[1].replace(/\s+/g, ' ')] : /^description:[ \t]*(.+)$/m.exec(front);
          const fallback = lower === 'skill.md' ? path.basename(path.dirname(full)) : ent.name.replace(/\.md$/i, '');
          const name = (nameMatch?.[1] || fallback || ent.name).trim().replace(/^["']|["']$/g, '');
          const normKey = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          if (!normKey || normKey === 'template' || /[{}[\]]/.test(name) || lower.startsWith('_') || seenNames.has(normKey)) continue;
          seenNames.add(normKey);
          const stripped = content.replace(/^---[\s\S]*?---\s*/, '');
          const firstLine = stripped.split('\n').find((l) => l.trim() && !l.startsWith('#')) || stripped;
          const description = (descMatch?.[1] || firstLine.slice(0, 140).replace(/\s+/g, ' ')).trim().replace(/^["']|["']$/g, '');
          found.push({
            id: crypto.createHash('sha1').update(realFile).digest('hex').slice(0, 10),
            name,
            description,
            source,
            filePath: full,
            content: content.slice(0, 6000),
            enabled: !disabled.has(name.toLowerCase()),
          });
        } catch {
          // ignore unreadable skill
        }
      }
    }
  };

  for (const r of roots) walk(r.dir, r.source, 0);

  // Web App skills (data/agents-store.json) stay isolated from CLI skills by design.
  void installDir;

  return found.sort((a, b) => a.name.localeCompare(b.name));
}

export async function installMarketplacePluginCli(
  itemId: string
): Promise<{ packName: string; filesInstalled: number; targetDir: string }> {
  const item = CURATED_PLUGIN_MARKETPLACE.find((m) => m.id === itemId);
  if (!item) throw new Error(`Marketplace plugin "${itemId}" not found.`);
  const pluginsRoot = getCliPluginsDir();
  ensureCliDir(pluginsRoot);
  const packDir = resolveInside(pluginsRoot, item.id);
  ensureCliDir(packDir);

  if (item.githubUrl) {
    const imported = await importFromGitHubUrl(item.githubUrl, item.name);
    let count = 0;
    for (const sk of imported.skills) {
      const slug = sk.name.replace(/[^a-zA-Z0-9._-]+/g, '-').toLowerCase() || `skill-${count}`;
      const subDir = resolveInside(packDir, slug);
      ensureCliDir(subDir);
      const md = `---\nname: ${sk.name}\ndescription: ${sk.description.replace(/\n/g, ' ')}\n---\n\n${sk.content}\n`;
      fs.writeFileSync(resolveInside(subDir, 'SKILL.md'), md, 'utf8');
      count++;
    }
    for (const ag of imported.agents) {
      const slug = ag.name.replace(/[^a-zA-Z0-9._-]+/g, '-').toLowerCase() || `agent-${count}`;
      const md = `---\nname: ${ag.name}\ndescription: ${ag.description.replace(/\n/g, ' ')}\n---\n\n${ag.instructions}\n`;
      fs.writeFileSync(resolveInside(packDir, `${slug}.md`), md, 'utf8');
      count++;
    }
    return { packName: item.name, filesInstalled: count, targetDir: packDir };
  }

  if (item.builtInSkill) {
    const md = `---\nname: ${item.builtInSkill.name}\ndescription: ${item.builtInSkill.description}\n---\n\n${item.builtInSkill.content}\n`;
    fs.writeFileSync(resolveInside(packDir, 'SKILL.md'), md, 'utf8');
    return { packName: item.name, filesInstalled: 1, targetDir: packDir };
  }

  throw new Error('Marketplace item has no installable payload.');
}

export async function installCliPlugin(target: string): Promise<{ packName: string; filesInstalled: number; targetDir: string }> {
  const clean = target.trim();
  if (!clean) throw new Error('Specify a local .md/.json/.zip path or https:// URL.');
  const pluginsRoot = getCliPluginsDir();
  ensureCliDir(pluginsRoot);

  if (/^https?:\/\//i.test(clean)) {
    const res = await safeFetch(clean, { method: 'GET', allowLocal: false, timeoutMs: 25_000 });
    if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}).`);
    const urlPath = new URL(clean).pathname;
    const baseName = path.basename(urlPath).replace(/[^a-zA-Z0-9._-]/g, '_') || 'plugin.md';
    const packName = baseName.replace(/\.(zip|md|json)$/i, '') || 'plugin';
    const packDir = resolveInside(pluginsRoot, packName);
    ensureCliDir(packDir);

    if (baseName.toLowerCase().endsWith('.zip')) {
      const buf = Buffer.from(await res.arrayBuffer());
      const parsed = await inspectZipBuffer(buf, { maxEntries: 500, maxBytes: 15 * 1024 * 1024 });
      for (const entry of parsed.entries) {
        const dest = resolveInside(packDir, entry.name);
        ensureCliDir(path.dirname(dest));
        fs.writeFileSync(dest, entry.content);
      }
      return { packName, filesInstalled: parsed.entries.length, targetDir: packDir };
    }

    const text = await res.text();
    fs.writeFileSync(resolveInside(packDir, baseName), text, 'utf8');
    return { packName, filesInstalled: 1, targetDir: packDir };
  }

  const localPath = path.resolve(clean);
  if (!fs.existsSync(localPath)) throw new Error(`File not found: ${clean}`);
  assertNoSymlink(localPath);
  const baseName = path.basename(localPath);
  const packName = baseName.replace(/\.(zip|md|json)$/i, '').replace(/[^a-zA-Z0-9._-]/g, '_') || 'plugin';
  const packDir = resolveInside(pluginsRoot, packName);
  ensureCliDir(packDir);

  if (baseName.toLowerCase().endsWith('.zip')) {
    const buf = fs.readFileSync(localPath);
    const parsed = await inspectZipBuffer(buf, { maxEntries: 500, maxBytes: 15 * 1024 * 1024 });
    for (const entry of parsed.entries) {
      const dest = resolveInside(packDir, entry.name);
      ensureCliDir(path.dirname(dest));
      fs.writeFileSync(dest, entry.content);
    }
    return { packName, filesInstalled: parsed.entries.length, targetDir: packDir };
  }

  fs.copyFileSync(localPath, resolveInside(packDir, baseName));
  return { packName, filesInstalled: 1, targetDir: packDir };
}

export function scanRepositoryMap(workspaceRoot: string): {
  outputPath: string;
  totalFiles: number;
  byExtension: Record<string, number>;
} {
  const files = listWorkspaceFiles(workspaceRoot, '.', 1000);
  const byExtension: Record<string, number> = {};
  const entries: Array<{ path: string; size: number; ext: string; exports: string[] }> = [];

  for (const rel of files) {
    try {
      const full = resolveWorkspacePath(workspaceRoot, rel, false);
      const stat = fs.lstatSync(full);
      const ext = path.extname(rel).toLowerCase() || '(none)';
      byExtension[ext] = (byExtension[ext] ?? 0) + 1;
      const exports: string[] = [];
      if (/\.(ts|tsx|js|jsx|mjs)$/.test(ext) && stat.size < 250_000) {
        const src = fs.readFileSync(full, 'utf8');
        const re = /export\s+(?:async\s+)?(?:function|const|class|interface|type)\s+([A-Za-z0-9_]+)/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(src)) !== null && exports.length < 20) {
          exports.push(m[1]);
        }
      }
      entries.push({ path: rel, size: stat.size, ext, exports });
    } catch {
      // skip unreadable file
    }
  }

  const outDir = path.join(workspaceRoot, '.intensor');
  ensureCliDir(outDir);
  const outputPath = path.join(outDir, 'repo-map.json');
  writeCliJsonAtomic(
    outputPath,
    {
      version: '4.0.0',
      workspaceRoot,
      scannedAt: new Date().toISOString(),
      totalFiles: entries.length,
      byExtension,
      files: entries,
    },
    0o600
  );
  return { outputPath, totalFiles: entries.length, byExtension };
}

// --- Shared Brain Session Storage (.intensor/sessions/, data/chats/, data/users/*/workspace.json) ---

function getCliSessionsDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.intensor', 'sessions');
}

function getGlobalCliSessionsDir(): string {
  return path.join(getCliHomeDir(), 'sessions');
}

export function saveCliSession(workspaceRoot: string, session: CliSessionRecord): void {
  const safeId = session.id.replace(/[^a-zA-Z0-9_-]/g, '_');
  const payload: CliSessionRecord = {
    ...session,
    id: safeId,
    workspaceRoot,
    updatedAt: new Date().toISOString(),
  };
  const wsDir = getCliSessionsDir(workspaceRoot);
  ensureCliDir(wsDir);
  writeCliJsonAtomic(path.join(wsDir, `${safeId}.json`), payload, 0o600);

  // Mirror to global ~/.intensor/sessions so /resume works from any folder
  try {
    const globalDir = getGlobalCliSessionsDir();
    ensureCliDir(globalDir);
    writeCliJsonAtomic(path.join(globalDir, `${safeId}.json`), payload, 0o600);
  } catch {
    // ignore global mirror failure
  }
}

export function listAllResumableSessions(workspaceRoot: string, installDir?: string): CliSessionRecord[] {
  const sessions: CliSessionRecord[] = [];
  const seen = new Set<string>();

  const pushUnique = (rec: CliSessionRecord) => {
    if (seen.has(rec.id)) return;
    seen.add(rec.id);
    sessions.push(rec);
  };

  // 1) Workspace .intensor/sessions/ AND Global ~/.intensor/sessions/
  for (const cliDir of [getCliSessionsDir(workspaceRoot), getGlobalCliSessionsDir()]) {
    if (!fs.existsSync(cliDir)) continue;
    for (const f of fs.readdirSync(cliDir).filter((n) => n.endsWith('.json'))) {
      const rec = readCliJson<CliSessionRecord>(path.join(cliDir, f));
      if (rec?.id) pushUnique({ ...rec, source: 'cli' });
    }
  }

  // 2) Web App data/chats/ (if used)
  const chatDirs = [
    path.join(workspaceRoot, 'data', 'chats'),
    ...(installDir ? [path.join(installDir, 'data', 'chats')] : []),
  ];
  for (const dir of chatDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json'))) {
      const rec = readCliJson<{
        id?: string;
        title?: string;
        provider?: string;
        model?: string;
        updatedAt?: string;
        messages?: Array<{ role: string; content: string }>;
      }>(path.join(dir, f));
      if (!rec?.id) continue;
      pushUnique({
        id: rec.id,
        title: rec.title || rec.id,
        provider: rec.provider,
        model: rec.model,
        source: 'webapp-chats',
        updatedAt: rec.updatedAt || new Date(0).toISOString(),
        messages: (rec.messages ?? []).map((m) => ({
          role: m.role === 'assistant' || m.role === 'system' || m.role === 'tool' ? m.role : 'user',
          content: String(m.content ?? ''),
        })),
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCostUsd: 0,
      });
    }
  }

  // 3) Web App data/users/*/workspace.json
  const userDirs = [
    path.join(workspaceRoot, 'data', 'users'),
    ...(installDir ? [path.join(installDir, 'data', 'users')] : []),
  ];
  for (const uDir of userDirs) {
    if (!fs.existsSync(uDir)) continue;
    let uids: string[] = [];
    try {
      uids = fs.readdirSync(uDir);
    } catch {
      continue;
    }
    for (const uid of uids) {
      const ws = readCliJson<{
        threads?: Array<{
          id: string;
          title: string;
          provider?: string;
          model?: string;
          updatedAt?: string;
          messages?: Array<{ role: string; content: string }>;
        }>;
      }>(path.join(uDir, uid, 'workspace.json'));
      for (const t of ws?.threads ?? []) {
        pushUnique({
          id: t.id,
          title: t.title || t.id,
          provider: t.provider,
          model: t.model,
          source: 'webapp-workspace',
          updatedAt: t.updatedAt || new Date(0).toISOString(),
          messages: (t.messages ?? []).map((m) => ({
            role: m.role === 'assistant' || m.role === 'system' || m.role === 'tool' ? m.role : 'user',
            content: String(m.content ?? ''),
          })),
          totalInputTokens: 0,
          totalOutputTokens: 0,
          totalCostUsd: 0,
        });
      }
    }
  }

  return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function loadResumableSession(
  workspaceRoot: string,
  threadId: string,
  installDir?: string
): CliSessionRecord | null {
  return listAllResumableSessions(workspaceRoot, installDir).find((s) => s.id === threadId) ?? null;
}

export function loadCliPromptHistory(): string[] {
  const raw = readCliJson<{ history?: string[] }>(path.join(getCliHomeDir(), 'history.json'));
  return Array.isArray(raw?.history) ? raw!.history.filter((x) => typeof x === 'string' && x.trim()).slice(0, 100) : [];
}

export function saveCliPromptHistory(entries: string[]): void {
  writeCliJsonAtomic(path.join(getCliHomeDir(), 'history.json'), { history: entries.slice(0, 100) }, 0o600);
}

export function getCliHomeSummary(): string {
  return getCliHomeDir();
}
