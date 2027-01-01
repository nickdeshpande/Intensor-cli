import { useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  KeyRound,
  Search,
  Settings,
} from 'lucide-react';

interface GuideSection {
  heading: string;
  body: string[];
  code?: string;
  bullets?: string[];
}

interface GuideChapter {
  id: string;
  group: 'Getting Started' | 'Daily Workflow' | 'Integrations & Reference';
  title: string;
  summary: string;
  sections: GuideSection[];
}

const CHAPTERS: GuideChapter[] = [
  {
    id: 'quick-start',
    group: 'Getting Started',
    title: '1. Quick Start & TOTP',
    summary: 'Launch Intensor locally, claim your admin account, and lock it down with scrypt + Authenticator QR.',
    sections: [
      {
        heading: 'First-Run Setup',
        body: [
          'Intensor v4.0.0 runs locally with zero CDNs and keeps your conversations, encrypted keys, and backups inside ./data/.',
          'On first launch, claim your workspace with your email, a strong password, an optional Quick PIN, and optional TOTP two-factor authentication.',
        ],
        bullets: [
          'Save the one-time Recovery Code shown right after setup (stored only as a scrypt hash).',
          'Reset local authentication anytime using the bundled reset script if locked out.',
        ],
        code: `npm install
npm run build
npm start`,
      },
      {
        heading: 'Emergency Auth Reset',
        body: ['If you lose both your password and authenticator app, run the local reset script from the project folder:'],
        code: `npm run reset-auth`,
      },
    ],
  },
  {
    id: 'api-keys',
    group: 'Getting Started',
    title: '2. 2-Min API Keys',
    summary: 'Add your bring-your-own-key credentials and sync live chat models with zero hardcoded lists.',
    sections: [
      {
        heading: 'Supported Providers',
        body: [
          'Open Settings -> Providers & Keys to store keys encrypted per user via AES-256-GCM. Unconfigured providers stay hidden automatically.',
        ],
        bullets: [
          'NVIDIA NIM Pool: Add up to 3 keys (_1, _2, _3) for 40 RPM token-bucket round-robin pacing.',
          'OpenAI, Anthropic & Google Gemini: Native streaming SSE with zero silent fallback between providers.',
          'Custom OpenAI-Compatible URL: Connect Ollama, LM Studio, or vLLM with opt-in local/LAN toggle.',
          'Watermark-Free Image Studio: Hugging Face, Cloudflare Workers AI, Together AI, and Pollinations.',
        ],
      },
      {
        heading: 'Sync, Pin & Prune',
        body: [
          'Newly discovered models get a 14-day lime NEW badge. Retired models returning HTTP 404/410 are auto-pruned and can be restored from Settings -> Providers & Keys.',
        ],
      },
    ],
  },
  {
    id: 'workspace-vault',
    group: 'Getting Started',
    title: '3. Workspace, Vault & Scratchpad',
    summary: 'Organize chats into project folders, index private docs in the local BM25 Knowledge Vault, and keep notes handy.',
    sections: [
      {
        heading: 'Project Folders & Shared Prompts',
        body: [
          'Each project folder can store its own system prompt injected into every thread inside that folder. Pinned chats stay at the top, and Bulk Delete helps tidy up quickly.',
        ],
      },
      {
        heading: 'Zero-DB Local Knowledge Vault',
        body: [
          'Open the Vault drawer inside any chat to upload PDF, DOCX, Markdown, TXT, or code files. Intensor chunks and indexes them locally in data/vault/<uid>/<folder>.json using BM25/TF-IDF.',
          'Retrieved snippets are wrapped inside <untrusted_reference_docs> tags and cited inline as [1], [2].',
        ],
      },
      {
        heading: 'Scratchpad & Documents Hub',
        body: [
          'Use the sidebar Scratchpad for persistent draft notes, and the Docs tab to upload or generate DOCX, PPTX, YAML, and Markdown files offline.',
        ],
      },
    ],
  },
  {
    id: 'composer-recipes',
    group: 'Daily Workflow',
    title: '4. Composer, Power Modes & Recipes',
    summary: 'Master reasoning effort, tone presets, PII scrubbing, Arena comparisons, and multi-step saved recipes.',
    sections: [
      {
        heading: 'Composer Power Toggles',
        body: [
          'Use the bottom toolbar to pick any synced model, adjust Reasoning Effort (Low / Med / High), set Tone (Technical, Executive, SEO, Concise), or toggle power modes.',
        ],
        bullets: [
          'Auto: Automatically enables safe built-in & WordPress MCP tools in a 10-step loop.',
          'Search: Ground responses with live web citations via SearXNG, Google CSE, Bing, Brave, or Tavily.',
          'Scrub PII: Redacts emails, API keys, phones, SSNs, and Luhn-checked cards before sending.',
          'Architect & Arena: Structured PRD/TRD blueprints or side-by-side dual-model comparisons.',
        ],
      },
      {
        heading: 'Slash Commands & Recipes',
        body: [
          'Type / in the composer for /plan, /resume, /compact, /search, /architect, and /arena. Use the Recipes tab to run 3–5 step sequential workflows like Website Audit or SEO Brief -> WP Draft.',
        ],
      },
    ],
  },
  {
    id: 'settings-tabs',
    group: 'Daily Workflow',
    title: '5. All 8 Settings Tabs',
    summary: 'A quick tour of every tab inside the Intensor Settings modal.',
    sections: [
      {
        heading: 'Tab Reference',
        body: ['Click Settings in the sidebar to open the 8-tab configuration modal:'],
        bullets: [
          '1. General & Appearance — Theme (Dark/Light), S/M/L font scale, chat defaults, keyboard shortcuts.',
          '2. Providers & Keys — NVIDIA pool, OpenAI, Anthropic, Gemini, Custom URL, Image keys, Custom & Pruned models.',
          '3. Web Search — Engine selector plus SearXNG, Google CSE, Bing, Brave, and Tavily keys.',
          '4. Memory & Prompts — Durable user memory rules and reusable /prompts templates.',
          '5. Agents & Skills — GitHub/ZIP/In-App Editor, hard policy boundaries, pack-grouped skills with Delete Pack.',
          '6. Connectors & MCP — 9-preset 1-Click Marketplace, custom stdio/http/sse servers, WP Bridge, Google/M365 OAuth2.',
          '7. Usage & Budget — Per-provider/model spend dashboard, editable per-1M rates, soft USD guardrails.',
          '8. Users & Backup — Mode B multi-user toggle, TOTP QR, Mode A clean export, Workspace backup/restore.',
        ],
      },
    ],
  },
  {
    id: 'wordpress-guide',
    group: 'Integrations & Reference',
    title: '6. WordPress Elementor & WPBakery Design Guide',
    summary: 'Connect zero-plugin WordPress REST safely with auto-backups before every page-builder write.',
    sections: [
      {
        heading: 'Connecting the Built-In WP Bridge',
        body: [
          'Generate an Application Password in WordPress (Users -> Profile -> Application Passwords). Enter your Site URL, Username, and Application Password inside Settings -> Connectors & MCP -> Built-In WordPress Bridge.',
          'Click Detect Builders to verify REST access, active theme, Elementor, WPBakery, Gutenberg, Divi, and Bricks support.',
        ],
      },
      {
        heading: 'Automatic Safety Snapshots',
        body: [
          'Before EVERY write (wp_update_page, wp_save_elementor_layout, wp_save_wpbakery_layout, wp_save_gutenberg_blocks, wp_update_custom_css), Intensor automatically snapshots the page to data/wp-backups/<uid>/.',
        ],
        bullets: [
          'Elementor: Validates nested containers/sections/widgets with unique 7-char hex IDs and sets _elementor_edit_mode="builder".',
          'WPBakery: Validates balanced [vc_row][vc_column] shortcodes while preserving third-party shortcodes like Contact Form 7.',
          'One-Click Restore: Roll back any revision from Settings -> Connectors & MCP -> Recent Auto-Backups.',
        ],
      },
      {
        heading: 'Localhost OAuth2 Connectors',
        body: [
          'Configure Google Sheets/Docs/Drive and Microsoft 365 Excel/OneDrive OAuth credentials inside Settings -> Connectors & MCP. Tokens are encrypted per user and protected by single-use CSRF state checks at /api/connectors/callback.',
        ],
      },
    ],
  },
  {
    id: 'cli-reference',
    group: 'Integrations & Reference',
    title: '7. CLI v4.0 Reference',
    summary: 'Resume any web conversation right from your terminal using the Shared Brain ./data/ schema.',
    sections: [
      {
        heading: 'Build & Run Commands',
        body: ['Click CLI in any chat header to copy a resume command and write data/cli-handoff.json.'],
        code: `npm run build:cli
node bin/intensor.mjs --status
node bin/intensor.mjs --resume <threadId>
node bin/intensor.mjs --version`,
      },
    ],
  },
  {
    id: 'troubleshooting',
    group: 'Integrations & Reference',
    title: '8. Troubleshooting & Portable USB',
    summary: 'Move Intensor across macOS and Windows drives cleanly with FAT32/exFAT-safe relative paths.',
    sections: [
      {
        heading: 'Portable USB / Dual-OS Tips',
        body: [
          'Intensor uses pure JavaScript/TypeScript with zero native C++ addons and zero symlinks, so the same folder runs smoothly on macOS 11.7.11+ and Windows 10/11 (including FAT32/exFAT USB drives).',
        ],
        bullets: [
          'Mode A (Clean App Export): Downloads a shareable .zip without .env, data/, or private keys.',
          'Mode B (Workspace Backup): Includes your threads, folders, memories, and scratchpad with zip-slip/bomb validation.',
          'Blank model replies: Intensor promotes reasoning text automatically so thinking models never render blank.',
          'MCP Test errors: Check that local/LAN toggle is enabled for private endpoints and npx/node is on PATH for stdio servers.',
        ],
      },
    ],
  },
];

function CopyCodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = code;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  return (
    <div className="relative rounded-lg border border-[var(--border)] bg-[var(--canvas)] overflow-hidden">
      <button
        type="button"
        onClick={() => void handleCopy()}
        className="absolute right-2 top-2 inline-flex items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[11px] font-mono text-[var(--text-muted)] hover:border-[var(--accent)] hover:text-[var(--accent)] cursor-pointer"
      >
        {copied ? <Check className="h-3 w-3 text-[#b8e27f]" /> : <Copy className="h-3 w-3" />}
        {copied ? 'Copied' : 'Copy'}
      </button>
      <pre className="p-4 pr-20 font-mono text-xs leading-relaxed overflow-x-auto text-[var(--text)]">{code}</pre>
    </div>
  );
}

interface UserGuideProps {
  onOpenVault: () => void;
  onOpenSettings?: (tab?: 'general' | 'providers' | 'connectors') => void;
}

export function UserGuide({ onOpenVault, onOpenSettings }: UserGuideProps) {
  const [search, setSearch] = useState('');
  const [activeId, setActiveId] = useState<string>(CHAPTERS[0].id);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  const filteredChapters = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return CHAPTERS;
    return CHAPTERS.filter(
      (ch) =>
        ch.title.toLowerCase().includes(q) ||
        ch.summary.toLowerCase().includes(q) ||
        ch.sections.some(
          (s) =>
            s.heading.toLowerCase().includes(q) ||
            s.body.some((p) => p.toLowerCase().includes(q)) ||
            (s.bullets ?? []).some((b) => b.toLowerCase().includes(q))
        )
    );
  }, [search]);

  const groups = useMemo(() => {
    const order: GuideChapter['group'][] = ['Getting Started', 'Daily Workflow', 'Integrations & Reference'];
    return order
      .map((g) => ({ name: g, items: filteredChapters.filter((c) => c.group === g) }))
      .filter((g) => g.items.length > 0);
  }, [filteredChapters]);

  const currentIdx = Math.max(
    0,
    CHAPTERS.findIndex((c) => c.id === activeId)
  );
  const chapter = CHAPTERS[currentIdx] ?? CHAPTERS[0];
  const prevChapter = currentIdx > 0 ? CHAPTERS[currentIdx - 1] : null;
  const nextChapter = currentIdx < CHAPTERS.length - 1 ? CHAPTERS[currentIdx + 1] : null;

  return (
    <div className="flex flex-1 min-h-0 overflow-hidden bg-[var(--canvas)]">
      {/* Cloudflare Docs-style Sticky Searchable Collapsible Sidebar */}
      <aside
        aria-label="User guide navigation"
        className="hidden md:flex w-72 shrink-0 flex-col border-r border-[var(--border)] bg-[var(--surface)] overflow-y-auto"
      >
        <div className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--surface)] p-4 space-y-3">
          <div className="flex items-center gap-2 font-mono text-xs text-[var(--accent)]">
            <BookOpen className="h-3.5 w-3.5" />
            <span>/user-guide · v4.0.0</span>
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search docs..."
              aria-label="Search user guide"
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] pl-8 pr-2.5 py-1.5 text-xs focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
        </div>

        <nav className="p-3 space-y-3">
          {groups.length === 0 ? (
            <p className="px-2 text-xs text-[var(--text-muted)]">No matching chapters.</p>
          ) : (
            groups.map((grp) => {
              const collapsed = Boolean(collapsedGroups[grp.name]);
              return (
                <div key={grp.name} className="space-y-1">
                  <button
                    type="button"
                    onClick={() =>
                      setCollapsedGroups((prev) => ({ ...prev, [grp.name]: !prev[grp.name] }))
                    }
                    className="flex w-full items-center justify-between px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer"
                  >
                    <span>{grp.name}</span>
                    {collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                  </button>
                  {!collapsed && (
                    <div className="space-y-0.5 pl-1">
                      {grp.items.map((item) => {
                        const active = item.id === chapter.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => setActiveId(item.id)}
                            aria-current={active ? 'page' : undefined}
                            className={`block w-full rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer ${
                              active
                                ? 'bg-[var(--accent-soft)] text-[var(--accent)] font-medium'
                                : 'text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]'
                            }`}
                          >
                            {item.title}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </nav>
      </aside>

      {/* Main Reading Pane */}
      <div className="flex-1 min-w-0 overflow-y-auto px-5 py-7 sm:px-10">
        <div className="mx-auto max-w-3xl space-y-8">
          {/* Mobile chapter picker */}
          <div className="flex flex-wrap items-center gap-2 md:hidden">
            <select
              value={chapter.id}
              onChange={(e) => setActiveId(e.target.value)}
              aria-label="Select guide chapter"
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs"
            >
              {CHAPTERS.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  {ch.title}
                </option>
              ))}
            </select>
          </div>

          <header className="border-b border-[var(--border)] pb-5 flex flex-wrap items-end justify-between gap-4">
            <div className="space-y-1">
              <div className="font-mono text-[11px] uppercase tracking-wider text-[var(--accent)]">
                {chapter.group}
              </div>
              <h1 className="font-display text-2xl font-semibold tracking-tight">{chapter.title}</h1>
              <p className="text-sm text-[var(--text-muted)]">{chapter.summary}</p>
            </div>
            <div className="flex items-center gap-2">
              {onOpenSettings && (
                <button
                  type="button"
                  onClick={() => onOpenSettings(chapter.id === 'wordpress-guide' ? 'connectors' : 'providers')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs hover:border-[var(--accent)] cursor-pointer"
                >
                  <Settings className="h-3.5 w-3.5" />
                  Open Settings
                </button>
              )}
              <button
                type="button"
                onClick={onOpenVault}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-[var(--accent-ink)] cursor-pointer"
              >
                <KeyRound className="h-3.5 w-3.5" />
                Providers
              </button>
            </div>
          </header>

          <article className="space-y-7">
            {chapter.sections.map((section) => (
              <section key={section.heading} className="space-y-3">
                <h2 className="font-display text-lg font-semibold">{section.heading}</h2>
                {section.body.map((para, idx) => (
                  <p key={idx} className="text-sm leading-relaxed text-[var(--text-muted)]">
                    {para}
                  </p>
                ))}
                {section.bullets && (
                  <ul className="space-y-2 pl-5 list-disc text-sm text-[var(--text-muted)]">
                    {section.bullets.map((b) => (
                      <li key={b}>{b}</li>
                    ))}
                  </ul>
                )}
                {section.code && <CopyCodeBlock code={section.code} />}
              </section>
            ))}
          </article>

          {/* Prev / Next Navigation */}
          <nav
            aria-label="Chapter pagination"
            className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] pt-6"
          >
            {prevChapter ? (
              <button
                type="button"
                onClick={() => setActiveId(prevChapter.id)}
                className="inline-flex items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-left text-xs hover:border-[var(--accent)] cursor-pointer"
              >
                <ArrowLeft className="h-4 w-4 text-[var(--accent)] shrink-0" />
                <div>
                  <div className="text-[10px] text-[var(--text-muted)]">Previous</div>
                  <div className="font-medium text-[var(--text)]">{prevChapter.title}</div>
                </div>
              </button>
            ) : (
              <div />
            )}

            {nextChapter && (
              <button
                type="button"
                onClick={() => setActiveId(nextChapter.id)}
                className="inline-flex items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-right text-xs hover:border-[var(--accent)] cursor-pointer"
              >
                <div>
                  <div className="text-[10px] text-[var(--text-muted)]">Next</div>
                  <div className="font-medium text-[var(--text)]">{nextChapter.title}</div>
                </div>
                <ArrowRight className="h-4 w-4 text-[var(--accent)] shrink-0" />
              </button>
            )}
          </nav>
        </div>
      </div>
    </div>
  );
}
