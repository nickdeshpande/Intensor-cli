// Shared provider-harness helpers for the CLI and Web streaming paths.
export const STREAM_IDLE_MS = 120_000;

/** Errors the body if the server goes silent for idleMs after headers arrive. */
export function guardIdle(res: Response, idleMs = STREAM_IDLE_MS): Response {
  if (!res.body) return res;
  const reader = res.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const { done, value } = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Upstream stream stalled for ${Math.round(idleMs / 1000)}s. Retry or switch model.`)), idleMs);
          }),
        ]);
        if (done) ctrl.close();
        else ctrl.enqueue(value);
      } catch (err) {
        reader.cancel().catch(() => {});
        ctrl.error(err);
      } finally {
        clearTimeout(timer);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(body, { status: res.status, headers: res.headers });
}

export interface ToolCallAcc {
  id: string;
  name: string;
  arguments: string;
  extra_content?: unknown;
}

/** Merges streamed tool-call deltas, including parallel calls sent without an index. */
export function mergeToolDelta(
  map: Map<number, ToolCallAcc>,
  tc: { index?: number; id?: string; extra_content?: unknown; function?: { name?: string; arguments?: string } }
): void {
  let idx = tc.index;
  if (idx === undefined) {
    const entries = [...map.entries()];
    const byId = tc.id ? entries.find(([, v]) => v.id === tc.id) : undefined;
    if (byId) idx = byId[0];
    else if (tc.id || tc.function?.name || map.size === 0) idx = map.size;
    else idx = entries[entries.length - 1][0];
  }
  const prev = map.get(idx) ?? { id: tc.id || `call_${Date.now()}_${idx}`, name: '', arguments: '' };
  if (tc.id) prev.id = tc.id;
  if (tc.function?.name) prev.name += tc.function.name;
  if (tc.function?.arguments) prev.arguments += tc.function.arguments;
  if (tc.extra_content) prev.extra_content = tc.extra_content;
  map.set(idx, prev);
}

export function toAssistantToolCalls(calls: ToolCallAcc[]) {
  return calls.map((tc) => ({
    id: tc.id,
    type: 'function' as const,
    function: { name: tc.name, arguments: tc.arguments || '{}' },
    ...(tc.extra_content ? { extra_content: tc.extra_content } : {}),
  }));
}

const GEMINI_KEYS = new Set(['type', 'description', 'properties', 'required', 'items', 'enum', 'nullable', 'anyOf', 'format', 'minimum', 'maximum', 'minItems', 'maxItems']);

function cleanSchema(node: unknown, gemini: boolean): unknown {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === '$schema' || k === '$id') continue;
    if (gemini && !GEMINI_KEYS.has(k)) continue;
    if (k === 'properties' && v && typeof v === 'object') {
      out[k] = Object.fromEntries(Object.entries(v).map(([n, s]) => [n, cleanSchema(s, gemini)]));
    } else if (k === 'items') out[k] = cleanSchema(v, gemini);
    else if (k === 'anyOf' && Array.isArray(v)) out[k] = v.map((s) => cleanSchema(s, gemini));
    else if (gemini && k === 'type' && Array.isArray(v)) {
      out.type = v.find((t) => t !== 'null') ?? 'string';
      if (v.includes('null')) out.nullable = true;
    } else if (gemini && k === 'format' && v !== 'enum' && v !== 'date-time') continue;
    else out[k] = v;
  }
  return out;
}

export function sanitizeTools<T extends { function: { parameters?: unknown } }>(provider: string, tools: T[] | undefined): T[] | undefined {
  return tools?.map((t) => ({
    ...t,
    function: {
      ...t.function,
      parameters: { type: 'object', properties: {}, ...(cleanSchema(t.function.parameters, provider === 'gemini') as object) },
    },
  }));
}

export const isToolSchemaError = (body: string) => /tool|function|schema/i.test(body);

/** Picks only the skills whose name/description overlap with the request. */
export function selectRelevantSkills<T extends { name: string; description: string }>(skills: T[], query: string, max = 8): T[] {
  const words = new Set((query.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []).filter((w) => !['this', 'that', 'with', 'from', 'have', 'please', 'only', 'reply', 'file', 'code', 'make', 'what'].includes(w)));
  return skills
    .map((s) => {
      const name = s.name.toLowerCase();
      const desc = s.description.toLowerCase();
      let score = 0;
      for (const w of words) score += name.includes(w) ? 3 : desc.includes(w) ? 1 : 0;
      return { s, score };
    })
    .filter((x) => x.score >= 2)
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .map((x) => x.s);
}

export const MAX_SKILL_CHARS = 100_000;

/** Skill text as sent to the model, saying so if it had to be cut. */
export function fitSkillText(text: string): string {
  if (text.length <= MAX_SKILL_CHARS) return text;
  return `${text.slice(0, MAX_SKILL_CHARS)}\n\n[Skill cut at ${MAX_SKILL_CHARS} of ${text.length} characters; the rest was not loaded.]`;
}

const skillKey = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export function findSkillByName<T extends { name: string }>(skills: T[], name: string): T | undefined {
  const t = skillKey(name);
  if (!t) return undefined;
  return (
    skills.find((s) => skillKey(s.name) === t) ??
    skills.filter((s) => `-${skillKey(s.name)}-`.includes(`-${t}-`)).sort((a, b) => a.name.length - b.name.length)[0]
  );
}

export const USE_SKILL_TOOL = {
  type: 'function' as const,
  function: {
    name: 'use_skill',
    description: 'Load the instructions of an installed skill. Use only when the current request needs it, and stay within the scope of the request.',
    parameters: { type: 'object', properties: { name: { type: 'string', description: 'Skill name' } }, required: ['name'] },
  },
};

export const MAX_TOOL_RESULT_CHARS = 12_000;

/** Caps a tool result before it goes to the model. Skills are already fitted by fitSkillText. */
export const capToolResult = (name: string, text: string): string =>
  name === 'use_skill' ? text : text.slice(0, MAX_TOOL_RESULT_CHARS);

/** A connection that dropped, as opposed to an error the server answered with. */
export const isDroppedConnection = (e: unknown): boolean =>
  e instanceof Error && /terminated|fetch failed|ECONNRESET|other side closed|socket hang up/i.test(`${e.message} ${String((e as { cause?: unknown }).cause ?? '')}`);

export const isFilePath = (p: string): boolean => p.length > 0 && p.length <= 255 && !/[\n\r\0]/.test(p);

/** npm lines worth acting on. */
export const installWarnings = (output: string): string[] =>
  output.split('\n').filter((l) => /npm (warn|error).*(deprecated|vulnerab)|\d+ (\w+ )?(severity )?vulnerabilit/i.test(l) && !/\b0 vulnerabilities/.test(l)).slice(0, 8);

/** True when the request names a skill without "+": "use impeccable", "the gsap skill", "design-taste-frontend". */
function namesSkill(query: string, key: string): boolean {
  if (key.length < 4) return false;
  const name = key.split('-').join('[\\s-]+');
  const text = query.toLowerCase();
  // A hyphenated name typed exactly is unlikely to be ordinary wording.
  if (key.includes('-') && new RegExp(`(?<![\\w+./-])${key}(?![\\w/-]|\\.\\w)`).test(text)) return true;
  if (new RegExp(`(?<![\\w+-])${name}\\s+skill\\b`).test(text)) return true;
  for (const m of text.matchAll(/\b(?:use|using|apply|follow)\b([^.;:!?\n]{0,120})/g)) {
    if (/\b(don'?t|do not|never|without)\s+$/.test(text.slice(0, m.index))) continue;
    const items = m[1].split(/,|\band\b|\bor\b/);
    if (items.some((i) => new RegExp(`^\\s*(?:(?:the|my)\\s+)?${name}(?:\\s+(?:skills?|to|for)\\b.*)?\\s*$`).test(i))) return true;
  }
  return false;
}

/** Resolves "+name" mentions in a prompt to installed skills (exact name first, then shortest partial match). */
export function findRequestedSkills<T extends { name: string }>(skills: T[], query: string): { found: T[]; missing: string[]; ambiguous: string[] } {
  const ambiguous: string[] = [];
  const found: T[] = [];
  const missing: string[] = [];
  for (const [, term] of query.matchAll(/(?:^|\s)\+([a-zA-Z][\w:.-]*)/g)) {
    // A short name that fits several skills is not guessed.
    const t = skillKey(term);
    const exact = skills.find((s) => skillKey(s.name) === t);
    const partial = exact ? [] : skills.filter((s) => `-${skillKey(s.name)}-`.includes(`-${t}-`));
    if (partial.length > 1) {
      ambiguous.push(`+${term}: ${partial.slice(0, 8).map((s) => `+${skillKey(s.name)}`).join(', ')}`);
      continue;
    }
    const hit = exact ?? partial[0];
    if (!hit) missing.push(term);
    else if (!found.includes(hit)) found.push(hit);
  }
  for (const s of skills) {
    if (!found.includes(s) && namesSkill(query, skillKey(s.name))) found.push(s);
  }
  return { found, missing, ambiguous };
}
