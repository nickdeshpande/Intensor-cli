import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'js-yaml';
import { DATA_DIR, readJsonFile, resolveInside, writeJsonAtomic } from './paths.ts';
import { safeFetch } from './ssrf.ts';
import { inspectZipBuffer, MAX_ZIP_ENTRIES, MAX_ZIP_UNCOMPRESSED_BYTES } from './zipUtils.ts';

export type AgentPolicyMode = 'strict' | 'guarded' | 'plan-only';

export interface AgentPolicy {
  mode: AgentPolicyMode;
  allowedPaths: string[];
  forbiddenPaths: string[];
  allowedTools: string[];
  maxSteps: number;
  maxTokens: number;
}

export interface AgentDef {
  id: string;
  name: string;
  description: string;
  instructions: string;
  policy: AgentPolicy;
  active: boolean;
  packName?: string;
  sourcePath?: string;
  sourceHash?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SkillDef {
  id: string;
  name: string;
  description: string;
  content: string;
  triggers: string[];
  estimatedTokens: number;
  active: boolean;
  packName?: string;
  sourcePath?: string;
  sourceHash?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PromptTemplateDef {
  id: string;
  title: string;
  category: string;
  template: string;
  variables: string[];
  createdAt: string;
  updatedAt: string;
}

export interface AgentsStoreData {
  version: 1;
  agents: AgentDef[];
  skills: SkillDef[];
  prompts: PromptTemplateDef[];
  updatedAt: string;
}

export const ALWAYS_FORBIDDEN_PATHS = ['.env', '.env.local', '.env.production', 'data/auth.json', '.git/', '.git', 'data/.vault-key'];

const AGENTS_FILE = resolveInside(DATA_DIR, 'agents-store.json');

export function computeSourceHash(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil((text || '').length / 4));
}

export function enforceHardPolicyDefaults(partial?: Partial<AgentPolicy>): AgentPolicy {
  const forbidden = new Set<string>(ALWAYS_FORBIDDEN_PATHS);
  for (const p of partial?.forbiddenPaths ?? []) {
    if (typeof p === 'string' && p.trim()) forbidden.add(p.trim());
  }
  const mode: AgentPolicyMode =
    partial?.mode === 'strict' || partial?.mode === 'guarded' || partial?.mode === 'plan-only'
      ? partial.mode
      : 'guarded';
  const maxSteps = Math.min(25, Math.max(1, Math.floor(partial?.maxSteps ?? 10)));
  const maxTokens = Math.min(64000, Math.max(256, Math.floor(partial?.maxTokens ?? 8192)));

  return {
    mode,
    allowedPaths: (partial?.allowedPaths ?? ['src/', 'server/', 'docs/']).map((p) => p.trim()).filter(Boolean),
    forbiddenPaths: Array.from(forbidden),
    allowedTools: (partial?.allowedTools ?? ['intensor_status', 'intensor_web_search']).map((t) => t.trim()).filter(Boolean),
    maxSteps,
    maxTokens,
  };
}

/**
 * Runtime hard-policy boundary check before any agent touches a path or invokes a tool.
 */
export function checkAgentPathAllowed(policy: AgentPolicy, rawPath: string): { allowed: boolean; reason?: string } {
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (!normalized || normalized.includes('\0') || normalized.split('/').includes('..') || normalized.startsWith('/')) {
    return { allowed: false, reason: 'Path traversal or absolute path blocked by policy.' };
  }

  const allForbidden = new Set<string>([...ALWAYS_FORBIDDEN_PATHS, ...policy.forbiddenPaths]);
  for (const rule of allForbidden) {
    const cleanRule = rule.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
    if (normalized === cleanRule || normalized.startsWith(`${cleanRule}/`) || path.posix.basename(normalized) === cleanRule) {
      return { allowed: false, reason: `Forbidden path blocked by hard policy: ${rule}` };
    }
  }

  if (policy.mode === 'plan-only') {
    return { allowed: false, reason: 'Agent is in plan-only mode; file modifications are forbidden.' };
  }

  if (policy.mode === 'strict' && policy.allowedPaths.length > 0) {
    const permitted = policy.allowedPaths.some((rule) => {
      const clean = rule.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
      return normalized === clean || normalized.startsWith(`${clean}/`);
    });
    if (!permitted) {
      return { allowed: false, reason: `Path outside allowedPaths in strict mode: ${normalized}` };
    }
  }

  return { allowed: true };
}

export function checkAgentToolAllowed(policy: AgentPolicy, toolName: string): { allowed: boolean; reason?: string } {
  if (policy.mode === 'plan-only') {
    return { allowed: false, reason: `Tool "${toolName}" disabled in plan-only mode.` };
  }
  if (policy.allowedTools.length > 0 && !policy.allowedTools.includes(toolName)) {
    return { allowed: false, reason: `Tool "${toolName}" is not in allowedTools.` };
  }
  return { allowed: true };
}

export function parseYamlFrontmatter(raw: string): { meta: Record<string, unknown>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { meta: {}, body: raw.trim() };
  try {
    const loaded = yaml.load(match[1], { schema: yaml.JSON_SCHEMA });
    const meta = loaded && typeof loaded === 'object' && !Array.isArray(loaded) ? (loaded as Record<string, unknown>) : {};
    return { meta, body: match[2].trim() };
  } catch {
    return { meta: {}, body: match[2].trim() };
  }
}

function extractTriggers(text: string): string[] {
  const words = new Set<string>();
  for (const token of text.toLowerCase().replace(/[^a-z0-9_-]+/g, ' ').split(/\s+/)) {
    if (token.length >= 4 && !['with', 'that', 'this', 'from', 'when', 'your', 'will', 'into', 'have'].includes(token)) {
      words.add(token);
      if (words.size >= 12) break;
    }
  }
  return Array.from(words);
}

/**
 * Parses AGENTS.md, CLAUDE.md, .cursorrules, .windsurfrules, .claude/agents/*.md,
 * SKILL-CATALOG.md, and SKILL.md into strictly typed AgentDef / SkillDef records.
 */
export function parseKnowledgeEntries(
  files: Array<{ name: string; content: string }>,
  packName?: string
): { agents: AgentDef[]; skills: SkillDef[] } {
  const now = new Date().toISOString();
  const agents: AgentDef[] = [];
  const skills: SkillDef[] = [];

  for (const file of files) {
    const rel = file.name.replace(/\\/g, '/');
    const base = path.posix.basename(rel);
    const upperBase = base.toUpperCase();
    const content = file.content.trim();
    if (!content) continue;
    const sourceHash = computeSourceHash(content);
    const effectivePack = packName?.trim() || path.posix.dirname(rel).split('/').filter((s) => s && s !== '.')[0] || 'Custom Pack';

    // 1. .claude/agents/*.md with YAML frontmatter
    if (rel.includes('.claude/agents/') && base.endsWith('.md')) {
      const { meta, body } = parseYamlFrontmatter(content);
      const name = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : base.replace(/\.md$/i, '');
      const desc = typeof meta.description === 'string' ? meta.description.trim() : `Imported agent from ${rel}`;
      const allowedTools = Array.isArray(meta.tools)
        ? meta.tools.map(String)
        : typeof meta.tools === 'string'
          ? meta.tools.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
      agents.push({
        id: `agt_${crypto.createHash('sha256').update(`${effectivePack}:${rel}`).digest('hex').slice(0, 10)}`,
        name,
        description: desc,
        instructions: body || content,
        policy: enforceHardPolicyDefaults({ allowedTools }),
        active: true,
        packName: effectivePack,
        sourcePath: rel,
        sourceHash,
        createdAt: now,
        updatedAt: now,
      });
      continue;
    }

    // 2. SKILL-CATALOG.md — split table/sections into discoverable skills
    if (upperBase === 'SKILL-CATALOG.MD') {
      const rowRegex = /^\|\s*`?([a-zA-Z0-9._-]+)`?\s*\|\s*([^|]+)\|/gm;
      let match: RegExpExecArray | null;
      while ((match = rowRegex.exec(content)) !== null) {
        const sName = match[1].trim();
        const sDesc = match[2].trim();
        if (sName.toLowerCase() === 'skill' || sName.startsWith('---')) continue;
        skills.push({
          id: `skl_${crypto.createHash('sha256').update(`${effectivePack}:cat:${sName}`).digest('hex').slice(0, 10)}`,
          name: sName,
          description: sDesc,
          content: sDesc,
          triggers: extractTriggers(`${sName} ${sDesc}`),
          estimatedTokens: estimateTokens(sDesc),
          active: true,
          packName: effectivePack,
          sourcePath: rel,
          sourceHash,
          createdAt: now,
          updatedAt: now,
        });
      }
      continue;
    }

    // 3. SKILL.md (with optional YAML frontmatter)
    if (upperBase === 'SKILL.MD') {
      const { meta, body } = parseYamlFrontmatter(content);
      const folderName = path.posix.basename(path.posix.dirname(rel));
      const name =
        typeof meta.name === 'string' && meta.name.trim()
          ? meta.name.trim()
          : folderName && folderName !== '.'
            ? folderName
            : 'skill';
      const desc =
        typeof meta.description === 'string' && meta.description.trim()
          ? meta.description.trim()
          : body.split('\n').find((l) => l.trim() && !l.startsWith('#'))?.trim().slice(0, 180) || `Skill from ${rel}`;
      const triggerRaw = Array.isArray(meta.triggers) ? meta.triggers.map(String) : [];
      skills.push({
        id: `skl_${crypto.createHash('sha256').update(`${effectivePack}:${rel}`).digest('hex').slice(0, 10)}`,
        name,
        description: desc,
        content: body || content,
        triggers: triggerRaw.length > 0 ? triggerRaw : extractTriggers(`${name} ${desc}`),
        estimatedTokens: estimateTokens(body || content),
        active: true,
        packName: effectivePack,
        sourcePath: rel,
        sourceHash,
        createdAt: now,
        updatedAt: now,
      });
      continue;
    }

    // 4. AGENTS.md, CLAUDE.md, .cursorrules, .windsurfrules
    if (
      upperBase === 'AGENTS.MD' ||
      upperBase === 'CLAUDE.MD' ||
      base === '.cursorrules' ||
      base === '.windsurfrules'
    ) {
      agents.push({
        id: `agt_${crypto.createHash('sha256').update(`${effectivePack}:${rel}`).digest('hex').slice(0, 10)}`,
        name: `${effectivePack} (${base})`,
        description: `Imported policy/instruction rules from ${base}`,
        instructions: content,
        policy: enforceHardPolicyDefaults({ mode: 'guarded' }),
        active: true,
        packName: effectivePack,
        sourcePath: rel,
        sourceHash,
        createdAt: now,
        updatedAt: now,
      });
      continue;
    }

    // 5. Generic JSON / MD / JS single skill upload
    if (/\.(md|json|js|txt)$/i.test(base)) {
      const { meta, body } = base.endsWith('.md') ? parseYamlFrontmatter(content) : { meta: {}, body: content };
      const name = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : base.replace(/\.[^.]+$/, '');
      const desc = typeof meta.description === 'string' && meta.description.trim() ? meta.description.trim() : `Imported from ${base}`;
      skills.push({
        id: `skl_${crypto.createHash('sha256').update(`${effectivePack}:${rel}`).digest('hex').slice(0, 10)}`,
        name,
        description: desc,
        content: body || content,
        triggers: extractTriggers(`${name} ${desc}`),
        estimatedTokens: estimateTokens(body || content),
        active: true,
        packName: effectivePack,
        sourcePath: rel,
        sourceHash,
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  return { agents, skills };
}

/**
 * Context-aware progressive skill loader: selects only active skills relevant to the user prompt
 * while keeping total injected tokens strictly within budget.
 */
export function selectProgressiveSkills(
  skills: SkillDef[],
  query: string,
  maxTokenBudget = 2400
): SkillDef[] {
  const qLower = (query || '').toLowerCase();
  const qTokens = new Set(qLower.replace(/[^a-z0-9_-]+/g, ' ').split(/\s+/).filter((t) => t.length >= 3));

  const scored = skills
    .filter((s) => s.active)
    .map((skill) => {
      let score = 0;
      const hay = `${skill.name} ${skill.description}`.toLowerCase();
      for (const trig of skill.triggers) {
        if (qLower.includes(trig.toLowerCase())) score += 3;
      }
      for (const tok of qTokens) {
        if (hay.includes(tok)) score += 1;
      }
      return { skill, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);

  const selected: SkillDef[] = [];
  let used = 0;
  for (const item of scored) {
    if (used + item.skill.estimatedTokens > maxTokenBudget && selected.length > 0) continue;
    selected.push(item.skill);
    used += item.skill.estimatedTokens;
    if (used >= maxTokenBudget || selected.length >= 5) break;
  }
  return selected;
}

export function loadAgentsStore(): AgentsStoreData {
  const existing = readJsonFile<Partial<AgentsStoreData>>(AGENTS_FILE);
  if (!existing) {
    return {
      version: 1,
      agents: [],
      skills: [],
      prompts: [
        {
          id: 'prm_starter_review',
          title: 'Security PR Audit',
          category: 'Engineering',
          template: 'Audit the following diff for authz, SSRF, injection, and secret handling issues:\n\n{{code}}',
          variables: ['code'],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        {
          id: 'prm_starter_prd',
          title: 'Concise Feature PRD',
          category: 'Product',
          template: 'Write a concise PRD for {{feature}} covering goals, non-goals, data schema, and abuse cases.',
          variables: ['feature'],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
      updatedAt: new Date().toISOString(),
    };
  }
  return {
    version: 1,
    agents: Array.isArray(existing.agents) ? existing.agents : [],
    skills: Array.isArray(existing.skills) ? existing.skills : [],
    prompts: Array.isArray(existing.prompts) ? existing.prompts : [],
    updatedAt: existing.updatedAt ?? new Date().toISOString(),
  };
}

export function saveAgentsStore(data: AgentsStoreData): void {
  data.updatedAt = new Date().toISOString();
  writeJsonAtomic(AGENTS_FILE, data);
}

export function mergeImportedPack(
  store: AgentsStoreData,
  imported: { agents: AgentDef[]; skills: SkillDef[] }
): { installedAgents: number; installedSkills: number } {
  const agentMap = new Map(store.agents.map((a) => [a.id, a]));
  const skillMap = new Map(store.skills.map((s) => [s.id, s]));
  for (const a of imported.agents) agentMap.set(a.id, a);
  for (const s of imported.skills) skillMap.set(s.id, s);
  store.agents = Array.from(agentMap.values());
  store.skills = Array.from(skillMap.values());
  saveAgentsStore(store);
  return { installedAgents: imported.agents.length, installedSkills: imported.skills.length };
}

/**
 * Imports skills/agents from a GitHub repo or file URL via Trees/Contents API (SSRF-safe).
 */
export async function importFromGitHubUrl(
  rawUrl: string,
  packNameOverride?: string
): Promise<{ packName: string; agents: AgentDef[]; skills: SkillDef[] }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Provide a valid GitHub URL.');
  }
  if (parsed.hostname !== 'github.com' && parsed.hostname !== 'raw.githubusercontent.com') {
    throw new Error('Only github.com and raw.githubusercontent.com URLs are supported.');
  }

  // Raw file URL
  if (parsed.hostname === 'raw.githubusercontent.com') {
    const res = await safeFetch(parsed.toString(), { timeoutMs: 15000 });
    if (!res.ok) throw new Error(`GitHub raw fetch failed (HTTP ${res.status}).`);
    const content = await res.text();
    const parts = parsed.pathname.split('/').filter(Boolean);
    const packName = packNameOverride?.trim() || parts[1] || 'GitHub File';
    const fileName = parts.slice(3).join('/') || 'SKILL.md';
    return { packName, ...parseKnowledgeEntries([{ name: fileName, content }], packName) };
  }

  const segs = parsed.pathname.split('/').filter(Boolean);
  if (segs.length < 2) throw new Error('Expected https://github.com/<owner>/<repo>.');
  const owner = segs[0];
  const repo = segs[1].replace(/\.git$/i, '');
  if (!/^[a-zA-Z0-9._-]+$/.test(owner) || !/^[a-zA-Z0-9._-]+$/.test(repo)) {
    throw new Error('Invalid GitHub owner or repository name.');
  }
  const packName = packNameOverride?.trim() || `${owner}/${repo}`;

  // Blob file URL: /owner/repo/blob/branch/path
  if (segs[2] === 'blob' && segs.length >= 5) {
    const branch = segs[3];
    const filePath = segs.slice(4).join('/');
    const apiUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${filePath}`;
    const res = await safeFetch(apiUrl, { timeoutMs: 15000 });
    if (!res.ok) throw new Error(`GitHub file fetch failed (HTTP ${res.status}).`);
    const content = await res.text();
    return { packName, ...parseKnowledgeEntries([{ name: filePath, content }], packName) };
  }

  // Repo / tree URL via GitHub Trees API
  const branch = segs[2] === 'tree' && segs[3] ? segs[3] : 'HEAD';
  const treeSubPath = segs[2] === 'tree' && segs.length > 4 ? `${segs.slice(4).join('/')}/` : '';
  const treeUrl = `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`;
  const treeRes = await safeFetch(treeUrl, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Intensor-v4.0.0' },
    timeoutMs: 20000,
  });
  if (!treeRes.ok) {
    throw new Error(`GitHub Trees API returned HTTP ${treeRes.status}. Check repo visibility or rate limit.`);
  }
  const treeJson = (await treeRes.json()) as {
    tree?: Array<{ path?: string; type?: string; size?: number }>;
  };
  const candidates = (treeJson.tree ?? [])
    .filter((entry) => entry.type === 'blob' && typeof entry.path === 'string')
    .filter((entry) => !treeSubPath || entry.path!.startsWith(treeSubPath))
    .filter((entry) => {
      const p = entry.path!;
      const b = path.posix.basename(p).toUpperCase();
      return (
        b === 'AGENTS.MD' ||
        b === 'CLAUDE.MD' ||
        b === '.CURSORRULES' ||
        b === '.WINDSURFRULES' ||
        b === 'SKILL-CATALOG.MD' ||
        b === 'SKILL.MD' ||
        (p.includes('.claude/agents/') && p.endsWith('.md'))
      );
    })
    .slice(0, 60);

  if (candidates.length === 0) {
    throw new Error('No AGENTS.md, CLAUDE.md, .cursorrules, .windsurfrules, SKILL.md, or .claude/agents/*.md files found in repository.');
  }

  const resolvedBranch = branch === 'HEAD' ? 'main' : branch;
  const files: Array<{ name: string; content: string }> = [];
  for (const item of candidates) {
    const filePath = item.path!;
    const rawFileUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${resolvedBranch}/${filePath}`;
    let fileRes = await safeFetch(rawFileUrl, { timeoutMs: 12000 }).catch(() => null);
    if ((!fileRes || !fileRes.ok) && branch === 'HEAD') {
      fileRes = await safeFetch(`https://raw.githubusercontent.com/${owner}/${repo}/master/${filePath}`, {
        timeoutMs: 12000,
      }).catch(() => null);
    }
    if (fileRes && fileRes.ok) {
      files.push({ name: filePath, content: (await fileRes.text()).slice(0, 120_000) });
    }
  }

  return { packName, ...parseKnowledgeEntries(files, packName) };
}

/**
 * Imports from uploaded .zip (up to 500 entries / 15MB, skipping __MACOSX/.DS_Store),
 * or single .md / .json / .js file.
 */
export async function importFromUpload(
  filename: string,
  buffer: Buffer,
  packNameOverride?: string
): Promise<{ packName: string; skipped: number; agents: AgentDef[]; skills: SkillDef[] }> {
  const cleanName = path.posix.basename(filename.replace(/\\/g, '/'));
  const ext = path.extname(cleanName).toLowerCase();
  const packName = packNameOverride?.trim() || cleanName.replace(/\.[^.]+$/, '') || 'Uploaded Pack';

  if (ext === '.zip') {
    const inspected = await inspectZipBuffer(buffer, {
      maxEntries: MAX_ZIP_ENTRIES,
      maxBytes: MAX_ZIP_UNCOMPRESSED_BYTES,
    });
    const textFiles = inspected.entries
      .filter((e) => /\.(md|json|js|txt)$/i.test(e.name) || e.name.endsWith('.cursorrules') || e.name.endsWith('.windsurfrules'))
      .map((e) => ({ name: e.name, content: e.content.toString('utf8').slice(0, 120_000) }));
    return { packName, skipped: inspected.skipped.length, ...parseKnowledgeEntries(textFiles, packName) };
  }

  if (ext === '.md' || ext === '.json' || ext === '.js' || ext === '.txt' || cleanName === '.cursorrules' || cleanName === '.windsurfrules') {
    const content = buffer.toString('utf8').slice(0, 120_000);
    return { packName, skipped: 0, ...parseKnowledgeEntries([{ name: cleanName, content }], packName) };
  }

  throw new Error('Supported upload types: .zip, .md, .json, .js, .cursorrules, .windsurfrules');
}

export interface LocalDiscoveredSkill {
  id: string;
  name: string;
  description: string;
  source: string;
  filePath: string;
  packName: string;
  content: string;
  estimatedTokens: number;
  installedInStore: boolean;
}

export interface MarketplacePluginItem {
  id: string;
  name: string;
  author: string;
  category: 'Design & UI' | 'Engineering' | 'WordPress & SEO' | 'Security' | 'Workflows';
  description: string;
  githubUrl?: string;
  builtInSkill?: {
    name: string;
    description: string;
    triggers: string[];
    content: string;
  };
}

export const CURATED_PLUGIN_MARKETPLACE: MarketplacePluginItem[] = [
  {
    id: 'emilkowalski-skills',
    name: 'Emil Kowalski UI & Motion Skills',
    author: 'emilkowalski',
    category: 'Design & UI',
    description: 'High-craft interface interactions, micro-animations, spring physics, and accessible React UI patterns.',
    githubUrl: 'https://github.com/emilkowalski/skills',
  },
  {
    id: 'obra-superpowers',
    name: 'Superpowers Engineering Workflows',
    author: 'obra',
    category: 'Workflows',
    description: 'Systematic debugging, TDD planning, code review discipline, and verification-before-completion skills.',
    githubUrl: 'https://github.com/obra/superpowers',
  },
  {
    id: 'anthropics-skills',
    name: 'Anthropic Official Skills Collection',
    author: 'anthropics',
    category: 'Engineering',
    description: 'Official Claude SKILL.md library covering frontend design, document generation, testing, and MCP building.',
    githubUrl: 'https://github.com/anthropics/skills',
  },
  {
    id: 'nextjs-app-router-pro',
    name: 'Next.js App Router Architect',
    author: 'intensor-official',
    category: 'Engineering',
    description: 'Server/Client component boundaries, static export hygiene, Tailwind token systems, and WCAG 2.2 AA compliance.',
    builtInSkill: {
      name: 'nextjs-app-router-pro',
      description: 'Next.js 14/15 App Router, TypeScript strict mode, Tailwind CSS design tokens, and static export best practices.',
      triggers: ['nextjs', 'next.js', 'app router', 'tailwind', 'react', 'typescript', 'component'],
      content: `# Next.js App Router Architect

- Keep Server Components default; add \`'use client'\` only when using hooks, event handlers, or browser APIs.
- Use semantic HTML landmarks, visible \`:focus-visible\` outlines, and WCAG 2.2 AA contrast.
- Respect project design tokens and avoid generic gradient clichés or unrequested UI dependencies.
- Verify builds with \`npx tsc --noEmit\` and check responsive layout at 375px, 768px, and 1440px.`,
    },
  },
  {
    id: 'wordpress-builder-pro',
    name: 'WordPress Elementor & WPBakery Pro',
    author: 'intensor-official',
    category: 'WordPress & SEO',
    description: 'Zero-plugin REST bridge workflows, automatic revision snapshots, Elementor JSON validation, and WPBakery shortcode safety.',
    builtInSkill: {
      name: 'wordpress-builder-pro',
      description: 'Safe WordPress REST editing with auto-backups, Elementor hex ID normalization, and WPBakery balanced shortcodes.',
      triggers: ['wordpress', 'elementor', 'wpbakery', 'gutenberg', 'woocommerce', 'seo'],
      content: `# WordPress Page Builder Pro

1. Always run \`wp_detect_builders\` before editing any page.
2. Snapshot the page via \`wp_backup_page_revision\` before saving changes.
3. For Elementor, validate nested containers/sections/widgets with unique 7-char lowercase hex IDs.
4. For WPBakery, preserve all third-party shortcodes (Contact Form 7, WooCommerce, etc.) and keep \`[vc_row][vc_column]\` tags balanced.`,
    },
  },
  {
    id: 'security-auditor-pro',
    name: 'Full-Stack Security & SSRF Auditor',
    author: 'intensor-official',
    category: 'Security',
    description: 'Checks authz, CSRF, SSRF/cloud metadata blocks, zip-slip protection, secret redaction, and safe SQL/shell handling.',
    builtInSkill: {
      name: 'security-auditor-pro',
      description: 'Systematic security review for Node/Express/React apps: authz, CSRF, SSRF, XSS, and secrets hygiene.',
      triggers: ['security', 'audit', 'ssrf', 'csrf', 'xss', 'auth', 'vault', 'encrypt'],
      content: `# Full-Stack Security Auditor

- Enforce authentication, role checks, and constant-time CSRF token validation on every mutating route.
- Block private/loopback/cloud-metadata IPs on outbound fetches unless explicitly opted in for local dev.
- Never log raw API keys, tokens, or passwords; encrypt secrets at rest with AES-256-GCM.
- Guard all filesystem and archive extraction operations against path traversal, symlinks, and zip bombs.`,
    },
  },
  {
    id: 'minimalist-saas-design',
    name: 'Quiet-Authority Dark SaaS Design',
    author: 'intensor-official',
    category: 'Design & UI',
    description: 'Crisp obsidian surfaces (#050507 / #171c22), disciplined lime accents (#b8e27f), zero clutter, and keyboard-first UX.',
    builtInSkill: {
      name: 'minimalist-saas-design',
      description: 'Minimalist dark-mode SaaS aesthetic: crisp hierarchy, tight spacing, zero generic startup gradients.',
      triggers: ['design', 'ui', 'ux', 'css', 'layout', 'dashboard', 'polish', 'theme'],
      content: `# Quiet-Authority SaaS Design

- Prefer crisp flat surfaces (#050507 canvas, #0B0C10/#171c22 cards, 1px hairline borders) over heavy drop shadows or purple-blue gradients.
- Use a single restrained accent (#b8e27f) strictly for primary actions and active states.
- Keep toolbars uncluttered: 2–3 primary actions visible, secondary controls inside accessible overflow menus.
- Ensure every interactive element supports both mouse and keyboard (Tab, Arrow keys, Enter, Esc).`,
    },
  },
  {
    id: 'seo-content-engine',
    name: 'Technical SEO & AI Search Visibility',
    author: 'intensor-official',
    category: 'WordPress & SEO',
    description: 'Structured entity copy, JSON-LD schema, clear H1/H2 hierarchy, and AI search citation readiness.',
    builtInSkill: {
      name: 'seo-content-engine',
      description: 'Technical SEO, structured data (JSON-LD), search intent briefs, and AI answer-engine optimization.',
      triggers: ['seo', 'schema', 'json-ld', 'keyword', 'meta', 'ranking', 'search', 'copywriting'],
      content: `# Technical SEO & AI Search Visibility

- Lead with concrete, citable facts and clear H1/H2/H3 structure before explanatory prose.
- Keep meta titles <= 60 characters and meta descriptions <= 155 characters.
- Validate canonical tags, OpenGraph metadata, and JSON-LD structured data without fabricated claims.`,
    },
  },
];

/**
 * Scans local Mac & workspace plugin/skill directories (~/.claude/skills, ~/.claude/plugins,
 * ~/.claude/commands, ~/.claude/agents, ~/.agents/skills, ~/.codex/skills, ~/.cursor/skills,
 * ~/.intensor/plugins, etc.) safely following symlinks with a realpath cycle guard.
 */
export function scanLocalMachineSkills(workspaceRoot = process.cwd()): LocalDiscoveredSkill[] {
  const home = os.homedir();
  const store = loadAgentsStore();
  const existingNames = new Set(store.skills.map((s) => s.name.toLowerCase()));

  const roots: Array<{ dir: string; source: string; pack: string }> = [
    { dir: path.join(home, '.claude', 'skills'), source: '~/.claude/skills', pack: 'Claude User Skills' },
    { dir: path.join(home, '.claude', 'plugins'), source: '~/.claude/plugins', pack: 'Claude Plugins' },
    { dir: path.join(home, '.claude', 'commands'), source: '~/.claude/commands', pack: 'Claude Commands' },
    { dir: path.join(home, '.claude', 'agents'), source: '~/.claude/agents', pack: 'Claude Agents' },
    { dir: path.join(home, '.agents', 'skills'), source: '~/.agents/skills', pack: 'Agents Skills' },
    { dir: path.join(home, '.codex', 'skills'), source: '~/.codex/skills', pack: 'Codex Skills' },
    { dir: path.join(home, '.cursor', 'skills'), source: '~/.cursor/skills', pack: 'Cursor Skills' },
    { dir: path.join(home, '.intensor', 'plugins'), source: '~/.intensor/plugins', pack: 'Intensor Plugins' },
    { dir: path.join(home, '.intensor', 'skills'), source: '~/.intensor/skills', pack: 'Intensor Skills' },
    { dir: path.join(workspaceRoot, '.claude', 'skills'), source: 'workspace/.claude/skills', pack: 'Workspace Skills' },
    { dir: path.join(workspaceRoot, '.claude', 'commands'), source: 'workspace/.claude/commands', pack: 'Workspace Commands' },
    { dir: path.join(workspaceRoot, '.claude', 'agents'), source: 'workspace/.claude/agents', pack: 'Workspace Agents' },
    { dir: path.join(workspaceRoot, '.agents', 'skills'), source: 'workspace/.agents/skills', pack: 'Workspace Skills' },
    { dir: path.join(workspaceRoot, '.codex', 'skills'), source: 'workspace/.codex/skills', pack: 'Workspace Codex' },
    { dir: path.join(workspaceRoot, '.impeccable'), source: 'workspace/.impeccable', pack: 'Workspace Impeccable' },
    { dir: path.join(workspaceRoot, '.intensor', 'skills'), source: 'workspace/.intensor/skills', pack: 'Workspace Skills' },
  ];

  const found: LocalDiscoveredSkill[] = [];
  const seenFiles = new Set<string>();
  const seenNames = new Set<string>();
  const visitedDirs = new Set<string>();

  const walk = (dir: string, source: string, pack: string, depth: number) => {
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
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(full, source, pack, depth + 1);
      } else if (stat.isFile() && stat.size > 0 && stat.size <= 250_000) {
        const lower = ent.name.toLowerCase();
        const normFull = full.replace(/\\/g, '/').toLowerCase();
        const isSkillFile =
          lower === 'skill.md' ||
          lower.endsWith('.skill.md') ||
          (lower.endsWith('.md') &&
            lower !== 'readme.md' &&
            lower !== 'license.md' &&
            lower !== 'changelog.md' &&
            (source.includes('commands') || source.includes('agents') || source.includes('skills') || source.includes('impeccable') || normFull.includes('/skills/') || normFull.includes('/commands/')));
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
          const raw = fs.readFileSync(realFile, 'utf8').trim();
          if (!raw) continue;
          const { meta, body } = parseYamlFrontmatter(raw);
          const parentDir = path.basename(path.dirname(full));
          const heading = /^#\s+(.+)$/m.exec(body)?.[1];
          const fallbackName = lower === 'skill.md' ? parentDir : ent.name.replace(/\.md$/i, '');
          const name = String(meta.name || heading || fallbackName || 'skill').trim().replace(/^["']|["']$/g, '');
          const normKey = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          if (!normKey || normKey === 'template' || lower.startsWith('_template') || seenNames.has(normKey)) continue;
          seenNames.add(normKey);
          const firstLine = body.split('\n').find((l) => l.trim() && !l.startsWith('#') && !l.startsWith('---')) || '';
          const description = String(meta.description || firstLine || `Loaded from ${source}`).trim().replace(/^["']|["']$/g, '').slice(0, 220);

          found.push({
            id: `loc_${crypto.createHash('sha1').update(realFile).digest('hex').slice(0, 10)}`,
            name,
            description,
            source,
            filePath: full,
            packName: pack,
            content: (body || raw).slice(0, 8000),
            estimatedTokens: estimateTokens(body || raw),
            installedInStore: existingNames.has(name.toLowerCase()),
          });
        } catch {
          // skip unreadable file
        }
      }
    }
  };

  for (const r of roots) walk(r.dir, r.source, r.pack, 0);
  return found.sort((a, b) => a.name.localeCompare(b.name));
}
