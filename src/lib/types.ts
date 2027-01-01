export type UserRole = 'admin' | 'member';
export type ProviderId = 'nvidia' | 'huggingface' | 'openai' | 'anthropic' | 'gemini' | 'custom';
export type ThemeMode = 'dark' | 'light';
export type FontScale = 'S' | 'M' | 'L';
export type WorkspaceTab = 'chat' | 'documents' | 'motion' | 'image' | 'agents' | 'prompts' | 'recipes' | 'usage' | 'vault' | 'guide';
export type EffortLevel = 'low' | 'med' | 'high';
export type TonePreset = 'default' | 'technical' | 'executive' | 'seo' | 'concise';

export interface PublicUser {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  hasPin: boolean;
  totpEnabled: boolean;
  createdAt: string;
  lastLoginAt?: string;
}

export interface AuthStatus {
  claimed: boolean;
  defaultEmail: string;
  authenticated: boolean;
  user?: PublicUser;
  csrfToken?: string;
}

export interface CatalogModel {
  id: string;
  name: string;
  provider: ProviderId;
  kind: 'chat' | 'image';
  isNew: boolean;
  isPinned: boolean;
  isCustom: boolean;
  firstSeenAt: string;
}

export interface PrunedModelEntry {
  provider: string;
  id: string;
  reason: string;
  prunedAt: string;
}

export interface ModelCatalogResponse {
  models: CatalogModel[];
  imageModels: CatalogModel[];
  configuredProviders: ProviderId[];
  lastSyncedAt: string | null;
  syncErrors?: Record<string, string>;
  prunedModels?: PrunedModelEntry[];
}

export interface MessageCitation {
  index: number;
  title: string;
  url: string;
  snippet: string;
  source: string;
}

export interface MessageToolEvent {
  name: string;
  step: number;
  status: 'running' | 'done';
  argsPreview?: string;
  durationMs?: number;
}

export interface MessageMetrics {
  latencyMs: number;
  ttftMs: number;
  outputTokens: number;
  tokPerSec: number;
  estimatedCostUsd: number;
}

export interface MessageAttachment {
  name: string;
  mimeType: string;
  dataUrl: string;
  kind: 'image' | 'text';
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  reasoning?: string;
  promotedReasoning?: boolean;
  provider?: ProviderId;
  model?: string;
  citations?: MessageCitation[];
  toolEvents?: MessageToolEvent[];
  metrics?: MessageMetrics;
  arenaGroupId?: string;
  attachments?: MessageAttachment[];
  checkpointId?: string;
  createdAt: string;
}

export interface ProjectFolder {
  id: string;
  name: string;
  systemPrompt: string;
  createdAt: string;
}

export interface MemoryRule {
  id: string;
  text: string;
  createdAt: string;
}

export interface CheckpointRecord {
  id: string;
  threadId: string;
  partialContent: string;
  partialReasoning: string;
  provider: ProviderId;
  model: string;
  createdAt: string;
}

export interface ChatThread {
  id: string;
  title: string;
  provider: ProviderId;
  model: string;
  systemPrompt: string;
  folderId?: string | null;
  pinned?: boolean;
  autoTitle?: boolean;
  messages: ChatMessage[];
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceDocumentRecord {
  id: string;
  name: string;
  kind: 'docx' | 'yaml' | 'md' | 'txt';
  sizeBytes: number;
  preview: string;
  createdAt: string;
}

export interface UserPreferences {
  theme: ThemeMode;
  fontScale: FontScale;
  defaultProvider: ProviderId;
  defaultModel: string;
  defaultEffort?: EffortLevel;
  defaultTone?: TonePreset;
  autoTitle?: boolean;
  enterToSend?: boolean;
}

export interface UserWorkspace {
  version: 1;
  threads: ChatThread[];
  folders: ProjectFolder[];
  memories: MemoryRule[];
  checkpoints: Record<string, CheckpointRecord[]>;
  scratchpad: string;
  lockedCodingModel: { provider: ProviderId; model: string } | null;
  documents: WorkspaceDocumentRecord[];
  preferences: UserPreferences;
  updatedAt: string;
}

export interface MaskedUserSecrets {
  nvidiaApiKey: string;
  hasNvidiaApiKey: boolean;
  nvidiaApiKey2: string;
  hasNvidiaApiKey2: boolean;
  nvidiaApiKey3: string;
  hasNvidiaApiKey3: boolean;
  envNvidiaCount: number;
  geminiApiKey: string;
  hasGeminiApiKey: boolean;
  openaiApiKey: string;
  hasOpenaiApiKey: boolean;
  anthropicApiKey: string;
  hasAnthropicApiKey: boolean;
  customLlmUrl: string;
  customLlmApiKey: string;
  hasCustomLlmApiKey: boolean;
  customLlmModel: string;
  customLlmAllowLocal: boolean;
  searxngUrl: string;
  searxngAllowLocal: boolean;
  hasGoogleSearchKey: boolean;
  googleSearchCx: string;
  hasBingApiKey: boolean;
  hasBraveApiKey: boolean;
  hasTavilyApiKey: boolean;
  wordpressUrl: string;
  wordpressUser: string;
  hasWordpressAppPassword: boolean;
  wordpressAllowLocal: boolean;
  hasHfApiKey: boolean;
  hfModel: string;
  hasCfAccountId: boolean;
  cfAccountId: string;
  hasCfApiToken: boolean;
  hasTogetherApiKey: boolean;
  serverGeminiConfigured: boolean;
  serverOpenAiConfigured: boolean;
  serverAnthropicConfigured: boolean;
  updatedAt: string | null;
}

export interface SecurityEvent {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  event: string;
  actorId?: string;
  ip?: string;
  details?: Record<string, unknown>;
}

// --- Studio Suite, Agents/Skills/Prompts, Knowledge Vault, Recipes, Usage, CLI Handoff ---
export type ImageProviderId = 'huggingface' | 'cloudflare' | 'together' | 'pollinations';

export interface GeneratedImageResult {
  provider: ImageProviderId;
  model: string;
  prompt: string;
  dataUrl: string;
  watermarkFree: boolean;
}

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
}

export interface VaultDocMeta {
  id: string;
  name: string;
  folder: string;
  sizeBytes: number;
  chunkCount: number;
  createdAt: string;
}

export interface FolderVaultData {
  version: 1;
  folder: string;
  docs: VaultDocMeta[];
  chunks: Array<{ id: string; docId: string; docName: string; index: number; text: string }>;
  updatedAt: string;
}

export interface VaultSearchHit {
  citationIndex: number;
  docId: string;
  docName: string;
  chunkIndex: number;
  score: number;
  text: string;
}

export type RecipeAction = 'none' | 'export_md' | 'wp_draft';

export interface RecipeStep {
  id: string;
  title: string;
  promptTemplate: string;
  providerOverride?: ProviderId;
  modelOverride?: string;
  searchEnabled?: boolean;
  enableTools?: boolean;
  action?: RecipeAction;
}

export interface RecipeDef {
  id: string;
  name: string;
  description: string;
  steps: RecipeStep[];
  createdAt: string;
  updatedAt: string;
}

export interface RecipeRunStepOutput {
  stepId: string;
  title: string;
  output: string;
  action?: string;
  wpDraftUrl?: string;
}

export interface ModelRate {
  inputPer1M: number;
  outputPer1M: number;
}

export interface UsageSummary {
  rates: Record<string, ModelRate>;
  budget: { dailyUsdLimit: number; monthlyUsdLimit: number };
  dailyUsd: number;
  monthlyUsd: number;
  dailyExceeded: boolean;
  monthlyExceeded: boolean;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCalls: number;
  byProvider: Record<string, { inputTokens: number; outputTokens: number; costUsd: number; calls: number }>;
  byModel: Array<{ provider: string; model: string; inputTokens: number; outputTokens: number; costUsd: number; calls: number }>;
  byThread: Record<string, number>;
}

export interface CliHandoffResult {
  command: string;
  handoff: {
    version: string;
    threadId: string;
    userId: string;
    title: string;
    provider: ProviderId;
    model: string;
    memoryCount: number;
    activeSkills: number;
    mcpTools: string[];
    updatedAt: string;
  };
}

// --- Differentiator 5: Dual-Transport MCP, WP Bridge & OAuth Connectors ---
export type McpTransportType = 'stdio' | 'http' | 'sse' | 'builtin';
export type McpAuthType = 'none' | 'bearer' | 'basic';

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

export interface WpBuilderDetection {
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
}

export interface WpBackupSummary {
  backupId: string;
  pageId: number;
  title: string;
  reason: string;
  createdAt: string;
}

export type OAuthConnectorProvider = 'google' | 'microsoft';

export interface PublicConnectorStatus {
  provider: OAuthConnectorProvider;
  label: string;
  services: string[];
  configured: boolean;
  connected: boolean;
  hasClientSecret: boolean;
  clientId: string;
  redirectUri: string;
  accountEmail?: string;
  scopes: string[];
  connectedAt?: string;
  expiresAt?: string;
}

