import { GoogleGenAI } from '@google/genai';
import { safeFetch } from './ssrf.ts';
import type { ChatMessage, ProviderId, UserSecrets } from './store.ts';

export interface CompletionRequest {
  provider: ProviderId;
  model: string;
  systemPrompt: string;
  messages: ChatMessage[];
  secrets: UserSecrets;
}

export interface CompletionResult {
  content: string;
  provider: ProviderId;
  model: string;
}

function getEffectiveGeminiKey(secrets: UserSecrets): string | undefined {
  return secrets.geminiApiKey?.trim() || process.env.GEMINI_API_KEY?.trim() || undefined;
}

export async function runProviderCompletion(req: CompletionRequest): Promise<CompletionResult> {
  const { provider, model, systemPrompt, messages, secrets } = req;

  if (provider === 'gemini') {
    const apiKey = getEffectiveGeminiKey(secrets);
    if (!apiKey) {
      throw new Error('No Gemini API key configured. Add one in Vault & Sharing or configure GEMINI_API_KEY on the server.');
    }
    const ai = new GoogleGenAI({ apiKey });
    const contents = messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));
    const targetModel = model.trim() || 'gemini-2.5-flash';
    const response = await ai.models.generateContent({
      model: targetModel,
      contents,
      config: systemPrompt.trim() ? { systemInstruction: systemPrompt.trim() } : undefined,
    });
    const text = response.text?.trim() || '(No text returned by model.)';
    return { content: text, provider, model: targetModel };
  }

  if (provider === 'openai') {
    const apiKey = secrets.openaiApiKey?.trim();
    if (!apiKey) {
      throw new Error('No OpenAI API key configured. Add your key in Vault & Sharing.');
    }
    const targetModel = model.trim() || 'gpt-4o-mini';
    const apiMessages = [
      ...(systemPrompt.trim() ? [{ role: 'system', content: systemPrompt.trim() }] : []),
      ...messages.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => ({ role: m.role, content: m.content })),
    ];
    const res = await safeFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      allowLocal: false,
      timeoutMs: 30000,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ model: targetModel, messages: apiMessages }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`OpenAI request failed (${res.status}): ${errText.slice(0, 200)}`);
    }
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const text = json.choices?.[0]?.message?.content?.trim() || '(Empty response)';
    return { content: text, provider, model: targetModel };
  }

  if (provider === 'anthropic') {
    const apiKey = secrets.anthropicApiKey?.trim();
    if (!apiKey) {
      throw new Error('No Anthropic API key configured. Add your key in Vault & Sharing.');
    }
    const targetModel = model.trim() || 'claude-3-5-sonnet-latest';
    const apiMessages = messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ role: m.role, content: m.content }));
    const res = await safeFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      allowLocal: false,
      timeoutMs: 30000,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: targetModel,
        max_tokens: 2048,
        ...(systemPrompt.trim() ? { system: systemPrompt.trim() } : {}),
        messages: apiMessages,
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Anthropic request failed (${res.status}): ${errText.slice(0, 200)}`);
    }
    const json = (await res.json()) as { content?: Array<{ type?: string; text?: string }> };
    const text = json.content?.find((c) => c.type === 'text')?.text?.trim() || '(Empty response)';
    return { content: text, provider, model: targetModel };
  }

  // Custom OpenAI-compatible LLM (e.g., Ollama / LM Studio / self-hosted endpoint)
  const baseUrl = secrets.customLlmUrl?.trim();
  if (!baseUrl) {
    throw new Error('No custom LLM URL configured. Add one in Vault & Sharing.');
  }
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const endpoint = normalizedBase.endsWith('/chat/completions')
    ? normalizedBase
    : `${normalizedBase}/v1/chat/completions`;
  const targetModel = model.trim() || secrets.customLlmModel?.trim() || 'default';
  const apiMessages = [
    ...(systemPrompt.trim() ? [{ role: 'system', content: systemPrompt.trim() }] : []),
    ...messages.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => ({ role: m.role, content: m.content })),
  ];
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (secrets.customLlmApiKey?.trim()) {
    headers.Authorization = `Bearer ${secrets.customLlmApiKey.trim()}`;
  }
  const res = await safeFetch(endpoint, {
    method: 'POST',
    allowLocal: Boolean(secrets.customLlmAllowLocal),
    timeoutMs: 45000,
    headers,
    body: JSON.stringify({ model: targetModel, messages: apiMessages }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Custom LLM request failed (${res.status}): ${errText.slice(0, 200)}`);
  }
  const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const text = json.choices?.[0]?.message?.content?.trim() || '(Empty response)';
  return { content: text, provider, model: targetModel };
}
