import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { getUserDir, readJsonFile, resolveInside, writeJsonAtomic } from './paths.ts';
import { validateOutboundUrl } from './ssrf.ts';
import { decryptVaultPayload, deriveUserVaultKey, encryptVaultPayload, type EncryptedVaultEnvelope } from './cryptoAuth.ts';
import {
  WP_BRIDGE_TOOL_NAMES,
  getWpBridgeToolDefinitions,
  type ToolSchemaDef,
} from './wpMcpBridge.ts';

export type McpTransportType = 'stdio' | 'http' | 'sse' | 'builtin';
export type McpAuthType = 'none' | 'bearer' | 'basic';

export interface McpServerConfig {
  id: string;
  presetId?: string;
  name: string;
  description?: string;
  transport: McpTransportType;
  enabled: boolean;
  // stdio fields
  command?: string;
  args?: string[];
  // remote http/sse fields
  url?: string;
  allowLocal?: boolean;
  authType?: McpAuthType;
  authHeaderEnc?: EncryptedVaultEnvelope;
  hasAuthHeader?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PublicMcpServerConfig {
  id: string;
  presetId?: string;
  name: string;
  description?: string;
  transport: McpTransportType;
  enabled: boolean;
  command?: string;
  args?: string[];
  url?: string;
  allowLocal?: boolean;
  authType?: McpAuthType;
  hasAuthHeader: boolean;
  lastStatus?: 'online' | 'error' | 'untested' | 'needs_config';
  lastToolCount?: number;
  lastTestedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface McpDiscoveredTool {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpTestResult {
  serverId: string;
  name: string;
  transport: McpTransportType;
  status: 'online' | 'error' | 'needs_config';
  latencyMs: number;
  tools: McpDiscoveredTool[];
  error?: string;
}

export interface McpMarketplacePreset {
  id: string;
  name: string;
  category: 'Automation' | 'Core' | 'Developer' | 'Page Builders' | 'WordPress';
  transport: McpTransportType;
  description: string;
  command?: string;
  args?: string[];
  url?: string;
  requiresUrl?: boolean;
  requiresAuth?: boolean;
}

export const MCP_MARKETPLACE_PRESETS: McpMarketplacePreset[] = [
  {
    id: 'playwright',
    name: 'Playwright',
    category: 'Automation',
    transport: 'stdio',
    description: 'Headless browser automation, navigation, DOM inspection, and screenshots.',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest', '--headless'],
  },
  {
    id: 'filesystem',
    name: 'Filesystem',
    category: 'Core',
    transport: 'stdio',
    description: 'Scoped local filesystem read/write inside an explicitly allowed directory.',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', './data/shared'],
  },
  {
    id: 'fetch',
    name: 'Fetch',
    category: 'Core',
    transport: 'stdio',
    description: 'Fetches web pages and converts HTML content cleanly into Markdown.',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-fetch'],
  },
  {
    id: 'github',
    name: 'GitHub MCP',
    category: 'Developer',
    transport: 'stdio',
    description: 'Repositories, issues, pull requests, and code search via GitHub MCP.',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
  },
  {
    id: 'elementor-mcp',
    name: 'Elementor MCP',
    category: 'Page Builders',
    transport: 'http',
    description: 'Remote Streamable HTTP preset for Elementor page-builder MCP endpoints.',
    url: '',
    requiresUrl: true,
    requiresAuth: true,
  },
  {
    id: 'wpbakery-mcp',
    name: 'WPBakery MCP',
    category: 'Page Builders',
    transport: 'http',
    description: 'Official WPBakery Remote MCP endpoint (Streamable HTTP + Bearer token).',
    url: 'https://mcp.wpbakery.com',
    requiresAuth: true,
  },
  {
    id: 'emcp-tools',
    name: 'EMCP Tools',
    category: 'Page Builders',
    transport: 'http',
    description: 'Remote EMCP Tools server for visual layout and WordPress widget automation.',
    url: '',
    requiresUrl: true,
    requiresAuth: true,
  },
  {
    id: 'wp-mcp-adapter',
    name: 'WordPress MCP Adapter',
    category: 'WordPress',
    transport: 'http',
    description: 'Connects to the WordPress MCP Adapter plugin REST endpoint.',
    url: '',
    requiresUrl: true,
    requiresAuth: true,
  },
  {
    id: 'builtin-wp-bridge',
    name: 'Built-In WordPress Bridge',
    category: 'WordPress',
    transport: 'builtin',
    description: 'Zero-plugin native REST bridge for Elementor, WPBakery, Gutenberg & auto-backups.',
  },
];

const ALLOWED_STDIO_COMMANDS = new Set(['npx', 'node', 'uvx', 'python', 'python3']);

export function validateStdioCommand(command: string, args: string[]): { ok: boolean; error?: string } {
  const base = command.trim();
  if (!ALLOWED_STDIO_COMMANDS.has(base)) {
    return { ok: false, error: `Command "${base}" is not in the allowed stdio runners (npx, node, uvx, python3).` };
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0') || arg.length > 512) {
      return { ok: false, error: 'Invalid stdio argument.' };
    }
  }
  return { ok: true };
}

function getMcpFilePath(userId: string): string {
  return resolveInside(getUserDir(userId), 'mcp-servers.json');
}

function toPublicServer(s: McpServerConfig): PublicMcpServerConfig {
  return {
    id: s.id,
    presetId: s.presetId,
    name: s.name,
    description: s.description,
    transport: s.transport,
    enabled: s.enabled,
    command: s.command,
    args: s.args,
    url: s.url,
    allowLocal: s.allowLocal,
    authType: s.authType ?? 'none',
    hasAuthHeader: Boolean(s.authHeaderEnc),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

export function loadUserMcpServers(userId: string): McpServerConfig[] {
  const data = readJsonFile<{ servers?: McpServerConfig[] }>(getMcpFilePath(userId));
  return Array.isArray(data?.servers) ? data!.servers : [];
}

export function saveUserMcpServers(userId: string, servers: McpServerConfig[]): void {
  writeJsonAtomic(getMcpFilePath(userId), { version: 1, servers });
}

export function listPublicMcpServers(userId: string): PublicMcpServerConfig[] {
  return loadUserMcpServers(userId).map(toPublicServer);
}

export function upsertMcpServer(
  userId: string,
  masterVaultSecret: string,
  input: {
    id?: string;
    presetId?: string;
    name: string;
    description?: string;
    transport: McpTransportType;
    enabled?: boolean;
    command?: string;
    args?: string[];
    url?: string;
    allowLocal?: boolean;
    authType?: McpAuthType;
    authToken?: string;
    clearAuthToken?: boolean;
  }
): PublicMcpServerConfig {
  if (input.transport === 'stdio') {
    const check = validateStdioCommand(input.command ?? '', input.args ?? []);
    if (!check.ok) throw new Error(check.error);
  }
  const servers = loadUserMcpServers(userId);
  const now = new Date().toISOString();
  const existingIdx = input.id ? servers.findIndex((s) => s.id === input.id) : -1;
  const existing = existingIdx >= 0 ? servers[existingIdx] : undefined;

  let authHeaderEnc = existing?.authHeaderEnc;
  if (input.clearAuthToken) {
    authHeaderEnc = undefined;
  } else if (typeof input.authToken === 'string' && input.authToken.trim()) {
    const key = deriveUserVaultKey(masterVaultSecret, userId);
    authHeaderEnc = encryptVaultPayload({ token: input.authToken.trim() }, key);
  }

  const next: McpServerConfig = {
    id: existing?.id ?? input.id ?? `mcp_${crypto.randomBytes(5).toString('hex')}`,
    presetId: input.presetId ?? existing?.presetId,
    name: input.name.trim(),
    description: input.description ?? existing?.description,
    transport: input.transport,
    enabled: input.enabled ?? existing?.enabled ?? true,
    command: input.transport === 'stdio' ? input.command?.trim() : undefined,
    args: input.transport === 'stdio' ? (input.args ?? []) : undefined,
    url: input.transport === 'http' || input.transport === 'sse' ? (input.url ?? '').trim() : undefined,
    allowLocal: Boolean(input.allowLocal ?? existing?.allowLocal),
    authType: input.authType ?? existing?.authType ?? 'none',
    authHeaderEnc,
    hasAuthHeader: Boolean(authHeaderEnc),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  if (existingIdx >= 0) {
    servers[existingIdx] = next;
  } else {
    servers.push(next);
  }
  saveUserMcpServers(userId, servers);
  return toPublicServer(next);
}

export function deleteMcpServer(userId: string, serverId: string): boolean {
  const servers = loadUserMcpServers(userId);
  const filtered = servers.filter((s) => s.id !== serverId);
  if (filtered.length === servers.length) return false;
  saveUserMcpServers(userId, filtered);
  return true;
}

function buildRemoteHeaders(
  userId: string,
  masterVaultSecret: string,
  server: McpServerConfig
): Record<string, string> {
  if (!server.authHeaderEnc || !server.authType || server.authType === 'none') {
    return {};
  }
  const key = deriveUserVaultKey(masterVaultSecret, userId);
  const decrypted = decryptVaultPayload<{ token: string }>(server.authHeaderEnc, key);
  const raw = (decrypted?.token ?? '').trim();
  if (!raw) return {};
  if (server.authType === 'bearer') {
    return { Authorization: raw.startsWith('Bearer ') ? raw : `Bearer ${raw}` };
  }
  if (server.authType === 'basic') {
    const encoded = raw.startsWith('Basic ')
      ? raw.slice(6)
      : Buffer.from(raw, 'utf8').toString('base64');
    return { Authorization: `Basic ${encoded}` };
  }
  return {};
}

async function withMcpClient<T>(
  userId: string,
  masterVaultSecret: string,
  server: McpServerConfig,
  timeoutMs: number,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  const client = new Client({ name: 'intensor-v4', version: '4.0.0' }, { capabilities: {} });
  let transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport;

  if (server.transport === 'stdio') {
    const check = validateStdioCommand(server.command ?? '', server.args ?? []);
    if (!check.ok) throw new Error(check.error);
    transport = new StdioClientTransport({
      command: server.command!.trim(),
      args: server.args ?? [],
      stderr: 'ignore',
    });
  } else if (server.transport === 'http' || server.transport === 'sse') {
    if (!server.url?.trim()) throw new Error('Remote MCP URL is required.');
    const validatedUrl = await validateOutboundUrl(server.url.trim(), { allowLocal: Boolean(server.allowLocal) });
    const headers = buildRemoteHeaders(userId, masterVaultSecret, server);
    if (server.transport === 'http') {
      transport = new StreamableHTTPClientTransport(validatedUrl, {
        requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
      });
    } else {
      transport = new SSEClientTransport(validatedUrl, {
        requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
      });
    }
  } else {
    throw new Error(`Unsupported transport for external MCP client: ${server.transport}`);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`MCP request timed out after ${timeoutMs}ms`)), timeoutMs);
  });

  try {
    await Promise.race([client.connect(transport), timeoutPromise]);
    return await Promise.race([fn(client), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    try {
      await client.close();
    } catch {
      // ignore close errors
    }
  }
}

export async function testMcpServer(
  userId: string,
  masterVaultSecret: string,
  server: McpServerConfig,
  wpConfigured: boolean
): Promise<McpTestResult> {
  const start = Date.now();
  if (server.transport === 'builtin') {
    const defs = getWpBridgeToolDefinitions();
    return {
      serverId: server.id,
      name: server.name,
      transport: 'builtin',
      status: wpConfigured ? 'online' : 'needs_config',
      latencyMs: Date.now() - start,
      tools: defs.map((d) => ({
        name: d.function.name,
        description: d.function.description,
        inputSchema: d.function.parameters,
      })),
      error: wpConfigured ? undefined : 'Add WordPress Site URL, Username, and Application Password below to activate live REST calls.',
    };
  }

  if ((server.transport === 'http' || server.transport === 'sse') && !server.url?.trim()) {
    return {
      serverId: server.id,
      name: server.name,
      transport: server.transport,
      status: 'needs_config',
      latencyMs: Date.now() - start,
      tools: [],
      error: 'Enter the remote MCP endpoint URL before testing.',
    };
  }

  try {
    const tools = await withMcpClient(userId, masterVaultSecret, server, 12000, async (client) => {
      const list = await client.listTools();
      return (list.tools ?? []).map((t) => ({
        name: t.name,
        description: t.description ?? '',
        inputSchema: t.inputSchema as Record<string, unknown> | undefined,
      }));
    });
    return {
      serverId: server.id,
      name: server.name,
      transport: server.transport,
      status: 'online',
      latencyMs: Date.now() - start,
      tools,
    };
  } catch (err: unknown) {
    return {
      serverId: server.id,
      name: server.name,
      transport: server.transport,
      status: 'error',
      latencyMs: Date.now() - start,
      tools: [],
      error: err instanceof Error ? err.message : 'Unable to connect to MCP server.',
    };
  }
}

export async function callExternalMcpTool(
  userId: string,
  masterVaultSecret: string,
  serverId: string,
  toolName: string,
  args: Record<string, unknown>
): Promise<string> {
  const server = loadUserMcpServers(userId).find((s) => s.id === serverId && s.enabled);
  if (!server) {
    return JSON.stringify({ error: `MCP server ${serverId} not found or disabled.` });
  }
  try {
    const result = await withMcpClient(userId, masterVaultSecret, server, 25000, async (client) => {
      return await client.callTool({ name: toolName, arguments: args });
    });
    return JSON.stringify(result);
  } catch (err: unknown) {
    return JSON.stringify({ error: err instanceof Error ? err.message : 'MCP tool call failed.' });
  }
}

export function getBuiltinWpToolNames(): string[] {
  return [...WP_BRIDGE_TOOL_NAMES];
}

export function buildAllChatTools(includeWpBridge: boolean, baseTools: ToolSchemaDef[]): ToolSchemaDef[] {
  if (!includeWpBridge) return baseTools;
  return [...baseTools, ...getWpBridgeToolDefinitions()];
}

/**
 * Per-turn stateful MCP session for Web App chat streaming.
 * Keeps stdio/http MCP servers (e.g. Playwright, Filesystem) alive across multi-step
 * tool calls within a single turn, and guarantees child teardown in closeAll().
 */
export class WebMcpSession {
  private clients: Array<{ name: string; client: Client }> = [];
  private toolMap = new Map<string, { serverName: string; client: Client; origName: string }>();
  private defs: ToolSchemaDef[] = [];

  async connectEnabled(userId: string, masterVaultSecret: string, signal?: AbortSignal): Promise<{ servers: number; tools: number }> {
    const servers = loadUserMcpServers(userId).filter((s) => {
      if (!s.enabled || s.transport === 'builtin') return false;
      if ((s.transport === 'http' || s.transport === 'sse') && !s.url?.trim()) return false;
      if (Array.isArray(s.args) && s.args.some((a) => String(a).includes('@modelcontextprotocol/server-fetch'))) return false;
      return true;
    });

    await Promise.all(
      servers.map(async (server) => {
        if (signal?.aborted) return;
        const client = new Client({ name: 'intensor-web-chat', version: '4.0.0' }, { capabilities: {} });
        let transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport;
        try {
          if (server.transport === 'stdio') {
            const check = validateStdioCommand(server.command ?? '', server.args ?? []);
            if (!check.ok) return;
            const resolvedArgs = (server.args ?? []).map((a) =>
              a === './data/shared' || a === './workspace' ? path.resolve(process.cwd(), 'data', 'shared') : a
            );
            transport = new StdioClientTransport({
              command: server.command!.trim(),
              args: resolvedArgs,
              stderr: 'ignore',
            });
          } else {
            const validatedUrl = await validateOutboundUrl(server.url!.trim(), { allowLocal: Boolean(server.allowLocal) });
            const headers = buildRemoteHeaders(userId, masterVaultSecret, server);
            transport =
              server.transport === 'http'
                ? new StreamableHTTPClientTransport(validatedUrl, {
                    requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
                  })
                : new SSEClientTransport(validatedUrl, {
                    requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
                  });
          }

          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('MCP connect timeout')), 12000);
          });
          try {
            await Promise.race([client.connect(transport), timeout]);
            const listed = await Promise.race([client.listTools(), timeout]);
            this.clients.push({ name: server.name, client });
            for (const t of listed.tools ?? []) {
              const cleanName = t.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
              if (!cleanName || this.toolMap.has(cleanName)) continue;
              const rawSchema = (t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : {}) as Record<string, unknown>;
              const parameters: Record<string, unknown> = {
                type: 'object',
                properties:
                  rawSchema.properties && typeof rawSchema.properties === 'object'
                    ? (rawSchema.properties as Record<string, unknown>)
                    : {},
                ...(Array.isArray(rawSchema.required) ? { required: rawSchema.required } : {}),
              };
              this.toolMap.set(cleanName, { serverName: server.name, client, origName: t.name });
              this.defs.push({
                type: 'function',
                function: {
                  name: cleanName,
                  description: (t.description || `MCP tool ${t.name} from ${server.name}`).slice(0, 400),
                  parameters,
                },
              });
            }
          } finally {
            if (timer) clearTimeout(timer);
          }
        } catch {
          try {
            await client.close();
          } catch {
            // ignore
          }
        }
      })
    );

    return { servers: this.clients.length, tools: this.defs.length };
  }

  getToolDefinitions(): ToolSchemaDef[] {
    return this.defs;
  }

  hasTool(name: string): boolean {
    return this.toolMap.has(name);
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const entry = this.toolMap.get(name);
    if (!entry) return JSON.stringify({ error: `MCP tool ${name} is not connected.` });
    try {
      const result = (await entry.client.callTool({ name: entry.origName, arguments: args })) as {
        content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>;
        isError?: boolean;
      };
      if (Array.isArray(result?.content)) {
        const parts: string[] = [];
        for (const item of result.content) {
          if (item.type === 'text' && typeof item.text === 'string') {
            parts.push(item.text);
          } else if (item.type === 'image' && typeof item.data === 'string') {
            try {
              const ext = item.mimeType?.includes('jpeg') ? 'jpg' : 'png';
              const outDir = path.resolve(process.cwd(), 'data', 'shared');
              fs.mkdirSync(outDir, { recursive: true });
              const filename = `mcp-capture-${Date.now()}.${ext}`;
              const fullPath = path.join(outDir, filename);
              fs.writeFileSync(fullPath, Buffer.from(item.data, 'base64'));
              parts.push(`[Screenshot saved to data/shared/${filename} (${Math.round((item.data.length * 3) / 4 / 1024)} KB)]`);
            } catch {
              parts.push('[Image captured by MCP tool]');
            }
          }
        }
        if (parts.length > 0) return parts.join('\n').slice(0, 7500);
      }
      return JSON.stringify(result).slice(0, 7500);
    } catch (err: unknown) {
      return JSON.stringify({ error: err instanceof Error ? err.message : 'MCP tool call failed.' });
    }
  }

  async closeAll(): Promise<void> {
    const active = this.clients;
    this.clients = [];
    this.toolMap.clear();
    this.defs = [];
    await Promise.allSettled(active.map(({ client }) => client.close()));
  }
}
