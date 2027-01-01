import fs from 'node:fs';
import { DATA_DIR, SECURITY_LOG_FILE, ensureDir, assertNoSymlink } from './paths.ts';

export type SecurityEventLevel = 'info' | 'warn' | 'error';

export interface SecurityEvent {
  timestamp: string;
  level: SecurityEventLevel;
  event: string;
  actorId?: string;
  ip?: string;
  details?: Record<string, unknown>;
}

const REDACTED_KEY_PATTERN = /(password|pin|secret|token|apikey|api_key|authorization|cookie|recovery|totp|key)/i;

function sanitizeDetails(input: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!input) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (REDACTED_KEY_PATTERN.test(k)) {
      out[k] = '[REDACTED]';
    } else if (typeof v === 'string') {
      // Strip newlines to prevent log injection and cap length
      out[k] = v.replace(/[\r\n]+/g, ' ').slice(0, 240);
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      out[k] = v;
    } else {
      out[k] = '[OBJECT]';
    }
  }
  return out;
}

export function logSecurityEvent(
  event: string,
  level: SecurityEventLevel = 'info',
  meta: { actorId?: string; ip?: string; details?: Record<string, unknown> } = {}
): void {
  try {
    ensureDir(DATA_DIR);
    assertNoSymlink(SECURITY_LOG_FILE);
    const entry: SecurityEvent = {
      timestamp: new Date().toISOString(),
      level,
      event: event.replace(/[\r\n]+/g, ' ').slice(0, 100),
      actorId: meta.actorId?.slice(0, 64),
      ip: meta.ip?.replace(/[\r\n]+/g, ' ').slice(0, 64),
      details: sanitizeDetails(meta.details),
    };
    fs.appendFileSync(SECURITY_LOG_FILE, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Logging should never crash request flow
  }
}

export function readRecentSecurityEvents(limit = 50): SecurityEvent[] {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  try {
    assertNoSymlink(SECURITY_LOG_FILE);
    if (!fs.existsSync(SECURITY_LOG_FILE)) return [];
    const content = fs.readFileSync(SECURITY_LOG_FILE, 'utf8');
    const lines = content.trim().split('\n').filter(Boolean);
    const slice = lines.slice(-safeLimit).reverse();
    const events: SecurityEvent[] = [];
    for (const line of slice) {
      try {
        events.push(JSON.parse(line) as SecurityEvent);
      } catch {
        // skip malformed lines
      }
    }
    return events;
  } catch {
    return [];
  }
}
