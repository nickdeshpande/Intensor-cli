import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  DollarSign,
  FileText,
  Film,
  Folder,
  Image as ImageIcon,
  MessageSquare,
  MessageSquarePlus,
  Moon,
  RefreshCw,
  Search,
  Shield,
  ShieldCheck,
  Sparkles,
  StickyNote,
  Sun,
  Workflow,
} from 'lucide-react';
import type { ChatThread, ProjectFolder, ThemeMode, WorkspaceTab } from '../lib/types.ts';

interface CommandPaletteProps {
  open: boolean;
  threads: ChatThread[];
  folders: ProjectFolder[];
  theme: ThemeMode;
  onClose: () => void;
  onNewChat: () => void;
  onSelectThread: (id: string) => void;
  onSelectFolder: (folderId: string | null) => void;
  onNavigate: (tab: WorkspaceTab) => void;
  onSyncModels: () => void;
  onToggleScratchpad: () => void;
  onToggleTheme: () => void;
  onCompactActive?: () => void;
  onExportActiveMd?: () => void;
}

interface PaletteItem {
  id: string;
  label: string;
  group: string;
  hint?: string;
  icon: typeof Search;
  run: () => void;
}

export function CommandPalette({
  open,
  threads,
  folders,
  theme,
  onClose,
  onNewChat,
  onSelectThread,
  onSelectFolder,
  onNavigate,
  onSyncModels,
  onToggleScratchpad,
  onToggleTheme,
  onCompactActive,
  onExportActiveMd,
}: CommandPaletteProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIndex(0);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const actions: PaletteItem[] = [
      { id: 'act-new', label: 'New Chat', group: 'Actions', hint: 'Ctrl+Shift+N', icon: MessageSquarePlus, run: onNewChat },
      { id: 'act-sync', label: 'Sync Live Models', group: 'Actions', icon: RefreshCw, run: onSyncModels },
      { id: 'act-scratch', label: 'Toggle Scratchpad', group: 'Actions', icon: StickyNote, run: onToggleScratchpad },
      {
        id: 'act-theme',
        label: `Switch to ${theme === 'dark' ? 'Light' : 'Dark'} Theme`,
        group: 'Actions',
        icon: theme === 'dark' ? Sun : Moon,
        run: onToggleTheme,
      },
    ];
    if (onCompactActive) {
      actions.push({ id: 'act-compact', label: 'Compact Active Thread', group: 'Actions', icon: MessageSquare, run: onCompactActive });
    }
    if (onExportActiveMd) {
      actions.push({ id: 'act-export', label: 'Export Active Thread (.md)', group: 'Actions', icon: FileText, run: onExportActiveMd });
    }

    const nav: PaletteItem[] = [
      { id: 'nav-chat', label: 'Chat Studio', group: 'Views', icon: MessageSquare, run: () => onNavigate('chat') },
      { id: 'nav-image', label: 'Image Studio (/image)', group: 'Views', icon: ImageIcon, run: () => onNavigate('image') },
      { id: 'nav-motion', label: 'Motion Studio (Programmatic)', group: 'Views', icon: Film, run: () => onNavigate('motion') },
      { id: 'nav-agents', label: 'Agents & Progressive Skills', group: 'Views', icon: Shield, run: () => onNavigate('agents') },
      { id: 'nav-prompts', label: 'Saved Prompt Templates (/prompts)', group: 'Views', icon: Sparkles, run: () => onNavigate('prompts') },
      { id: 'nav-recipes', label: 'Saved Recipes', group: 'Views', icon: Workflow, run: () => onNavigate('recipes') },
      { id: 'nav-usage', label: 'Usage & Budget Dashboard', group: 'Views', icon: DollarSign, run: () => onNavigate('usage') },
      { id: 'nav-docs', label: 'Document Lab', group: 'Views', icon: FileText, run: () => onNavigate('documents') },
      { id: 'nav-vault', label: 'Vault & Sharing (Settings)', group: 'Views', icon: ShieldCheck, run: () => onNavigate('vault') },
      { id: 'nav-guide', label: 'User Guide (/user-guide)', group: 'Views', icon: BookOpen, run: () => onNavigate('guide') },
    ];

    const folderItems: PaletteItem[] = folders.map((f) => ({
      id: `folder-${f.id}`,
      label: `Filter: ${f.name}`,
      group: 'Project Folders',
      icon: Folder,
      run: () => {
        onSelectFolder(f.id);
        onNavigate('chat');
      },
    }));

    const threadItems: PaletteItem[] = threads.slice(0, 40).map((t) => ({
      id: `thread-${t.id}`,
      label: t.title,
      group: 'Conversations',
      hint: t.model ? t.model.split('/').slice(-1)[0] : t.provider,
      icon: MessageSquare,
      run: () => onSelectThread(t.id),
    }));

    const all = [...actions, ...nav, ...folderItems, ...threadItems];
    const q = query.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (i) => i.label.toLowerCase().includes(q) || i.group.toLowerCase().includes(q) || (i.hint || '').toLowerCase().includes(q)
    );
  }, [query, threads, folders, theme, onNewChat, onSyncModels, onToggleScratchpad, onToggleTheme, onCompactActive, onExportActiveMd, onNavigate, onSelectFolder, onSelectThread]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh] px-4 bg-black/60"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-2xl overflow-hidden"
      >
        <div className="flex items-center gap-2.5 px-4 py-3 border-b border-[var(--border)]">
          <Search className="w-4 h-4 text-[var(--text-muted)] shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSelectedIndex((i) => Math.min(items.length - 1, i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSelectedIndex((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter' && items[selectedIndex]) {
                e.preventDefault();
                items[selectedIndex].run();
                onClose();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              }
            }}
            placeholder="Search conversations, folders, views, or actions…"
            className="flex-1 bg-transparent text-sm focus:outline-none"
          />
          <kbd className="text-[10px] font-mono px-1.5 py-0.5 rounded border border-[var(--border)] text-[var(--text-muted)]">
            Esc
          </kbd>
        </div>

        <ul className="max-h-80 overflow-y-auto py-1.5">
          {items.length === 0 ? (
            <li className="px-4 py-6 text-center text-xs text-[var(--text-muted)]">No matching commands.</li>
          ) : (
            items.map((item, idx) => {
              const Icon = item.icon;
              const selected = idx === selectedIndex;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => {
                      item.run();
                      onClose();
                    }}
                    className={`w-full flex items-center justify-between gap-3 px-4 py-2 text-left text-sm cursor-pointer ${
                      selected ? 'bg-[var(--accent-soft)] text-[var(--text)]' : 'text-[var(--text-muted)] hover:bg-[var(--surface-hover)]'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <Icon className="w-4 h-4 shrink-0" />
                      <span className="truncate">{item.label}</span>
                    </span>
                    <span className="text-[11px] font-mono shrink-0 opacity-75">
                      {item.hint || item.group}
                    </span>
                  </button>
                </li>
              );
            })
          )}
        </ul>
      </div>
    </div>
  );
}
