import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowRight, Check, KeyRound, ShieldCheck, Sparkles, X } from 'lucide-react';
import { IntensorLogo } from './IntensorLogo.tsx';
import { api } from '../lib/api.ts';
import type { MemoryRule } from '../lib/types.ts';

interface OnboardingModalProps {
  open: boolean;
  hasAnyKey: boolean;
  onClose: () => void;
  onCompleted: (opts?: {
    defaultEffort?: 'low' | 'med' | 'high';
    defaultTone?: 'default' | 'technical' | 'executive' | 'seo' | 'concise';
    memories?: MemoryRule[];
  }) => Promise<void>;
}

const TASK_PRESETS = [
  { id: 'coding', label: 'Full-Stack Coding & Debugging', desc: 'Next.js, TypeScript, Node, Python & local CLI edits' },
  { id: 'design', label: 'UI / Web Architecture & Sandbox', desc: 'Components, Tailwind CSS, live HTML/TSX previews' },
  { id: 'wordpress', label: 'WordPress, Elementor & SEO', desc: 'REST bridge, page builders, content & technical SEO' },
  { id: 'research', label: 'Research, Strategy & Writing', desc: 'Web search citations, PRDs, memos & Knowledge Vault' },
  { id: 'automation', label: 'Browser Automation & MCP Tools', desc: 'Playwright scraping, screenshots & filesystem workflows' },
];

export function OnboardingModal({ open, hasAnyKey, onClose, onCompleted }: OnboardingModalProps) {
  const firstInputRef = useRef<HTMLInputElement>(null);
  const [step, setStep] = useState<1 | 2>(1);

  // Step 1: Provider keys
  const [providerTab, setProviderTab] = useState<'nvidia' | 'huggingface' | 'openai' | 'anthropic' | 'gemini' | 'custom'>('nvidia');
  const [hfKey, setHfKey] = useState('');
  const [nvidiaKey, setNvidiaKey] = useState('');
  const [openaiKey, setOpenaiKey] = useState('');
  const [anthropicKey, setAnthropicKey] = useState('');
  const [geminiKey, setGeminiKey] = useState('');
  const [customUrl, setCustomUrl] = useState('');
  const [customKey, setCustomKey] = useState('');
  const [cfAccountId, setCfAccountId] = useState('');
  const [cfApiToken, setCfApiToken] = useState('');

  // Step 2: Primary tasks & defaults
  const [selectedTasks, setSelectedTasks] = useState<string[]>(['coding']);
  const [defaultTone, setDefaultTone] = useState<'default' | 'technical' | 'executive' | 'seo' | 'concise'>('default');
  const [defaultEffort, setDefaultEffort] = useState<'low' | 'med' | 'high'>('med');

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setStep(1);
    setError(null);
    const t = window.setTimeout(() => firstInputRef.current?.focus(), 60);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  if (!open) return null;

  function toggleTask(id: string) {
    setSelectedTasks((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  async function handleStep1Next(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const hasEnteredKey = Boolean(
      nvidiaKey.trim() ||
        hfKey.trim() ||
        openaiKey.trim() ||
        anthropicKey.trim() ||
        geminiKey.trim() ||
        customUrl.trim() ||
        cfAccountId.trim() ||
        cfApiToken.trim()
    );

    if (!hasAnyKey && !hasEnteredKey) {
      setError('Add at least one AI provider key (e.g. free NVIDIA NIM key) or click "Skip for now" below.');
      return;
    }

    if (hasEnteredKey) {
      setSaving(true);
      try {
        await api.saveVault({
          nvidiaApiKey: nvidiaKey.trim() || undefined,
          hfApiKey: hfKey.trim() || undefined,
          openaiApiKey: openaiKey.trim() || undefined,
          anthropicApiKey: anthropicKey.trim() || undefined,
          geminiApiKey: geminiKey.trim() || undefined,
          customLlmUrl: customUrl.trim() || undefined,
          customLlmApiKey: customKey.trim() || undefined,
          cfAccountId: cfAccountId.trim() || undefined,
          cfApiToken: cfApiToken.trim() || undefined,
        });
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : 'Unable to save API keys.');
        setSaving(false);
        return;
      }
      setSaving(false);
    }
    setStep(2);
  }

  async function handleFinish() {
    setSaving(true);
    setError(null);
    try {
      localStorage.setItem(
        'intensor.onboarding.profile',
        JSON.stringify({
          tasks: selectedTasks,
          tone: defaultTone,
          effort: defaultEffort,
          completedAt: new Date().toISOString(),
        })
      );
      localStorage.setItem('intensor.onboarding.done', '1');

      let updatedMemories: MemoryRule[] | undefined;
      if (selectedTasks.length > 0) {
        const labels = TASK_PRESETS.filter((t) => selectedTasks.includes(t.id)).map((t) => t.label);
        if (labels.length > 0) {
          try {
            const memRes = await api.addMemory(`Primary workspace focus: ${labels.join(', ')}.`);
            updatedMemories = memRes.memories;
          } catch {
            // ignore duplicate/offline memory error
          }
        }
      }

      await onCompleted({
        defaultEffort,
        defaultTone,
        memories: updatedMemories,
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="onboarding-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
    >
      <div className="w-full max-w-2xl rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-2xl overflow-hidden">
        {/* Top bar */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-[var(--border)] bg-[var(--canvas)]">
          <div className="flex items-center gap-3">
            <IntensorLogo size={28} />
            <div>
              <h2 id="onboarding-title" className="font-display text-base font-semibold">
                Welcome to Intensor — Quick Setup
              </h2>
              <p className="text-xs text-[var(--text-muted)]">
                Step {step} of 2 · {step === 1 ? 'Connect Your Local BYOK API Keys' : 'Tell Intensor Your Primary Tasks'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close setup wizard"
            className="p-1.5 rounded-lg border border-[var(--border)] hover:bg-[var(--surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Step 1: Keys */}
        {step === 1 && (
          <form onSubmit={handleStep1Next} className="p-6 space-y-5 text-xs">
            <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="AI Provider">
              {[
                { id: 'nvidia' as const, label: 'NVIDIA NIM (Free)' },
                { id: 'huggingface' as const, label: 'Hugging Face (Free)' },
                { id: 'openai' as const, label: 'OpenAI' },
                { id: 'anthropic' as const, label: 'Anthropic' },
                { id: 'gemini' as const, label: 'Gemini' },
                { id: 'custom' as const, label: 'Custom / Local URL' },
              ].map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={providerTab === t.id}
                  onClick={() => setProviderTab(t.id)}
                  className={`px-3 py-1.5 rounded-lg border font-medium cursor-pointer transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                    providerTab === t.id
                      ? 'bg-[var(--accent)] text-[var(--accent-ink)] border-[var(--accent)]'
                      : 'border-[var(--border)] hover:bg-[var(--surface-hover)]'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {providerTab === 'nvidia' && (
              <div className="space-y-2 rounded-xl border border-[var(--border)] bg-[var(--canvas)] p-4">
                <label htmlFor="onb-nvidia" className="font-semibold flex items-center gap-1.5 text-sm">
                  <KeyRound className="w-4 h-4 text-[var(--accent)]" />
                  NVIDIA NIM API Key (Free Endpoint)
                </label>
                <p className="text-[var(--text-muted)]">
                  Get a free key at <span className="font-mono text-[var(--accent)]">build.nvidia.com</span>. Encrypted locally with AES-256-GCM; never leaves your machine.
                </p>
                <input
                  ref={firstInputRef}
                  id="onb-nvidia"
                  type="password"
                  value={nvidiaKey}
                  onChange={(e) => setNvidiaKey(e.target.value)}
                  placeholder="nvapi-..."
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 font-mono text-sm focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
            )}

            {providerTab === 'huggingface' && (
              <div className="space-y-2 rounded-xl border border-[var(--border)] bg-[var(--canvas)] p-4">
                <label htmlFor="onb-hf" className="font-semibold text-sm block">Hugging Face Router Token (Free Chat Models)</label>
                <p className="text-[var(--text-muted)]">
                  Create a free read/inference token at <span className="font-mono text-[var(--accent)]">huggingface.co/settings/tokens</span>. Connects to <span className="font-mono">router.huggingface.co/v1</span>.
                </p>
                <input
                  ref={firstInputRef}
                  id="onb-hf"
                  type="password"
                  value={hfKey}
                  onChange={(e) => setHfKey(e.target.value)}
                  placeholder="hf_..."
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 font-mono text-sm focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
            )}

            {providerTab === 'openai' && (
              <div className="space-y-2 rounded-xl border border-[var(--border)] bg-[var(--canvas)] p-4">
                <label htmlFor="onb-openai" className="font-semibold text-sm block">OpenAI API Key</label>
                <input
                  ref={firstInputRef}
                  id="onb-openai"
                  type="password"
                  value={openaiKey}
                  onChange={(e) => setOpenaiKey(e.target.value)}
                  placeholder="sk-..."
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 font-mono text-sm focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
            )}

            {providerTab === 'anthropic' && (
              <div className="space-y-2 rounded-xl border border-[var(--border)] bg-[var(--canvas)] p-4">
                <label htmlFor="onb-anthropic" className="font-semibold text-sm block">Anthropic API Key</label>
                <input
                  ref={firstInputRef}
                  id="onb-anthropic"
                  type="password"
                  value={anthropicKey}
                  onChange={(e) => setAnthropicKey(e.target.value)}
                  placeholder="sk-ant-..."
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 font-mono text-sm focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
            )}

            {providerTab === 'gemini' && (
              <div className="space-y-2 rounded-xl border border-[var(--border)] bg-[var(--canvas)] p-4">
                <label htmlFor="onb-gemini" className="font-semibold text-sm block">Google Gemini API Key</label>
                <input
                  ref={firstInputRef}
                  id="onb-gemini"
                  type="password"
                  value={geminiKey}
                  onChange={(e) => setGeminiKey(e.target.value)}
                  placeholder="AIza..."
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 font-mono text-sm focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
            )}

            {providerTab === 'custom' && (
              <div className="space-y-2.5 rounded-xl border border-[var(--border)] bg-[var(--canvas)] p-4">
                <label htmlFor="onb-custom-url" className="font-semibold text-sm block">
                  Custom OpenAI-Compatible Endpoint (Ollama, OpenRouter, Groq, LM Studio)
                </label>
                <input
                  ref={firstInputRef}
                  id="onb-custom-url"
                  value={customUrl}
                  onChange={(e) => setCustomUrl(e.target.value)}
                  placeholder="https://openrouter.ai/api/v1 or http://localhost:11434/v1"
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 font-mono text-sm focus:outline-none focus:border-[var(--accent)]"
                />
                <input
                  type="password"
                  aria-label="Custom provider bearer key"
                  value={customKey}
                  onChange={(e) => setCustomKey(e.target.value)}
                  placeholder="Bearer key (optional for local Ollama)"
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 font-mono text-sm focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
            )}

            {/* Optional Cloudflare Image Studio Keys */}
            <div className="rounded-xl border border-[var(--border)] bg-[var(--canvas)] p-4 space-y-2">
              <div className="font-semibold">Optional: Cloudflare Workers AI (Free Watermark-Free Image Studio)</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <input
                  aria-label="Cloudflare Account ID"
                  value={cfAccountId}
                  onChange={(e) => setCfAccountId(e.target.value)}
                  placeholder="Cloudflare Account ID"
                  className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono focus:outline-none focus:border-[var(--accent)]"
                />
                <input
                  type="password"
                  aria-label="Cloudflare API Token"
                  value={cfApiToken}
                  onChange={(e) => setCfApiToken(e.target.value)}
                  placeholder="Cloudflare API Token"
                  className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 font-mono focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
            </div>

            {error && (
              <p role="alert" className="text-[var(--danger)] font-medium">
                {error}
              </p>
            )}

            <div className="flex items-center justify-between pt-2 border-t border-[var(--border)]">
              <button
                type="button"
                onClick={() => {
                  localStorage.setItem('intensor.onboarding.done', '1');
                  onClose();
                }}
                className="text-[var(--text-muted)] hover:text-[var(--text)] underline cursor-pointer"
              >
                Skip for now
              </button>
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[var(--accent)] text-[var(--accent-ink)] font-semibold hover:opacity-90 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] cursor-pointer"
              >
                {saving ? 'Encrypting & Syncing...' : 'Save & Continue'}
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </form>
        )}

        {/* Step 2: Tasks & Style */}
        {step === 2 && (
          <div className="p-6 space-y-5 text-xs">
            <div className="space-y-2">
              <div className="font-semibold text-sm flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-[var(--accent)]" />
                What will you use Intensor for most?
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {TASK_PRESETS.map((task) => {
                  const active = selectedTasks.includes(task.id);
                  return (
                    <button
                      key={task.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => toggleTask(task.id)}
                      className={`text-left p-3 rounded-xl border transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                        active
                          ? 'border-[var(--accent)] bg-[var(--accent)]/10'
                          : 'border-[var(--border)] bg-[var(--canvas)] hover:bg-[var(--surface-hover)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 font-semibold">
                        <span>{task.label}</span>
                        {active && <Check className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />}
                      </div>
                      <p className="text-[11px] text-[var(--text-muted)] mt-1">{task.desc}</p>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="onb-tone" className="font-medium block">Default Response Tone</label>
                <select
                  id="onb-tone"
                  value={defaultTone}
                  onChange={(e) => setDefaultTone(e.target.value as typeof defaultTone)}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-2"
                >
                  <option value="default">Balanced Default</option>
                  <option value="technical">Technical Engineering</option>
                  <option value="executive">Executive Concise</option>
                  <option value="seo">SEO & Content</option>
                  <option value="concise">Ultra-Brief</option>
                </select>
              </div>
              <div className="space-y-1">
                <label htmlFor="onb-effort" className="font-medium block">Default Reasoning Effort</label>
                <select
                  id="onb-effort"
                  value={defaultEffort}
                  onChange={(e) => setDefaultEffort(e.target.value as typeof defaultEffort)}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-2"
                >
                  <option value="low">Low (Fastest)</option>
                  <option value="med">Medium (Balanced)</option>
                  <option value="high">High (Deepest Reasoning)</option>
                </select>
              </div>
            </div>

            <div className="flex items-center justify-between pt-2 border-t border-[var(--border)]">
              <button
                type="button"
                onClick={() => setStep(1)}
                className="px-3 py-1.5 rounded-lg border border-[var(--border)] hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                Back
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleFinish()}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[var(--accent)] text-[var(--accent-ink)] font-semibold hover:opacity-90 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] cursor-pointer"
              >
                <ShieldCheck className="w-4 h-4" />
                {saving ? 'Syncing Models...' : 'Launch Workspace'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
