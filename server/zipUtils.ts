import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';

export const MAX_ZIP_ENTRIES = 500;
export const MAX_ZIP_UNCOMPRESSED_BYTES = 15 * 1024 * 1024; // 15 MB
const MAX_SINGLE_ENTRY_RATIO = 100;
const RATIO_CHECK_MIN_BYTES = 1024 * 1024; // 1 MB

export interface SafeZipEntry {
  name: string;
  content: Buffer;
}

export interface SafeZipResult {
  entries: SafeZipEntry[];
  skipped: string[];
  totalBytes: number;
}

export function shouldSkipMetadataPath(entryName: string): boolean {
  const normalized = entryName.replace(/\\/g, '/');
  return (
    normalized.startsWith('__MACOSX/') ||
    normalized.includes('/__MACOSX/') ||
    normalized === '__MACOSX' ||
    path.posix.basename(normalized) === '.DS_Store' ||
    path.posix.basename(normalized) === 'Thumbs.db'
  );
}

export function validateSafeZipPath(rawName: string): string {
  if (!rawName || typeof rawName !== 'string') {
    throw new Error('Zip entry name is empty');
  }
  if (rawName.includes('\0') || /[\x00-\x1f]/.test(rawName)) {
    throw new Error(`Zip entry contains invalid control characters: ${rawName}`);
  }
  const normalized = rawName.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Zip-slip blocked (absolute path): ${rawName}`);
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '..') {
      throw new Error(`Zip-slip blocked (parent traversal): ${rawName}`);
    }
  }
  const posixNorm = path.posix.normalize(normalized);
  if (posixNorm === '..' || posixNorm.startsWith('../') || posixNorm.startsWith('/')) {
    throw new Error(`Zip-slip blocked (normalized traversal): ${rawName}`);
  }
  return posixNorm;
}

function isZipSymlink(entry: JSZip.JSZipObject): boolean {
  const unixPerms = entry.unixPermissions;
  if (typeof unixPerms === 'number' && (unixPerms & 0o170000) === 0o120000) {
    return true;
  }
  return false;
}

/**
 * Parses and validates a zip buffer against zip-slip, symlink, and zip-bomb attacks.
 * Allows up to 500 entries and 15MB uncompressed, skipping __MACOSX and .DS_Store.
 */
export async function inspectZipBuffer(
  buffer: Buffer,
  limits: { maxEntries?: number; maxBytes?: number } = {}
): Promise<SafeZipResult> {
  const maxEntries = limits.maxEntries ?? MAX_ZIP_ENTRIES;
  const maxBytes = limits.maxBytes ?? MAX_ZIP_UNCOMPRESSED_BYTES;

  const zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
  const entries: SafeZipEntry[] = [];
  const skipped: string[] = [];
  let totalBytes = 0;

  const allFiles = Object.values(zip.files);
  if (allFiles.length > maxEntries * 2) {
    throw new Error(`Archive contains too many raw entries (${allFiles.length})`);
  }

  for (const file of allFiles) {
    if (shouldSkipMetadataPath(file.name)) {
      skipped.push(file.name);
      continue;
    }

    const safeName = validateSafeZipPath(file.name);

    if (isZipSymlink(file)) {
      throw new Error(`Symlink entry blocked in archive: ${safeName}`);
    }

    if (file.dir) {
      continue;
    }

    if (entries.length >= maxEntries) {
      throw new Error(`Archive exceeds maximum entry limit (${maxEntries})`);
    }

    const content = await file.async('nodebuffer');
    totalBytes += content.length;

    if (totalBytes > maxBytes) {
      throw new Error(`Archive exceeds maximum uncompressed size limit (${maxBytes} bytes)`);
    }

    // Check suspicious compression ratio (zip-bomb guard) using internal metadata when present
    const internal = file as unknown as { _data?: { compressedSize?: number; uncompressedSize?: number } };
    const compressedSize = internal._data?.compressedSize ?? 0;
    if (content.length >= RATIO_CHECK_MIN_BYTES && compressedSize > 0) {
      const ratio = content.length / compressedSize;
      if (ratio > MAX_SINGLE_ENTRY_RATIO) {
        throw new Error(`Potential zip-bomb detected in entry: ${safeName}`);
      }
    }

    entries.push({ name: safeName, content });
  }

  return { entries, skipped, totalBytes };
}

const EXCLUDED_DIRS = new Set([
  'node_modules',
  'data',
  'dist',
  'dist-server',
  '.git',
  '.playwright-cli',
  'coverage',
  '.aistudio',
]);

function isExcludedCleanExportFile(relPosix: string): boolean {
  const base = path.posix.basename(relPosix);
  if (base === '.DS_Store' || base === 'Thumbs.db') return true;
  if (base.startsWith('.env') && base !== '.env.example') return true;
  if (base.endsWith('.log') || base.endsWith('.pem') || base.endsWith('.key')) return true;
  if (base === 'secrets.enc.json' || base === 'auth.json' || base === '.vault-key') return true;
  return false;
}

/**
 * Mode A: Clean App Export (.zip stripping .env, data/, node_modules/, secrets, and symlinks).
 */
export async function buildCleanAppExportZip(rootDir: string): Promise<Buffer> {
  const zip = new JSZip();
  const absRoot = path.resolve(rootDir);

  function walk(currentDir: string, relPrefix: string) {
    const items = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const item of items) {
      const fullPath = path.join(currentDir, item.name);
      const relPosix = relPrefix ? `${relPrefix}/${item.name}` : item.name;

      // Never include symlinks
      if (item.isSymbolicLink()) continue;

      if (item.isDirectory()) {
        if (EXCLUDED_DIRS.has(item.name)) continue;
        walk(fullPath, relPosix);
      } else if (item.isFile()) {
        if (isExcludedCleanExportFile(relPosix)) continue;
        const stat = fs.statSync(fullPath);
        if (stat.size > 5 * 1024 * 1024) continue; // skip oversized binary blobs
        zip.file(relPosix, fs.readFileSync(fullPath));
      }
    }
  }

  walk(absRoot, '');
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

export async function buildWorkspaceBackupZip(backupData: {
  exportedAt: string;
  version: string;
  ownerEmail: string;
  workspace: unknown;
}): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    'manifest.json',
    JSON.stringify(
      {
        app: 'Intensor',
        version: backupData.version,
        exportedAt: backupData.exportedAt,
        ownerEmail: backupData.ownerEmail,
        type: 'workspace-backup',
        note: 'API keys and authentication credentials are intentionally excluded from backups.',
      },
      null,
      2
    )
  );
  zip.file('workspace.json', JSON.stringify(backupData.workspace, null, 2));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}
