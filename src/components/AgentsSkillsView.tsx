import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Github,
  Loader2,
  Plus,
  Shield,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { api } from '../lib/api.ts';
import type { AgentDef, AgentPolicyMode, AgentsStoreData, LocalDiscoveredSkill, MarketplacePluginItem, SkillDef } from '../lib/types.ts';

interface AgentsSkillsViewProps {
  initialSection?: 'skills' | 'marketplace' | 'local' | 'agents' | 'prompts';
  onInsertPrompt?: (text: string) => void;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const str = String(reader.result || '');
      const idx = str.indexOf(',');
      resolve(idx >= 0 ? str.slice(idx + 1) : str);
    };
    reader.onerror = () => reject(new Error('Failed to read file.'));
    reader.readAsDataURL(file);
  });
}

export function AgentsSkillsView({ initialSection = 'skills', onInsertPrompt }: AgentsSkillsViewProps) {
  const [section, setSection] = useState<'skills' | 'marketplace' | 'local' | 'agents' | 'prompts'>(initialSection);
  const [localSkills, setLocalSkills] = useState<LocalDiscoveredSkill[]>([]);
  const [localScanned, setLocalScanned] = useState(false);
  const [marketplace, setMarketplace] = useState<MarketplacePluginItem[]>([]);
  const [marketQuery, setMarketQuery] = useState('');
  const [store, setStore] = useState<AgentsStoreData>({
    version: 1,
    agents: [],
    skills: [],
    prompts: [],
    updatedAt: '',
  });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [banner, setBanner] = useState('');
  const [expandedPacks, setExpandedPacks] = useState<Record<string, boolean>>({});

  // Import state
  const [githubUrl, setGithubUrl] = useState('');
  const [packName, setPackName] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  // Skill editor
  const [skillName, setSkillName] = useState('');
  const [skillPack, setSkillPack] = useState('Custom');
  const [skillDesc, setSkillDesc] = useState('');
  const [skillContent, setSkillContent] = useState('');

  // Agent editor
  const [agentName, setAgentName] = useState('');
  const [agentDesc, setAgentDesc] = useState('');
  const [agentInstructions, setAgentInstructions] = useState('');
  const [agentMode, setAgentMode] = useState<AgentPolicyMode>('guarded');
  const [agentAllowedPaths, setAgentAllowedPaths] = useState('src/, server/, docs/');
  const [agentForbiddenPaths, setAgentForbiddenPaths] = useState('.env, data/auth.json, .git/');
  const [agentAllowedTools, setAgentAllowedTools] = useState('intensor_status, intensor_web_search');
  const [agentMaxSteps, setAgentMaxSteps] = useState(10);
  const [agentMaxTokens, setAgentMaxTokens] = useState(8192);

  // Prompt template editor
  const [promptTitle, setPromptTitle] = useState('');
  const [promptCategory, setPromptCategory] = useState('Engineering');
  const [promptTemplate, setPromptTemplate] = useState('');

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  useEffect(() => {
    let active = true;
    Promise.all([
      api.getAgentsStore(),
      api.getPluginMarketplace().catch(() => ({ items: [] as MarketplacePluginItem[] })),
    ])
      .then(([data, mktRes]) => {
        if (!active) return;
        setStore(data);
        setMarketplace(mktRes.items);
        const initExpanded: Record<string, boolean> = {};
        for (const s of data.skills) initExpanded[s.packName || 'Custom'] = true;
        setExpandedPacks(initExpanded);
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : 'Failed to load agents & skills.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const skillsByPack = useMemo(() => {
    const groups = new Map<string, SkillDef[]>();
    for (const s of store.skills) {
      const key = s.packName || 'Custom';
      const arr = groups.get(key) ?? [];
      arr.push(s);
      groups.set(key, arr);
    }
    return Array.from(groups.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [store.skills]);

  function togglePack(name: string) {
    setExpandedPacks((prev) => ({ ...prev, [name]: !(prev[name] ?? true) }));
  }

  async function handleGitHubImport() {
    if (!githubUrl.trim()) return;
    setBusy(true);
    setError('');
    setBanner('');
    try {
      const res = await api.importAgentsFromGitHub(githubUrl.trim(), packName.trim() || undefined);
      setStore(res.store);
      setExpandedPacks((prev) => ({ ...prev, [res.packName]: true }));
      const total = res.installedSkills + res.installedAgents;
      setBanner(`Installed ${res.installedSkills} ${res.installedSkills === 1 ? 'skill' : 'skills'}${res.installedAgents ? ` & ${res.installedAgents} ${res.installedAgents === 1 ? 'agent' : 'agents'}` : ''} from ${res.packName}${total === 0 ? ' (no matching entries)' : ''}`);
      setGithubUrl('');
      setPackName('');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'GitHub import failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleFileUpload(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setError('');
    setBanner('');
    try {
      const base64 = await fileToBase64(file);
      const res = await api.importAgentsFromUpload(file.name, base64, packName.trim() || undefined);
      setStore(res.store);
      setExpandedPacks((prev) => ({ ...prev, [res.packName]: true }));
      setBanner(
        `Installed ${res.installedSkills} ${res.installedSkills === 1 ? 'skill' : 'skills'}${res.installedAgents ? ` & ${res.installedAgents} ${res.installedAgents === 1 ? 'agent' : 'agents'}` : ''} from ${res.packName}`
      );
      setPackName('');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Upload import failed.');
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function handleSaveSkill() {
    if (!skillName.trim() || !skillContent.trim()) return;
    setBusy(true);
    setError('');
    setBanner('');
    try {
      const targetPack = skillPack.trim() || 'Custom';
      const res = await api.saveSkill({
        name: skillName.trim(),
        packName: targetPack,
        description: skillDesc.trim(),
        content: skillContent.trim(),
      });
      setStore(res.store);
      setExpandedPacks((prev) => ({ ...prev, [targetPack]: true }));
      setBanner(`Installed 1 skill from ${targetPack}`);
      setSkillName('');
      setSkillDesc('');
      setSkillContent('');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save skill.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveAgent() {
    if (!agentName.trim() || !agentInstructions.trim()) return;
    setBusy(true);
    setError('');
    setBanner('');
    try {
      const res = await api.saveAgent({
        name: agentName.trim(),
        description: agentDesc.trim(),
        instructions: agentInstructions.trim(),
        policy: {
          mode: agentMode,
          allowedPaths: agentAllowedPaths.split(',').map((s) => s.trim()).filter(Boolean),
          forbiddenPaths: agentForbiddenPaths.split(',').map((s) => s.trim()).filter(Boolean),
          allowedTools: agentAllowedTools.split(',').map((s) => s.trim()).filter(Boolean),
          maxSteps: agentMaxSteps,
          maxTokens: agentMaxTokens,
        },
      });
      setStore(res.store);
      setBanner(`Saved agent "${res.agent.name}" with hard policy (${res.agent.policy.mode}).`);
      setAgentName('');
      setAgentDesc('');
      setAgentInstructions('');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save agent.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSavePrompt() {
    if (!promptTitle.trim() || !promptTemplate.trim()) return;
    setBusy(true);
    setError('');
    setBanner('');
    try {
      const res = await api.savePromptTemplate({
        title: promptTitle.trim(),
        category: promptCategory.trim() || 'General',
        template: promptTemplate.trim(),
      });
      setStore(res.store);
      setBanner(`Saved prompt template "${res.prompt.title}".`);
      setPromptTitle('');
      setPromptTemplate('');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save prompt template.');
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleSkill(skill: SkillDef) {
    try {
      const res = await api.toggleSkillActive(skill.id, !skill.active);
      setStore(res.store);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to update skill.');
    }
  }

  async function handleDeleteSkill(id: string) {
    try {
      const res = await api.deleteSkill(id);
      setStore(res.store);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to delete skill.');
    }
  }

  async function handleDeletePack(name: string) {
    try {
      const res = await api.deleteAgentPack(name);
      setStore(res.store);
      setBanner(`Deleted pack "${name}".`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to delete pack.');
    }
  }

  async function handleDeleteAgent(agent: AgentDef) {
    try {
      const res = await api.deleteAgent(agent.id);
      setStore(res.store);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to delete agent.');
    }
  }

  async function handleDeletePrompt(id: string) {
    try {
      const res = await api.deletePromptTemplate(id);
      setStore(res.store);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to delete prompt template.');
    }
  }

  return (
    <div className="flex-1 overflow-y-auto px-6 py-8">
      <div className="mx-auto max-w-6xl space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[var(--border)] pb-5">
          <div>
            <h1 className="font-display text-2xl font-semibold tracking-tight">
              {section === 'prompts' ? 'Saved Prompt Templates' : 'Agents & Progressive Skills'}
            </h1>
            <p className="mt-1 text-sm text-[var(--text-muted)]">
              Import <code className="font-mono">AGENTS.md</code>, <code className="font-mono">CLAUDE.md</code>, <code className="font-mono">.cursorrules</code>, <code className="font-mono">.windsurfrules</code>, <code className="font-mono">.claude/agents/*.md</code>, <code className="font-mono">SKILL-CATALOG.md</code>, and <code className="font-mono">SKILL.md</code> with SHA-256 hashing and hard backend policy boundaries.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-1" role="tablist">
            {(
              [
                { id: 'skills', label: `Installed (${store.skills.length})` },
                { id: 'local', label: localScanned ? `On This Mac (${localSkills.length})` : 'On This Mac' },
                { id: 'marketplace', label: `Marketplace (${marketplace.length})` },
                { id: 'agents', label: `Agents (${store.agents.length})` },
                { id: 'prompts', label: `Prompts (${store.prompts.length})` },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSection(tab.id)}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium cursor-pointer ${
                  section === tab.id
                    ? 'bg-[var(--accent)] text-[var(--accent-ink)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {banner && (
          <div
            role="status"
            className="flex items-center gap-2 rounded-xl border border-[var(--accent)] bg-[var(--accent-soft)] px-4 py-3 text-sm font-medium text-[var(--accent)]"
          >
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{banner}</span>
          </div>
        )}

        {error && (
          <div role="alert" className="rounded-xl border border-red-500/40 bg-[var(--danger-soft)] px-4 py-3 text-xs text-[var(--danger)]">
            {error}
          </div>
        )}

        {section !== 'prompts' && (
          <div className="grid gap-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 md:grid-cols-2">
            <div className="space-y-2.5">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                <Github className="h-3.5 w-3.5" /> Import from GitHub URL
              </div>
              <input
                type="url"
                placeholder="https://github.com/owner/repo"
                value={githubUrl}
                onChange={(e) => setGithubUrl(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 font-mono text-xs text-[var(--text)]"
              />
              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder="Optional Pack Name"
                  value={packName}
                  onChange={(e) => setPackName(e.target.value)}
                  className="flex-1 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-1.5 text-xs text-[var(--text)]"
                />
                <button
                  type="button"
                  disabled={busy || !githubUrl.trim()}
                  onClick={() => void handleGitHubImport()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-semibold text-[var(--accent-ink)] disabled:opacity-50 cursor-pointer"
                >
                  {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                  Import Repo
                </button>
              </div>
            </div>

            <div className="space-y-2.5 border-t border-[var(--border)] pt-4 md:border-l md:border-t-0 md:pl-5 md:pt-0">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                <Upload className="h-3.5 w-3.5" /> Upload .zip / .md / .json / .js
              </div>
              <p className="text-xs text-[var(--text-muted)]">
                Up to 500 entries / 15 MB. Automatically skips <code className="font-mono">__MACOSX</code> and <code className="font-mono">.DS_Store</code> and computes SHA-256 source hashes.
              </p>
              <input
                ref={fileRef}
                type="file"
                accept=".zip,.md,.json,.js,.txt,.cursorrules,.windsurfrules"
                onChange={(e) => void handleFileUpload(e.target.files?.[0])}
                className="sr-only"
                id="agents-pack-upload"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => fileRef.current?.click()}
                className="inline-flex items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-4 py-2 text-xs font-medium text-[var(--text)] hover:border-[var(--accent)] cursor-pointer"
              >
                <Upload className="h-3.5 w-3.5" /> Choose File or Pack ZIP
              </button>
            </div>
          </div>
        )}

        {section === 'local' ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
              <div>
                <h2 className="font-display text-sm font-semibold">Optional Import from This Mac {localScanned ? `(${localSkills.length})` : ''}</h2>
                <p className="text-xs text-[var(--text-muted)]">
                  Local Mac skills auto-load in Intensor CLI only and stay separate from Web App skills. Click <strong>Scan This Mac</strong> if you want to selectively import any into the Web App.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    setError('');
                    try {
                      const res = await api.getLocalSkills();
                      setLocalSkills(res.localSkills);
                      setLocalScanned(true);
                    } catch (err: unknown) {
                      setError(err instanceof Error ? err.message : 'Scan failed.');
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--canvas)] px-3.5 py-2 text-xs font-medium hover:bg-[var(--surface-hover)] disabled:opacity-50 cursor-pointer"
                >
                  {localScanned ? 'Rescan Mac' : 'Scan This Mac'}
                </button>
                {localScanned && localSkills.length > 0 && (
                  <button
                    type="button"
                    disabled={busy || localSkills.every((s) => s.installedInStore)}
                    onClick={async () => {
                      setBusy(true);
                      setError('');
                      try {
                        const res = await api.importLocalSkills({ importAll: true });
                        setStore(res.store);
                        setLocalSkills(res.localSkills);
                        setBanner(`Imported ${res.imported} local Mac skill(s) into Web App.`);
                      } catch (err: unknown) {
                        setError(err instanceof Error ? err.message : 'Import failed.');
                      } finally {
                        setBusy(false);
                      }
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-xs font-semibold text-[var(--accent-ink)] disabled:opacity-50 cursor-pointer"
                  >
                    <Plus className="h-3.5 w-3.5" /> Import All ({localSkills.filter((s) => !s.installedInStore).length})
                  </button>
                )}
              </div>
            </div>

            {!localScanned ? (
              <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-8 text-center text-xs text-[var(--text-muted)]">
                Not scanned yet. Click <strong>Scan This Mac</strong> above to inspect local skills without slowing down the Web App.
              </div>
            ) : localSkills.length === 0 ? (
              <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-8 text-center text-xs text-[var(--text-muted)]">
                No local SKILL.md or plugin files detected in your home or workspace directories.
              </div>
            ) : (
              <div className="grid gap-3 md:grid-cols-2">
                {localSkills.map((loc) => (
                  <div key={loc.id} className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 flex flex-col justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-display text-sm font-semibold">{loc.name}</span>
                        <span className="font-mono text-[10px] rounded border border-[var(--border)] px-1.5 py-0.5 text-[var(--text-muted)]">
                          {loc.source}
                        </span>
                      </div>
                      <p className="text-xs text-[var(--text-muted)] line-clamp-2">{loc.description}</p>
                      <p className="font-mono text-[10px] text-[var(--text-muted)] truncate">{loc.filePath}</p>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-[10px] text-[var(--text-muted)]">~{loc.estimatedTokens} tok</span>
                      <button
                        type="button"
                        disabled={busy || loc.installedInStore}
                        onClick={async () => {
                          setBusy(true);
                          setError('');
                          try {
                            const res = await api.importLocalSkills({ id: loc.id });
                            setStore(res.store);
                            setLocalSkills(res.localSkills);
                            setBanner(`Imported "${loc.name}" into Intensor.`);
                          } catch (err: unknown) {
                            setError(err instanceof Error ? err.message : 'Import failed.');
                          } finally {
                            setBusy(false);
                          }
                        }}
                        className={`rounded-lg px-3 py-1.5 text-xs font-medium cursor-pointer disabled:opacity-60 ${
                          loc.installedInStore
                            ? 'border border-[var(--accent)]/40 bg-[var(--accent-soft)] text-[var(--accent)]'
                            : 'bg-[var(--accent)] text-[var(--accent-ink)]'
                        }`}
                      >
                        {loc.installedInStore ? 'Active in Intensor' : 'Import Skill'}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : section === 'marketplace' ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <input
                type="search"
                aria-label="Search plugin marketplace"
                placeholder="Search marketplace plugins & skills..."
                value={marketQuery}
                onChange={(e) => setMarketQuery(e.target.value)}
                className="w-full max-w-md rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs"
              />
              <span className="text-xs text-[var(--text-muted)]">1-click install from GitHub or built-in packs</span>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              {marketplace
                .filter((item) => {
                  const q = marketQuery.trim().toLowerCase();
                  if (!q) return true;
                  return (
                    item.name.toLowerCase().includes(q) ||
                    item.description.toLowerCase().includes(q) ||
                    item.category.toLowerCase().includes(q) ||
                    item.author.toLowerCase().includes(q)
                  );
                })
                .map((item) => {
                  const installed = store.skills.some(
                    (s) =>
                      s.id === `skl_mkt_${item.id}` ||
                      (s.packName || '').toLowerCase() === item.name.toLowerCase()
                  );
                  return (
                    <div key={item.id} className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 flex flex-col justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-display text-sm font-semibold">{item.name}</span>
                          <span className="font-mono text-[10px] rounded bg-[var(--accent-soft)] text-[var(--accent)] px-1.5 py-0.5">
                            {item.category}
                          </span>
                        </div>
                        <p className="text-xs text-[var(--text-muted)]">{item.description}</p>
                        <div className="font-mono text-[10px] text-[var(--text-muted)]">
                          by {item.author} {item.githubUrl ? `· ${item.githubUrl}` : '· Built-in offline pack'}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          setError('');
                          setBanner('');
                          try {
                            const res = await api.installMarketplacePlugin(item.id);
                            setStore(res.store);
                            setBanner(`Installed "${res.packName}" (${res.installedSkills} skill(s), ${res.installedAgents} agent(s)).`);
                          } catch (err: unknown) {
                            setError(err instanceof Error ? err.message : 'Marketplace install failed.');
                          } finally {
                            setBusy(false);
                          }
                        }}
                        className={`self-start rounded-lg px-3.5 py-1.5 text-xs font-semibold cursor-pointer disabled:opacity-50 ${
                          installed
                            ? 'border border-[var(--accent)]/40 bg-[var(--accent-soft)] text-[var(--accent)]'
                            : 'bg-[var(--accent)] text-[var(--accent-ink)]'
                        }`}
                      >
                        {installed ? 'Installed · Re-sync' : '1-Click Install'}
                      </button>
                    </div>
                  );
                })}
            </div>
          </div>
        ) : loading ? (
          <div className="py-12 text-center text-sm text-[var(--text-muted)]">Loading agents and skills...</div>
        ) : section === 'skills' ? (
          <div className="grid gap-6 lg:grid-cols-12">
            <div className="space-y-3 lg:col-span-7">
              {skillsByPack.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border)] bg-[var(--surface)] p-8 text-center text-sm text-[var(--text-muted)]">
                  No skills installed yet. Import from GitHub, upload a ZIP/Markdown pack, or create one in the editor.
                </div>
              ) : (
                skillsByPack.map(([pack, items]) => {
                  const open = expandedPacks[pack] ?? true;
                  return (
                    <div key={pack} className="overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)]">
                      <div className="flex items-center justify-between gap-2 bg-[var(--surface-hover)] px-4 py-2.5">
                        <button
                          type="button"
                          onClick={() => togglePack(pack)}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left text-sm font-semibold text-[var(--text)] cursor-pointer"
                        >
                          {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                          <span className="truncate">{pack}</span>
                          <span className="font-mono text-[11px] font-normal text-[var(--text-muted)]">
                            {items.length} skill{items.length === 1 ? '' : 's'}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeletePack(pack)}
                          className="inline-flex items-center gap-1 rounded-md border border-red-500/30 px-2 py-1 text-[11px] text-[var(--danger)] hover:bg-[var(--danger-soft)] cursor-pointer"
                        >
                          <Trash2 className="h-3 w-3" /> Delete Pack
                        </button>
                      </div>
                      {open && (
                        <div className="divide-y divide-[var(--border)]">
                          {items.map((skill) => (
                            <div key={skill.id} className="flex items-start justify-between gap-3 px-4 py-3">
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-mono text-xs font-semibold text-[var(--text)]">{skill.name}</span>
                                  <span className="rounded border border-[var(--border)] bg-[var(--input-bg)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                                    ~{skill.estimatedTokens} tok
                                  </span>
                                  {skill.sourceHash && (
                                    <span className="font-mono text-[10px] text-[var(--text-muted)] opacity-75">
                                      sha256:{skill.sourceHash.slice(0, 8)}
                                    </span>
                                  )}
                                </div>
                                <p className="mt-1 text-xs text-[var(--text-muted)]">{skill.description}</p>
                              </div>
                              <div className="flex items-center gap-2 shrink-0">
                                <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--text-muted)] cursor-pointer">
                                  <input
                                    type="checkbox"
                                    checked={skill.active}
                                    onChange={() => void handleToggleSkill(skill)}
                                    className="accent-[var(--accent)]"
                                  />
                                  Active
                                </label>
                                <button
                                  type="button"
                                  aria-label={`Delete skill ${skill.name}`}
                                  onClick={() => void handleDeleteSkill(skill.id)}
                                  className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            <div className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 lg:col-span-5 self-start">
              <h2 className="font-display text-base font-semibold">In-App Skill Editor</h2>
              <input
                type="text"
                placeholder="Skill name (e.g. ssrf-guard)"
                value={skillName}
                onChange={(e) => setSkillName(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs"
              />
              <input
                type="text"
                placeholder="Author / Pack name (e.g. Security Core)"
                value={skillPack}
                onChange={(e) => setSkillPack(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs"
              />
              <input
                type="text"
                placeholder="Short description"
                value={skillDesc}
                onChange={(e) => setSkillDesc(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs"
              />
              <textarea
                rows={6}
                placeholder="Skill instructions loaded progressively when relevant..."
                value={skillContent}
                onChange={(e) => setSkillContent(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] p-3 font-mono text-xs"
              />
              <button
                type="button"
                disabled={busy || !skillName.trim() || !skillContent.trim()}
                onClick={() => void handleSaveSkill()}
                className="w-full rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-[var(--accent-ink)] disabled:opacity-50 cursor-pointer"
              >
                Save Skill
              </button>
            </div>
          </div>
        ) : section === 'agents' ? (
          <div className="grid gap-6 lg:grid-cols-12">
            <div className="space-y-3 lg:col-span-7">
              {store.agents.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border)] bg-[var(--surface)] p-8 text-center text-sm text-[var(--text-muted)]">
                  No agents defined yet. Import <code className="font-mono">AGENTS.md</code> or create a policy-bounded agent on the right.
                </div>
              ) : (
                store.agents.map((agent) => (
                  <div key={agent.id} className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Shield className="h-4 w-4 text-[var(--accent)]" />
                          <span className="font-display text-sm font-semibold">{agent.name}</span>
                          <span className="rounded border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[var(--accent)]">
                            {agent.policy.mode}
                          </span>
                        </div>
                        <p className="mt-1 text-xs text-[var(--text-muted)]">{agent.description}</p>
                      </div>
                      <button
                        type="button"
                        aria-label={`Delete agent ${agent.name}`}
                        onClick={() => void handleDeleteAgent(agent)}
                        className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                    <div className="grid gap-1.5 rounded-lg bg-[var(--canvas)] p-2.5 font-mono text-[11px] text-[var(--text-muted)] sm:grid-cols-2">
                      <div>maxSteps: {agent.policy.maxSteps} · maxTokens: {agent.policy.maxTokens}</div>
                      <div>tools: {agent.policy.allowedTools.join(', ') || 'none'}</div>
                      <div className="sm:col-span-2 truncate">
                        forbidden: {agent.policy.forbiddenPaths.slice(0, 6).join(', ')}
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 lg:col-span-5 self-start">
              <h2 className="font-display text-base font-semibold">Create Hard-Policy Agent</h2>
              <input
                type="text"
                placeholder="Agent name"
                value={agentName}
                onChange={(e) => setAgentName(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs"
              />
              <input
                type="text"
                placeholder="Description"
                value={agentDesc}
                onChange={(e) => setAgentDesc(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs"
              />
              <textarea
                rows={4}
                placeholder="Agent system instructions..."
                value={agentInstructions}
                onChange={(e) => setAgentInstructions(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] p-3 font-mono text-xs"
              />
              <div className="grid grid-cols-3 gap-2">
                <select
                  aria-label="Policy mode"
                  value={agentMode}
                  onChange={(e) => setAgentMode(e.target.value as AgentPolicyMode)}
                  className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1.5 text-xs"
                >
                  <option value="strict">Strict</option>
                  <option value="guarded">Guarded</option>
                  <option value="plan-only">Plan-Only</option>
                </select>
                <input
                  type="number"
                  min={1}
                  max={25}
                  value={agentMaxSteps}
                  onChange={(e) => setAgentMaxSteps(Number(e.target.value))}
                  aria-label="Max steps"
                  className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1.5 font-mono text-xs"
                />
                <input
                  type="number"
                  min={256}
                  max={64000}
                  value={agentMaxTokens}
                  onChange={(e) => setAgentMaxTokens(Number(e.target.value))}
                  aria-label="Max tokens"
                  className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1.5 font-mono text-xs"
                />
              </div>
              <input
                type="text"
                placeholder="allowedPaths (comma separated)"
                value={agentAllowedPaths}
                onChange={(e) => setAgentAllowedPaths(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-1.5 font-mono text-[11px]"
              />
              <input
                type="text"
                placeholder="forbiddenPaths (.env, data/auth.json, .git/ always blocked)"
                value={agentForbiddenPaths}
                onChange={(e) => setAgentForbiddenPaths(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-1.5 font-mono text-[11px]"
              />
              <input
                type="text"
                placeholder="allowedTools (comma separated)"
                value={agentAllowedTools}
                onChange={(e) => setAgentAllowedTools(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-1.5 font-mono text-[11px]"
              />
              <button
                type="button"
                disabled={busy || !agentName.trim() || !agentInstructions.trim()}
                onClick={() => void handleSaveAgent()}
                className="w-full rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-[var(--accent-ink)] disabled:opacity-50 cursor-pointer"
              >
                Save Policy-Bounded Agent
              </button>
            </div>
          </div>
        ) : (
          <div className="grid gap-6 lg:grid-cols-12">
            <div className="space-y-3 lg:col-span-7">
              {store.prompts.map((p) => (
                <div key={p.id} className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <Sparkles className="h-4 w-4 text-[var(--accent)]" />
                        <span className="font-display text-sm font-semibold">{p.title}</span>
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">{p.category}</span>
                      </div>
                      {p.variables.length > 0 && (
                        <p className="mt-0.5 font-mono text-[10px] text-[var(--accent)]">
                          Vars: {p.variables.map((v) => `{{${v}}}`).join(', ')}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      {onInsertPrompt && (
                        <button
                          type="button"
                          onClick={() => onInsertPrompt(p.template)}
                          className="rounded-md border border-[var(--accent)]/50 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] cursor-pointer"
                        >
                          Use in Chat
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label={`Delete prompt ${p.title}`}
                        onClick={() => void handleDeletePrompt(p.id)}
                        className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                  <pre className="whitespace-pre-wrap rounded-lg bg-[var(--canvas)] p-3 font-mono text-xs text-[var(--text-muted)]">
                    {p.template}
                  </pre>
                </div>
              ))}
            </div>

            <div className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 lg:col-span-5 self-start">
              <h2 className="font-display text-base font-semibold">New Prompt Template</h2>
              <input
                type="text"
                placeholder="Template title"
                value={promptTitle}
                onChange={(e) => setPromptTitle(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs"
              />
              <input
                type="text"
                placeholder="Category (Engineering, SEO, Product)"
                value={promptCategory}
                onChange={(e) => setPromptCategory(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-xs"
              />
              <textarea
                rows={6}
                placeholder="Use {{variable}} placeholders..."
                value={promptTemplate}
                onChange={(e) => setPromptTemplate(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] p-3 font-mono text-xs"
              />
              <button
                type="button"
                disabled={busy || !promptTitle.trim() || !promptTemplate.trim()}
                onClick={() => void handleSavePrompt()}
                className="w-full rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-[var(--accent-ink)] disabled:opacity-50 cursor-pointer"
              >
                Save Prompt Template
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
