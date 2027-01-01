import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import {
  decryptVaultPayload,
  encryptVaultPayload,
  type EncryptedVaultEnvelope,
} from '../server/cryptoAuth.ts';
import type { StreamToolDefinition } from '../server/chatStream.ts';
import { validateOutboundUrl } from '../server/ssrf.ts';
import { validateStdioCommand } from '../server/mcpClient.ts';
import {
  executeWpBridgeTool,
  getWpBridgeToolDefinitions,
  isWpBridgeTool,
  type WordPressBridgeCreds,
} from '../server/wpMcpBridge.ts';
import {
  CLI_VERSION,
  decryptCliWpCreds,
  encryptCliWpCreds,
  getCliMcpConfigPath,
  getOrCreateCliVaultKey,
  loadCliConfig,
  readCliJson,
  saveCliConfig,
  writeCliJsonAtomic,
} from './config.ts';

export type CliMcpTransport = 'stdio' | 'http' | 'sse' | 'builtin';

export interface CliMcpServerEntry {
  name: string;
  transport: CliMcpTransport;
  enabled?: boolean;
  // stdio
  command?: string;
  args?: string[];
  // remote http/sse
  url?: string;
  allowLocal?: boolean;
  authType?: 'none' | 'bearer' | 'basic';
  authTokenEnc?: EncryptedVaultEnvelope;
  // source tracking
  source?: 'cli' | 'connectors';
}

export interface CliMcpFileSchema {
  mcpServers?: Record<string, CliMcpServerEntry>;
}

export interface CliConnectedTool {
  serverName: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface CliMcpStatusItem {
  name: string;
  transport: CliMcpTransport;
  source: 'cli' | 'connectors';
  status: 'online' | 'error' | 'needs_config' | 'disabled';
  toolCount: number;
  tools: string[];
  error?: string;
}

export const CLI_MCP_PRESETS: Record<
  string,
  {
    transport: CliMcpTransport;
    command?: string;
    args?: string[];
    url?: string;
    description: string;
  }
> = {
  playwright: {
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest', '--headless'],
    description: 'Headless browser verification & screenshots',
  },
  filesystem: {
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
    description: 'Filesystem MCP scoped to workspace',
  },
  fetch: {
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-fetch'],
    description: 'Fetch web pages as clean Markdown',
  },
  github: {
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    description: 'GitHub repositories, issues & PRs',
  },
  elementor: {
    transport: 'http',
    url: '',
    description: 'Remote Elementor MCP (Streamable HTTP + auth header)',
  },
  wpbakery: {
    transport: 'http',
    url: 'https://mcp.wpbakery.com',
    description: 'Official WPBakery Remote MCP (https://mcp.wpbakery.com)',
  },
  emcp: {
    transport: 'http',
    url: '',
    description: 'Remote EMCP Tools server (Streamable HTTP)',
  },
  'wp-adapter': {
    transport: 'http',
    url: '',
    description: 'WordPress MCP Adapter plugin endpoint',
  },
  'wp-bridge': {
    transport: 'builtin',
    description: 'Built-in zero-plugin WordPress & Page-Builder Bridge (15 tools)',
  },
};

export function loadCliMcpFile(): Record<string, CliMcpServerEntry> {
  const raw = readCliJson<CliMcpFileSchema>(getCliMcpConfigPath());
  if (!raw?.mcpServers || typeof raw.mcpServers !== 'object') return {};
  return raw.mcpServers;
}

export function saveCliMcpFile(servers: Record<string, CliMcpServerEntry>): void {
  writeCliJsonAtomic(getCliMcpConfigPath(), { mcpServers: servers }, 0o600);
}

/**
 * Loads MCP configs from BOTH ~/.intensor/mcp.json AND <INSTALL_DIR>/data/connectors.json.
 */
export function loadMergedCliMcpConfigs(installDir?: string): CliMcpServerEntry[] {
  const map = new Map<string, CliMcpServerEntry>();

  // 0) Shared Web App per-user MCP servers (<INSTALL_DIR>/data/users/*/mcp-servers.json)
  if (installDir) {
    const usersRoot = path.join(installDir, 'data', 'users');
    if (fs.existsSync(usersRoot)) {
      for (const entry of fs.readdirSync(usersRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const mcpFile = path.join(usersRoot, entry.name, 'mcp-servers.json');
        if (!fs.existsSync(mcpFile)) continue;
        const parsedUserMcp = readCliJson<{ servers?: Array<Partial<CliMcpServerEntry>> }>(mcpFile);
        if (Array.isArray(parsedUserMcp?.servers)) {
          for (const s of parsedUserMcp.servers) {
            if (!s?.name || !s?.transport || s.transport === 'builtin' || s.enabled === false) continue;
            if (Array.isArray(s.args) && s.args.some((a) => String(a).includes('@modelcontextprotocol/server-fetch'))) continue;
            map.set(s.name, {
              name: s.name,
              transport: s.transport,
              enabled: true,
              command: s.command,
              args: Array.isArray(s.args)
                ? s.args.map((a) => (a === './data/shared' || a === './workspace' ? path.join(installDir, 'data', 'shared') : a))
                : s.args,
              url: s.url,
              allowLocal: s.allowLocal,
              authType: s.authType ?? 'none',
              source: 'connectors',
            });
          }
        }
      }
    }
  }

  // 1) Shared <INSTALL_DIR>/data/connectors.json (if present)
  if (installDir) {
    const connPath = path.join(installDir, 'data', 'connectors.json');
    if (fs.existsSync(connPath)) {
      const parsed = readCliJson<{
        mcpServers?: Record<string, Partial<CliMcpServerEntry>>;
        servers?: Array<Partial<CliMcpServerEntry>>;
      }>(connPath);
      if (parsed?.mcpServers && typeof parsed.mcpServers === 'object') {
        for (const [name, cfg] of Object.entries(parsed.mcpServers)) {
          if (!cfg?.transport) continue;
          map.set(name, {
            name,
            transport: cfg.transport,
            enabled: cfg.enabled !== false,
            command: cfg.command,
            args: cfg.args,
            url: cfg.url,
            allowLocal: cfg.allowLocal,
            authType: cfg.authType ?? 'none',
            authTokenEnc: cfg.authTokenEnc,
            source: 'connectors',
          });
        }
      }
      if (Array.isArray(parsed?.servers)) {
        for (const s of parsed.servers) {
          if (!s?.name || !s?.transport) continue;
          map.set(s.name, {
            name: s.name,
            transport: s.transport,
            enabled: s.enabled !== false,
            command: s.command,
            args: s.args,
            url: s.url,
            allowLocal: s.allowLocal,
            authType: s.authType ?? 'none',
            authTokenEnc: s.authTokenEnc,
            source: 'connectors',
          });
        }
      }
    }
  }

  // 2) ~/.intensor/mcp.json overrides shared defaults
  const cliServers = loadCliMcpFile();
  for (const [name, cfg] of Object.entries(cliServers)) {
    map.set(name, {
      ...cfg,
      name,
      enabled: cfg.enabled !== false,
      source: 'cli',
    });
  }

  // Ensure built-in WP bridge appears automatically when encrypted WP creds exist
  const wpCreds = decryptCliWpCreds();
  if (wpCreds && !map.has('wp-bridge')) {
    map.set('wp-bridge', {
      name: 'wp-bridge',
      transport: 'builtin',
      enabled: true,
      source: 'cli',
    });
  }

  return Array.from(map.values());
}

export function encryptMcpAuthToken(token: string): EncryptedVaultEnvelope {
  const key = getOrCreateCliVaultKey();
  return encryptVaultPayload({ token: token.trim() }, key);
}

export function buildMcpAuthHeaders(entry: CliMcpServerEntry): Record<string, string> {
  if (!entry.authTokenEnc || !entry.authType || entry.authType === 'none') return {};
  try {
    const key = getOrCreateCliVaultKey();
    const dec = decryptVaultPayload<{ token: string }>(entry.authTokenEnc, key);
    const raw = (dec?.token ?? '').trim();
    if (!raw) return {};
    if (entry.authType === 'bearer') {
      return { Authorization: raw.startsWith('Bearer ') ? raw : `Bearer ${raw}` };
    }
    if (entry.authType === 'basic') {
      const encoded = raw.startsWith('Basic ')
        ? raw.slice(6)
        : Buffer.from(raw, 'utf8').toString('base64');
      return { Authorization: `Basic ${encoded}` };
    }
  } catch {
    return {};
  }
  return {};
}

export function upsertCliMcpServer(input: {
  name: string;
  transport: CliMcpTransport;
  command?: string;
  args?: string[];
  url?: string;
  allowLocal?: boolean;
  authType?: 'none' | 'bearer' | 'basic';
  authToken?: string;
}): CliMcpServerEntry {
  const cleanName = input.name.trim().replace(/[^a-zA-Z0-9._-]/g, '-');
  if (!cleanName) throw new Error('Server name is required.');
  if (input.transport === 'stdio') {
    const check = validateStdioCommand(input.command ?? '', input.args ?? []);
    if (!check.ok) throw new Error(check.error);
  }
  if ((input.transport === 'http' || input.transport === 'sse') && !input.url?.trim()) {
    throw new Error('Remote MCP URL is required for http/sse transport.');
  }

  const servers = loadCliMcpFile();
  const prev = servers[cleanName];
  const entry: CliMcpServerEntry = {
    name: cleanName,
    transport: input.transport,
    enabled: true,
    command: input.transport === 'stdio' ? input.command?.trim() : undefined,
    args: input.transport === 'stdio' ? (input.args ?? []) : undefined,
    url: input.transport === 'http' || input.transport === 'sse' ? input.url?.trim() : undefined,
    allowLocal: Boolean(input.allowLocal ?? prev?.allowLocal),
    authType: input.authType ?? prev?.authType ?? 'none',
    authTokenEnc: input.authToken?.trim()
      ? encryptMcpAuthToken(input.authToken)
      : prev?.authTokenEnc,
    source: 'cli',
  };
  servers[cleanName] = entry;
  saveCliMcpFile(servers);
  return entry;
}

export function removeCliMcpServer(name: string): boolean {
  const servers = loadCliMcpFile();
  if (!servers[name]) return false;
  delete servers[name];
  saveCliMcpFile(servers);
  return true;
}

export function saveCliWpBridgeCredentials(creds: WordPressBridgeCreds): void {
  const cfg = loadCliConfig();
  cfg.wpBridgeEnc = encryptCliWpCreds(creds);
  saveCliConfig(cfg);
  // Ensure wp-bridge entry is enabled in ~/.intensor/mcp.json
  const servers = loadCliMcpFile();
  servers['wp-bridge'] = {
    name: 'wp-bridge',
    transport: 'builtin',
    enabled: true,
    source: 'cli',
  };
  saveCliMcpFile(servers);
}

/**
 * Built-in WordPress Page Builder Design Skill auto-activated whenever any WP MCP tool connects.
 */
export function isWordPressToolName(name: string): boolean {
  return /^(wp_|elementor|wpbakery|emcp)/i.test(name);
}

export function getWordPressDesignSkillPrompt(hasPlaywright: boolean): string {
  const lines = [
    '## Active Skill: WordPress Page Builder Design (Auto-Activated)',
    'WordPress MCP tools are connected. Follow this safe design workflow for every page change:',
    '1. Detect builders first using wp_detect_builders (theme, REST status, Elementor, WPBakery, Gutenberg, Divi, Bricks).',
    '2. Snapshot a backup via wp_backup_page_revision before modifying any existing page (all wp_save_* tools also auto-backup to data/wp-backups/).',
    '3. Build clean, responsive layouts matching the active builder:',
    '   - Elementor: valid nested _elementor_data JSON containers/sections/widgets with unique 7-char lowercase hex IDs via wp_save_elementor_layout.',
    '   - WPBakery: valid balanced [vc_row][vc_column]...[/vc_column][/vc_row] shortcodes via wp_save_wpbakery_layout while strictly preserving all third-party shortcodes.',
    '   - Gutenberg: semantic block comments via wp_save_gutenberg_blocks.',
    '4. Apply scoped responsive custom CSS via wp_update_custom_css (use target="wpbakery" for _wpb_post_custom_css).',
  ];
  if (hasPlaywright) {
    lines.push(
      '5. Verify live visually using the connected Playwright MCP browser tools (check desktop & mobile layouts, console errors, and contrast).'
    );
  } else {
    lines.push(
      '5. Suggest installing Playwright MCP (`/mcp add playwright`) if visual live verification is desired.'
    );
  }
  return lines.join('\n');
}

export class CliMcpManager {
  private readonly installDir?: string;
  private readonly clients = new Map<string, Client>();
  private tools: CliConnectedTool[] = [];
  private statuses: CliMcpStatusItem[] = [];
  private toolOwner = new Map<string, { serverName: string; transport: CliMcpTransport; rawName: string }>();

  constructor(installDir?: string) {
    this.installDir = installDir;
  }

  getStatuses(): CliMcpStatusItem[] {
    return this.statuses;
  }

  getTools(): CliConnectedTool[] {
    return this.tools;
  }

  getToolDefinitions(): StreamToolDefinition[] {
    return this.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: `[MCP:${t.serverName}] ${t.description}`.slice(0, 500),
        parameters: t.inputSchema && Object.keys(t.inputSchema).length > 0
          ? t.inputSchema
          : { type: 'object', properties: {} },
      },
    }));
  }

  hasTool(name: string): boolean {
    return this.toolOwner.has(name);
  }

  hasWordPressTools(): boolean {
    return this.tools.some((t) => isWordPressToolName(t.name));
  }

  hasPlaywrightTools(): boolean {
    return this.statuses.some((s) => s.status === 'online' && /playwright/i.test(s.name)) ||
      this.tools.some((t) => /browser_(navigate|snapshot|screenshot|click)/i.test(t.name));
  }

  async connectAll(): Promise<CliMcpStatusItem[]> {
    await this.closeAll();
    const configs = loadMergedCliMcpConfigs(this.installDir);
    const nextTools: CliConnectedTool[] = [];
    const nextStatuses: CliMcpStatusItem[] = [];
    const nextOwner = new Map<string, { serverName: string; transport: CliMcpTransport; rawName: string }>();

    for (const cfg of configs) {
      if (cfg.enabled === false) {
        nextStatuses.push({
          name: cfg.name,
          transport: cfg.transport,
          source: cfg.source ?? 'cli',
          status: 'disabled',
          toolCount: 0,
          tools: [],
        });
        continue;
      }

      if (cfg.transport === 'builtin') {
        const wpCreds = decryptCliWpCreds();
        const defs = getWpBridgeToolDefinitions();
        for (const d of defs) {
          nextTools.push({
            serverName: cfg.name,
            name: d.function.name,
            description: d.function.description,
            inputSchema: d.function.parameters,
          });
          nextOwner.set(d.function.name, { serverName: cfg.name, transport: 'builtin', rawName: d.function.name });
        }
        nextStatuses.push({
          name: cfg.name,
          transport: 'builtin',
          source: cfg.source ?? 'cli',
          status: wpCreds ? 'online' : 'needs_config',
          toolCount: defs.length,
          tools: defs.map((d) => d.function.name),
          error: wpCreds ? undefined : 'Run /mcp add-wp to save encrypted WordPress credentials.',
        });
        continue;
      }

      if ((cfg.transport === 'http' || cfg.transport === 'sse') && !cfg.url?.trim()) {
        nextStatuses.push({
          name: cfg.name,
          transport: cfg.transport,
          source: cfg.source ?? 'cli',
          status: 'needs_config',
          toolCount: 0,
          tools: [],
          error: 'Endpoint URL missing. Update ~/.intensor/mcp.json or re-add.',
        });
        continue;
      }

      try {
        const client = await this.openClient(cfg, 12_000);
        const listed = await client.listTools();
        const names: string[] = [];
        for (const t of listed.tools ?? []) {
          const exposedName = nextOwner.has(t.name) ? `${cfg.name}__${t.name}` : t.name;
          names.push(exposedName);
          nextTools.push({
            serverName: cfg.name,
            name: exposedName,
            description: t.description ?? '',
            inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
          });
          nextOwner.set(exposedName, { serverName: cfg.name, transport: cfg.transport, rawName: t.name });
        }
        this.clients.set(cfg.name, client);
        nextStatuses.push({
          name: cfg.name,
          transport: cfg.transport,
          source: cfg.source ?? 'cli',
          status: 'online',
          toolCount: names.length,
          tools: names,
        });
      } catch (err) {
        nextStatuses.push({
          name: cfg.name,
          transport: cfg.transport,
          source: cfg.source ?? 'cli',
          status: 'error',
          toolCount: 0,
          tools: [],
          error: err instanceof Error ? err.message : 'Failed to connect.',
        });
      }
    }

    this.tools = nextTools;
    this.statuses = nextStatuses;
    this.toolOwner = nextOwner;
    return nextStatuses;
  }

  private async openClient(cfg: CliMcpServerEntry, timeoutMs: number): Promise<Client> {
    const client = new Client({ name: 'intensor-cli', version: CLI_VERSION }, { capabilities: {} });
    let transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport;

    if (cfg.transport === 'stdio') {
      const check = validateStdioCommand(cfg.command ?? '', cfg.args ?? []);
      if (!check.ok) throw new Error(check.error);
      transport = new StdioClientTransport({
        command: cfg.command!.trim(),
        args: cfg.args ?? [],
        stderr: 'ignore',
      });
    } else {
      const validated = await validateOutboundUrl(cfg.url!.trim(), { allowLocal: Boolean(cfg.allowLocal) });
      const headers = buildMcpAuthHeaders(cfg);
      if (cfg.transport === 'http') {
        transport = new StreamableHTTPClientTransport(validated, {
          requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
        });
      } else {
        transport = new SSEClientTransport(validated, {
          requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
        });
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.connect(transport),
        new Promise<never>((_r, reject) => {
          timer = setTimeout(() => reject(new Error(`MCP connect timeout (${timeoutMs}ms)`)), timeoutMs);
        }),
      ]);
      return client;
    } catch (err) {
      try {
        await client.close();
      } catch {
        // ignore close failure
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async testServer(name: string): Promise<CliMcpStatusItem> {
    const configs = loadMergedCliMcpConfigs(this.installDir);
    const target = configs.find((c) => c.name === name);
    if (!target) {
      return {
        name,
        transport: 'stdio',
        source: 'cli',
        status: 'error',
        toolCount: 0,
        tools: [],
        error: `MCP server "${name}" not found.`,
      };
    }

    if (target.transport === 'builtin') {
      const wpCreds = decryptCliWpCreds();
      const defs = getWpBridgeToolDefinitions();
      if (!wpCreds) {
        return {
          name: target.name,
          transport: 'builtin',
          source: target.source ?? 'cli',
          status: 'needs_config',
          toolCount: defs.length,
          tools: defs.map((d) => d.function.name),
          error: 'No WordPress credentials saved yet. Run /mcp add-wp.',
        };
      }
      return {
        name: target.name,
        transport: 'builtin',
        source: target.source ?? 'cli',
        status: 'online',
        toolCount: defs.length,
        tools: defs.map((d) => d.function.name),
      };
    }

    try {
      const client = await this.openClient(target, 12_000);
      try {
        const listed = await client.listTools();
        const names = (listed.tools ?? []).map((t) => t.name);
        return {
          name: target.name,
          transport: target.transport,
          source: target.source ?? 'cli',
          status: 'online',
          toolCount: names.length,
          tools: names,
        };
      } finally {
        await client.close().catch(() => undefined);
      }
    } catch (err) {
      return {
        name: target.name,
        transport: target.transport,
        source: target.source ?? 'cli',
        status: 'error',
        toolCount: 0,
        tools: [],
        error: err instanceof Error ? err.message : 'Test failed.',
      };
    }
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) {
      throw new Error('Request cancelled');
    }
    const meta = this.toolOwner.get(name);
    if (meta?.transport === 'builtin' || isWpBridgeTool(name)) {
      const wpCreds = decryptCliWpCreds();
      if (!wpCreds) {
        return JSON.stringify({ error: 'WordPress Bridge credentials not configured. Run /mcp add-wp.' });
      }
      return executeWpBridgeTool('cli_local', wpCreds, meta?.rawName ?? name, args);
    }

    if (!meta) {
      return JSON.stringify({ error: `Unknown MCP tool: ${name}` });
    }
    const client = this.clients.get(meta.serverName);
    if (!client) {
      return JSON.stringify({ error: `MCP server "${meta.serverName}" is not connected.` });
    }

    const abortPromise = new Promise<never>((_resolve, reject) => {
      if (!signal) return;
      const onAbort = () => reject(new Error('Request cancelled'));
      signal.addEventListener('abort', onAbort, { once: true });
    });

    const result = await Promise.race([
      client.callTool({ name: meta.rawName, arguments: args }),
      abortPromise,
    ]);
    return JSON.stringify(result);
  }

  async closeAll(): Promise<void> {
    const entries = Array.from(this.clients.values());
    this.clients.clear();
    await Promise.all(
      entries.map(async (c) => {
        try {
          await c.close();
        } catch {
          // ignore close errors during teardown
        }
      })
    );
  }
}
