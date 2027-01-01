import test from 'node:test';
import assert from 'node:assert/strict';
import { generateSync } from 'otplib';
import {
  createTotpEnrollment,
  decryptVaultPayload,
  deriveUserVaultKey,
  encryptVaultPayload,
  generateRecoveryCode,
  hashSecret,
  maskSecretValue,
  normalizeRecoveryCode,
  verifySecret,
  verifyTotpToken,
} from './cryptoAuth.ts';

test('scrypt hashSecret and verifySecret work with constant-time comparison', async () => {
  const hash = await hashSecret('StrongPass!2026');
  assert.ok(hash.startsWith('scrypt$'));
  assert.equal(await verifySecret('StrongPass!2026', hash), true);
  assert.equal(await verifySecret('WrongPassword', hash), false);
});

test('recovery code generation and normalization round-trip', async () => {
  const code = generateRecoveryCode();
  assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  const hash = await hashSecret(normalizeRecoveryCode(code));
  assert.equal(await verifySecret(normalizeRecoveryCode(code.toLowerCase()), hash), true);
});

test('AES-256-GCM vault encryption round-trips and detects tampering', () => {
  const keyA = deriveUserVaultKey('master-test-secret-0123456789', 'usr_alice');
  const keyB = deriveUserVaultKey('master-test-secret-0123456789', 'usr_bob');
  const payload = { geminiApiKey: 'test-key-123456', customLlmAllowLocal: true };
  const envelope = encryptVaultPayload(payload, keyA);
  assert.equal(envelope.alg, 'aes-256-gcm');

  const decrypted = decryptVaultPayload<typeof payload>(envelope, keyA);
  assert.deepEqual(decrypted, payload);

  // Wrong user key must fail decryption
  assert.throws(() => decryptVaultPayload(envelope, keyB));

  // Tampered ciphertext must fail authentication tag check
  const tampered = { ...envelope, ciphertext: Buffer.from('tampered').toString('base64') };
  assert.throws(() => decryptVaultPayload(tampered, keyA));
});

test('TOTP enrollment produces local QR data URL and validatable tokens', async () => {
  const enrollment = await createTotpEnrollment('user@example.com');
  assert.ok(enrollment.qrDataUrl.startsWith('data:image/png;base64,'));
  const liveCode = generateSync({ secret: enrollment.secret });
  assert.equal(verifyTotpToken(enrollment.secret, liveCode), true);
  assert.equal(verifyTotpToken(enrollment.secret, '000000'), false);
});

test('maskSecretValue redacts sensitive middle characters', () => {
  assert.equal(maskSecretValue(''), '');
  assert.equal(maskSecretValue('short'), '••••••••');
  assert.equal(maskSecretValue('sk-proj-1234567890abcd'), 'sk-p••••abcd');
});
