import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ensureDir, readJsonFile, resolveInside, writeJsonAtomic } from './paths.ts';
import { safeFetch } from './ssrf.ts';
import { logSecurityEvent } from './securityLog.ts';

export interface WordPressBridgeCreds {
  url: string;
  username: string;
  appPassword: string;
  allowLocal?: boolean;
}

export interface WpBackupSnapshot {
  backupId: string;
  userId: string;
  pageId: number;
  title: string;
  reason: string;
  createdAt: string;
  contentRaw: string;
  elementorData: string | null;
  wpbCustomCss: string | null;
  customCss: string | null;
  meta: Record<string, unknown>;
}

export interface WpBackupSummary {
  backupId: string;
  pageId: number;
  title: string;
  reason: string;
  createdAt: string;
}

export interface ElementorElement {
  id?: string;
  elType: string;
  widgetType?: string;
  isInner?: boolean;
  settings?: Record<string, unknown>;
  elements?: ElementorElement[];
  [key: string]: unknown;
}

export const WP_BACKUPS_DIR = path.join(DATA_DIR, 'wp-backups');

export const WP_BRIDGE_TOOL_NAMES = [
  'wp_get_site_info',
  'wp_detect_builders',
  'wp_list_pages',
  'wp_get_page',
  'wp_create_page',
  'wp_update_page',
  'wp_upload_media',
  'wp_get_elementor_data',
  'wp_save_elementor_layout',
  'wp_get_wpbakery_content',
  'wp_save_wpbakery_layout',
  'wp_save_gutenberg_blocks',
  'wp_update_custom_css',
  'wp_backup_page_revision',
  'wp_restore_page_backup',
] as const;

export type WpBridgeToolName = (typeof WP_BRIDGE_TOOL_NAMES)[number];

export function isWpBridgeTool(name: string): name is WpBridgeToolName {
  return (WP_BRIDGE_TOOL_NAMES as readonly string[]).includes(name);
}

/** Generate a valid 7-char lowercase hex Elementor ID. */
export function generateElementorId(): string {
  return crypto.randomBytes(4).toString('hex').slice(0, 7);
}

/**
 * Validates and normalizes an Elementor _elementor_data tree so every container,
 * section, column, and widget has a unique 7-character lowercase hex ID and valid nesting.
 */
export function normalizeElementorTree(raw: unknown): ElementorElement[] {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  if (list.length === 0) {
    throw new Error('Elementor layout must be a non-empty array of containers/sections.');
  }
  const seen = new Set<string>();
  const hexRe = /^[0-9a-f]{7}$/i;

  const visit = (node: unknown, depth: number): ElementorElement => {
    if (depth > 16) throw new Error('Elementor nesting depth exceeded maximum (16).');
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      throw new Error('Each Elementor node must be an object.');
    }
    const obj = node as Record<string, unknown>;
    const elType = typeof obj.elType === 'string' && obj.elType.trim() ? obj.elType.trim() : 'container';
    if (!['container', 'section', 'column', 'widget'].includes(elType)) {
      throw new Error(`Unsupported Elementor elType: ${elType}`);
    }
    let id = typeof obj.id === 'string' && hexRe.test(obj.id.trim()) ? obj.id.trim().toLowerCase() : '';
    if (!id || seen.has(id)) {
      do {
        id = generateElementorId();
      } while (seen.has(id));
    }
    seen.add(id);

    const out: ElementorElement = {
      ...obj,
      id,
      elType,
      settings: obj.settings && typeof obj.settings === 'object' && !Array.isArray(obj.settings)
        ? (obj.settings as Record<string, unknown>)
        : {},
    };

    if (elType === 'widget') {
      if (typeof obj.widgetType !== 'string' || !obj.widgetType.trim()) {
        throw new Error(`Elementor widget node (${id}) is missing widgetType.`);
      }
      out.widgetType = obj.widgetType.trim();
      out.elements = [];
    } else {
      const children = Array.isArray(obj.elements) ? obj.elements : [];
      out.elements = children.map((child) => visit(child, depth + 1));
    }
    return out;
  };

  return list.map((node) => visit(node, 0));
}

/**
 * Validates WPBakery [vc_row] / [vc_column] structure while strictly preserving
 * all third-party shortcodes (e.g., [contact-form-7], [rev_slider], custom plugins).
 */
export function validateWpBakeryContent(content: string): {
  valid: boolean;
  warnings: string[];
  preservedShortcodes: string[];
  normalized: string;
} {
  const trimmed = (content ?? '').trim();
  const warnings: string[] = [];

  if (!trimmed) {
    return { valid: false, warnings: ['WPBakery content cannot be empty.'], preservedShortcodes: [], normalized: '' };
  }

  const countTag = (re: RegExp) => (trimmed.match(re) ?? []).length;
  const openRows = countTag(/\[vc_row\b[^\]]*\]/gi);
  const closeRows = countTag(/\[\/vc_row\]/gi);
  const openCols = countTag(/\[vc_column\b[^\]]*\]/gi);
  const closeCols = countTag(/\[\/vc_column\]/gi);

  if (openRows !== closeRows) {
    warnings.push(`Unbalanced [vc_row] tags: ${openRows} opened vs ${closeRows} closed.`);
  }
  if (openCols !== closeCols) {
    warnings.push(`Unbalanced [vc_column] tags: ${openCols} opened vs ${closeCols} closed.`);
  }

  let normalized = trimmed;
  if (openRows === 0 && !/\[vc_section\b/i.test(trimmed)) {
    normalized = `[vc_row][vc_column]${trimmed}[/vc_column][/vc_row]`;
    warnings.push('Wrapped plain content in [vc_row][vc_column]...[/vc_column][/vc_row].');
  }

  // Detect preserved third-party shortcodes
  const shortcodeRe = /\[([a-z][a-z0-9_-]*)(?:\s[^\]]*)?\]/gi;
  const thirdParty = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = shortcodeRe.exec(normalized)) !== null) {
    const tag = match[1].toLowerCase();
    if (!tag.startsWith('vc_')) {
      thirdParty.add(tag);
    }
  }

  const balanced = openRows === closeRows && openCols === closeCols;
  return {
    valid: balanced || openRows === 0,
    warnings,
    preservedShortcodes: Array.from(thirdParty).sort(),
    normalized,
  };
}

function getUserBackupDir(userId: string): string {
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(userId)) {
    throw new Error('Invalid user identifier');
  }
  return resolveInside(WP_BACKUPS_DIR, userId);
}

export function saveWpBackupSnapshot(userId: string, snap: Omit<WpBackupSnapshot, 'backupId' | 'userId' | 'createdAt'>): WpBackupSummary {
  const dir = getUserBackupDir(userId);
  ensureDir(dir);
  const createdAt = new Date().toISOString();
  const stamp = createdAt.replace(/[:.]/g, '-');
  const backupId = `wpb_${snap.pageId}_${stamp}_${crypto.randomBytes(3).toString('hex')}`;
  const full: WpBackupSnapshot = {
    backupId,
    userId,
    createdAt,
    ...snap,
  };
  const filePath = resolveInside(dir, `${backupId}.json`);
  writeJsonAtomic(filePath, full);
  return { backupId, pageId: snap.pageId, title: snap.title, reason: snap.reason, createdAt };
}

export function listWpBackups(userId: string, pageId?: number): WpBackupSummary[] {
  const dir = getUserBackupDir(userId);
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f.startsWith('wpb_'));
  const summaries: WpBackupSummary[] = [];
  for (const file of files) {
    try {
      const snap = readJsonFile<WpBackupSnapshot>(resolveInside(dir, file));
      if (!snap) continue;
      if (pageId !== undefined && snap.pageId !== pageId) continue;
      summaries.push({
        backupId: snap.backupId,
        pageId: snap.pageId,
        title: snap.title,
        reason: snap.reason,
        createdAt: snap.createdAt,
      });
    } catch {
      // skip unreadable snapshot
    }
  }
  return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function readWpBackupSnapshot(userId: string, backupId: string): WpBackupSnapshot | null {
  if (!/^wpb_[0-9]+_[A-Za-z0-9TZ_-]+$/.test(backupId)) {
    throw new Error('Invalid backup identifier.');
  }
  const filePath = resolveInside(getUserBackupDir(userId), `${backupId}.json`);
  return readJsonFile<WpBackupSnapshot>(filePath);
}

function normalizeSiteBase(url: string): string {
  const cleaned = url.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(cleaned)) {
    throw new Error('WordPress Site URL must start with http:// or https://');
  }
  return cleaned;
}

function buildAuthHeader(creds: WordPressBridgeCreds): string {
  if (!creds.username.trim() || !creds.appPassword.trim()) {
    throw new Error('WordPress username and Application Password are required.');
  }
  const token = Buffer.from(`${creds.username.trim()}:${creds.appPassword.trim()}`, 'utf8').toString('base64');
  return `Basic ${token}`;
}

async function wpRestFetch(
  creds: WordPressBridgeCreds,
  endpointPath: string,
  init: RequestInit = {}
): Promise<{ status: number; ok: boolean; data: unknown; text: string }> {
  const base = normalizeSiteBase(creds.url);
  const url = `${base}${endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`}`;
  const headers = new Headers(init.headers);
  headers.set('Authorization', buildAuthHeader(creds));
  if (init.body && !(init.body instanceof Uint8Array) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await safeFetch(url, {
    ...init,
    headers,
    allowLocal: Boolean(creds.allowLocal),
    timeoutMs: 20000,
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, ok: res.ok, data, text };
}

function asPageId(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error('A valid numeric WordPress pageId is required.');
  return n;
}

async function fetchRawPage(creds: WordPressBridgeCreds, pageId: number): Promise<Record<string, unknown>> {
  const res = await wpRestFetch(creds, `/wp-json/wp/v2/pages/${pageId}?context=edit`);
  if (!res.ok || !res.data || typeof res.data !== 'object') {
    throw new Error(`Failed to fetch page ${pageId} (HTTP ${res.status}).`);
  }
  return res.data as Record<string, unknown>;
}

async function autoBackupPage(
  userId: string,
  creds: WordPressBridgeCreds,
  pageId: number,
  reason: string
): Promise<WpBackupSummary> {
  const page = await fetchRawPage(creds, pageId);
  const contentObj = page.content && typeof page.content === 'object' ? (page.content as Record<string, unknown>) : {};
  const titleObj = page.title && typeof page.title === 'object' ? (page.title as Record<string, unknown>) : {};
  const metaObj = page.meta && typeof page.meta === 'object' ? (page.meta as Record<string, unknown>) : {};
  return saveWpBackupSnapshot(userId, {
    pageId,
    title: String(titleObj.raw ?? titleObj.rendered ?? `Page ${pageId}`),
    reason,
    contentRaw: String(contentObj.raw ?? contentObj.rendered ?? ''),
    elementorData: typeof metaObj._elementor_data === 'string' ? metaObj._elementor_data : null,
    wpbCustomCss: typeof metaObj._wpb_post_custom_css === 'string' ? metaObj._wpb_post_custom_css : null,
    customCss: typeof metaObj.custom_css === 'string' ? metaObj.custom_css : null,
    meta: metaObj,
  });
}

export async function detectWordPressBuilders(creds: WordPressBridgeCreds): Promise<{
  siteUrl: string;
  restAvailable: boolean;
  authenticated: boolean;
  namespaces: string[];
  activeTheme: string | null;
  builders: {
    elementor: boolean;
    wpbakery: boolean;
    gutenberg: boolean;
    divi: boolean;
    bricks: boolean;
  };
  warnings: string[];
}> {
  const base = normalizeSiteBase(creds.url);
  const warnings: string[] = [];
  const rootRes = await wpRestFetch(creds, '/wp-json/');
  const rootObj = rootRes.data && typeof rootRes.data === 'object' ? (rootRes.data as Record<string, unknown>) : {};
  const namespaces = Array.isArray(rootObj.namespaces) ? rootObj.namespaces.map(String) : [];

  const meRes = await wpRestFetch(creds, '/wp-json/wp/v2/users/me');
  const authenticated = meRes.ok;
  if (!authenticated) warnings.push(`Auth check returned HTTP ${meRes.status}. Verify Application Password.`);

  let activeTheme: string | null = null;
  if (authenticated) {
    const themeRes = await wpRestFetch(creds, '/wp-json/wp/v2/themes?status=active');
    if (themeRes.ok && Array.isArray(themeRes.data) && themeRes.data[0] && typeof themeRes.data[0] === 'object') {
      const t = themeRes.data[0] as Record<string, unknown>;
      activeTheme = String((t.name as Record<string, unknown> | undefined)?.raw ?? t.stylesheet ?? '');
    }
  }

  let pluginsText = '';
  if (authenticated) {
    const plugRes = await wpRestFetch(creds, '/wp-json/wp/v2/plugins');
    if (plugRes.ok && Array.isArray(plugRes.data)) {
      pluginsText = plugRes.data
        .filter((p) => (p as Record<string, unknown>).status === 'active')
        .map((p) => String((p as Record<string, unknown>).plugin ?? '') + ' ' + String((p as Record<string, unknown>).name ?? ''))
        .join(' ')
        .toLowerCase();
    }
  }

  const nsJoined = namespaces.join(' ').toLowerCase();
  const themeLow = (activeTheme ?? '').toLowerCase();

  return {
    siteUrl: base,
    restAvailable: rootRes.ok,
    authenticated,
    namespaces,
    activeTheme,
    builders: {
      elementor: nsJoined.includes('elementor') || pluginsText.includes('elementor'),
      wpbakery: nsJoined.includes('wpbakery') || nsJoined.includes('vc') || pluginsText.includes('js_composer') || pluginsText.includes('wpbakery'),
      gutenberg: namespaces.includes('wp/v2'),
      divi: themeLow.includes('divi') || nsJoined.includes('divi') || pluginsText.includes('divi'),
      bricks: themeLow.includes('bricks') || nsJoined.includes('bricks'),
    },
    warnings,
  };
}

export async function executeWpBridgeTool(
  userId: string,
  creds: WordPressBridgeCreds,
  toolName: string,
  args: Record<string, unknown>
): Promise<string> {
  if (!creds.url?.trim() || !creds.username?.trim() || !creds.appPassword?.trim()) {
    return JSON.stringify({
      error: 'Built-In WordPress Bridge is not configured. Open Settings -> Connectors & MCP -> WordPress Bridge.',
    });
  }

  switch (toolName) {
    case 'wp_get_site_info': {
      const res = await wpRestFetch(creds, '/wp-json/');
      if (!res.ok || !res.data || typeof res.data !== 'object') {
        return JSON.stringify({ error: `WordPress site info failed (HTTP ${res.status}).` });
      }
      const d = res.data as Record<string, unknown>;
      return JSON.stringify({
        name: d.name,
        description: d.description,
        url: d.url,
        home: d.home,
        timezone: d.timezone_string,
        namespaces: Array.isArray(d.namespaces) ? d.namespaces : [],
      });
    }

    case 'wp_detect_builders': {
      const detected = await detectWordPressBuilders(creds);
      return JSON.stringify(detected);
    }

    case 'wp_list_pages': {
      const perPage = Math.min(100, Math.max(1, Number(args.perPage ?? 20)));
      const search = typeof args.search === 'string' && args.search.trim() ? `&search=${encodeURIComponent(args.search.trim())}` : '';
      const status = typeof args.status === 'string' && args.status.trim() ? `&status=${encodeURIComponent(args.status.trim())}` : '&status=any';
      const res = await wpRestFetch(creds, `/wp-json/wp/v2/pages?per_page=${perPage}${status}${search}`);
      if (!res.ok || !Array.isArray(res.data)) {
        return JSON.stringify({ error: `Failed to list pages (HTTP ${res.status}).` });
      }
      const pages = res.data.map((p) => {
        const obj = p as Record<string, unknown>;
        return {
          id: obj.id,
          title: (obj.title as Record<string, unknown> | undefined)?.rendered ?? '',
          slug: obj.slug,
          status: obj.status,
          link: obj.link,
          modified: obj.modified,
        };
      });
      return JSON.stringify({ pages });
    }

    case 'wp_get_page': {
      const pageId = asPageId(args.pageId);
      const page = await fetchRawPage(creds, pageId);
      const titleObj = (page.title as Record<string, unknown>) ?? {};
      const contentObj = (page.content as Record<string, unknown>) ?? {};
      const metaObj = (page.meta as Record<string, unknown>) ?? {};
      return JSON.stringify({
        id: page.id,
        title: titleObj.raw ?? titleObj.rendered ?? '',
        slug: page.slug,
        status: page.status,
        link: page.link,
        content: contentObj.raw ?? contentObj.rendered ?? '',
        editMode: metaObj._elementor_edit_mode ?? 'classic',
      });
    }

    case 'wp_create_page': {
      const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : 'Untitled Draft';
      const status = typeof args.status === 'string' && ['draft', 'publish', 'private', 'pending'].includes(args.status)
        ? args.status
        : 'draft';
      const payload: Record<string, unknown> = {
        title,
        status,
        content: typeof args.content === 'string' ? args.content : '',
      };
      if (typeof args.slug === 'string' && args.slug.trim()) payload.slug = args.slug.trim();
      const res = await wpRestFetch(creds, '/wp-json/wp/v2/pages', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (!res.ok) return JSON.stringify({ error: `Create page failed (HTTP ${res.status}).` });
      const created = res.data as Record<string, unknown>;
      logSecurityEvent('wp.page_created', 'info', { actorId: userId, details: { pageId: created.id, status } });
      return JSON.stringify({ id: created.id, status: created.status, link: created.link, title });
    }

    case 'wp_update_page': {
      const pageId = asPageId(args.pageId);
      const backup = await autoBackupPage(userId, creds, pageId, 'auto-before-wp_update_page');
      const payload: Record<string, unknown> = {};
      if (typeof args.title === 'string') payload.title = args.title;
      if (typeof args.content === 'string') payload.content = args.content;
      if (typeof args.status === 'string' && ['draft', 'publish', 'private', 'pending'].includes(args.status)) {
        payload.status = args.status;
      }
      if (typeof args.slug === 'string' && args.slug.trim()) payload.slug = args.slug.trim();
      const res = await wpRestFetch(creds, `/wp-json/wp/v2/pages/${pageId}`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (!res.ok) return JSON.stringify({ error: `Update page failed (HTTP ${res.status}). Backup saved: ${backup.backupId}` });
      logSecurityEvent('wp.page_updated', 'info', { actorId: userId, details: { pageId, backupId: backup.backupId } });
      return JSON.stringify({ ok: true, pageId, backupId: backup.backupId });
    }

    case 'wp_upload_media': {
      const filename = typeof args.filename === 'string' ? path.basename(args.filename.trim()) : '';
      const base64 = typeof args.base64 === 'string' ? args.base64.trim() : '';
      const mimeType = typeof args.mimeType === 'string' && args.mimeType.includes('/') ? args.mimeType.trim() : 'image/png';
      if (!filename || !base64) return JSON.stringify({ error: 'filename and base64 are required.' });
      const buf = Buffer.from(base64.replace(/^data:[^;]+;base64,/, ''), 'base64');
      if (buf.length > 10 * 1024 * 1024) return JSON.stringify({ error: 'Media exceeds 10MB limit.' });
      const res = await wpRestFetch(creds, '/wp-json/wp/v2/media', {
        method: 'POST',
        headers: {
          'Content-Type': mimeType,
          'Content-Disposition': `attachment; filename="${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}"`,
        },
        body: buf,
      });
      if (!res.ok || !res.data || typeof res.data !== 'object') {
        return JSON.stringify({ error: `Upload media failed (HTTP ${res.status}).` });
      }
      const m = res.data as Record<string, unknown>;
      return JSON.stringify({ id: m.id, sourceUrl: m.source_url, mimeType: m.mime_type });
    }

    case 'wp_get_elementor_data': {
      const pageId = asPageId(args.pageId);
      const page = await fetchRawPage(creds, pageId);
      const meta = (page.meta as Record<string, unknown>) ?? {};
      const raw = typeof meta._elementor_data === 'string' ? meta._elementor_data : '[]';
      let parsed: unknown = [];
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = [];
      }
      return JSON.stringify({
        pageId,
        editMode: meta._elementor_edit_mode ?? null,
        elementorData: parsed,
      });
    }

    case 'wp_save_elementor_layout': {
      const pageId = asPageId(args.pageId);
      const rawLayout = typeof args.layout === 'string' ? JSON.parse(args.layout) : args.layout;
      const normalizedTree = normalizeElementorTree(rawLayout);
      const backup = await autoBackupPage(userId, creds, pageId, 'auto-before-wp_save_elementor_layout');
      const res = await wpRestFetch(creds, `/wp-json/wp/v2/pages/${pageId}`, {
        method: 'POST',
        body: JSON.stringify({
          meta: {
            _elementor_data: JSON.stringify(normalizedTree),
            _elementor_edit_mode: 'builder',
          },
        }),
      });
      if (!res.ok) {
        return JSON.stringify({ error: `Save Elementor layout failed (HTTP ${res.status}). Backup saved: ${backup.backupId}` });
      }
      logSecurityEvent('wp.elementor_saved', 'info', { actorId: userId, details: { pageId, nodes: normalizedTree.length, backupId: backup.backupId } });
      return JSON.stringify({ ok: true, pageId, backupId: backup.backupId, topLevelCount: normalizedTree.length });
    }

    case 'wp_get_wpbakery_content': {
      const pageId = asPageId(args.pageId);
      const page = await fetchRawPage(creds, pageId);
      const contentObj = (page.content as Record<string, unknown>) ?? {};
      const meta = (page.meta as Record<string, unknown>) ?? {};
      const rawContent = String(contentObj.raw ?? contentObj.rendered ?? '');
      const analysis = validateWpBakeryContent(rawContent);
      return JSON.stringify({
        pageId,
        content: rawContent,
        customCss: typeof meta._wpb_post_custom_css === 'string' ? meta._wpb_post_custom_css : '',
        preservedShortcodes: analysis.preservedShortcodes,
        warnings: analysis.warnings,
      });
    }

    case 'wp_save_wpbakery_layout': {
      const pageId = asPageId(args.pageId);
      const content = typeof args.content === 'string' ? args.content : '';
      const check = validateWpBakeryContent(content);
      if (!check.valid) {
        return JSON.stringify({ error: `WPBakery validation failed: ${check.warnings.join(' ')}` });
      }
      const backup = await autoBackupPage(userId, creds, pageId, 'auto-before-wp_save_wpbakery_layout');
      const payload: Record<string, unknown> = { content: check.normalized };
      if (typeof args.customCss === 'string') {
        payload.meta = { _wpb_post_custom_css: args.customCss };
      }
      const res = await wpRestFetch(creds, `/wp-json/wp/v2/pages/${pageId}`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        return JSON.stringify({ error: `Save WPBakery layout failed (HTTP ${res.status}). Backup saved: ${backup.backupId}` });
      }
      logSecurityEvent('wp.wpbakery_saved', 'info', { actorId: userId, details: { pageId, backupId: backup.backupId } });
      return JSON.stringify({
        ok: true,
        pageId,
        backupId: backup.backupId,
        preservedShortcodes: check.preservedShortcodes,
        warnings: check.warnings,
      });
    }

    case 'wp_save_gutenberg_blocks': {
      const pageId = asPageId(args.pageId);
      const blocks = typeof args.blocks === 'string' ? args.blocks : '';
      if (!blocks.trim()) return JSON.stringify({ error: 'Gutenberg block markup cannot be empty.' });
      const backup = await autoBackupPage(userId, creds, pageId, 'auto-before-wp_save_gutenberg_blocks');
      const res = await wpRestFetch(creds, `/wp-json/wp/v2/pages/${pageId}`, {
        method: 'POST',
        body: JSON.stringify({ content: blocks }),
      });
      if (!res.ok) {
        return JSON.stringify({ error: `Save Gutenberg blocks failed (HTTP ${res.status}). Backup saved: ${backup.backupId}` });
      }
      return JSON.stringify({ ok: true, pageId, backupId: backup.backupId });
    }

    case 'wp_update_custom_css': {
      const pageId = asPageId(args.pageId);
      const css = typeof args.css === 'string' ? args.css : '';
      const target = args.target === 'wpbakery' ? '_wpb_post_custom_css' : 'custom_css';
      const backup = await autoBackupPage(userId, creds, pageId, 'auto-before-wp_update_custom_css');
      const res = await wpRestFetch(creds, `/wp-json/wp/v2/pages/${pageId}`, {
        method: 'POST',
        body: JSON.stringify({ meta: { [target]: css } }),
      });
      if (!res.ok) {
        return JSON.stringify({ error: `Update custom CSS failed (HTTP ${res.status}). Backup saved: ${backup.backupId}` });
      }
      return JSON.stringify({ ok: true, pageId, target, backupId: backup.backupId });
    }

    case 'wp_backup_page_revision': {
      const pageId = asPageId(args.pageId);
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'manual-backup';
      const backup = await autoBackupPage(userId, creds, pageId, reason);
      return JSON.stringify({ ok: true, backup });
    }

    case 'wp_restore_page_backup': {
      const backupId = typeof args.backupId === 'string' ? args.backupId.trim() : '';
      const snap = readWpBackupSnapshot(userId, backupId);
      if (!snap) return JSON.stringify({ error: `Backup ${backupId} not found.` });
      const meta: Record<string, unknown> = {};
      if (snap.elementorData !== null) meta._elementor_data = snap.elementorData;
      if (snap.wpbCustomCss !== null) meta._wpb_post_custom_css = snap.wpbCustomCss;
      if (snap.customCss !== null) meta.custom_css = snap.customCss;
      const body: Record<string, unknown> = { content: snap.contentRaw };
      if (Object.keys(meta).length > 0) body.meta = meta;
      const res = await wpRestFetch(creds, `/wp-json/wp/v2/pages/${snap.pageId}`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      if (!res.ok) return JSON.stringify({ error: `Restore failed (HTTP ${res.status}).` });
      logSecurityEvent('wp.backup_restored', 'info', { actorId: userId, details: { pageId: snap.pageId, backupId } });
      return JSON.stringify({ ok: true, restoredBackupId: backupId, pageId: snap.pageId });
    }

    default:
      return JSON.stringify({ error: `Unknown WordPress Bridge tool: ${toolName}` });
  }
}

export interface ToolSchemaDef {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export function getWpBridgeToolDefinitions(): ToolSchemaDef[] {
  return [
    {
      type: 'function',
      function: {
        name: 'wp_get_site_info',
        description: 'Reads basic WordPress site metadata and available REST namespaces.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'wp_detect_builders',
        description: 'Detects active theme, REST auth status, Elementor, WPBakery, Gutenberg, Divi, and Bricks.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'wp_list_pages',
        description: 'Lists WordPress pages with optional search and status filter.',
        parameters: {
          type: 'object',
          properties: {
            perPage: { type: 'number' },
            search: { type: 'string' },
            status: { type: 'string' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'wp_get_page',
        description: 'Reads raw content and metadata of a single WordPress page.',
        parameters: { type: 'object', properties: { pageId: { type: 'number' } }, required: ['pageId'] },
      },
    },
    {
      type: 'function',
      function: {
        name: 'wp_create_page',
        description: 'Creates a new WordPress page (defaults to draft).',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            content: { type: 'string' },
            status: { type: 'string', enum: ['draft', 'publish', 'private', 'pending'] },
            slug: { type: 'string' },
          },
          required: ['title'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'wp_update_page',
        description: 'Updates a WordPress page after auto-saving a local backup to data/wp-backups/.',
        parameters: {
          type: 'object',
          properties: {
            pageId: { type: 'number' },
            title: { type: 'string' },
            content: { type: 'string' },
            status: { type: 'string' },
            slug: { type: 'string' },
          },
          required: ['pageId'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'wp_upload_media',
        description: 'Uploads a base64-encoded media asset to the WordPress Media Library.',
        parameters: {
          type: 'object',
          properties: { filename: { type: 'string' }, base64: { type: 'string' }, mimeType: { type: 'string' } },
          required: ['filename', 'base64'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'wp_get_elementor_data',
        description: 'Reads _elementor_data JSON tree and edit mode for a page.',
        parameters: { type: 'object', properties: { pageId: { type: 'number' } }, required: ['pageId'] },
      },
    },
    {
      type: 'function',
      function: {
        name: 'wp_save_elementor_layout',
        description: 'Validates/normalizes nested _elementor_data JSON with 7-char hex IDs, sets _elementor_edit_mode="builder", and auto-backs up first.',
        parameters: {
          type: 'object',
          properties: { pageId: { type: 'number' }, layout: { description: 'Array of Elementor containers/sections/widgets' } },
          required: ['pageId', 'layout'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'wp_get_wpbakery_content',
        description: 'Reads WPBakery shortcode content, _wpb_post_custom_css, and detected third-party shortcodes.',
        parameters: { type: 'object', properties: { pageId: { type: 'number' } }, required: ['pageId'] },
      },
    },
    {
      type: 'function',
      function: {
        name: 'wp_save_wpbakery_layout',
        description: 'Saves validated [vc_row][vc_column]... shortcodes + _wpb_post_custom_css while preserving third-party shortcodes.',
        parameters: {
          type: 'object',
          properties: { pageId: { type: 'number' }, content: { type: 'string' }, customCss: { type: 'string' } },
          required: ['pageId', 'content'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'wp_save_gutenberg_blocks',
        description: 'Saves Gutenberg block markup after auto-backing up the page.',
        parameters: {
          type: 'object',
          properties: { pageId: { type: 'number' }, blocks: { type: 'string' } },
          required: ['pageId', 'blocks'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'wp_update_custom_css',
        description: 'Updates custom CSS or _wpb_post_custom_css after auto-backing up the page.',
        parameters: {
          type: 'object',
          properties: {
            pageId: { type: 'number' },
            css: { type: 'string' },
            target: { type: 'string', enum: ['custom_css', 'wpbakery'] },
          },
          required: ['pageId', 'css'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'wp_backup_page_revision',
        description: 'Saves a manual revision snapshot of a WordPress page into data/wp-backups/.',
        parameters: {
          type: 'object',
          properties: { pageId: { type: 'number' }, reason: { type: 'string' } },
          required: ['pageId'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'wp_restore_page_backup',
        description: 'Restores a WordPress page from a local backup snapshot ID.',
        parameters: {
          type: 'object',
          properties: { backupId: { type: 'string' } },
          required: ['backupId'],
        },
      },
    },
  ];
}
