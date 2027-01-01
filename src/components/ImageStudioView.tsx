import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Download, Image as ImageIcon, Loader2, Sparkles, Wand2 } from 'lucide-react';
import { api } from '../lib/api.ts';
import type { CatalogModel, GeneratedImageResult, ImageProviderId, MaskedUserSecrets, ProviderId } from '../lib/types.ts';

interface ImageStudioViewProps {
  chatModels: CatalogModel[];
  activeProvider: ProviderId;
  activeModel: string;
  onOpenSettings: () => void;
}

const IMAGE_PROVIDERS: Array<{ id: ImageProviderId; label: string; note: string; defaultModel: string; watermarkFree: boolean }> = [
  { id: 'cloudflare', label: 'Cloudflare Workers AI', note: 'Free tier · Watermark-free FLUX.1 Schnell', defaultModel: '@cf/black-forest-labs/flux-1-schnell', watermarkFree: true },
  { id: 'pollinations', label: 'Pollinations (Zero-Key)', note: 'Zero-key fallback (may include provider logo)', defaultModel: 'flux', watermarkFree: false },
  { id: 'together', label: 'Together AI', note: 'Watermark-free FLUX.1 Schnell (BYOK key)', defaultModel: 'black-forest-labs/FLUX.1-schnell-Free', watermarkFree: true },
  { id: 'huggingface', label: 'Hugging Face Router', note: 'BYOK HF token (requires active Inference Provider)', defaultModel: 'black-forest-labs/FLUX.1-schnell', watermarkFree: true },
];

const CF_MODELS = [
  '@cf/black-forest-labs/flux-1-schnell',
  '@cf/bytedance/stable-diffusion-xl-lightning',
  '@cf/stabilityai/stable-diffusion-xl-base-1.0',
  '@cf/lykon/dreamshaper-8-lcm',
];

export function ImageStudioView({ chatModels, activeProvider, activeModel, onOpenSettings }: ImageStudioViewProps) {
  const [vault, setVault] = useState<MaskedUserSecrets | null>(null);
  const [provider, setProvider] = useState<ImageProviderId>('cloudflare');
  const [model, setModel] = useState('@cf/black-forest-labs/flux-1-schnell');
  const [prompt, setPrompt] = useState('Minimalist dark obsidian workspace desk with subtle lime rim light, crisp architectural geometry');
  const [width, setWidth] = useState(1024);
  const [height, setHeight] = useState(1024);
  const [seed, setSeed] = useState<string>('');
  const [generating, setGenerating] = useState(false);
  const [enhancing, setEnhancing] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<GeneratedImageResult | null>(null);

  useEffect(() => {
    let active = true;
    api
      .getVault()
      .then((res) => {
        if (!active) return;
        const v = res.vault;
        setVault(v);
        if (v.hasCfAccountId && v.hasCfApiToken) {
          setProvider('cloudflare');
          setModel('@cf/black-forest-labs/flux-1-schnell');
        } else if (v.hasTogetherApiKey) {
          setProvider('together');
          setModel('black-forest-labs/FLUX.1-schnell-Free');
        } else {
          setProvider('pollinations');
          setModel('flux');
        }
      })
      .catch(() => {
        if (active) {
          setProvider('pollinations');
          setModel('flux');
        }
      });
    return () => {
      active = false;
    };
  }, []);

  function isProviderReady(id: ImageProviderId): boolean {
    if (id === 'pollinations') return true;
    if (!vault) return false;
    if (id === 'cloudflare') return Boolean(vault.hasCfAccountId && vault.hasCfApiToken);
    if (id === 'together') return Boolean(vault.hasTogetherApiKey);
    if (id === 'huggingface') return Boolean(vault.hasHfApiKey);
    return false;
  }

  function handleSelectProvider(next: ImageProviderId) {
    setProvider(next);
    const meta = IMAGE_PROVIDERS.find((p) => p.id === next);
    if (meta) setModel(meta.defaultModel);
    setError('');
  }

  async function handleEnhance() {
    if (!prompt.trim()) return;
    const chosen = chatModels.find((m) => m.provider === activeProvider && m.id === activeModel) || chatModels[0];
    if (!chosen) {
      setError('Sync at least one chat model in Settings before using the Prompt Enhancer.');
      return;
    }
    setEnhancing(true);
    setError('');
    try {
      const res = await api.enhanceImagePrompt({
        prompt: prompt.trim(),
        provider: chosen.provider,
        model: chosen.id,
      });
      setPrompt(res.enhanced);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Prompt enhancement failed.');
    } finally {
      setEnhancing(false);
    }
  }

  async function handleGenerate() {
    if (!prompt.trim()) {
      setError('Enter an image prompt first.');
      return;
    }
    setGenerating(true);
    setError('');
    try {
      const parsedSeed = seed.trim() ? Number.parseInt(seed.trim(), 10) : undefined;
      const res = await api.generateImage({
        prompt: prompt.trim(),
        provider,
        model: model.trim() || undefined,
        width,
        height,
        seed: Number.isFinite(parsedSeed) ? parsedSeed : undefined,
      });
      setResult(res);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Image generation failed.');
    } finally {
      setGenerating(false);
    }
  }

  function handleDownload() {
    if (!result) return;
    const a = document.createElement('a');
    a.href = result.dataUrl;
    a.download = `intensor-${result.provider}-${Date.now()}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  return (
    <div className="flex-1 overflow-y-auto px-6 py-8">
      <div className="mx-auto max-w-6xl space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[var(--border)] pb-5">
          <div>
            <h1 className="font-display text-2xl font-semibold tracking-tight text-[var(--text)]">
              Image Studio
            </h1>
            <p className="mt-1 text-sm text-[var(--text-muted)]">
              Server-proxied generation with Cloudflare Workers AI (watermark-free free tier), Together AI, Hugging Face, and zero-key Pollinations.
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenSettings}
            className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2 text-xs font-medium text-[var(--text)] hover:border-[var(--accent)] cursor-pointer"
          >
            Configure API Keys
          </button>
        </div>

        <div className="grid gap-6 lg:grid-cols-12">
          <div className="space-y-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 lg:col-span-5">
            <div>
              <span className="mb-2 block text-xs font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                Provider
              </span>
              <div className="grid gap-2" role="radiogroup" aria-label="Image generation provider">
                {IMAGE_PROVIDERS.map((item) => {
                  const active = provider === item.id;
                  const ready = isProviderReady(item.id);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => handleSelectProvider(item.id)}
                      className={`rounded-xl border p-3 text-left transition-colors cursor-pointer ${
                        active
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                          : 'border-[var(--border)] bg-[var(--input-bg)] hover:border-[var(--accent)]/50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-medium text-[var(--text)]">{item.label}</span>
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`font-mono text-[10px] px-1.5 py-0.5 rounded ${
                              ready
                                ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                                : 'border border-[var(--border)] text-[var(--text-muted)]'
                            }`}
                          >
                            {ready ? 'Ready' : 'Needs Key'}
                          </span>
                          {active && <CheckCircle2 className="h-3.5 w-3.5 text-[var(--accent)]" />}
                        </div>
                      </div>
                      <p className="mt-0.5 font-mono text-[11px] text-[var(--text-muted)]">{item.note}</p>
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label htmlFor="img-model-id" className="mb-1.5 block text-xs font-semibold text-[var(--text-muted)]">
                Model
              </label>
              {provider === 'cloudflare' ? (
                <select
                  id="img-model-id"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 font-mono text-xs text-[var(--text)]"
                >
                  {CF_MODELS.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id="img-model-id"
                  type="text"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 font-mono text-xs text-[var(--text)]"
                />
              )}
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label htmlFor="img-prompt" className="text-xs font-semibold text-[var(--text-muted)]">
                  Prompt
                </label>
                <button
                  type="button"
                  onClick={() => void handleEnhance()}
                  disabled={enhancing || !prompt.trim()}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--accent)]/50 bg-[var(--accent-soft)] px-2 py-1 text-[11px] font-medium text-[var(--accent)] hover:opacity-90 disabled:opacity-50 cursor-pointer"
                >
                  {enhancing ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
                  Enhance Prompt
                </button>
              </div>
              <textarea
                id="img-prompt"
                rows={4}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    void handleGenerate();
                  }
                }}
                placeholder="Describe composition, lighting, material, and mood..."
                className="w-full resize-y rounded-lg border border-[var(--border)] bg-[var(--input-bg)] p-3 text-sm text-[var(--text)]"
              />
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div>
                <label htmlFor="img-w" className="mb-1 block text-[11px] text-[var(--text-muted)]">
                  Width
                </label>
                <select
                  id="img-w"
                  value={width}
                  onChange={(e) => setWidth(Number(e.target.value))}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1.5 font-mono text-xs text-[var(--text)]"
                >
                  <option value={512}>512</option>
                  <option value={768}>768</option>
                  <option value={1024}>1024</option>
                  <option value={1280}>1280</option>
                </select>
              </div>
              <div>
                <label htmlFor="img-h" className="mb-1 block text-[11px] text-[var(--text-muted)]">
                  Height
                </label>
                <select
                  id="img-h"
                  value={height}
                  onChange={(e) => setHeight(Number(e.target.value))}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1.5 font-mono text-xs text-[var(--text)]"
                >
                  <option value={512}>512</option>
                  <option value={768}>768</option>
                  <option value={1024}>1024</option>
                  <option value={1280}>1280</option>
                </select>
              </div>
              <div>
                <label htmlFor="img-seed" className="mb-1 block text-[11px] text-[var(--text-muted)]">
                  Seed
                </label>
                <input
                  id="img-seed"
                  type="text"
                  inputMode="numeric"
                  placeholder="Random"
                  value={seed}
                  onChange={(e) => setSeed(e.target.value.replace(/[^0-9]/g, ''))}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1.5 font-mono text-xs text-[var(--text)]"
                />
              </div>
            </div>

            {error && (
              <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-500/40 bg-[var(--danger-soft)] p-3 text-xs text-[var(--danger)]">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <button
              type="button"
              onClick={() => void handleGenerate()}
              disabled={generating}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[var(--accent-ink)] transition-opacity hover:opacity-90 disabled:opacity-60 cursor-pointer"
            >
              {generating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wand2 className="h-4 w-4" />}
              {generating ? 'Generating Image...' : 'Generate Image'}
            </button>
          </div>

          <div className="flex flex-col rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 lg:col-span-7">
            <div className="mb-3 flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wide text-[var(--text-muted)]">Output Canvas</span>
              {result && (
                <button
                  type="button"
                  onClick={handleDownload}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-1.5 text-xs font-medium text-[var(--text)] hover:border-[var(--accent)] cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5" /> Download PNG
                </button>
              )}
            </div>

            <div className="flex min-h-[380px] flex-1 items-center justify-center overflow-hidden rounded-xl border border-dashed border-[var(--border)] bg-[var(--canvas)] p-4">
              {result ? (
                <img
                  src={result.dataUrl}
                  alt={result.prompt}
                  className="max-h-[540px] w-auto rounded-lg object-contain"
                />
              ) : (
                <div className="text-center">
                  <ImageIcon className="mx-auto h-10 w-10 text-[var(--text-muted)] opacity-50" />
                  <p className="mt-3 text-sm text-[var(--text-muted)]">Generated artwork appears here.</p>
                  <p className="mt-1 font-mono text-[11px] text-[var(--text-muted)] opacity-75">
                    Press Cmd/Ctrl+Enter to generate · zero client API keys
                  </p>
                </div>
              )}
            </div>

            {result && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-[var(--text-muted)]">
                <span>
                  {result.provider} · {result.model}
                </span>
                <span className={result.watermarkFree ? 'text-[var(--accent)]' : 'text-[var(--text-muted)]'}>
                  {result.watermarkFree ? 'Watermark-free verified' : 'Zero-key fallback (provider logo may appear)'}
                </span>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
