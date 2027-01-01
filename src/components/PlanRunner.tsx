import { useEffect, useState } from 'react';
import { Download, Loader2, Play, Plus, Trash2, Workflow } from 'lucide-react';
import { api } from '../lib/api.ts';
import type { CatalogModel, ProviderId, RecipeDef, RecipeRunStepOutput, RecipeStep } from '../lib/types.ts';

interface PlanRunnerProps {
  chatModels: CatalogModel[];
  activeProvider: ProviderId;
  activeModel: string;
}

export function PlanRunner({ chatModels, activeProvider, activeModel }: PlanRunnerProps) {
  const [recipes, setRecipes] = useState<RecipeDef[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [runInput, setRunInput] = useState('');
  const [running, setRunning] = useState(false);
  const [outputs, setOutputs] = useState<RecipeRunStepOutput[]>([]);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);

  // Builder state
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [steps, setSteps] = useState<Array<Omit<RecipeStep, 'id'>>>([
    { title: 'Step 1', promptTemplate: 'Analyze: {{input}}', searchEnabled: false, action: 'none' },
    { title: 'Step 2', promptTemplate: 'Refine this output:\n\n{{prev_output}}', searchEnabled: false, action: 'none' },
    { title: 'Step 3', promptTemplate: 'Summarize actionable next steps:\n\n{{prev_output}}', searchEnabled: false, action: 'export_md' },
  ]);

  useEffect(() => {
    api
      .getRecipes()
      .then((res) => {
        setRecipes(res.recipes);
        if (res.recipes[0]) setSelectedId(res.recipes[0].id);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Failed to load recipes.'));
  }, []);

  const selected = recipes.find((r) => r.id === selectedId) ?? recipes[0];

  async function handleRun() {
    if (!selected || !runInput.trim()) return;
    const chosen = chatModels.find((m) => m.provider === activeProvider && m.id === activeModel) || chatModels[0];
    if (!chosen) {
      setError('Sync at least one chat model in Settings before running a recipe.');
      return;
    }
    setRunning(true);
    setError('');
    setOutputs([]);
    try {
      const res = await api.runRecipe(selected.id, {
        input: runInput.trim(),
        provider: chosen.provider,
        model: chosen.id,
      });
      setOutputs(res.stepOutputs);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Recipe execution failed.');
    } finally {
      setRunning(false);
    }
  }

  async function handleSaveRecipe() {
    if (!name.trim()) return;
    setError('');
    try {
      const res = await api.saveRecipe({ name: name.trim(), description: description.trim(), steps });
      setRecipes(res.store.recipes);
      setSelectedId(res.recipe.id);
      setCreating(false);
      setName('');
      setDescription('');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save recipe.');
    }
  }

  async function handleDelete(id: string) {
    try {
      const res = await api.deleteRecipe(id);
      setRecipes(res.store.recipes);
      if (selectedId === id) setSelectedId(res.store.recipes[0]?.id ?? '');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to delete recipe.');
    }
  }

  function exportMarkdown(title: string, text: string) {
    const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <div className="flex-1 overflow-y-auto px-6 py-8">
      <div className="mx-auto max-w-6xl space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[var(--border)] pb-5">
          <div>
            <h1 className="font-display text-2xl font-semibold tracking-tight">Saved Recipes</h1>
            <p className="mt-1 text-sm text-[var(--text-muted)]">
              Chain 3–5 sequential steps using <code className="font-mono">{'{{input}}'}</code> and <code className="font-mono">{'{{prev_output}}'}</code> with per-step search, model override, and export actions.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setCreating((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-xs font-semibold text-[var(--accent-ink)] cursor-pointer"
          >
            <Plus className="h-4 w-4" /> {creating ? 'Back to Runner' : 'New Recipe'}
          </button>
        </div>

        {error && (
          <div role="alert" className="rounded-xl border border-red-500/40 bg-[var(--danger-soft)] px-4 py-3 text-xs text-[var(--danger)]">
            {error}
          </div>
        )}

        {creating ? (
          <div className="space-y-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
            <div className="grid gap-3 md:grid-cols-2">
              <input
                type="text"
                placeholder="Recipe name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm"
              />
              <input
                type="text"
                placeholder="Short description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm"
              />
            </div>

            <div className="space-y-3">
              {steps.map((st, idx) => (
                <div key={idx} className="space-y-2 rounded-lg border border-[var(--border)] bg-[var(--canvas)] p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <input
                      type="text"
                      value={st.title}
                      onChange={(e) => {
                        const copy = [...steps];
                        copy[idx] = { ...copy[idx], title: e.target.value };
                        setSteps(copy);
                      }}
                      className="rounded border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1 text-xs font-medium"
                    />
                    <div className="flex items-center gap-3 text-xs">
                      <label className="inline-flex items-center gap-1 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={!!st.searchEnabled}
                          onChange={(e) => {
                            const copy = [...steps];
                            copy[idx] = { ...copy[idx], searchEnabled: e.target.checked };
                            setSteps(copy);
                          }}
                          className="accent-[var(--accent)]"
                        />
                        Web search
                      </label>
                      <select
                        value={st.action ?? 'none'}
                        onChange={(e) => {
                          const copy = [...steps];
                          copy[idx] = { ...copy[idx], action: e.target.value as RecipeStep['action'] };
                          setSteps(copy);
                        }}
                        className="rounded border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1 text-xs"
                      >
                        <option value="none">No action</option>
                        <option value="export_md">Export .md</option>
                        <option value="wp_draft">WP Draft</option>
                      </select>
                      {steps.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setSteps(steps.filter((_, i) => i !== idx))}
                          className="text-[var(--danger)] cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                  <textarea
                    rows={3}
                    value={st.promptTemplate}
                    onChange={(e) => {
                      const copy = [...steps];
                      copy[idx] = { ...copy[idx], promptTemplate: e.target.value };
                      setSteps(copy);
                    }}
                    className="w-full rounded border border-[var(--border)] bg-[var(--input-bg)] p-2 font-mono text-xs"
                  />
                </div>
              ))}
            </div>

            <div className="flex items-center gap-3">
              {steps.length < 5 && (
                <button
                  type="button"
                  onClick={() =>
                    setSteps([
                      ...steps,
                      { title: `Step ${steps.length + 1}`, promptTemplate: '{{prev_output}}', action: 'none' },
                    ])
                  }
                  className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs font-medium cursor-pointer"
                >
                  + Add Step ({steps.length}/5)
                </button>
              )}
              <button
                type="button"
                disabled={!name.trim()}
                onClick={() => void handleSaveRecipe()}
                className="rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-[var(--accent-ink)] disabled:opacity-50 cursor-pointer"
              >
                Save Recipe
              </button>
            </div>
          </div>
        ) : (
          <div className="grid gap-6 lg:grid-cols-12">
            <div className="space-y-2 lg:col-span-4">
              {recipes.map((recipe) => {
                const active = selected?.id === recipe.id;
                return (
                  <div
                    key={recipe.id}
                    className={`rounded-xl border p-4 transition-colors ${
                      active
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                        : 'border-[var(--border)] bg-[var(--surface)]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setSelectedId(recipe.id)}
                        className="flex-1 text-left cursor-pointer"
                      >
                        <div className="flex items-center gap-2">
                          <Workflow className="h-4 w-4 text-[var(--accent)] shrink-0" />
                          <span className="font-display text-sm font-semibold">{recipe.name}</span>
                        </div>
                        <p className="mt-1 text-xs text-[var(--text-muted)]">{recipe.description}</p>
                        <p className="mt-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                          {recipe.steps.length} steps
                        </p>
                      </button>
                      <button
                        type="button"
                        aria-label={`Delete recipe ${recipe.name}`}
                        onClick={() => void handleDelete(recipe.id)}
                        className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="space-y-4 lg:col-span-8">
              {selected && (
                <div className="space-y-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
                  <div>
                    <h2 className="font-display text-lg font-semibold">{selected.name}</h2>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {selected.steps.map((s, i) => (
                        <span
                          key={s.id}
                          className="rounded border border-[var(--border)] bg-[var(--canvas)] px-2 py-1 font-mono text-[11px] text-[var(--text-muted)]"
                        >
                          {i + 1}. {s.title}
                        </span>
                      ))}
                    </div>
                  </div>

                  <textarea
                    rows={3}
                    placeholder="Enter recipe {{input}} (e.g., domain URL, keyword topic, or product idea)..."
                    value={runInput}
                    onChange={(e) => setRunInput(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] p-3 text-sm"
                  />

                  <button
                    type="button"
                    disabled={running || !runInput.trim()}
                    onClick={() => void handleRun()}
                    className="inline-flex items-center gap-2 rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-[var(--accent-ink)] disabled:opacity-50 cursor-pointer"
                  >
                    {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                    {running ? 'Running Sequential Pipeline...' : 'Run Recipe'}
                  </button>
                </div>
              )}

              {outputs.map((out, idx) => (
                <div key={out.stepId} className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-display text-sm font-semibold">
                      Step {idx + 1}: {out.title}
                    </span>
                    <div className="flex items-center gap-2">
                      {out.action === 'wp_draft' && (
                        <span className="rounded border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                          WP Draft Ready
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => exportMarkdown(out.title, out.output)}
                        className="inline-flex items-center gap-1 rounded border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1 text-[11px] cursor-pointer"
                      >
                        <Download className="h-3 w-3" /> .md
                      </button>
                    </div>
                  </div>
                  <pre className="whitespace-pre-wrap rounded-lg bg-[var(--canvas)] p-3 font-mono text-xs text-[var(--text)]">
                    {out.output}
                  </pre>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
