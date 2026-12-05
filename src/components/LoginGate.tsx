// Server-side login gate. The on-device prototype had no real auth; this
// screen talks to POST /api/auth/setup (first run only) and
// POST /api/auth/login (session cookie, HttpOnly). Nothing here stores a
// password — the session lives in the cookie the server sets.
import { useState, type FormEvent } from 'react';
import { Lock, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useLive } from '@/lib/live';

export function LoginGate() {
  const { authState, authError, login, setup } = useLive();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const isSetup = authState === 'setup';
  const error = localError ?? authError;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (isSetup) {
      if (password.length < 8) {
        setLocalError('Password must be at least 8 characters.');
        return;
      }
      if (password !== confirm) {
        setLocalError('Passwords do not match.');
        return;
      }
    }
    if (!password) {
      setLocalError('Enter the admin password.');
      return;
    }
    setBusy(true);
    const ok = isSetup ? await setup(password) : await login(password);
    setBusy(false);
    if (!ok && !authError) setLocalError(isSetup ? 'Setup failed. Try again.' : 'Wrong password.');
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-bg p-6 text-ink">
      <div className="w-full max-w-md rounded-2xl border border-line bg-card p-7 shadow-card">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary text-primary-fg">
            <Lock size={18} />
          </span>
          <div>
            <div className="text-lg font-semibold leading-tight">WhatsApp Digest</div>
            <div className="text-xs text-ink-3">Private conversation ledger · server login</div>
          </div>
        </div>

        <h1 className="mt-6 text-[15px] font-semibold">
          {isSetup ? 'Set the admin password' : 'Sign in'}
        </h1>
        <p className="mt-1 text-[13px] leading-relaxed text-ink-3">
          {isSetup
            ? 'No admin password exists yet — this is first-run setup. Choose a strong password; you will need it on every sign-in, and it can only be changed while signed in.'
            : 'This ledger is read-only, but it is private. Sign in with the admin password to read stored messages.'}
        </p>

        <form onSubmit={submit} className="mt-5 space-y-3">
          <label className="block">
            <span className="mono-label mb-1.5 block">{isSetup ? 'New admin password' : 'Admin password'}</span>
            <input
              type="password"
              autoFocus
              autoComplete={isSetup ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="h-11 w-full rounded-xl border border-line bg-card-2 px-3.5 text-sm text-ink outline-none transition-colors placeholder:text-ink-3 focus:border-primary focus:ring-2 focus:ring-primary/15"
              placeholder={isSetup ? 'At least 8 characters' : '••••••••'}
            />
          </label>
          {isSetup && (
            <label className="block">
              <span className="mono-label mb-1.5 block">Confirm password</span>
              <input
                type="password"
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                className="h-11 w-full rounded-xl border border-line bg-card-2 px-3.5 text-sm text-ink outline-none transition-colors placeholder:text-ink-3 focus:border-primary focus:ring-2 focus:ring-primary/15"
                placeholder="Repeat the password"
              />
            </label>
          )}
          {error && (
            <div className="flex items-start gap-2 rounded-xl border border-bad/30 bg-bad/8 px-3.5 py-2.5 text-[13px] text-ink-2">
              <TriangleAlert size={15} className="mt-0.5 shrink-0 text-bad" />
              <span>{error}</span>
            </div>
          )}
          <button
            type="submit"
            disabled={busy}
            className="h-11 w-full rounded-xl bg-primary text-sm font-medium text-primary-fg shadow-sm transition hover:brightness-110 disabled:opacity-60"
          >
            {busy ? 'Checking…' : isSetup ? 'Set password & sign in' : 'Sign in'}
          </button>
        </form>

        <div className="mt-5 flex items-start gap-2 border-t border-line pt-4 text-xs leading-relaxed text-ink-3">
          <ShieldCheck size={14} className="mt-0.5 shrink-0 text-primary" />
          <span>
            Read-only ledger — no sending, pairing, or group changes from here. Sessions last 7 days; signing out clears the session on the server.
          </span>
        </div>
      </div>
    </div>
  );
}
