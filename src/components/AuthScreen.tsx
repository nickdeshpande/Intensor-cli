import { useState, type FormEvent } from 'react';
import { ShieldCheck, KeyRound, Copy, Check, QrCode, Sun, Moon } from 'lucide-react';
import { IntensorLogo } from './IntensorLogo.tsx';
import { api, setCsrfToken } from '../lib/api.ts';
import type { PublicUser, ThemeMode } from '../lib/types.ts';

interface AuthScreenProps {
  claimed: boolean;
  defaultEmail: string;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onAuthenticated: (user: PublicUser, csrfToken: string) => void;
}

type SignInMode = 'password' | 'pin' | 'recovery';

export function AuthScreen({
  claimed,
  defaultEmail,
  theme,
  onToggleTheme,
  onAuthenticated,
}: AuthScreenProps) {
  // Setup fields
  const [email, setEmail] = useState(defaultEmail || '');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [pin, setPin] = useState('');
  const [totpHandle, setTotpHandle] = useState('');
  const [totpQr, setTotpQr] = useState('');
  const [totpManualKey, setTotpManualKey] = useState('');
  const [totpCode, setTotpCode] = useState('');

  // Login fields
  const [loginMode, setLoginMode] = useState<SignInMode>('password');
  const [recoveryCode, setRecoveryCode] = useState('');

  // Recovery reveal after setup or rotation
  const [issuedRecoveryCode, setIssuedRecoveryCode] = useState<string | null>(null);
  const [pendingUser, setPendingUser] = useState<{ user: PublicUser; csrfToken: string } | null>(null);
  const [copiedRecovery, setCopiedRecovery] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleGenerateTotp() {
    setError(null);
    setBusy(true);
    try {
      const preview = await api.previewTotp(email.trim() || defaultEmail || 'admin@intensor.local');
      setTotpHandle(preview.totpHandle);
      setTotpQr(preview.qrDataUrl);
      setTotpManualKey(preview.manualKey);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to generate authenticator QR code.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSetupSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    if (pin && !/^\d{4,8}$/.test(pin)) {
      setError('Quick PIN must be 4 to 8 digits.');
      return;
    }
    if (totpHandle && !totpCode.trim()) {
      setError('Enter the 6-digit code from your authenticator app to enable TOTP, or skip it for now.');
      return;
    }

    setBusy(true);
    try {
      const res = await api.setupAdmin({
        email: email.trim(),
        displayName: displayName.trim(),
        password,
        pin: pin.trim() || undefined,
        totpHandle: totpHandle && totpCode.trim() ? totpHandle : undefined,
        totpCode: totpHandle && totpCode.trim() ? totpCode.trim() : undefined,
      });
      setCsrfToken(res.csrfToken);
      setPendingUser({ user: res.user, csrfToken: res.csrfToken });
      setIssuedRecoveryCode(res.recoveryCode);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Setup failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleLoginSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const payload =
        loginMode === 'recovery'
          ? { email: email.trim(), recoveryCode: recoveryCode.trim(), password: password.trim() || undefined }
          : loginMode === 'pin'
            ? { email: email.trim(), pin: pin.trim(), totpCode: totpCode.trim() || undefined }
            : { email: email.trim(), password, totpCode: totpCode.trim() || undefined };
      const res = await api.login(payload);
      setCsrfToken(res.csrfToken);
      if (res.recoveryRotated && res.newRecoveryCode) {
        setPendingUser({ user: res.user, csrfToken: res.csrfToken });
        setIssuedRecoveryCode(res.newRecoveryCode);
      } else {
        onAuthenticated(res.user, res.csrfToken);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setBusy(false);
    }
  }

  async function copyRecovery() {
    if (!issuedRecoveryCode) return;
    await navigator.clipboard.writeText(issuedRecoveryCode);
    setCopiedRecovery(true);
    setTimeout(() => setCopiedRecovery(false), 2000);
  }

  if (issuedRecoveryCode && pendingUser) {
    return (
      <div className="min-h-screen flex items-center justify-center px-6 py-12 bg-[var(--canvas)] text-[var(--text)]">
        <main className="w-full max-w-lg rounded-xl border border-[var(--border)] bg-[var(--surface)] p-8">
          <div className="flex items-center gap-3 mb-6">
            <IntensorLogo size={32} />
            <div>
              <h1 className="font-display text-xl font-semibold tracking-tight">Save your recovery code</h1>
              <p className="text-sm text-[var(--text-muted)]">Shown once. Stored as a scrypt hash in local storage.</p>
            </div>
          </div>

          <div className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] p-4 mb-6">
            <div className="flex items-center justify-between gap-3">
              <code className="font-mono text-lg tracking-wider select-all">{issuedRecoveryCode}</code>
              <button
                type="button"
                onClick={copyRecovery}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-md border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-hover)] cursor-pointer whitespace-nowrap shrink-0"
              >
                {copiedRecovery ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                {copiedRecovery ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>

          <p className="text-sm text-[var(--text-muted)] mb-6">
            Keep this code offline. You can use it to regain access if you lose your password or authenticator app.
            You can also reset local authentication anytime using <code className="font-mono">npm run reset-auth</code>.
          </p>

          <button
            type="button"
            onClick={() => onAuthenticated(pendingUser.user, pendingUser.csrfToken)}
            className="w-full py-2.5 px-4 rounded-lg font-medium text-sm bg-[var(--accent)] text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] transition-colors cursor-pointer"
          >
            Enter Intensor workspace
          </button>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col bg-[var(--canvas)] text-[var(--text)]">
      <header className="flex items-center justify-between px-6 py-4 border-b border-[var(--border)]">
        <div className="flex items-center gap-3 whitespace-nowrap shrink-0">
          <IntensorLogo size={26} />
          <span className="font-display text-lg font-semibold tracking-tight">Intensor</span>
        </div>
        <button
          type="button"
          onClick={onToggleTheme}
          aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
          className="inline-flex items-center gap-2 px-3 py-1.5 text-sm rounded-lg border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-hover)] cursor-pointer whitespace-nowrap shrink-0"
        >
          {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          {theme === 'dark' ? 'Light' : 'Dark'}
        </button>
      </header>

      <main className="flex-1 flex items-center justify-center px-6 py-10">
        <div className="w-full max-w-4xl grid grid-cols-1 lg:grid-cols-12 gap-10 items-start">
          {/* Left brand narrative */}
          <section className="lg:col-span-5 pt-2">
            <div className="mb-6">
              <IntensorLogo size={56} />
            </div>
            <h1 className="font-display text-3xl lg:text-4xl font-semibold tracking-tight mb-3 text-balance">
              Command-line intelligence, accelerated.
            </h1>
            <p className="text-[var(--text-muted)] text-base leading-relaxed mb-8">
              Local-first, zero-CDN, bring-your-own-key workspace. Your conversations, documents, and encrypted API keys stay on your disk.
            </p>
            <div className="space-y-3 text-sm text-[var(--text-muted)] border-t border-[var(--border)] pt-6">
              <div className="flex items-center gap-2.5">
                <ShieldCheck className="w-4 h-4 text-[var(--accent)] shrink-0" />
                <span>scrypt password and PIN hashing with optional TOTP QR</span>
              </div>
              <div className="flex items-center gap-2.5">
                <KeyRound className="w-4 h-4 text-[var(--accent)] shrink-0" />
                <span>Per-user AES-256-GCM BYOK vault in local storage</span>
              </div>
              <p className="text-xs pt-2 font-mono">
                Intensor 4.0.0 · Node 22 ESM · Pure JS/TS
              </p>
            </div>
          </section>

          {/* Right auth card */}
          <section className="lg:col-span-7 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-6 sm:p-8">
            <div className="mb-6">
              <h2 className="font-display text-xl font-semibold">
                {claimed ? 'Sign in to workspace' : 'Initial workspace setup'}
              </h2>
              <p className="text-sm text-[var(--text-muted)] mt-1">
                {claimed
                  ? 'Authenticate to unlock your encrypted local workspace.'
                  : 'Claim this local Intensor instance as administrator. Setup locks immediately afterward.'}
              </p>
            </div>

            {error && (
              <div
                role="alert"
                className="mb-5 rounded-lg border border-[var(--danger)]/40 bg-[var(--danger-soft)] px-4 py-3 text-sm text-[var(--danger)]"
              >
                {error}
              </div>
            )}

            {!claimed ? (
              <form onSubmit={handleSetupSubmit} className="space-y-4">
                <div className="space-y-4">
                  <div>
                    <label htmlFor="setup-email" className="block text-sm font-medium mb-1.5">
                      Admin email
                    </label>
                    <input
                      id="setup-email"
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-2.5 text-sm"
                    />
                  </div>
                  <div>
                    <label htmlFor="setup-name" className="block text-sm font-medium mb-1.5">
                      Display name
                    </label>
                    <input
                      id="setup-name"
                      type="text"
                      required
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-2.5 text-sm"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor="setup-password" className="block text-sm font-medium mb-1.5">
                      Password (min 8 chars)
                    </label>
                    <input
                      id="setup-password"
                      type="password"
                      required
                      minLength={8}
                      autoComplete="new-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-2.5 text-sm"
                    />
                  </div>
                  <div>
                    <label htmlFor="setup-pin" className="block text-sm font-medium mb-1.5">
                      Quick PIN (optional, 4-8 digits)
                    </label>
                    <input
                      id="setup-pin"
                      type="password"
                      inputMode="numeric"
                      pattern="\d{4,8}"
                      placeholder="Optional"
                      value={pin}
                      onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                      className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-2.5 text-sm font-mono"
                    />
                  </div>
                </div>

                {/* Optional local TOTP QR enrollment */}
                <div className="border-t border-[var(--border)] pt-4 mt-4">
                  <div className="flex items-center justify-between gap-3 mb-2">
                    <span className="text-sm font-medium">Authenticator app (TOTP, optional)</span>
                    <div className="flex items-center gap-2 shrink-0">
                      {totpQr && (
                        <button
                          type="button"
                          onClick={() => {
                            setTotpQr('');
                            setTotpHandle('');
                            setTotpManualKey('');
                            setTotpCode('');
                          }}
                          className="px-2.5 py-1.5 text-xs font-medium rounded-md border border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer whitespace-nowrap"
                        >
                          Skip
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={handleGenerateTotp}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-[var(--border)] bg-[var(--input-bg)] hover:bg-[var(--surface-hover)] cursor-pointer whitespace-nowrap"
                      >
                        <QrCode className="w-3.5 h-3.5" />
                        {totpQr ? 'Regenerate QR' : 'Generate QR'}
                      </button>
                    </div>
                  </div>

                  {totpQr && (
                    <div className="flex flex-col sm:flex-row gap-4 items-start pt-2">
                      <img
                        src={totpQr}
                        alt="TOTP authenticator QR code"
                        className="w-36 h-36 rounded-lg border border-[var(--border)] bg-white p-1 shrink-0"
                      />
                      <div className="flex-1 space-y-2.5 min-w-0">
                        <p className="text-xs text-[var(--text-muted)]">
                          Scan with any authenticator app or enter this key manually:
                        </p>
                        <code className="block font-mono text-xs break-all rounded-md border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5">
                          {totpManualKey}
                        </code>
                        <div>
                          <label htmlFor="setup-totp" className="block text-xs font-medium mb-1">
                            6-digit verification code
                          </label>
                          <input
                            id="setup-totp"
                            type="text"
                            inputMode="numeric"
                            maxLength={6}
                            placeholder="123456"
                            value={totpCode}
                            onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                            className="w-40 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm font-mono tracking-widest"
                          />
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                <button
                  type="submit"
                  disabled={busy}
                  className="w-full mt-2 py-2.5 px-4 rounded-lg font-medium text-sm bg-[var(--accent)] text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-60 transition-colors cursor-pointer"
                >
                  {busy ? 'Creating workspace...' : 'Claim workspace & continue'}
                </button>
              </form>
            ) : (
              <form onSubmit={handleLoginSubmit} className="space-y-4">
                <div className="flex gap-1 p-1 rounded-lg bg-[var(--input-bg)] border border-[var(--border)]">
                  {(
                    [
                      ['password', 'Password'],
                      ['pin', 'Quick PIN'],
                      ['recovery', 'Recovery code'],
                    ] as const
                  ).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => {
                        setLoginMode(mode);
                        setError(null);
                      }}
                      className={`flex-1 py-1.5 px-3 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                        loginMode === mode
                          ? 'bg-[var(--surface)] text-[var(--text)] border border-[var(--border)]'
                          : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div>
                  <label htmlFor="login-email" className="block text-sm font-medium mb-1.5">
                    Email address
                  </label>
                  <input
                    id="login-email"
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-2.5 text-sm"
                  />
                </div>

                {loginMode === 'password' && (
                  <div>
                    <label htmlFor="login-password" className="block text-sm font-medium mb-1.5">
                      Password
                    </label>
                    <input
                      id="login-password"
                      type="password"
                      required
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-2.5 text-sm"
                    />
                  </div>
                )}

                {loginMode === 'pin' && (
                  <div>
                    <label htmlFor="login-pin" className="block text-sm font-medium mb-1.5">
                      Quick PIN
                    </label>
                    <input
                      id="login-pin"
                      type="password"
                      inputMode="numeric"
                      required
                      value={pin}
                      onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                      className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-2.5 text-sm font-mono tracking-widest"
                    />
                  </div>
                )}

                {loginMode === 'recovery' && (
                  <>
                    <div>
                      <label htmlFor="login-recovery" className="block text-sm font-medium mb-1.5">
                        One-time recovery code
                      </label>
                      <input
                        id="login-recovery"
                        type="text"
                        required
                        placeholder="XXXX-XXXX-XXXX-XXXX"
                        value={recoveryCode}
                        onChange={(e) => setRecoveryCode(e.target.value)}
                        className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-2.5 text-sm font-mono tracking-wider"
                      />
                    </div>
                    <div>
                      <label htmlFor="login-new-password" className="block text-sm font-medium mb-1.5">
                        New password (optional, min 8 chars)
                      </label>
                      <input
                        id="login-new-password"
                        type="password"
                        minLength={8}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-2.5 text-sm"
                      />
                    </div>
                  </>
                )}

                {loginMode !== 'recovery' && (
                  <div>
                    <label htmlFor="login-totp" className="block text-sm font-medium mb-1.5">
                      Authenticator code (if enabled)
                    </label>
                    <input
                      id="login-totp"
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      placeholder="6-digit code"
                      value={totpCode}
                      onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      className="w-48 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-2.5 text-sm font-mono tracking-widest"
                    />
                  </div>
                )}

                <button
                  type="submit"
                  disabled={busy}
                  className="w-full py-2.5 px-4 rounded-lg font-medium text-sm bg-[var(--accent)] text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-60 transition-colors cursor-pointer"
                >
                  {busy ? 'Signing in...' : 'Sign in'}
                </button>
              </form>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}
