import crypto from 'node:crypto';
import { generateSecret, generateURI, verifySync } from 'otplib';
import QRCode from 'qrcode';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

export interface EncryptedVaultEnvelope {
  v: 1;
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  ciphertext: string;
  updatedAt: string;
}

/**
 * Pure Node scrypt hash (no C++ addons like bcrypt/argon2).
 */
export function hashSecret(plain: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (typeof plain !== 'string' || plain.length === 0) {
      return reject(new Error('Secret must be a non-empty string'));
    }
    const salt = crypto.randomBytes(16);
    crypto.scrypt(
      plain,
      salt,
      SCRYPT_KEYLEN,
      { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P },
      (err, derivedKey) => {
        if (err) return reject(err);
        resolve(`scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derivedKey.toString('hex')}`);
      }
    );
  });
}

/**
 * Constant-time scrypt secret verification.
 */
export function verifySecret(plain: string, stored: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (typeof plain !== 'string' || typeof stored !== 'string') {
      return resolve(false);
    }
    const parts = stored.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') {
      return resolve(false);
    }
    const n = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const saltHex = parts[4];
    const hashHex = parts[5];
    if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p) || !saltHex || !hashHex) {
      return resolve(false);
    }
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(hashHex, 'hex');
    crypto.scrypt(plain, salt, expected.length, { N: n, r, p }, (err, derived) => {
      if (err || derived.length !== expected.length) {
        return resolve(false);
      }
      resolve(crypto.timingSafeEqual(derived, expected));
    });
  });
}

const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateRecoveryCode(): string {
  const bytes = crypto.randomBytes(16);
  const chars: string[] = [];
  for (let i = 0; i < 16; i++) {
    chars.push(RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length]);
  }
  return `${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8, 12).join('')}-${chars.slice(12, 16).join('')}`;
}

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function generateCsrfToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

export function generateUserId(): string {
  return `usr_${crypto.randomBytes(8).toString('hex')}`;
}

export function deriveUserVaultKey(masterSecret: string, userId: string): Buffer {
  return crypto
    .createHmac('sha256', masterSecret)
    .update(`intensor-vault-v1:${userId}`)
    .digest();
}

export function encryptVaultPayload(payload: unknown, key: Buffer): EncryptedVaultEnvelope {
  if (key.length !== 32) {
    throw new Error('Vault key must be 32 bytes');
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
    updatedAt: new Date().toISOString(),
  };
}

export function decryptVaultPayload<T>(envelope: EncryptedVaultEnvelope, key: Buffer): T {
  if (key.length !== 32) {
    throw new Error('Vault key must be 32 bytes');
  }
  if (!envelope || envelope.alg !== 'aes-256-gcm' || envelope.v !== 1) {
    throw new Error('Unsupported vault envelope format');
  }
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(decrypted.toString('utf8')) as T;
}

export async function createTotpEnrollment(email: string): Promise<{
  secret: string;
  otpauthUrl: string;
  qrDataUrl: string;
}> {
  const secret = generateSecret();
  const otpauthUrl = generateURI({
    issuer: 'Intensor',
    label: email,
    secret,
  });
  const qrDataUrl = await QRCode.toDataURL(otpauthUrl, {
    width: 220,
    margin: 2,
    color: {
      dark: '#050507',
      light: '#FFFFFF',
    },
  });
  return { secret, otpauthUrl, qrDataUrl };
}

export function verifyTotpToken(secret: string, token: string): boolean {
  if (!secret || typeof token !== 'string') return false;
  const cleaned = token.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(cleaned)) return false;
  try {
    const result = verifySync({ secret, token: cleaned });
    return Boolean(result && result.valid);
  } catch {
    return false;
  }
}

export function maskSecretValue(value: string | undefined): string {
  if (!value) return '';
  if (value.length <= 8) return '••••••••';
  return `${value.slice(0, 4)}••••${value.slice(-4)}`;
}
