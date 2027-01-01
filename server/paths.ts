import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const ROOT_DIR = path.resolve('.');
export const DATA_DIR = path.resolve('./data');
export const USERS_DIR = path.resolve('./data/users');
export const AUTH_FILE = path.resolve('./data/auth.json');
export const SECURITY_LOG_FILE = path.resolve('./data/security.log');
export const VAULT_KEY_FILE = path.resolve('./data/.vault-key');

/**
 * Ensures a relative path resolves strictly inside baseDir (trailing path.sep check).
 * Rejects absolute paths, null bytes, and parent directory traversal.
 */
export function resolveInside(baseDir: string, ...segments: string[]): string {
  const normalizedBase = path.resolve(baseDir);
  for (const seg of segments) {
    if (typeof seg !== 'string' || seg.includes('\0')) {
      throw new Error('Invalid path segment');
    }
  }
  const target = path.resolve(normalizedBase, ...segments);
  const prefix = normalizedBase.endsWith(path.sep) ? normalizedBase : normalizedBase + path.sep;
  if (target !== normalizedBase && !target.startsWith(prefix)) {
    throw new Error('Path traversal blocked');
  }
  return target;
}

/**
 * Rejects symlinks cleanly when reading/writing local files (FAT32/exFAT portable).
 */
export function assertNoSymlink(filePath: string): void {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      throw new Error('Symlinks are not permitted in workspace paths');
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return;
    }
    throw err;
  }
}

export function ensureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
}

export function getUserDir(userId: string): string {
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(userId)) {
    throw new Error('Invalid user identifier');
  }
  return resolveInside(USERS_DIR, userId);
}

/**
 * Atomic JSON writer (temp file in same dir + rename) compatible with FAT32/exFAT/Windows/macOS.
 */
export function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  assertNoSymlink(filePath);
  const tmpFile = path.join(dir, `.tmp-${crypto.randomBytes(6).toString('hex')}.json`);
  const payload = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(tmpFile, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tmpFile, filePath);
  } catch {
    // Fallback for filesystems where rename over existing file can fail on Windows
    fs.writeFileSync(filePath, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // ignore cleanup error
    }
  }
}

export function readJsonFile<T>(filePath: string): T | null {
  try {
    assertNoSymlink(filePath);
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}
