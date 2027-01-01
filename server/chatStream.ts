import { safeFetch } from './ssrf.ts';
import { guardIdle, isToolSchemaError, mergeToolDelta, sanitizeTools, toAssistantToolCalls } from './llmHarness.ts';
import {
  isReasoningModel,
  nvidiaPool,
  pruneRetiredModel,
  type ChatProviderId,
  type ProviderCredentials,
} from './modelCatalog.ts';

export interface StreamMessageInput {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  tool_call_id?: string;
  attachments?: Array<{ name: string; mimeType: string; dataUrl: string; kind: 'image' | 'text' }>;
}

export interface StreamToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export type StreamEvent =
  | { type: 'meta'; provider: ChatProviderId; model: string; keySlot?: number }
  | { type: 'reasoning'; delta: string }
  | { type: 'content'; delta: string }
  | { type: 'tool_start'; name: string; argsPreview: string; step: number }
  | { type: 'tool_done'; name: string; step: number; durationMs: number }
  | { type: 'warning'; message: string }
  | {
      type: 'done';
      content: string;
      reasoning: string;
      promotedReasoning: boolean;
      latencyMs: number;
      ttftMs: number;
      outputTokens: number;
      tokPerSec: number;
      estimatedCostUsd: number;
      provider: ChatProviderId;
      model: string;
    };

export interface StreamRequest {
  provider: ChatProviderId;
  model: string;
  systemPrompt: string;
  messages: StreamMessageInput[];
  creds: ProviderCredentials;
  temperature?: number;
  maxTokens?: number;
  effort?: 'low' | 'med' | 'high';
  tools?: StreamToolDefinition[];
  executeTool?: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<string>;
  signal: AbortSignal;
  onEvent: (event: StreamEvent) => void;
}

/**
 * Pure parser that splits inline <think>...</think> blocks from answer text.
 */
export function splitInlineThinkBlocks(rawText: string): { content: string; reasoning: string } {
  if (!rawText) return { content: '', reasoning: '' };
  const thinkParts: string[] = [];
  const cleaned = rawText.replace(/<think>([\s\S]*?)<\/think>/gi, (_match, inner: string) => {
    if (inner.trim()) thinkParts.push(inner.trim());
    return '';
  });
  // Handle unclosed trailing <think> tag during streaming/interruption
  const unclosedIdx = cleaned.toLowerCase().indexOf('<think>');
  if (unclosedIdx >= 0) {
    const tail = cleaned.slice(unclosedIdx + 7).trim();
    if (tail) thinkParts.push(tail);
    return {
      content: cleaned.slice(0, unclosedIdx).trim(),
      reasoning: thinkParts.join('\n\n'),
    };
  }
  return {
    content: cleaned.trim(),
    reasoning: thinkParts.join('\n\n'),
  };
}

/**
 * If assistant content is empty/whitespace (e.g. z-ai/glm-5.3-flash), promote reasoning text so replies never render blank.
 */
export function finalizeAssistantOutput(content: string, reasoning: string): {
  content: string;
  reasoning: string;
  promotedReasoning: boolean;
} {
  const split = splitInlineThinkBlocks(content);
  const mergedReasoning = [reasoning.trim(), split.reasoning.trim()].filter(Boolean).join('\n\n');
  if (!split.content.trim() && mergedReasoning) {
    return {
      content: mergedReasoning,
      reasoning: mergedReasoning,
      promotedReasoning: true,
    };
  }
  return {
    content: split.content,
    reasoning: mergedReasoning,
    promotedReasoning: false,
  };
}

/**
 * Builds OpenAI-compatible payload parameters, respecting o1/o3/o4/gpt-5 requirements
 * (uses max_completion_tokens and omits temperature).
 */
export function buildOpenAiCompatParams(input: {
  model: string;
  messages: unknown[];
  stream: boolean;
  temperature?: number;
  maxTokens?: number;
  effort?: 'low' | 'med' | 'high';
  tools?: StreamToolDefinition[];
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: input.model,
    messages: input.messages,
    stream: input.stream,
  };

  const maxTok = input.maxTokens ?? 4096;
  if (isReasoningModel(input.model)) {
    body.max_completion_tokens = maxTok;
    if (input.effort) {
      body.reasoning_effort = input.effort === 'med' ? 'medium' : input.effort;
    }
    // Intentionally omit temperature for o1/o3/o4/gpt-5
  } else {
    body.max_tokens = maxTok;
    if (typeof input.temperature === 'number') {
      body.temperature = input.temperature;
    }
  }

  if (/glm-5/i.test(input.model)) {
    body.chat_template_kwargs = { clear_thinking: true };
    if (input.effort) body.reasoning_effort = input.effort === 'low' ? 'low' : 'high';
  }
  if (input.tools && input.tools.length > 0) {
    body.tools = input.tools;
  }

  return body;
}

function estimateCostUsd(provider: ChatProviderId, model: string, outputTokens: number, inputChars: number): number {
  const inputTokens = Math.ceil(inputChars / 4);
  if (provider === 'nvidia' || provider === 'huggingface' || provider === 'custom') return 0;
  const lower = model.toLowerCase();
  let inRate = 1.0; // per 1M tokens
  let outRate = 3.0;
  if (lower.includes('flash') || lower.includes('mini') || lower.includes('haiku')) {
    inRate = 0.15;
    outRate = 0.6;
  } else if (lower.includes('opus') || lower.includes('o1')) {
    inRate = 15.0;
    outRate = 60.0;
  } else if (lower.includes('sonnet') || lower.includes('gpt-4o')) {
    inRate = 3.0;
    outRate = 12.0;
  }
  return Number(((inputTokens * inRate + outputTokens * outRate) / 1_000_000).toFixed(6));
}

function appendTextAttachments(content: string, attachments?: StreamMessageInput['attachments']): string {
  const textAtts = (attachments ?? []).filter((a) => a.kind === 'text');
  if (textAtts.length === 0) return content;
  const blocks = textAtts.map((a) => `[Attached file: ${a.name}]\n\`\`\`\n${a.dataUrl.slice(0, 18000)}\n\`\`\``);
  return `${content}\n\n${blocks.join('\n\n')}`.trim();
}

function formatOpenAiMessages(systemPrompt: string, messages: StreamMessageInput[]): unknown[] {
  const out: unknown[] = [];
  if (systemPrompt.trim()) {
    out.push({ role: 'system', content: systemPrompt.trim() });
  }
  for (const m of messages) {
    if (m.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: m.tool_call_id || 'tool_0',
        content: m.content,
      });
      continue;
    }
    const textWithFiles = appendTextAttachments(m.content, m.attachments);
    if (m.attachments && m.attachments.some((a) => a.kind === 'image')) {
      const parts: unknown[] = [{ type: 'text', text: textWithFiles }];
      for (const att of m.attachments) {
        if (att.kind === 'image' && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(att.dataUrl)) {
          parts.push({ type: 'image_url', image_url: { url: att.dataUrl } });
        }
      }
      out.push({ role: m.role, content: parts });
    } else {
      out.push({ role: m.role, content: textWithFiles });
    }
  }
  return out;
}

interface ParsedToolCallDelta {
  id: string;
  name: string;
  arguments: string;
}

async function consumeOpenAiSse(
  res: Response,
  onContent: (d: string) => void,
  onReasoning: (d: string) => void
): Promise<{ content: string; reasoning: string; toolCalls: ParsedToolCallDelta[] }> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('text/event-stream')) {
    // Non-streaming JSON fallback
    const json = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string;
          reasoning_content?: string;
          reasoning?: string;
          tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
        };
      }>;
    };
    const msg = json.choices?.[0]?.message;
    const content = msg?.content || '';
    const reasoning = msg?.reasoning_content || msg?.reasoning || '';
    if (reasoning) onReasoning(reasoning);
    if (content) onContent(content);
    const toolCalls: ParsedToolCallDelta[] = (msg?.tool_calls ?? []).map((tc, i) => ({
      id: tc.id || `call_${i}`,
      name: tc.function?.name || '',
      arguments: tc.function?.arguments || '{}',
    }));
    return { content, reasoning, toolCalls };
  }

  const reader = res.body?.getReader();
  if (!reader) return { content: '', reasoning: '', toolCalls: [] };

  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  const toolCallMap = new Map<number, ParsedToolCallDelta>();

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let nlIdx: number;
    while ((nlIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      try {
        const parsed = JSON.parse(data) as {
          choices?: Array<{
            delta?: {
              content?: string | null;
              reasoning_content?: string | null;
              reasoning?: string | null;
              tool_calls?: Array<{
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
          }>;
        };
        const delta = parsed.choices?.[0]?.delta;
        if (!delta) continue;
        const rText = delta.reasoning_content ?? delta.reasoning;
        if (typeof rText === 'string' && rText.length > 0) {
          reasoning += rText;
          onReasoning(rText);
        }
        if (typeof delta.content === 'string' && delta.content.length > 0) {
          content += delta.content;
          onContent(delta.content);
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) mergeToolDelta(toolCallMap, tc);
        }
      } catch {
        // skip malformed SSE chunk
      }
    }
  }

  return {
    content,
    reasoning,
    toolCalls: Array.from(toolCallMap.values()).filter((tc) => tc.name),
  };
}

/**
 * Precision multi-provider streaming engine:
 * - Zero silent fallback from Gemini to NVIDIA.
 * - NVIDIA 40 RPM pacer + round-robin multi-key pool + Retry-After.
 * - Auto-retry without tools on HTTP 400/422.
 * - Fallback to stream:false when streaming unsupported.
 * - 10-step MCP tool loop (60s timeout) with forced final synthesis (tools omitted).
 */
export async function streamChatCompletion(req: StreamRequest): Promise<void> {
  const startedAt = Date.now();
  let ttftMs = 0;
  let totalContent = '';
  let totalReasoning = '';
  const inputChars = req.messages.reduce((sum, m) => sum + (m.content?.length || 0), 0) + req.systemPrompt.length;

  const emitContent = (delta: string) => {
    if (!ttftMs) ttftMs = Date.now() - startedAt;
    totalContent += delta;
    req.onEvent({ type: 'content', delta });
  };
  const emitReasoning = (delta: string) => {
    if (!ttftMs) ttftMs = Date.now() - startedAt;
    totalReasoning += delta;
    req.onEvent({ type: 'reasoning', delta });
  };

  // --- OpenAI-compatible path: NVIDIA NIM Pool, OpenAI, Custom ---
  let endpoint = '';
  let keyCandidates: Array<{ key: string; slot: number }> = [];
  let allowLocal = false;

  if (req.provider === 'nvidia') {
    if (req.creds.nvidiaKeys.length === 0) {
      throw new Error('No NVIDIA NIM API key configured. Add NVIDIA_API_KEY in Vault & Sharing or .env.');
    }
    endpoint = 'https://integrate.api.nvidia.com/v1/chat/completions';
    const ordered = nvidiaPool.selectOrder(req.creds.nvidiaKeys);
    keyCandidates = ordered.map((key, idx) => ({ key, slot: idx + 1 }));
  } else if (req.provider === 'huggingface') {
    if (!req.creds.hfApiKey) {
      throw new Error('Hugging Face token is not configured. Add HF_TOKEN in Settings -> Providers & Keys or .env.');
    }
    endpoint = 'https://router.huggingface.co/v1/chat/completions';
    keyCandidates = [{ key: req.creds.hfApiKey, slot: 1 }];
  } else if (req.provider === 'gemini') {
    if (!req.creds.geminiApiKey?.trim()) {
      throw new Error('Google Gemini API key is not configured. Add GEMINI_API_KEY in Vault & Sharing or .env (Intensor never silently falls through to another provider).');
    }
    endpoint = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
    keyCandidates = [{ key: req.creds.geminiApiKey.trim(), slot: 1 }];
  } else if (req.provider === 'anthropic') {
    if (!req.creds.anthropicApiKey?.trim()) {
      throw new Error('Anthropic API key is not configured. Add it in Vault & Sharing.');
    }
    endpoint = 'https://api.anthropic.com/v1/chat/completions';
    keyCandidates = [{ key: req.creds.anthropicApiKey.trim(), slot: 1 }];
  } else if (req.provider === 'openai') {
    if (!req.creds.openaiApiKey) {
      throw new Error('OpenAI API key is not configured. Add it in Vault & Sharing.');
    }
    endpoint = 'https://api.openai.com/v1/chat/completions';
    keyCandidates = [{ key: req.creds.openaiApiKey, slot: 1 }];
  } else {
    const base = req.creds.customLlmUrl?.trim();
    if (!base) {
      throw new Error('Custom LLM URL is not configured. Add it in Vault & Sharing.');
    }
    const norm = base.replace(/\/+$/, '');
    endpoint = norm.endsWith('/chat/completions')
      ? norm
      : norm.endsWith('/v1')
        ? `${norm}/chat/completions`
        : `${norm}/v1/chat/completions`;
    allowLocal = Boolean(req.creds.customLlmAllowLocal);
    keyCandidates = [{ key: req.creds.customLlmApiKey?.trim() || '', slot: 1 }];
  }

  const conversation = formatOpenAiMessages(req.systemPrompt, req.messages);
  let activeTools = req.tools && req.tools.length > 0 ? req.tools : undefined;
  let useStreaming = true;
  let lastToolCallEnded = false;

  const MAX_TOOL_STEPS = 10;

  async function callOnce(allowTools: boolean): Promise<{
    content: string;
    reasoning: string;
    toolCalls: ParsedToolCallDelta[];
  }> {
    let lastError: Error | null = null;
    for (const candidate of keyCandidates) {
      if (req.signal.aborted) throw new Error('Stream aborted');
      if (req.provider === 'nvidia') {
        await nvidiaPool.waitForSlot(candidate.key, req.signal);
        req.onEvent({ type: 'meta', provider: req.provider, model: req.model, keySlot: candidate.slot });
      } else {
        req.onEvent({ type: 'meta', provider: req.provider, model: req.model });
      }

      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (candidate.key) headers.Authorization = `Bearer ${candidate.key}`;

      const body = buildOpenAiCompatParams({
        model: req.model,
        messages: conversation,
        stream: useStreaming,
        temperature: req.temperature,
        maxTokens: req.maxTokens,
        effort: req.effort,
        tools: allowTools ? sanitizeTools(req.provider, activeTools) : undefined,
      });

      const headerAbort = new AbortController();
      const headerTimer = setTimeout(() => {
        headerAbort.abort(new Error(`${req.provider}/${req.model} did not respond within 90s (upstream may be overloaded).`));
      }, 90000);
      let res: Response;
      try {
        res = await safeFetch(endpoint, {
          method: 'POST',
          allowLocal,
          timeoutMs: 180000,
          signal: AbortSignal.any([req.signal, headerAbort.signal]),
          headers,
          body: JSON.stringify(body),
        });
      } finally {
        clearTimeout(headerTimer);
      }

      if (res.status === 429 && req.provider === 'nvidia') {
        nvidiaPool.markRetryAfter(candidate.key, res.headers.get('retry-after'));
        lastError = new Error('NVIDIA NIM rate limit (429), rotating to next key');
        continue;
      }

      if ((res.status === 400 || res.status === 422) && allowTools && activeTools && isToolSchemaError(await res.clone().text().catch(() => ''))) {
        req.onEvent({ type: 'warning', message: 'Model rejected tool definitions; retrying without tools.' });
        activeTools = undefined;
        return callOnce(false);
      }

      if ((res.status === 400 || res.status === 422) && useStreaming) {
        const text = await res.text().catch(() => '');
        if (/stream/i.test(text)) {
          useStreaming = false;
          req.onEvent({ type: 'warning', message: 'Streaming unsupported; falling back to non-streaming mode.' });
          return callOnce(allowTools);
        }
        throw new Error(`${req.provider} error (${res.status}): ${text.slice(0, 220)}`);
      }

      if (!res.ok) {
        pruneRetiredModel(req.provider, req.model, res.status);
        const text = await res.text().catch(() => '');
        lastError = new Error(`${req.provider} error (${res.status}): ${text.slice(0, 220)}`);
        if (req.provider === 'nvidia' && (res.status >= 500 || res.status === 401)) {
          continue;
        }
        throw lastError;
      }

      return consumeOpenAiSse(guardIdle(res), emitContent, emitReasoning);
    }

    throw lastError ?? new Error(`All configured ${req.provider} keys failed.`);
  }

  for (let step = 1; step <= MAX_TOOL_STEPS; step++) {
    const turn = await callOnce(Boolean(activeTools));
    if (turn.toolCalls.length === 0 || !req.executeTool) {
      lastToolCallEnded = false;
      break;
    }

    lastToolCallEnded = true;
    conversation.push({
      role: 'assistant',
      content: turn.content || '',
      tool_calls: toAssistantToolCalls(turn.toolCalls),
    });

    for (const tc of turn.toolCalls) {
      const tStart = Date.now();
      req.onEvent({
        type: 'tool_start',
        name: tc.name,
        argsPreview: tc.arguments.slice(0, 120),
        step,
      });
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = JSON.parse(tc.arguments || '{}') as Record<string, unknown>;
      } catch {
        parsedArgs = {};
      }
      const toolTimeout = AbortSignal.timeout(60000);
      const toolSignal = AbortSignal.any([req.signal, toolTimeout]);
      let toolResult = '';
      try {
        toolResult = await req.executeTool(tc.name, parsedArgs, toolSignal);
      } catch (err: unknown) {
        toolResult = JSON.stringify({ error: err instanceof Error ? err.message : 'Tool execution failed' });
      }
      req.onEvent({
        type: 'tool_done',
        name: tc.name,
        step,
        durationMs: Date.now() - tStart,
      });
      conversation.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: toolResult.slice(0, 8000),
      });
    }
  }

  // Forced final synthesis call (tools omitted) if the 10-step MCP loop ended on a tool call
  if (lastToolCallEnded) {
    conversation.push({
      role: 'user',
      content: 'Synthesize a complete final answer using the tool outputs above.',
    });
    await callOnce(false);
  }

  const finalized = finalizeAssistantOutput(totalContent, totalReasoning);
  if (!finalized.content.trim()) {
    throw new Error(`${req.provider}/${req.model} returned an empty response. Try another synced model (e.g. nvidia/nemotron-3.5-super-vl-120b-a12b or qwen/qwen4-35b-a3b).`);
  }
  const latencyMs = Date.now() - startedAt;
  const outputTokens = Math.max(1, Math.ceil((finalized.content.length + finalized.reasoning.length) / 4));

  req.onEvent({
    type: 'done',
    ...finalized,
    latencyMs,
    ttftMs: ttftMs || latencyMs,
    outputTokens,
    tokPerSec: Number(((outputTokens / Math.max(100, latencyMs)) * 1000).toFixed(1)),
    estimatedCostUsd: estimateCostUsd(req.provider, req.model, outputTokens, inputChars),
    provider: req.provider,
    model: req.model,
  });
}
