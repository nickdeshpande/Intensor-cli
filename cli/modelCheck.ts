// `/model test`: checks each NVIDIA model for a reply plus a tool call, and remembers the result.
import path from 'node:path';
import { getCliHomeDir, readCliJson, writeCliJsonAtomic } from './config.ts';
import { nvidiaPool } from '../server/modelCatalog.ts';
import { safeFetch } from '../server/ssrf.ts';

export type ModelState = 'ok' | 'slow' | 'low-effort' | 'no-tools' | 'error' | 'missing';
export type ModelStatusMap = Record<string, { state: ModelState; detail: string; checkedAt: string }>;
type Send = (body: Record<string, unknown>) => Promise<{ status: number; text: string }>;

const statusPath = () => path.join(getCliHomeDir(), 'model-status.json');
export const loadModelStatus = (): ModelStatusMap => readCliJson<ModelStatusMap>(statusPath()) ?? {};
export const saveModelStatus = (map: ModelStatusMap) => writeCliJsonAtomic(statusPath(), map, 0o600);

export const STATE_BADGE: Record<ModelState, string> = {
  ok: 'OK', slow: 'SLOW', 'low-effort': 'SLOW (ok at low effort)', 'no-tools': 'NO TOOLS', error: 'ERROR', missing: '404',
};

/** Passing first, untested next, problems last. 404 models are dropped unless currently selected. */
export function arrangeModels<T extends { id: string; provider: string }>(models: T[], status: ModelStatusMap, activeId = ''): T[] {
  const rank = (m: T) => {
    const s = m.provider === 'nvidia' ? status[m.id]?.state : undefined;
    return s === 'ok' ? 0 : s === undefined ? 1 : 2;
  };
  return models
    .filter((m) => m.id === activeId || m.provider !== 'nvidia' || status[m.id]?.state !== 'missing')
    .sort((a, b) => rank(a) - rank(b));
}

const tools = [{ type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }];

class HttpError extends Error {
  constructor(public status: number, text: string) {
    super(`HTTP ${status} ${text.replace(/\s+/g, ' ').slice(0, 160)}`);
  }
}

async function roundTrip(model: string, send: Send, extra: Record<string, unknown>): Promise<boolean> {
  const messages: unknown[] = [{ role: 'user', content: 'Use your file tool to read hello.txt, then reply with its exact contents followed by the word OK.' }];
  const ask = async () => {
    const res = await send({ model, messages, tools, max_tokens: 2048, ...extra });
    if (res.status !== 200) throw new HttpError(res.status, res.text);
    return (JSON.parse(res.text) as { choices: Array<{ message: { content?: string; tool_calls?: Array<{ id: string }> } }> }).choices[0].message;
  };
  const first = await ask();
  const call = first.tool_calls?.[0];
  if (!call) return false;
  messages.push(first, { role: 'tool', tool_call_id: call.id, content: 'zebra42' });
  return /zebra42/.test((await ask()).content ?? '');
}

const isTimeout = (e: unknown) => e instanceof Error && (e.name === 'TimeoutError' || /timed? ?out/i.test(e.message));

export async function checkModel(model: string, send: Send): Promise<{ state: ModelState; detail: string }> {
  try {
    return (await roundTrip(model, send, {})) ? { state: 'ok', detail: '' } : { state: 'no-tools', detail: 'No working tool call' };
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return { state: 'missing', detail: e.message };
    if (!isTimeout(e)) return { state: 'error', detail: e instanceof Error ? e.message : String(e) };
  }
  // Some models default to maximum reasoning and time out; see if low effort gets through.
  try {
    if (await roundTrip(model, send, { reasoning_effort: 'low' })) return { state: 'low-effort', detail: 'Passed only with reasoning_effort=low' };
  } catch {
    // keep the original timeout result
  }
  return { state: 'slow', detail: 'No reply within 90s' };
}

/** Checks models three at a time and saves after each one, so cancelling keeps finished results. */
export async function runModelCheck(
  models: string[],
  keys: string[],
  signal: AbortSignal,
  onResult: (model: string, state: ModelState, done: number) => void
): Promise<ModelStatusMap> {
  const status = loadModelStatus();
  const queue = [...models];
  let done = 0;
  const send: Send = async (body) => {
    const key = nvidiaPool.selectOrder(keys)[0];
    await nvidiaPool.waitForSlot(key, signal);
    const res = await safeFetch('https://integrate.api.nvidia.com/v1/chat/completions', {
      method: 'POST',
      allowLocal: false,
      timeoutMs: 90_000,
      signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 429) nvidiaPool.markRetryAfter(key, res.headers.get('retry-after'));
    return { status: res.status, text: await res.text() };
  };
  const worker = async () => {
    while (queue.length && !signal.aborted) {
      const model = queue.shift()!;
      const result = await checkModel(model, send);
      if (signal.aborted) return;
      // A rate limit says nothing about the model, so keep any earlier result.
      if (!result.detail.startsWith('HTTP 429')) {
        status[model] = { ...result, checkedAt: new Date().toISOString() };
        saveModelStatus(status);
      }
      onResult(model, result.state, ++done);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return status;
}
