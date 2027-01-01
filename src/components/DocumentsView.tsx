import { useRef, useState, type ChangeEvent } from 'react';
import { Upload, FileText, Presentation, Trash2 } from 'lucide-react';
import { api } from '../lib/api.ts';
import { exportSlidesAsPptx, exportTextAsDocx } from '../lib/exporters.ts';
import type { WorkspaceDocumentRecord } from '../lib/types.ts';

interface DocumentsViewProps {
  documents: WorkspaceDocumentRecord[];
  onDocumentAdded: (doc: WorkspaceDocumentRecord) => void;
  onDocumentDeleted: (id: string) => void;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function DocumentsView({
  documents,
  onDocumentAdded,
  onDocumentDeleted,
}: DocumentsViewProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [selectedDocId, setSelectedDocId] = useState<string | null>(documents[0]?.id ?? null);
  const [draftTitle, setDraftTitle] = useState('Intensor Technical Brief');
  const [draftBody, setDraftBody] = useState(
    'Executive Summary\n\nIntensor v4.0.0 runs locally with pure JavaScript modules, bundled typography, and encrypted per-user API key storage.\n\nSecurity Controls\n\nStrict Content Security Policy, SSRF redirect-hop checks, scrypt authentication, and zip-bomb archive validation.'
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const activeDoc = documents.find((d) => d.id === selectedDocId) ?? documents[0] ?? null;

  async function handleFileSelect(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const buf = await file.arrayBuffer();
      const base64 = arrayBufferToBase64(buf);
      const res = await api.parseDocument(file.name, base64);
      onDocumentAdded(res.document);
      setSelectedDocId(res.document.id);
      setNotice(`Parsed ${res.document.name} safely.`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to parse file');
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function handleDelete(id: string) {
    try {
      await api.deleteDocument(id);
      onDocumentDeleted(id);
      if (selectedDocId === id) setSelectedDocId(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Delete failed');
    }
  }

  return (
    <div className="flex-1 overflow-y-auto px-6 py-8">
      <div className="max-w-5xl mx-auto space-y-8">
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[var(--border)] pb-5">
          <div>
            <h1 className="font-display text-2xl font-semibold tracking-tight">Document Lab</h1>
            <p className="text-sm text-[var(--text-muted)] mt-1">
              Inspect .docx, .yaml, .md, and .txt files safely, or generate portable .docx and .pptx decks locally.
            </p>
          </div>
          <div>
            <input
              ref={fileRef}
              id="doc-upload-input"
              type="file"
              accept=".docx,.yaml,.yml,.md,.txt"
              onChange={(e) => void handleFileSelect(e)}
              className="hidden"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => fileRef.current?.click()}
              className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg bg-[var(--accent)] text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] cursor-pointer whitespace-nowrap"
            >
              <Upload className="w-4 h-4" />
              {busy ? 'Parsing...' : 'Upload document'}
            </button>
          </div>
        </div>

        {error && (
          <div role="alert" className="rounded-lg border border-[var(--danger)]/40 bg-[var(--danger-soft)] px-4 py-3 text-sm text-[var(--danger)]">
            {error}
          </div>
        )}
        {notice && (
          <div role="status" className="rounded-lg border border-[var(--border)] bg-[var(--accent-soft)] px-4 py-3 text-sm text-[var(--text)]">
            {notice}
          </div>
        )}

        {/* Parsed documents table & preview */}
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-5 rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
            <div className="px-4 py-3 border-b border-[var(--border)]">
              <h2 className="text-sm font-semibold">Parsed files ({documents.length})</h2>
            </div>
            {documents.length === 0 ? (
              <div className="p-6 text-sm text-[var(--text-muted)]">
                No uploaded files yet. Accepts .docx (mammoth + zip-bomb check), .yaml (safe JSON schema), .md, and .txt up to 15 MB.
              </div>
            ) : (
              <ul className="divide-y divide-[var(--border)]">
                {documents.map((doc) => (
                  <li
                    key={doc.id}
                    className={`flex items-center justify-between gap-2 px-4 py-3 ${
                      activeDoc?.id === doc.id ? 'bg-[var(--surface-hover)]' : ''
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedDocId(doc.id)}
                      className="flex-1 text-left min-w-0 cursor-pointer"
                    >
                      <div className="text-sm font-medium truncate">{doc.name}</div>
                      <div className="text-xs text-[var(--text-muted)] font-mono tabular-nums mt-0.5">
                        {doc.kind.toUpperCase()} · {Math.max(1, Math.round(doc.sizeBytes / 1024))} KB
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDelete(doc.id)}
                      aria-label={`Delete '${doc.name}'`}
                      className="p-1.5 rounded text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="lg:col-span-7 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <h2 className="text-sm font-semibold truncate">
                {activeDoc ? activeDoc.name : 'Extracted text preview'}
              </h2>
              {activeDoc && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void exportTextAsDocx(activeDoc.name, activeDoc.preview, 'Extracted via Intensor Document Lab')}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded border border-[var(--border)] hover:bg-[var(--surface-hover)] cursor-pointer"
                  >
                    <FileText className="w-3.5 h-3.5" />
                    Export DOCX
                  </button>
                  <button
                    type="button"
                    onClick={() => void exportSlidesAsPptx(activeDoc.name, activeDoc.preview)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded border border-[var(--border)] hover:bg-[var(--surface-hover)] cursor-pointer"
                  >
                    <Presentation className="w-3.5 h-3.5" />
                    Export PPTX
                  </button>
                </div>
              )}
            </div>
            <pre className="font-mono text-xs bg-[var(--canvas)] border border-[var(--border)] rounded-lg p-4 overflow-auto max-h-72 whitespace-pre-wrap">
              {activeDoc ? activeDoc.preview : 'Upload a document to inspect extracted text or structured YAML output.'}
            </pre>
          </div>
        </section>

        {/* Client-side DOCX / PPTX generator */}
        <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-6 space-y-4">
          <div>
            <h2 className="font-display text-lg font-semibold">Generate portable document or deck</h2>
            <p className="text-sm text-[var(--text-muted)]">
              Built directly in the browser using pure JS <code className="font-mono">docx</code> and <code className="font-mono">pptxgenjs</code>.
            </p>
          </div>
          <div>
            <label htmlFor="doc-gen-title" className="block text-sm font-medium mb-1.5">
              Document title
            </label>
            <input
              id="doc-gen-title"
              type="text"
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              className="w-full max-w-lg rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-2 text-sm"
            />
          </div>
          <div>
            <label htmlFor="doc-gen-body" className="block text-sm font-medium mb-1.5">
              Content (blank lines split paragraphs and slides)
            </label>
            <textarea
              id="doc-gen-body"
              rows={5}
              value={draftBody}
              onChange={(e) => setDraftBody(e.target.value)}
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-2.5 text-sm resize-y"
            />
          </div>
          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() => void exportTextAsDocx(draftTitle, draftBody, 'Intensor v4.0.0 Export')}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-[var(--border)] bg-[var(--input-bg)] hover:bg-[var(--surface-hover)] cursor-pointer"
            >
              <FileText className="w-4 h-4" />
              Download .docx
            </button>
            <button
              type="button"
              onClick={() => void exportSlidesAsPptx(draftTitle, draftBody)}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-[var(--border)] bg-[var(--input-bg)] hover:bg-[var(--surface-hover)] cursor-pointer"
            >
              <Presentation className="w-4 h-4" />
              Download .pptx
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
