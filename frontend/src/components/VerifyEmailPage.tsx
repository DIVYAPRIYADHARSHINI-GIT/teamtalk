// Public email verification. Mailbox secrets stay in React state, never as a session.
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { api, ApiError, errorMessage } from '../lib/api.ts';
import { API_CONFIGURED } from '../lib/config.ts';
import { companyEmailHint, companyEmailProblem } from '../lib/company-email.ts';
import { acceptablePassword, PASSWORD_RULE } from '../lib/password-policy.ts';
import { boot, completeEmailVerification, resendEmailVerification, signOut, useApp } from '../store/store.ts';
import type { EmailVerificationResponse, PublicConfigResponse } from '../types.ts';
import { OtpVerificationForm } from './OtpVerificationForm.tsx';
import { PasswordField } from './PasswordField.tsx';
import { Button, Field, Notice, Spinner, useFieldErrors } from './ui.tsx';

export { companyEmailHint, companyEmailProblem } from '../lib/company-email.ts';

/** Shared by signup, unverified sign-in, and recovery from an invalid or expired link. */
export function VerificationLinkForm({
  initialEmail = '',
  initialMessage,
  initialCooldown = false,
  allowedDomains,
  onSignIn,
  onMethodChanged,
  signingOut = false,
  disabled = false,
}: {
  initialEmail?: string;
  initialMessage?: string;
  initialCooldown?: boolean;
  allowedDomains?: string[];
  onSignIn: () => void;
  onMethodChanged?: (email: string, response: EmailVerificationResponse) => void;
  signingOut?: boolean;
  disabled?: boolean;
}) {
  const [email, setEmail] = useState(initialEmail);
  const [message, setMessage] = useState<string | null>(initialMessage ?? null);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields, forget] = useFieldErrors();
  const [busy, setBusy] = useState(false);
  const [cooldownUntil, setCooldownUntil] = useState(() => initialCooldown ? Date.now() + 60_000 : 0);
  const [cooldown, setCooldown] = useState(initialCooldown ? 60 : 0);

  // Use a deadline so background-tab timer throttling does not turn a minute into several minutes.
  useEffect(() => {
    const remaining = Math.max(0, Math.ceil((cooldownUntil - Date.now()) / 1000));
    setCooldown(remaining);
    if (remaining === 0) return;
    const timer = window.setInterval(() => {
      const seconds = Math.max(0, Math.ceil((cooldownUntil - Date.now()) / 1000));
      setCooldown(seconds);
      if (seconds === 0) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownUntil]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || signingOut || disabled || cooldown > 0) return;
    setMessage(null);
    setError(null);
    const problem = companyEmailProblem(email, allowedDomains);
    setFields(problem ? { email: problem } : {});
    if (problem) return;
    setBusy(true);
    try {
      const response = await resendEmailVerification(email.trim());
      // Only an accepted response shows this generic message, including for unknown/verified emails.
      if (response.method === 'otp' && onMethodChanged) onMethodChanged(email.trim(), response);
      else setMessage(response.message);
    } catch (err) {
      const emailProblem = err instanceof ApiError ? err.fields.email : undefined;
      setFields(emailProblem ? { email: emailProblem } : {});
      setError(emailProblem ? null : errorMessage(err, 'The verification link could not be requested. Please try again.'));
    } finally {
      // Also cool down after a failed attempt; the server may impose a longer rate limit.
      setCooldownUntil(Date.now() + 60_000);
      setCooldown(60);
      setBusy(false);
    }
  };

  return (
    <>
      <p className="mt-2 text-sm text-fg-soft">Open the link in your company inbox to verify your email and choose your own password. You cannot access chat before your email is verified.</p>
      <div role="status" aria-live="polite">
        {message && <Notice className="mt-4">{message}</Notice>}
        {busy && <p className="mt-3 text-sm text-fg-soft">Requesting a verification link…</p>}
      </div>
      {error && <Notice tone="danger" className="mt-4"><span role="alert">{error}</span></Notice>}
      <form onSubmit={(event) => void submit(event)} className="mt-4 space-y-4" noValidate aria-busy={busy}>
        <Field label="Company email" error={fields.email} hint={companyEmailHint(allowedDomains)}>
          <input
            type="email"
            className="field"
            value={email}
            maxLength={254}
            autoComplete="email"
            inputMode="email"
            autoCapitalize="none"
            spellCheck={false}
            disabled={busy || signingOut || disabled}
            aria-invalid={Boolean(fields.email)}
            onChange={(event) => { setEmail(event.target.value); forget('email'); setMessage(null); setError(null); }}
          />
        </Field>
        <Button variant="primary" type="submit" className="w-full" busy={busy} disabled={busy || signingOut || disabled || cooldown > 0}>
          {cooldown > 0 ? `Resend in ${cooldown}s` : 'Resend verification email'}
        </Button>
      </form>
      <p className="mt-2 text-xs text-fg-mute">Check your inbox and spam folder. Wait 60 seconds between requests; server rate limits may require a longer wait.</p>
      <Button className="mt-4 w-full" onClick={onSignIn} busy={signingOut} disabled={busy || signingOut}>Back to sign in</Button>
    </>
  );
}

function tokenFromFragment(): string | null {
  const params = new URLSearchParams(window.location.hash.slice(1));
  const token = params.get('token');
  return params.getAll('token').length === 1 && token && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}

export function VerifyEmailPage() {
  // Keep this initializer read-only: StrictMode can call it twice before the first commit.
  const [token, setToken] = useState(tokenFromFragment);
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState<'verify' | 'signin' | null>(null);
  const [error, setError] = useState<string | null>(token ? null : 'This verification link is missing or invalid. Request a new link below.');
  const [fields, setFields, forget] = useFieldErrors();
  const [allowedDomains, setAllowedDomains] = useState<string[] | undefined>();
  const [verificationMethod, setVerificationMethod] = useState<'otp' | 'link' | null>(null);
  const [recovery, setRecovery] = useState<{ email: string; message: string } | null>(null);
  const [configFailed, setConfigFailed] = useState(false);
  const [configAttempt, setConfigAttempt] = useState(0);
  const waking = useApp((s) => s.apiWaking);
  const navigate = useNavigate();
  const location = useLocation();
  const linkRevision = useRef(0);

  useLayoutEffect(() => {
    const consumeFragment = () => {
      // A new fragment can arrive on this same mounted route. Read it before scrubbing; StrictMode
      // effect replay sees the already-clean address and must NOT clear the in-memory token.
      if (window.location.hash) {
        const nextToken = verificationMethod === 'otp' ? null : tokenFromFragment();
        linkRevision.current += 1;
        setToken(nextToken);
        setVerified(false);
        setPassword('');
        setConfirmation('');
        setFields({});
        setBusy(null);
        setError(nextToken ? null : 'This verification link is missing or invalid. Request a new link below.');
      }
      window.history.replaceState(window.history.state, '', window.location.pathname);
    };
    consumeFragment();
    // Native same-document navigation can reopen the identical hash while the router's last
    // snapshot still contains it. Listen directly too; router navigation is covered by the deps.
    window.addEventListener('hashchange', consumeFragment);
    return () => window.removeEventListener('hashchange', consumeFragment);
  }, [location.key, location.hash, verificationMethod]);

  useEffect(() => {
    void boot({ restoreSession: false });
    if (!API_CONFIGURED) return;
    let current = true;
    setConfigFailed(false);
    api.get<PublicConfigResponse>('/api/config', undefined, { anonymous: true }).then(
      (config) => {
        if (!current) return;
        const method = config.workspace.employeeAuth?.verificationMethod === 'otp' ? 'otp' : 'link';
        setAllowedDomains(config.workspace.employeeAuth?.allowedDomains);
        setVerificationMethod(method);
        if (method === 'otp') {
          // A legacy/unsolicited fragment is not an OTP proof. Never show password fields for it.
          linkRevision.current += 1;
          setToken(null); setPassword(''); setConfirmation(''); setError(null); setFields({});
        }
      },
      () => { if (current) setConfigFailed(true); },
    );
    return () => { current = false; };
  }, [configAttempt]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!token || busy || !API_CONFIGURED || verificationMethod !== 'link') return;
    const problems: Record<string, string> = {};
    if (!acceptablePassword(password)) problems.password = PASSWORD_RULE;
    if (!confirmation || confirmation !== password) problems.confirmation = 'Enter the same password again.';
    setFields(problems);
    setError(null);
    if (Object.keys(problems).length > 0) return;
    setBusy('verify');
    const submittedRevision = linkRevision.current;
    try {
      await completeEmailVerification(token, password);
      if (submittedRevision !== linkRevision.current) return;
      setVerified(true);
      setToken(null);
      setPassword('');
      setConfirmation('');
    } catch (err) {
      if (submittedRevision !== linkRevision.current) return;
      // Never display/log a completion error's raw message or token field: it could echo a secret.
      if (err instanceof ApiError && err.status === 429) {
        setError('Too many attempts. Please wait before trying again.');
      } else if (err instanceof ApiError && err.fields.password) {
        setFields({ password: PASSWORD_RULE });
      } else if (err instanceof ApiError && err.status === 409) {
        setError('Another account update happened at the same time. Try completing verification again.');
      } else if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
        setToken(null);
        setPassword('');
        setConfirmation('');
        setError('This verification link is invalid, expired or already used. Request a new link below, or sign in if you have already verified your email.');
      } else {
        setError('We could not complete verification. Check your connection and try again, or request a new link.');
      }
    } finally {
      if (submittedRevision === linkRevision.current) setBusy(null);
    }
  };

  const continueToSignIn = async () => {
    if (busy) return;
    setBusy('signin');
    setPassword('');
    setConfirmation('');
    await signOut();
    setToken(null);
    navigate('/', { replace: true });
  };

  const methodChanged = (email: string, response: EmailVerificationResponse) => {
    linkRevision.current += 1;
    setToken(null); setPassword(''); setConfirmation(''); setVerified(false); setError(null); setFields({});
    setRecovery({ email, message: response.message });
    setVerificationMethod(response.method ?? 'link');
  };

  return (
    <div className="scroll flex h-full flex-col bg-soft px-4 py-8 text-fg">
      <main className="mx-auto w-full max-w-md md:my-auto">
        <p className="mb-6 flex items-center justify-center gap-3 text-2xl font-bold">
          <img src="/favicon.svg" alt="" width={40} height={40} className="rounded-xl" /> TeamTalk
        </p>
        <div className="rounded-2xl border border-line bg-bg p-6 shadow-sm">
          <h1 className="text-xl font-bold">{verificationMethod !== 'link' ? 'Verify your company email' : verified ? 'Email verified' : token ? 'Verify your company email' : 'Request a new verification link'}</h1>
          {!API_CONFIGURED && <Notice tone="warn" className="mt-4"><span role="alert">This site is not connected to a TeamTalk server. Verification is unavailable until the site is connected.</span></Notice>}
          {waking && <Notice tone="warn" className="mt-4"><span role="status" className="flex items-start gap-2"><Spinner size={16} className="mt-0.5" /><span>Contacting the server. On free hosting this can take up to a minute.</span></span></Notice>}
          {configFailed && <Notice tone="danger" className="mt-4"><span role="alert">Verification settings could not be loaded. <button type="button" className="font-semibold underline" onClick={() => setConfigAttempt((attempt) => attempt + 1)}>Try again</button></span></Notice>}
          {verificationMethod === 'link' && error && <Notice tone="danger" className="mt-4"><span role="alert">{error}</span></Notice>}
          <div role="status" aria-live="polite">
            {busy && <p className="mt-3 text-sm text-fg-soft">{busy === 'verify' ? 'Verifying your email…' : 'Clearing any saved browser login…'}</p>}
          </div>
          {verificationMethod === null ? (
            API_CONFIGURED && !configFailed && <p role="status" className="mt-4 text-sm text-fg-soft">Loading verification settings…</p>
          ) : verificationMethod === 'otp' ? (
            <OtpVerificationForm initialEmail={recovery?.email} initialMessage={recovery?.message} initialCooldown={Boolean(recovery)} allowedDomains={allowedDomains} disabled={!API_CONFIGURED} signingOut={busy === 'signin'} onSignIn={() => void continueToSignIn()} onMethodChanged={methodChanged} />
          ) : verified ? (
            <>
              <Notice tone="success" className="mt-4"><p role="status">Your email is verified and your password is set. Sign in with your company email and new password to continue.</p></Notice>
              <Button variant="primary" className="mt-4 w-full" busy={busy === 'signin'} disabled={busy !== null} onClick={() => void continueToSignIn()}>Sign in</Button>
            </>
          ) : token ? (
            <>
              <p className="mt-2 text-sm text-fg-soft">Choose your own password to finish verifying email ownership. Opening this page does not verify your email or sign you in.</p>
              <form onSubmit={(event) => void submit(event)} className="mt-4 space-y-4" noValidate aria-busy={busy === 'verify'}>
                <PasswordField
                  label="New password"
                  error={fields.password}
                  hint={`${PASSWORD_RULE} A long, unique password is best.`}
                  value={password}
                  maxLength={128}
                  autoComplete="new-password"
                  disabled={busy !== null || !API_CONFIGURED}
                  aria-invalid={Boolean(fields.password)}
                  onChange={(event) => { setPassword(event.target.value); forget('password'); forget('confirmation'); }}
                />
                <PasswordField
                  label="Confirm password"
                  error={fields.confirmation}
                  value={confirmation}
                  maxLength={128}
                  autoComplete="new-password"
                  disabled={busy !== null || !API_CONFIGURED}
                  aria-invalid={Boolean(fields.confirmation)}
                  onChange={(event) => { setConfirmation(event.target.value); forget('confirmation'); }}
                />
                <Button variant="primary" type="submit" className="w-full" busy={busy === 'verify'} disabled={busy !== null || !API_CONFIGURED}>Verify email and set password</Button>
              </form>
              <Button className="mt-4 w-full" disabled={busy !== null} onClick={() => { setToken(null); setPassword(''); setConfirmation(''); setFields({}); setError(null); }}>Request a new link instead</Button>
              <Button variant="ghost" className="mt-2 w-full" busy={busy === 'signin'} disabled={busy !== null} onClick={() => void continueToSignIn()}>Back to sign in</Button>
            </>
          ) : (
            <VerificationLinkForm initialEmail={recovery?.email} initialMessage={recovery?.message} initialCooldown={Boolean(recovery)} allowedDomains={allowedDomains} disabled={!API_CONFIGURED} signingOut={busy === 'signin'} onSignIn={() => void continueToSignIn()} onMethodChanged={methodChanged} />
          )}
        </div>
        <p className="mt-4 text-center text-xs text-fg-mute">Choosing Sign in clears any account saved in this browser. Verification never signs you in automatically.</p>
      </main>
    </div>
  );
}
