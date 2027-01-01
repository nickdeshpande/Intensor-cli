import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, RefreshCw, Pin, Plus, Trash2, Search } from 'lucide-react';
import type { CatalogModel, ProviderId } from '../lib/types.ts';

interface ModelPickerProps {
  models: CatalogModel[];
  configuredProviders: ProviderId[];
  selectedProvider: ProviderId;
  selectedModel: string;
  lastSyncedAt: string | null;
  syncing: boolean;
  onSelect: (provider: ProviderId, model: string) => void;
  onSync: () => Promise<void>;
  onTogglePin: (provider: ProviderId, id: string) => Promise<void>;
  onAddCustom: (provider: ProviderId, id: string) => Promise<void>;
  onRemoveCustom: (provider: ProviderId, id: string) => Promise<void>;
  onOpenVault: () => void;
  labelPrefix?: string;
}

const PROVIDER_LABELS: Record<ProviderId, string> = {
  nvidia: 'NVIDIA NIM Pool',
  huggingface: 'Hugging Face Router',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  gemini: 'Google Gemini',
  custom: 'Custom OpenAI-Compatible',
};

export function ModelPicker({
  models,
  configuredProviders,
  selectedProvider,
  selectedModel,
  lastSyncedAt,
  syncing,
  onSelect,
  onSync,
  onTogglePin,
  onAddCustom,
  onRemoveCustom,
  onOpenVault,
  labelPrefix,
}: ModelPickerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [customProvider, setCustomProvider] = useState<ProviderId>(configuredProviders[0] ?? 'nvidia');
  const [customId, setCustomId] = useState('');

  const flatModels = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models.filter(
      (m) =>
        configuredProviders.includes(m.provider) &&
        (!q || m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q))
    );
  }, [models, configuredProviders, query]);

  useEffect(() => {
    if (!open) return;
    setHighlightIdx(0);
    window.setTimeout(() => searchInputRef.current?.focus(), 20);
    const onPointer = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const map = new Map<ProviderId, CatalogModel[]>();
    for (const p of configuredProviders) {
      map.set(p, []);
    }
    for (const m of models) {
      if (!configuredProviders.includes(m.provider)) continue;
      if (q && !m.id.toLowerCase().includes(q) && !m.name.toLowerCase().includes(q)) continue;
      const list = map.get(m.provider) ?? [];
      list.push(m);
      map.set(m.provider, list);
    }
    return map;
  }, [models, configuredProviders, query]);

  const activeLabel = selectedModel
    ? `${selectedProvider}/${selectedModel.split('/').slice(-1)[0]}`
    : configuredProviders.length === 0
      ? 'Configure provider'
      : 'Select model';

  async function handleAddCustom() {
    if (!customId.trim()) return;
    await onAddCustom(customProvider, customId.trim());
    onSelect(customProvider, customId.trim());
    setCustomId('');
  }

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={labelPrefix ? `${labelPrefix} model picker` : 'Model picker'}
        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-mono rounded-lg border border-[var(--border)] bg-[var(--input-bg)] hover:bg-[var(--surface-hover)] cursor-pointer max-w-[260px] truncate"
      >
        {labelPrefix && <span className="text-[var(--text-muted)]">{labelPrefix}:</span>}
        <span className="truncate">{activeLabel}</span>
        <ChevronDown className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Provider-grouped model picker"
          className="absolute bottom-full left-0 mb-2 w-[360px] max-w-[92vw] rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-xl z-50 overflow-hidden"
        >
          <div className="p-2.5 border-b border-[var(--border)] flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                ref={searchInputRef}
                type="search"
                aria-label="Filter synced models"
                placeholder="Search models… (↑↓ Enter)"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setHighlightIdx(0);
                }}
                onKeyDown={(e) => {
                  if (flatModels.length === 0) return;
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setHighlightIdx((i) => (i + 1) % flatModels.length);
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setHighlightIdx((i) => (i - 1 + flatModels.length) % flatModels.length);
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                    const picked = flatModels[Math.min(highlightIdx, flatModels.length - 1)];
                    if (picked) {
                      onSelect(picked.provider, picked.id);
                      setOpen(false);
                    }
                  }
                }}
                className="w-full rounded-md border border-[var(--border)] bg-[var(--input-bg)] pl-8 pr-2.5 py-1.5 text-xs"
              />
            </div>
            <button
              type="button"
              disabled={syncing}
              onClick={() => void onSync()}
              aria-label="Sync live models"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[var(--border)] bg-[var(--input-bg)] hover:bg-[var(--surface-hover)] cursor-pointer shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
              Sync
            </button>
          </div>

          <div className="max-h-72 overflow-y-auto divide-y divide-[var(--border)]">
            {configuredProviders.length === 0 ? (
              <div className="p-4 text-xs text-[var(--text-muted)] space-y-2">
                <p>No providers configured. Unconfigured providers stay hidden until you add a key.</p>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onOpenVault();
                  }}
                  className="text-[var(--accent)] underline cursor-pointer font-medium"
                >
                  Open Vault & Sharing to add API keys
                </button>
              </div>
            ) : (
              Array.from(grouped.entries()).map(([provider, list]) => (
                <div key={provider} className="p-2">
                  <div className="px-2 py-1 text-[11px] font-semibold text-[var(--text-muted)] flex items-center justify-between">
                    <span>{PROVIDER_LABELS[provider]}</span>
                    <span className="font-mono tabular-nums">{list.length}</span>
                  </div>
                  {list.length === 0 ? (
                    <div className="px-2 py-1.5 text-xs text-[var(--text-muted)]">
                      No matching chat models synced yet.
                    </div>
                  ) : (
                    <ul className="space-y-0.5">
                      {list.map((m) => {
                        const active = m.provider === selectedProvider && m.id === selectedModel;
                        const flatPos = flatModels.findIndex((fm) => fm.provider === m.provider && fm.id === m.id);
                        const highlighted = flatPos >= 0 && flatPos === Math.min(highlightIdx, Math.max(0, flatModels.length - 1));
                        return (
                          <li key={`${m.provider}:${m.id}`} className="flex items-center gap-1">
                            <button
                              type="button"
                              onMouseEnter={() => { if (flatPos >= 0) setHighlightIdx(flatPos); }}
                              onClick={() => {
                                onSelect(m.provider, m.id);
                                setOpen(false);
                              }}
                              className={`flex-1 min-w-0 text-left px-2 py-1.5 rounded-md text-xs cursor-pointer flex items-center justify-between gap-2 ${
                                active
                                  ? 'bg-[var(--accent-soft)] text-[var(--text)] font-medium'
                                  : highlighted
                                    ? 'bg-[var(--surface-hover)] text-[var(--text)] ring-1 ring-[var(--accent)]/40'
                                    : 'hover:bg-[var(--surface-hover)]'
                              }`}
                            >
                              <span className="truncate font-mono">{m.id}</span>
                              <span className="flex items-center gap-1 shrink-0">
                                {m.isNew && (
                                  <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-[#b8e27f] text-[#050507]">
                                    NEW
                                  </span>
                                )}
                                {m.isCustom && (
                                  <span className="text-[10px] text-[var(--text-muted)]">custom</span>
                                )}
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={() => void onTogglePin(m.provider, m.id)}
                              aria-label={m.isPinned ? `Unpin ${m.id}` : `Pin ${m.id}`}
                              className={`p-1 rounded hover:bg-[var(--surface-hover)] cursor-pointer ${
                                m.isPinned ? 'text-[var(--accent)]' : 'text-[var(--text-muted)]'
                              }`}
                            >
                              <Pin className="w-3 h-3" />
                            </button>
                            {m.isCustom && (
                              <button
                                type="button"
                                onClick={() => void onRemoveCustom(m.provider, m.id)}
                                aria-label={`Remove custom model ${m.id}`}
                                className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              ))
            )}
          </div>

          {/* Manual paid/custom model ID entry */}
          {configuredProviders.length > 0 && (
            <div className="p-2.5 border-t border-[var(--border)] bg-[var(--canvas)] space-y-2">
              <div className="text-[11px] font-medium text-[var(--text-muted)]">
                Add manual paid / custom model ID
              </div>
              <div className="flex gap-1.5">
                <select
                  aria-label="Custom model provider"
                  value={customProvider}
                  onChange={(e) => setCustomProvider(e.target.value as ProviderId)}
                  className="rounded-md border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1 text-xs"
                >
                  {configuredProviders.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  placeholder="vendor/model-id"
                  value={customId}
                  onChange={(e) => setCustomId(e.target.value)}
                  className="flex-1 min-w-0 rounded-md border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1 text-xs font-mono"
                />
                <button
                  type="button"
                  onClick={() => void handleAddCustom()}
                  aria-label="Add custom model"
                  className="inline-flex items-center px-2 py-1 rounded-md bg-[var(--accent)] text-[var(--accent-ink)] text-xs font-medium cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
              </div>
              {lastSyncedAt && (
                <div className="text-[10px] text-[var(--text-muted)] font-mono">
                  Synced {new Date(lastSyncedAt).toLocaleTimeString()} · 14d NEW window
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
