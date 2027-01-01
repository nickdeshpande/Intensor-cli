import type {
  AgentDef,
  AgentPolicy,
  AgentsStoreData,
  AuthStatus,
  ChatMessage,
  ChatThread,
  CheckpointRecord,
  CliHandoffResult,
  EffortLevel,
  FolderVaultData,
  GeneratedImageResult,
  ImageProviderId,
  LocalDiscoveredSkill,
  MarketplacePluginItem,
  MaskedUserSecrets,
  MemoryRule,
  MessageAttachment,
  MessageCitation,
  ModelCatalogResponse,
  ModelRate,
  ProjectFolder,
  PromptTemplateDef,
  ProviderId,
  PublicUser,
  RecipeDef,
  RecipeRunStepOutput,
  RecipeStep,
  SecurityEvent,
  SkillDef,
  TonePreset,
  UsageSummary,
  UserPreferences,
  UserWorkspace,
  VaultDocMeta,
  VaultSearchHit,
  McpMarketplacePreset,
  McpTestResult,
  OAuthConnectorProvider,
  PublicConnectorStatus,
  PublicMcpServerConfig,
  WpBackupSummary,
  WpBuilderDetection,
  WorkspaceDocumentRecord,
} from './types.ts';

let csrfTokenMemory = '';

export function setCsrfToken(token: string | undefined): void {
  csrfTokenMemory = token ?? '';
}

export function getCsrfToken(): string {
  return csrfTokenMemory;
}

async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const method = (init.method || 'GET').toUpperCase();
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && csrfTokenMemory) {
    headers.set('X-Intensor-CSRF', csrfTokenMemory);
  }
  const res = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    headers,
  });

  const isJson = (res.headers.get('content-type') || '').includes('application/json');
  const payload = isJson ? await res.json() : null;

  if (!res.ok) {
    const errMsg =
      (payload && typeof payload === 'object' && 'error' in payload && String((payload as { error: unknown }).error)) ||
      `Request failed (${res.status})`;
    const error = new Error(errMsg) as Error & { status?: number; payload?: unknown };
    error.status = res.status;
    error.payload = payload;
    throw error;
  }

  return payload as T;
}

export interface StreamEventPayload {
  type: 'meta' | 'reasoning' | 'content' | 'tool_start' | 'tool_done' | 'citations' | 'warning' | 'checkpoint' | 'done' | 'error';
  delta?: string;
  provider?: ProviderId;
  model?: string;
  keySlot?: number;
  name?: string;
  argsPreview?: string;
  step?: number;
  durationMs?: number;
  citations?: MessageCitation[];
  message?: string | ChatMessage;
  threadTitle?: string;
  memories?: MemoryRule[];
  checkpointId?: string;
  threadCostUsd?: number;
  dailyExceeded?: boolean;
  monthlyExceeded?: boolean;
  error?: string;
}

export interface StreamChatParams {
  threadId: string;
  content: string;
  provider: ProviderId;
  model: string;
  effort?: EffortLevel;
  tone?: TonePreset;
  autoMode?: boolean;
  searchEnabled?: boolean;
  scrubPii?: boolean;
  architectMode?: boolean;
  planMode?: boolean;
  enableTools?: boolean;
  arenaGroupId?: string;
  skipUserAppend?: boolean;
  editFromMessageId?: string;
  resumeCheckpointId?: string;
  continueFromLast?: boolean;
  attachments?: MessageAttachment[];
  signal: AbortSignal;
  onEvent: (ev: StreamEventPayload) => void;
}

export async function streamChatRequest(params: StreamChatParams): Promise<void> {
  const { signal, onEvent, ...body } = params;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (csrfTokenMemory) headers['X-Intensor-CSRF'] = csrfTokenMemory;

  const res = await fetch('/api/chat/stream', {
    method: 'POST',
    credentials: 'same-origin',
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    let msg = `Stream failed (${res.status})`;
    try {
      const json = (await res.json()) as { error?: string };
      if (json.error) msg = json.error;
    } catch {
      // ignore non-json
    }
    throw new Error(msg);
  }

  const reader = res.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let nl: number;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (!raw) continue;
      try {
        onEvent(JSON.parse(raw) as StreamEventPayload);
      } catch {
        // skip malformed SSE event
      }
    }
  }
}

export const api = {
  getAuthStatus: () => apiRequest<AuthStatus>('/api/auth/status'),
  previewTotp: (email?: string) =>
    apiRequest<{ totpHandle: string; qrDataUrl: string; manualKey: string }>('/api/auth/totp-preview', {
      method: 'POST',
      body: JSON.stringify(email ? { email } : {}),
    }),
  setupAdmin: (data: {
    email: string;
    displayName: string;
    password: string;
    pin?: string;
    totpHandle?: string;
    totpCode?: string;
  }) =>
    apiRequest<{ user: PublicUser; csrfToken: string; recoveryCode: string }>('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  login: (data: { email: string; password?: string; pin?: string; totpCode?: string; recoveryCode?: string }) =>
    apiRequest<{ user: PublicUser; csrfToken: string; recoveryRotated?: boolean; newRecoveryCode?: string }>(
      '/api/auth/login',
      { method: 'POST', body: JSON.stringify(data) }
    ),
  logout: () => apiRequest<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  enableTotp: (totpHandle: string, totpCode: string) =>
    apiRequest<{ user: PublicUser }>('/api/auth/totp/enable', {
      method: 'POST',
      body: JSON.stringify({ totpHandle, totpCode }),
    }),

  // Dynamic model catalog
  getModels: () => apiRequest<ModelCatalogResponse>('/api/models'),
  syncModels: () => apiRequest<ModelCatalogResponse>('/api/models/sync', { method: 'POST' }),
  addCustomModel: (provider: ProviderId, id: string, name?: string) =>
    apiRequest<ModelCatalogResponse>('/api/models/custom', {
      method: 'POST',
      body: JSON.stringify({ provider, id, name }),
    }),
  removeCustomModel: (provider: ProviderId, id: string) =>
    apiRequest<ModelCatalogResponse>('/api/models/remove', {
      method: 'POST',
      body: JSON.stringify({ provider, id }),
    }),
  togglePinModel: (provider: ProviderId, id: string) =>
    apiRequest<ModelCatalogResponse & { pinned: boolean }>('/api/models/pin', {
      method: 'POST',
      body: JSON.stringify({ provider, id }),
    }),

  // Workspace & threads
  getWorkspace: () => apiRequest<{ workspace: UserWorkspace }>('/api/workspace'),
  savePreferences: (preferences: UserPreferences) =>
    apiRequest<{ preferences: UserPreferences }>('/api/workspace/preferences', {
      method: 'PUT',
      body: JSON.stringify(preferences),
    }),
  saveScratchpad: (text: string) =>
    apiRequest<{ ok: boolean }>('/api/workspace/scratchpad', {
      method: 'PUT',
      body: JSON.stringify({ text }),
    }),
  setLockedModel: (lockedCodingModel: { provider: ProviderId; model: string } | null) =>
    apiRequest<{ lockedCodingModel: { provider: ProviderId; model: string } | null }>('/api/workspace/locked-model', {
      method: 'PUT',
      body: JSON.stringify({ lockedCodingModel }),
    }),

  createFolder: (name: string, systemPrompt: string) =>
    apiRequest<{ folder: ProjectFolder }>('/api/folders', {
      method: 'POST',
      body: JSON.stringify({ name, systemPrompt }),
    }),
  updateFolder: (id: string, patch: { name?: string; systemPrompt?: string }) =>
    apiRequest<{ folder: ProjectFolder }>(`/api/folders/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteFolder: (id: string) =>
    apiRequest<{ ok: boolean }>(`/api/folders/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  addMemory: (text: string) =>
    apiRequest<{ memory: MemoryRule; memories: MemoryRule[] }>('/api/memory', {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),
  deleteMemory: (id: string) =>
    apiRequest<{ memories: MemoryRule[] }>(`/api/memory/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  createThread: (input: {
    title?: string;
    provider?: ProviderId;
    model?: string;
    systemPrompt?: string;
    folderId?: string | null;
  }) =>
    apiRequest<{ thread: ChatThread }>('/api/threads', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateThread: (
    id: string,
    input: {
      title?: string;
      provider?: ProviderId;
      model?: string;
      systemPrompt?: string;
      folderId?: string | null;
      pinned?: boolean;
      autoTitle?: boolean;
    }
  ) =>
    apiRequest<{ thread: ChatThread }>(`/api/threads/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),
  deleteThread: (id: string) =>
    apiRequest<{ ok: boolean }>(`/api/threads/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  bulkDeleteThreads: (ids: string[]) =>
    apiRequest<{ ok: boolean; threads: ChatThread[] }>('/api/threads/bulk-delete', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }),
  forkThread: (id: string, upToMessageId?: string) =>
    apiRequest<{ thread: ChatThread }>(`/api/threads/${encodeURIComponent(id)}/fork`, {
      method: 'POST',
      body: JSON.stringify(upToMessageId ? { upToMessageId } : {}),
    }),
  compactThread: (id: string) =>
    apiRequest<{ thread: ChatThread; compacted: boolean }>(`/api/threads/${encodeURIComponent(id)}/compact`, {
      method: 'POST',
    }),
  arenaKeepReply: (threadId: string, arenaGroupId: string, keepMessageId: string) =>
    apiRequest<{ thread: ChatThread }>(`/api/threads/${encodeURIComponent(threadId)}/arena-keep`, {
      method: 'POST',
      body: JSON.stringify({ arenaGroupId, keepMessageId }),
    }),

  getCheckpoints: (threadId: string) =>
    apiRequest<{ checkpoints: CheckpointRecord[] }>(`/api/checkpoints/${encodeURIComponent(threadId)}`),
  fetchUrl: (url: string, allowLocal = false) =>
    apiRequest<{ url: string; title: string; text: string }>('/api/fetch-url', {
      method: 'POST',
      body: JSON.stringify({ url, allowLocal }),
    }),
  webSearch: (query: string) =>
    apiRequest<{ citations: MessageCitation[] }>('/api/search', {
      method: 'POST',
      body: JSON.stringify({ query }),
    }),

  // Vault
  getVault: () => apiRequest<{ vault: MaskedUserSecrets }>('/api/vault'),
  saveVault: (input: Record<string, string | boolean | undefined>) =>
    apiRequest<{ vault: MaskedUserSecrets; catalogSynced?: boolean; modelCount?: number }>('/api/vault', {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  testUrl: (url: string, allowLocal: boolean) =>
    apiRequest<{ ok: boolean; status: number; url: string }>('/api/vault/test-url', {
      method: 'POST',
      body: JSON.stringify({ url, allowLocal }),
    }),

  // Documents & Restore
  parseDocument: (filename: string, base64: string) =>
    apiRequest<{ document: WorkspaceDocumentRecord }>('/api/documents/parse', {
      method: 'POST',
      body: JSON.stringify({ filename, base64 }),
    }),
  deleteDocument: (id: string) =>
    apiRequest<{ ok: boolean }>(`/api/documents/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  restoreWorkspace: (base64: string) =>
    apiRequest<{ workspace: UserWorkspace; skipped: number }>('/api/workspace/restore', {
      method: 'POST',
      body: JSON.stringify({ base64 }),
    }),

  // Admin
  listUsers: () => apiRequest<{ users: PublicUser[] }>('/api/admin/users'),
  createUser: (input: { email: string; displayName: string; password: string; role: 'admin' | 'member' }) =>
    apiRequest<{ user: PublicUser; recoveryCode: string }>('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  getSecurityLog: (limit = 40) =>
    apiRequest<{ events: SecurityEvent[] }>(`/api/admin/security-log?limit=${limit}`),

  // Watermark-Free Image Studio
  generateImage: (input: {
    prompt: string;
    provider: ImageProviderId;
    model?: string;
    width?: number;
    height?: number;
    seed?: number;
  }) =>
    apiRequest<GeneratedImageResult>('/api/images/generate', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  enhanceImagePrompt: (input: { prompt: string; provider: ProviderId; model: string }) =>
    apiRequest<{ enhanced: string }>('/api/images/enhance', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  // Hard-Policy Agents, Progressive Skills & Prompt Templates (/prompts)
  getAgentsStore: () => apiRequest<AgentsStoreData>('/api/agents'),
  getLocalSkills: () => apiRequest<{ localSkills: LocalDiscoveredSkill[] }>('/api/agents/local-skills'),
  importLocalSkills: (input: { id?: string; importAll?: boolean }) =>
    apiRequest<{ imported: number; store: AgentsStoreData; localSkills: LocalDiscoveredSkill[] }>(
      '/api/agents/local-skills/import',
      { method: 'POST', body: JSON.stringify(input) }
    ),
  getPluginMarketplace: () => apiRequest<{ items: MarketplacePluginItem[] }>('/api/agents/marketplace'),
  installMarketplacePlugin: (id: string) =>
    apiRequest<{ packName: string; installedAgents: number; installedSkills: number; store: AgentsStoreData }>(
      '/api/agents/marketplace/install',
      { method: 'POST', body: JSON.stringify({ id }) }
    ),
  importAgentsFromGitHub: (url: string, packName?: string) =>
    apiRequest<{ packName: string; installedAgents: number; installedSkills: number; store: AgentsStoreData }>(
      '/api/agents/import/github',
      { method: 'POST', body: JSON.stringify(packName ? { url, packName } : { url }) }
    ),
  importAgentsFromUpload: (filename: string, base64: string, packName?: string) =>
    apiRequest<{
      packName: string;
      skipped: number;
      installedAgents: number;
      installedSkills: number;
      store: AgentsStoreData;
    }>('/api/agents/import/upload', {
      method: 'POST',
      body: JSON.stringify(packName ? { filename, base64, packName } : { filename, base64 }),
    }),
  saveAgent: (input: {
    id?: string;
    name: string;
    description: string;
    instructions: string;
    packName?: string;
    active?: boolean;
    policy?: AgentPolicy;
  }) =>
    apiRequest<{ agent: AgentDef; store: AgentsStoreData }>('/api/agents/agent', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  deleteAgent: (id: string) =>
    apiRequest<{ store: AgentsStoreData }>(`/api/agents/agent/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  saveSkill: (input: {
    id?: string;
    name: string;
    description: string;
    content: string;
    packName?: string;
    triggers?: string[];
    active?: boolean;
  }) =>
    apiRequest<{ skill: SkillDef; store: AgentsStoreData }>('/api/agents/skill', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  toggleSkillActive: (id: string, active: boolean) =>
    apiRequest<{ skill: SkillDef; store: AgentsStoreData }>(`/api/agents/skill/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ active }),
    }),
  deleteSkill: (id: string) =>
    apiRequest<{ store: AgentsStoreData }>(`/api/agents/skill/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  deleteAgentPack: (packName: string) =>
    apiRequest<{ store: AgentsStoreData }>(`/api/agents/pack/${encodeURIComponent(packName)}`, { method: 'DELETE' }),
  savePromptTemplate: (input: { id?: string; title: string; category: string; template: string }) =>
    apiRequest<{ prompt: PromptTemplateDef; store: AgentsStoreData }>('/api/prompts', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  deletePromptTemplate: (id: string) =>
    apiRequest<{ store: AgentsStoreData }>(`/api/prompts/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // Local Knowledge Vault (BM25/TF-IDF RAG)
  getKnowledgeVault: () => apiRequest<{ folders: FolderVaultData[] }>('/api/knowledge-vault'),
  uploadVaultDoc: (folder: string, filename: string, base64: string) =>
    apiRequest<{ doc: VaultDocMeta; folders: FolderVaultData[] }>('/api/knowledge-vault/upload', {
      method: 'POST',
      body: JSON.stringify({ folder, filename, base64 }),
    }),
  deleteVaultDoc: (folder: string, docId: string) =>
    apiRequest<{ folders: FolderVaultData[] }>(
      `/api/knowledge-vault/${encodeURIComponent(folder)}/${encodeURIComponent(docId)}`,
      { method: 'DELETE' }
    ),
  queryKnowledgeVault: (query: string, folder?: string) =>
    apiRequest<{ hits: VaultSearchHit[] }>('/api/knowledge-vault/query', {
      method: 'POST',
      body: JSON.stringify(folder ? { query, folder } : { query }),
    }),

  // Saved Recipes
  getRecipes: () => apiRequest<{ version: 1; recipes: RecipeDef[]; updatedAt: string }>('/api/recipes'),
  saveRecipe: (input: {
    id?: string;
    name: string;
    description: string;
    steps: Array<Omit<RecipeStep, 'id'> & { id?: string }>;
  }) =>
    apiRequest<{ recipe: RecipeDef; store: { version: 1; recipes: RecipeDef[]; updatedAt: string } }>('/api/recipes', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  deleteRecipe: (id: string) =>
    apiRequest<{ store: { version: 1; recipes: RecipeDef[]; updatedAt: string } }>(
      `/api/recipes/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    ),
  runRecipe: (id: string, input: { input: string; provider: ProviderId; model: string }) =>
    apiRequest<{ recipeId: string; recipeName: string; stepOutputs: RecipeRunStepOutput[]; finalOutput: string }>(
      `/api/recipes/${encodeURIComponent(id)}/run`,
      { method: 'POST', body: JSON.stringify(input) }
    ),

  // Usage & Budget
  getUsage: () => apiRequest<UsageSummary>('/api/usage'),
  updateUsageRates: (rates: Record<string, ModelRate>) =>
    apiRequest<UsageSummary>('/api/usage/rates', { method: 'PUT', body: JSON.stringify({ rates }) }),
  updateUsageBudget: (budget: { dailyUsdLimit: number; monthlyUsdLimit: number }) =>
    apiRequest<UsageSummary>('/api/usage/budget', { method: 'PUT', body: JSON.stringify(budget) }),

  // Real esbuild Sandbox Transpiler
  transpileSandbox: (code: string, language: string) =>
    apiRequest<{ code: string; compiler: string }>('/api/sandbox/transpile', {
      method: 'POST',
      body: JSON.stringify({ code, language }),
    }),

  // Shared Brain CLI Handoff
  createCliHandoff: (threadId: string) =>
    apiRequest<CliHandoffResult>('/api/cli/handoff', { method: 'POST', body: JSON.stringify({ threadId }) }),

  // Pruned Models & App Mode B Toggle
  restorePrunedModel: (provider: ProviderId, id: string) =>
    apiRequest<ModelCatalogResponse>('/api/models/restore-pruned', {
      method: 'POST',
      body: JSON.stringify({ provider, id }),
    }),
  getAppSettings: () => apiRequest<{ modeBEnabled: boolean }>('/api/settings/app'),
  updateAppSettings: (modeBEnabled: boolean) =>
    apiRequest<{ modeBEnabled: boolean }>('/api/settings/app', {
      method: 'PATCH',
      body: JSON.stringify({ modeBEnabled }),
    }),

  // Dual-Transport MCP & Marketplace
  getMcpPresets: () => apiRequest<{ presets: McpMarketplacePreset[] }>('/api/mcp/presets'),
  getMcpServers: () => apiRequest<{ servers: PublicMcpServerConfig[] }>('/api/mcp/servers'),
  saveMcpServer: (input: {
    id?: string;
    presetId?: string;
    name: string;
    description?: string;
    transport: 'stdio' | 'http' | 'sse' | 'builtin';
    enabled?: boolean;
    command?: string;
    args?: string[];
    url?: string;
    allowLocal?: boolean;
    authType?: 'none' | 'bearer' | 'basic';
    authToken?: string;
    clearAuthToken?: boolean;
  }) =>
    apiRequest<{ server: PublicMcpServerConfig; servers: PublicMcpServerConfig[] }>('/api/mcp/servers', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateMcpServer: (id: string, input: Record<string, unknown>) =>
    apiRequest<{ server: PublicMcpServerConfig; servers: PublicMcpServerConfig[] }>(
      `/api/mcp/servers/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify(input) }
    ),
  deleteMcpServer: (id: string) =>
    apiRequest<{ ok: boolean; servers: PublicMcpServerConfig[] }>(
      `/api/mcp/servers/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    ),
  testMcpServers: (serverId?: string) =>
    apiRequest<{ results: McpTestResult[] }>('/api/mcp/test', {
      method: 'POST',
      body: JSON.stringify(serverId ? { serverId } : {}),
    }),

  // Built-In Zero-Plugin WordPress Bridge
  testWordPressBridge: (input?: { url?: string; username?: string; appPassword?: string; allowLocal?: boolean }) =>
    apiRequest<{ detected: WpBuilderDetection; tools: string[] }>('/api/wp/test', {
      method: 'POST',
      body: JSON.stringify(input ?? {}),
    }),
  getWpBackups: (pageId?: number) =>
    apiRequest<{ backups: WpBackupSummary[] }>(pageId ? `/api/wp/backups?pageId=${pageId}` : '/api/wp/backups'),
  restoreWpBackup: (backupId: string) =>
    apiRequest<{ ok?: boolean; error?: string; pageId?: number }>('/api/wp/backups/restore', {
      method: 'POST',
      body: JSON.stringify({ backupId }),
    }),

  // Google Workspace & Microsoft 365 OAuth Connectors
  getConnectors: () => apiRequest<{ connectors: PublicConnectorStatus[] }>('/api/connectors'),
  saveConnectorConfig: (
    provider: OAuthConnectorProvider,
    input: { clientId?: string; clientSecret?: string; redirectUri?: string; clearSecret?: boolean }
  ) =>
    apiRequest<{ connectors: PublicConnectorStatus[] }>(`/api/connectors/${provider}/config`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  startConnectorOAuth: (provider: OAuthConnectorProvider) =>
    apiRequest<{ authUrl: string }>(`/api/connectors/${provider}/start`, { method: 'POST' }),
  disconnectConnector: (provider: OAuthConnectorProvider) =>
    apiRequest<{ connectors: PublicConnectorStatus[] }>(`/api/connectors/${provider}`, { method: 'DELETE' }),
};

export async function downloadProtectedFile(url: string, fallbackFilename: string): Promise<void> {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) {
    let message = `Download failed (${res.status})`;
    try {
      const json = (await res.json()) as { error?: string };
      if (json.error) message = json.error;
    } catch {
      // ignore
    }
    throw new Error(message);
  }
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = fallbackFilename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}
