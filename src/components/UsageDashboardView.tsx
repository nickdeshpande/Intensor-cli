import { useEffect, useState } from 'react';
import { AlertTriangle, DollarSign, Save } from 'lucide-react';
import { api } from '../lib/api.ts';
import type { ModelRate, UsageSummary } from '../lib/types.ts';

interface UsageDashboardViewProps {
  onUsageUpdated?: (summary: UsageSummary) => void;
}

export function UsageDashboardView({ onUsageUpdated }: UsageDashboardViewProps) {
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [ratesDraft, setRatesDraft] = useState<Record<string, ModelRate>>({});
  const [dailyLimit, setDailyLimit] = useState(5);
  const [monthlyLimit, setMonthlyLimit] = useState(50);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    api
      .getUsage()
      .then((data) => {
        setSummary(data);
        setRatesDraft(data.rates);
        setDailyLimit(data.budget.dailyUsdLimit);
        setMonthlyLimit(data.budget.monthlyUsdLimit);
        onUsageUpdated?.(data);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Failed to load usage metrics.'));
  }, [onUsageUpdated]);

  async function handleSaveRates() {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const updated = await api.updateUsageRates(ratesDraft);
      setSummary(updated);
      onUsageUpdated?.(updated);
      setNotice('Saved per-1M token rates.');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save rates.');
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveBudget() {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const updated = await api.updateUsageBudget({
        dailyUsdLimit: Number(dailyLimit) || 0,
        monthlyUsdLimit: Number(monthlyLimit) || 0,
      });
      setSummary(updated);
      onUsageUpdated?.(updated);
      setNotice('Saved soft USD budget thresholds.');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save budget.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex-1 overflow-y-auto px-6 py-8">
      <div className="mx-auto max-w-6xl space-y-6">
        <div className="border-b border-[var(--border)] pb-5">
          <h1 className="font-display text-2xl font-semibold tracking-tight">Usage &amp; Budget Dashboard</h1>
          <p className="mt-1 text-sm text-[var(--text-muted)]">
            Local token and USD cost accounting in <code className="font-mono">data/usage.json</code>. NVIDIA NIM defaults to <code className="font-mono">$0.00</code> per 1M tokens.
          </p>
        </div>

        {(summary?.dailyExceeded || summary?.monthlyExceeded) && (
          <div role="alert" className="flex items-center gap-2 rounded-xl border border-amber-500/50 bg-amber-500/10 px-4 py-3 text-sm text-amber-400">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              Soft budget warning: {summary.dailyExceeded ? 'Daily' : 'Monthly'} USD limit reached (${summary.dailyUsd.toFixed(4)} today / ${summary.monthlyUsd.toFixed(4)} this month).
            </span>
          </div>
        )}

        {notice && (
          <div className="rounded-xl border border-[var(--accent)] bg-[var(--accent-soft)] px-4 py-2.5 text-xs font-medium text-[var(--accent)]">
            {notice}
          </div>
        )}

        {error && (
          <div role="alert" className="rounded-xl border border-red-500/40 bg-[var(--danger-soft)] px-4 py-2.5 text-xs text-[var(--danger)]">
            {error}
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[
            { label: 'Today (USD)', value: `$${(summary?.dailyUsd ?? 0).toFixed(4)}` },
            { label: 'This Month (USD)', value: `$${(summary?.monthlyUsd ?? 0).toFixed(4)}` },
            {
              label: 'Total Tokens',
              value: ((summary?.totalInputTokens ?? 0) + (summary?.totalOutputTokens ?? 0)).toLocaleString(),
            },
            { label: 'Total Calls', value: String(summary?.totalCalls ?? 0) },
          ].map((kpi) => (
            <div key={kpi.label} className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
              <div className="text-xs text-[var(--text-muted)]">{kpi.label}</div>
              <div className="mt-1 font-mono text-2xl font-semibold text-[var(--text)]">{kpi.value}</div>
            </div>
          ))}
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          <div className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-base font-semibold">Editable Rates ($ / 1M tokens)</h2>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveRates()}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-[var(--accent-ink)] cursor-pointer"
              >
                <Save className="h-3.5 w-3.5" /> Save Rates
              </button>
            </div>
            <div className="space-y-2">
              {Object.entries(ratesDraft).map(([key, rate]) => (
                <div key={key} className="grid grid-cols-3 items-center gap-2 text-xs">
                  <span className="font-mono text-[var(--text)]">{key}</span>
                  <label className="flex items-center gap-1 text-[var(--text-muted)]">
                    In
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      value={rate.inputPer1M}
                      onChange={(e) =>
                        setRatesDraft((prev) => ({
                          ...prev,
                          [key]: { ...prev[key], inputPer1M: Number(e.target.value) || 0 },
                        }))
                      }
                      className="w-full rounded border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1 font-mono text-[var(--text)]"
                    />
                  </label>
                  <label className="flex items-center gap-1 text-[var(--text-muted)]">
                    Out
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      value={rate.outputPer1M}
                      onChange={(e) =>
                        setRatesDraft((prev) => ({
                          ...prev,
                          [key]: { ...prev[key], outputPer1M: Number(e.target.value) || 0 },
                        }))
                      }
                      className="w-full rounded border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1 font-mono text-[var(--text)]"
                    />
                  </label>
                </div>
              ))}
            </div>
          </div>

          <div className="space-y-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-base font-semibold">Soft Budget Alerts</h2>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveBudget()}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-[var(--accent-ink)] cursor-pointer"
              >
                <DollarSign className="h-3.5 w-3.5" /> Save Budget
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3 text-xs">
              <label className="space-y-1">
                <span className="text-[var(--text-muted)]">Daily Limit (USD)</span>
                <input
                  type="number"
                  min={0}
                  step="0.5"
                  value={dailyLimit}
                  onChange={(e) => setDailyLimit(Number(e.target.value))}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 font-mono text-sm"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[var(--text-muted)]">Monthly Limit (USD)</span>
                <input
                  type="number"
                  min={0}
                  step="1"
                  value={monthlyLimit}
                  onChange={(e) => setMonthlyLimit(Number(e.target.value))}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 font-mono text-sm"
                />
              </label>
            </div>
            <div className="border-t border-[var(--border)] pt-3">
              <div className="mb-2 text-xs font-semibold text-[var(--text-muted)]">By Provider</div>
              {Object.keys(summary?.byProvider ?? {}).length === 0 ? (
                <p className="text-xs text-[var(--text-muted)]">No usage events recorded yet.</p>
              ) : (
                <div className="space-y-1.5 font-mono text-xs">
                  {Object.entries(summary?.byProvider ?? {}).map(([prov, stats]) => (
                    <div key={prov} className="flex items-center justify-between rounded bg-[var(--canvas)] px-3 py-1.5">
                      <span>{prov} ({stats.calls} calls)</span>
                      <span className="text-[var(--accent)]">${stats.costUsd.toFixed(4)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
          <h2 className="mb-3 font-display text-base font-semibold">Model Breakdown</h2>
          {(summary?.byModel.length ?? 0) === 0 ? (
            <p className="text-xs text-[var(--text-muted)]">Run chats or recipes to populate per-model token costs.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--border)] text-[var(--text-muted)]">
                  <tr>
                    <th className="py-2 pr-4">Provider</th>
                    <th className="py-2 pr-4">Model</th>
                    <th className="py-2 pr-4">Calls</th>
                    <th className="py-2 pr-4">Input</th>
                    <th className="py-2 pr-4">Output</th>
                    <th className="py-2 text-right">Cost (USD)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)] font-mono">
                  {summary?.byModel.map((m) => (
                    <tr key={`${m.provider}:${m.model}`}>
                      <td className="py-2 pr-4">{m.provider}</td>
                      <td className="py-2 pr-4">{m.model}</td>
                      <td className="py-2 pr-4">{m.calls}</td>
                      <td className="py-2 pr-4">{m.inputTokens.toLocaleString()}</td>
                      <td className="py-2 pr-4">{m.outputTokens.toLocaleString()}</td>
                      <td className="py-2 text-right text-[var(--accent)]">${m.costUsd.toFixed(4)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
