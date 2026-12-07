// Public, two-step mailbox verification. Codes/proofs/passwords live only in this component's
// memory: never in URLs, browser storage, the app store or an authenticated API request.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../lib/api.ts';
import { companyEmailHint, companyEmailProblem } from '../lib/company-email.ts';
import { acceptablePassword, PASSWORD_RULE } from '../lib/password-policy.ts';
import { checkVerificationOtp, completeEmailVerification, resendEmailVerification } from '../store/store.ts';
import type { EmailVerificationResponse, OtpProofResponse } from '../types.ts';
import { PasswordField } from './PasswordField.tsx';
import { Button, Field, Notice, useFieldErrors } from './ui.tsx';

const INVALID_CODE = 'This code is invalid, expired, or unavailable. Request a new code, or sign in if you already verified your email.';
const INVALID_PROOF = 'Verification is invalid, expired, or already completed. Request a new code, or sign in if you already set your password.';

export function OtpVerificationForm({
  initialEmail = '', initialMessage, initialCooldown = false, allowedDomains, onSignIn, onMethodChanged, signingOut = false, disabled = false,
}: {
  initialEmail?: string; initialMessage?: string; initialCooldown?: boolean; allowedDomains?: string[];
  onSignIn: () => void; signingOut?: boolean; disabled?: boolean;
  onMethodChanged?: (email: string, response: EmailVerificationResponse) => void;
}) {
  const [email, setEmail] = useState(initialEmail);
  const [code, setCode] = useState('');
  const [proof, setProof] = useState<OtpProofResponse | null>(null);
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [verified, setVerified] = useState(false);
  const [message, setMessage] = useState<string | null>(initialMessage ?? null);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields, forget] = useFieldErrors();
  const [busy, setBusy] = useState<'check' | 'complete' | 'resend' | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState(() => initialCooldown ? Date.now() + 60_000 : 0);
  const [cooldown, setCooldown] = useState(initialCooldown ? 60 : 0);
  const revision = useRef(0);
  const inFlight = useRef(false);
  const locked = busy !== null || signingOut || disabled;

  useEffect(() => () => { revision.current += 1; }, []);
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

  const clearSecrets = () => { setCode(''); setProof(null); setPassword(''); setConfirmation(''); };
  const changeEmail = (value: string) => {
    if (inFlight.current) return;
    revision.current += 1;
    setEmail(value);
    clearSecrets();
    setVerified(false);
    setFields({}); setMessage(null); setError(null);
  };
  const backToSignIn = () => {
    if (inFlight.current) return;
    revision.current += 1;
    clearSecrets();
    setFields({}); setMessage(null); setError(null);
    onSignIn(); // The parent uses the existing explicit sign-out helper, not automatic session restore.
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (locked || inFlight.current || verified) return;
    const problems: Record<string, string> = {};
    const emailProblem = companyEmailProblem(email, allowedDomains);
    if (emailProblem) problems.email = emailProblem;
    if (proof) {
      if (!acceptablePassword(password)) problems.password = PASSWORD_RULE;
      if (!confirmation || confirmation !== password) problems.confirmation = 'Enter the same password again.';
    } else if (!/^[0-9]{6}$/.test(code)) problems.code = 'Enter the six-digit code from your company inbox.';
    setFields(problems); setError(null);
    if (Object.keys(problems).length > 0) return;
    inFlight.current = true;
    setBusy(proof ? 'complete' : 'check');
    const submittedRevision = revision.current;
    try {
      if (proof) {
        await completeEmailVerification(proof.proof, password);
        if (submittedRevision !== revision.current) return;
        clearSecrets(); setMessage(null); setVerified(true);
      } else {
        const response = await checkVerificationOtp(email.trim(), code);
        if (submittedRevision !== revision.current) return;
        setCode(''); setMessage(null); setProof(response);
      }
    } catch (err) {
      if (submittedRevision !== revision.current) return;
      // Never render a response's raw error/fields: a proxy might include the submitted secret.
      if (err instanceof ApiError && err.status === 429) {
        setError('Too many attempts. Please wait 15 minutes before trying again.');
      } else if (proof && err instanceof ApiError && err.fields.password) {
        setFields({ password: PASSWORD_RULE });
      } else if (proof && err instanceof ApiError && err.status === 409) {
        // A concurrent handle/account allocation rolled back; it did not consume this proof.
        setError('Another account update happened at the same time. Try completing verification again.');
      } else if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
        clearSecrets(); setError(proof ? INVALID_PROOF : INVALID_CODE);
      } else {
        setCode('');
        setError(proof
          ? 'We could not confirm completion. Sign in if it finished, or request a new code before trying again.'
          : 'We could not confirm the code. Check your connection and request a new code if it was already accepted.');
      }
    } finally {
      if (submittedRevision === revision.current) { inFlight.current = false; setBusy(null); }
    }
  };

  const resend = async () => {
    if (locked || inFlight.current || cooldown > 0) return;
    const problem = companyEmailProblem(email, allowedDomains);
    setFields(problem ? { email: problem } : {}); setError(null); setMessage(null);
    if (problem) return;
    clearSecrets();
    inFlight.current = true;
    setBusy('resend');
    const submittedRevision = revision.current;
    try {
      const response = await resendEmailVerification(email.trim());
      if (submittedRevision === revision.current) {
        if (response.method !== 'otp' && onMethodChanged) onMethodChanged(email.trim(), response);
        else setMessage(response.message);
      }
    } catch (err) {
      if (submittedRevision !== revision.current) return;
      setError(err instanceof ApiError && err.status === 429
        ? 'Verification email is temporarily limited. Please wait and try again later.'
        : 'The verification email could not be sent. Please try again later. No account has been activated.');
    } finally {
      if (submittedRevision === revision.current) {
        // An uncertain/failed send can still reserve the cooldown; never display it as success.
        setCooldownUntil(Date.now() + 60_000); setCooldown(60);
        inFlight.current = false; setBusy(null);
      }
    }
  };

  if (verified) return (
    <>
      <h2 className="mt-4 text-lg font-semibold">Email verified</h2>
      <Notice tone="success" className="mt-4"><p role="status">Your email is verified and your password is set. Sign in with your company email and new password to continue.</p></Notice>
      <Button variant="primary" className="mt-4 w-full" busy={signingOut} disabled={signingOut} onClick={backToSignIn}>Sign in</Button>
    </>
  );

  return (
    <>
      {proof && <h2 className="mt-4 text-lg font-semibold">Choose your password</h2>}
      <p className="mt-2 text-sm text-fg-soft">{proof
        ? 'Your code was accepted. Choose your own password within 10 minutes to finish verification. You are not signed in yet.'
        : 'Enter the six-digit code from your company inbox. It expires in 10 minutes and allows at most 5 attempts. You will choose your password only after the code is accepted.'}</p>
      <div role="status" aria-live="polite">
        {message && <Notice className="mt-4">{message}</Notice>}
        {busy && <p className="mt-3 text-sm text-fg-soft">{busy === 'resend' ? 'Requesting a verification code…' : busy === 'check' ? 'Checking your code…' : 'Setting your password…'}</p>}
      </div>
      {error && <Notice tone="danger" className="mt-4"><span role="alert">{error}</span></Notice>}
      <form onSubmit={(event) => void submit(event)} className="mt-4 space-y-4" noValidate aria-busy={busy !== null}>
        <Field label="Company email" error={fields.email} hint={companyEmailHint(allowedDomains)}>
          <input type="email" className="field" value={email} maxLength={254} autoComplete="email" inputMode="email" autoCapitalize="none" spellCheck={false}
            disabled={locked} aria-invalid={Boolean(fields.email)} onChange={(event) => changeEmail(event.target.value)} />
        </Field>
        {proof ? (
          <>
            <PasswordField label="New password" value={password} maxLength={128} autoComplete="new-password" disabled={locked}
              error={fields.password} hint={`${PASSWORD_RULE} A long, unique password is best.`}
              onChange={(event) => { setPassword(event.target.value); forget('password'); forget('confirmation'); }} />
            <PasswordField label="Confirm password" value={confirmation} maxLength={128} autoComplete="new-password" disabled={locked}
              error={fields.confirmation} onChange={(event) => { setConfirmation(event.target.value); forget('confirmation'); }} />
            <Button variant="primary" type="submit" className="w-full" busy={busy === 'complete'} disabled={locked}>Verify email and set password</Button>
          </>
        ) : (
          <>
            <Field label="Verification code" error={fields.code} hint="Use all six digits, including any leading zeros. Do not share this code.">
              <input type="text" className="field font-mono tracking-widest" value={code} maxLength={6} pattern="[0-9]{6}" inputMode="numeric" autoComplete="one-time-code" spellCheck={false}
                disabled={locked} aria-invalid={Boolean(fields.code)} onChange={(event) => { setCode(event.target.value.replace(/[^0-9]/g, '')); forget('code'); setError(null); }} />
            </Field>
            <Button variant="primary" type="submit" className="w-full" busy={busy === 'check'} disabled={locked}>Verify code</Button>
          </>
        )}
      </form>
      {proof ? (
        <Button className="mt-4 w-full" disabled={locked} onClick={() => { revision.current += 1; clearSecrets(); setFields({}); setError(null); }}>Use a new code instead</Button>
      ) : (
        <>
          <Button className="mt-4 w-full" busy={busy === 'resend'} disabled={locked || cooldown > 0} onClick={() => void resend()}>
            {cooldown > 0 ? `Resend in ${cooldown}s` : 'Resend verification code'}
          </Button>
          <p className="mt-2 text-xs text-fg-mute">Check your inbox and spam folder. Wait 60 seconds between requests; server limits may require longer. No chat access is available before verification, password setup and sign-in.</p>
        </>
      )}
      <Button variant="ghost" className="mt-4 w-full" busy={signingOut} disabled={busy !== null || signingOut} onClick={backToSignIn}>Back to sign in</Button>
    </>
  );
}
