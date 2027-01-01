import { useEffect, useRef, useState } from 'react';
import { BookOpen, Loader2, Search, Trash2, Upload, X } from 'lucide-react';
import { api } from '../lib/api.ts';
import type { FolderVaultData, VaultSearchHit } from '../lib/types.ts';

interface KnowledgeVaultDrawerProps {
  activeFolderName: string;
  onClose: () => void;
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

export function KnowledgeVaultDrawer({ activeFolderName, onClose }: KnowledgeVaultDrawerProps) {
  const [folders, setFolders] = useState<FolderVaultData[]>([]);
  const [folder, setFolder] = useState(activeFolderName || 'general');
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<VaultSearchHit[]>([]);
  const [uploading, setUploading] = useState(false);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api
      .getKnowledgeVault()
      .then((res) => setFolders(res.folders))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Failed to load vault.'));
  }, []);

  const currentVault = folders.find((f) => f.folder.toLowerCase() === folder.toLowerCase());

  async function handleUpload(file: File | undefined) {
    if (!file) return;
    setUploading(true);
    setError('');
    try {
      const base64 = await fileToBase64(file);
      const res = await api.uploadVaultDoc(folder.trim() || 'general', file.name, base64);
      setFolders(res.folders);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function handleDelete(docFolder: string, docId: string) {
    try {
      const res = await api.deleteVaultDoc(docFolder, docId);
      setFolders(res.folders);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Delete failed.');
    }
  }

  async function handleQuery() {
    if (!query.trim()) return;
    setSearching(true);
    setError('');
    try {
      const res = await api.queryKnowledgeVault(query.trim(), folder.trim() || undefined);
      setHits(res.hits);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Search failed.');
    } finally {
      setSearching(false);
    }
  }

  return (
    <aside
      aria-label="Local Knowledge Vault"
      className="fixed inset-y-0 right-0 z-40 flex w-full max-w-md flex-col border-l border-[var(--border)] bg-[var(--surface)] shadow-2xl lg:static lg:z-auto lg:w-[340px] lg:shrink-0 lg:shadow-none"
    >
      <div className="flex items-center justify-between border-b border-[var(--border)] px-4 py-3">
        <div className="flex items-center gap-2">
          <BookOpen className="h-4 w-4 text-[var(--accent)]" />
          <div>
            <h2 className="font-display text-sm font-semibold">Knowledge Vault (Local RAG)</h2>
            <p className="text-[11px] text-[var(--text-muted)]">BM25 chunks wrapped inside &lt;untrusted_reference_docs&gt;</p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close Knowledge Vault"
          className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] p-1.5 text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        <div className="space-y-2">
          <label htmlFor="vault-folder-input" className="block text-xs font-medium text-[var(--text-muted)]">
            Folder scope
          </label>
          <input
            id="vault-folder-input"
            type="text"
            value={folder}
            onChange={(e) => setFolder(e.target.value)}
            placeholder="general"
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-1.5 font-mono text-xs"
          />
          <input
            ref={fileRef}
            type="file"
            accept=".pdf,.docx,.md,.txt,.ts,.tsx,.js,.json,.py,.csv"
            onChange={(e) => void handleUpload(e.target.files?.[0])}
            className="sr-only"
            id="vault-doc-upload"
          />
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileRef.current?.click()}
            className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[var(--accent)] px-3 py-2 text-xs font-semibold text-[var(--accent-ink)] disabled:opacity-50 cursor-pointer"
          >
            {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
            Upload PDF / DOCX / MD / TXT / Code
          </button>
        </div>

        {error && (
          <div className="rounded-lg border border-red-500/40 bg-[var(--danger-soft)] px-3 py-2 text-xs text-[var(--danger)]">
            {error}
          </div>
        )}

        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs font-semibold text-[var(--text-muted)]">
            <span>Indexed Docs ({currentVault?.docs.length ?? 0})</span>
          </div>
          {!currentVault || currentVault.docs.length === 0 ? (
            <p className="rounded-lg border border-dashed border-[var(--border)] p-4 text-center text-xs text-[var(--text-muted)]">
              No docs indexed in <code className="font-mono">{folder || 'general'}</code> yet.
            </p>
          ) : (
            <div className="space-y-2">
              {currentVault.docs.map((doc) => (
                <div
                  key={doc.id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--canvas)] px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="truncate font-mono text-xs text-[var(--text)]">{doc.name}</div>
                    <div className="text-[10px] text-[var(--text-muted)]">
                      {doc.chunkCount} chunks · {(doc.sizeBytes / 1024).toFixed(1)} KB
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={`Delete ${doc.name}`}
                    onClick={() => void handleDelete(doc.folder, doc.id)}
                    className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-2 border-t border-[var(--border)] pt-4">
          <label htmlFor="vault-query-input" className="block text-xs font-semibold text-[var(--text-muted)]">
            Test BM25 Retrieval
          </label>
          <div className="flex gap-2">
            <input
              id="vault-query-input"
              type="text"
              placeholder="Search indexed chunks..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleQuery();
              }}
              className="flex-1 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-1.5 text-xs"
            />
            <button
              type="button"
              disabled={searching}
              onClick={() => void handleQuery()}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-1.5 text-xs hover:border-[var(--accent)] cursor-pointer"
            >
              <Search className="h-3.5 w-3.5" />
            </button>
          </div>
          {hits.length > 0 && (
            <div className="space-y-2 pt-1">
              {hits.map((h) => (
                <div key={`${h.docId}-${h.chunkIndex}`} className="rounded-lg border border-[var(--border)] bg-[var(--canvas)] p-2.5 text-xs">
                  <div className="mb-1 flex items-center justify-between font-mono text-[10px] text-[var(--accent)]">
                    <span>[{h.citationIndex}] {h.docName}</span>
                    <span>score {h.score}</span>
                  </div>
                  <p className="line-clamp-4 text-[var(--text-muted)]">{h.text}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}
