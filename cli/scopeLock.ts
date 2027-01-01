// Scope lock: the model lists the files it will change, the user approves, and other writes are blocked.
import path from 'node:path';

export const PROPOSE_CHANGES_TOOL = {
  type: 'function' as const,
  function: {
    name: 'propose_changes',
    description: 'Required before write_file or edit_file. List every file you will create or change for this request, and why. The user must approve.',
    parameters: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: { type: 'object', properties: { path: { type: 'string' }, reason: { type: 'string' } }, required: ['path', 'reason'] },
        },
      },
      required: ['files'],
    },
  },
};

const key = (root: string, file: string) => path.relative(root, path.resolve(root, file));

export function parseProposal(root: string, args: Record<string, unknown>): { paths: Set<string>; summary: string } | null {
  const files = Array.isArray(args.files) ? (args.files as Array<{ path?: unknown; reason?: unknown }>) : [];
  const valid = files.filter((f) => typeof f?.path === 'string' && f.path.trim());
  if (valid.length === 0) return null;
  const paths = new Set(valid.map((f) => key(root, String(f.path).trim())));
  const summary = valid.map((f) => `  ${key(root, String(f.path).trim())} - ${String(f.reason ?? '')}`).join('\n');
  return { paths, summary };
}

/** Returns why a write is blocked, or null if it is inside the approved list. */
export function scopeBlock(root: string, lock: Set<string> | null, file: string): string | null {
  if (!lock) return 'No approved file list. Call propose_changes first, then write.';
  if (!lock.has(key(root, file))) return `${file} is not in the approved list. Call propose_changes again with every file you need.`;
  return null;
}
