// The sign-in and sign-up page. In demo mode it also offers the demo logins.
import { ChartBar, Megaphone, MessagesSquare, Paperclip, Search } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, errorMessage } from '../lib/api.ts';
import { API_CONFIGURED } from '../lib/config.ts';
import { signIn, signUp, useApp } from '../store/store.ts';
import type { DemoLoginDto, EmailVerificationResponse, PublicConfigResponse } from '../types.ts';
import { Button, cx, Field, Notice, Spinner, useFieldErrors } from './ui.tsx';
import { companyEmailHint, companyEmailProblem, VerificationLinkForm } from './VerifyEmailPage.tsx';

const FEATURES = [
  { icon: MessagesSquare, text: 'Channels, direct messages and threads, delivered instantly' },
  { icon: Megaphone, text: 'Announcements with read confirmations' },
  { icon: ChartBar, text: 'Polls with live results, and messages sent later for you' },
  { icon: Paperclip, text: 'Pictures and documents, with a files tab in every channel' },
  { icon: Search, text: 'Search across messages and files' },
];

export function AuthPage() {
  const notice = useApp((s) => s.notice);
  const waking = useApp((s) => s.apiWaking);
  const [config, setConfig] = useState<PublicConfigResponse | null>(null);
  const [configFailed, setConfigFailed] = useState(false);
  const [mode, setMode] = useState<'in' | 'up'>('in');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields, forget] = useFieldErrors();
  const [verification, setVerification] = useState<{ email: string; message?: string } | null>(null);
  const workspace = config?.workspace;
  const employeeAuth = workspace?.employeeAuth;
  const employeeRegistration = mode === 'up' && Boolean(employeeAuth);

  const loadConfig = () => {
    setConfigFailed(false);
    api.get<PublicConfigResponse>('/api/config', undefined, { anonymous: true }).then(setConfig, () => setConfigFailed(true));
  };
  useEffect(() => {
    if (API_CONFIGURED) loadConfig();
  }, []);

  const run = async (key: string, action: () => Promise<void | EmailVerificationResponse | null>, verificationEmail = email.trim()) => {
    if (busy !== null) return;
    setBusy(key);
    setError(null);
    setFields({});
    try {
      const response = await action();
      if (response?.verificationRequired) {
        setVerification({ email: verificationEmail, message: response.message });
        setPassword('');
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.code === 'email_verification_required') {
        // No mail was requested by this login attempt, so do not claim a new link was sent.
        setVerification({ email: verificationEmail });
        setPassword('');
        return;
      }
      if (employeeAuth && mode === 'in' && err instanceof ApiError && err.status === 401) {
        setError('Email or password is incorrect.');
        return;
      }
      const problems = err instanceof ApiError ? err.fields : {};
      setFields(problems);
      // A message that belongs to a field of this form is shown under that field only.
      setError(problems.name || problems.email || (!employeeRegistration && problems.password) ? null : errorMessage(err, 'That did not work. Please try again.'));
    } finally {
      setBusy(null);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy !== null || (mode === 'up' && !config)) return;
    const problems: Record<string, string> = {};
    if (mode === 'up' && name.trim().length < 2) problems.name = 'Enter your name.';
    const emailProblem = employeeRegistration
      ? companyEmailProblem(email, employeeAuth?.allowedDomains)
      : !/^\S+@\S+\.\S+$/.test(email.trim()) ? 'Enter a valid email address.' : null;
    if (emailProblem) problems.email = emailProblem;
    if (!employeeRegistration) {
      if (!password) problems.password = 'Enter your password.';
      else if (mode === 'up' && (password.length < 8 || !/\p{L}/u.test(password) || !/\d/.test(password))) problems.password = 'Use at least 8 characters, with a letter and a number.';
    }
    if (Object.keys(problems).length > 0) {
      setFields(problems);
      setError(null);
      return;
    }
    void run('form', () => (mode === 'in' ? signIn(email.trim(), password) : signUp(name.trim(), email.trim(), employeeRegistration ? undefined : password)));
  };
  const demo = (login: DemoLoginDto) => void run(login.email, () => signIn(login.email, login.password), login.email);
  const switchMode = (next: 'in' | 'up') => {
    // Wait for config before offering signup: employee mode must never collect a signup password.
    if (busy !== null || (next === 'up' && !config)) return;
    setMode(next);
    setVerification(null);
    if (employeeAuth) setPassword('');
    setError(null);
    setFields({});
  };

  const allowSignup = workspace?.allowSignup !== false;
  const fieldProblem = Boolean(fields.name || fields.email || (!employeeRegistration && fields.password));

  return (
    <div className="scroll flex h-full flex-col bg-soft md:flex-row">
      <aside className="on-side flex shrink-0 flex-col justify-center bg-side px-6 py-8 text-side-fg md:w-[44%] md:px-12 md:py-12">
        <div className="mx-auto w-full max-w-md">
          <p className="flex items-center gap-3 text-2xl font-bold">
            <img src="/favicon.svg" alt="" width={40} height={40} className="rounded-xl" />
            TeamTalk
          </p>
          <p className="mt-4 text-lg font-semibold leading-snug md:text-2xl">Where your team talks, decides and stays in the loop.</p>
          <ul className="mt-6 hidden space-y-3 md:block">
            {FEATURES.map(({ icon: Icon, text }) => (
              <li key={text} className="flex items-start gap-3 text-sm text-side-mute">
                <Icon size={18} className="mt-0.5 shrink-0 text-side-fg" aria-hidden="true" />
                {text}
              </li>
            ))}
          </ul>
        </div>
      </aside>

      <main className="flex flex-1 items-start justify-center px-4 py-8 md:items-center md:px-8">
        <div className="w-full max-w-md">
          {!API_CONFIGURED ? (
            <Notice tone="warn">
              <p className="font-semibold">This site is not connected to a TeamTalk server.</p>
              <p className="mt-1">
                It was built without the address of the API. Set <code>VITE_API_URL</code> to the server's address and build the site again.
              </p>
            </Notice>
          ) : (
            <div className="rounded-2xl border border-line bg-bg p-6 shadow-sm">
              <h1 className="text-xl font-bold">{verification ? 'Check your email' : mode === 'in' ? `Sign in${workspace ? ` to ${workspace.name}` : ''}` : 'Create your account'}</h1>
              {!verification && mode === 'up' && <p className="mt-1 text-sm text-fg-soft">{employeeAuth ? 'Register with your company email. You will choose your password through the verification link; no chat access is available before your email is verified.' : <>You will join {workspace?.name ?? 'the workspace'} as a member, in its default channels.</>}</p>}
              {!verification && mode === 'in' && employeeAuth && <p className="mt-1 text-sm text-fg-soft">Sign in with your verified company email. New employees register and verify their own mailbox.</p>}

              {notice && (
                <Notice className="mt-4">
                  <span role="status">{notice}</span>
                </Notice>
              )}
              {waking && (
                <Notice tone="warn" className="mt-4">
                  <span role="status" className="flex items-start gap-2">
                    <Spinner size={16} className="mt-0.5" />
                    <span>Waking up the server. On free hosting this can take up to a minute; this page keeps trying by itself.</span>
                  </span>
                </Notice>
              )}
              {configFailed && !waking && (
                <Notice tone="danger" className="mt-4">
                  <span role="alert">
                    The server could not be reached.{' '}
                    <button type="button" className="font-semibold underline" onClick={loadConfig}>
                      Try again
                    </button>
                  </span>
                </Notice>
              )}
              {error && !fieldProblem && (
                <Notice tone="danger" className="mt-4">
                  <span role="alert">{error}</span>
                </Notice>
              )}

              {verification ? (
                <VerificationLinkForm
                  initialEmail={verification.email}
                  initialMessage={verification.message}
                  initialCooldown={verification.message !== undefined}
                  allowedDomains={employeeAuth?.allowedDomains}
                  onSignIn={() => switchMode('in')}
                />
              ) : (
                <>
                  <form onSubmit={submit} className="mt-4 space-y-4" noValidate aria-busy={busy === 'form'}>
                    {mode === 'up' && (
                      <Field label="Your name" error={fields.name}>
                        <input className="field" value={name} maxLength={60} autoComplete="name" aria-invalid={Boolean(fields.name)} onChange={(event) => { setName(event.target.value); forget('name'); }} />
                      </Field>
                    )}
                    <Field label={employeeAuth ? 'Company email' : 'Email'} error={fields.email} hint={employeeAuth ? companyEmailHint(employeeAuth.allowedDomains) : undefined}>
                      <input type="email" className="field" value={email} autoComplete="email" inputMode="email" autoCapitalize="none" spellCheck={false} aria-invalid={Boolean(fields.email)} onChange={(event) => { setEmail(event.target.value); forget('email'); }} />
                    </Field>
                    {!employeeRegistration && (
                      <Field label="Password" error={fields.password} hint={mode === 'up' ? 'At least 8 characters, with a letter and a number.' : undefined}>
                        <input
                          type="password"
                          className="field"
                          value={password}
                          maxLength={128}
                          autoComplete={mode === 'in' ? 'current-password' : 'new-password'}
                          aria-invalid={Boolean(fields.password)}
                          onChange={(event) => { setPassword(event.target.value); forget('password'); }}
                        />
                      </Field>
                    )}
                    <Button variant="primary" type="submit" busy={busy === 'form'} disabled={busy !== null} className="w-full">
                      {mode === 'in' ? 'Sign in' : employeeAuth ? 'Send verification email' : 'Create account'}
                    </Button>
                  </form>

                  {allowSignup ? (
                    <p className="mt-4 text-center text-sm text-fg-soft">
                      {mode === 'in' ? 'New here?' : 'Already have an account?'}{' '}
                      <button type="button" className="rounded font-semibold text-accent-text hover:underline disabled:cursor-not-allowed disabled:opacity-60" disabled={busy !== null || !config} onClick={() => switchMode(mode === 'in' ? 'up' : 'in')}>
                        {mode === 'in' ? 'Create an account' : 'Sign in'}
                      </button>
                    </p>
                  ) : (
                    <p className="mt-4 text-center text-sm text-fg-mute">{employeeAuth ? 'Registration is currently unavailable. Contact a workspace admin for help.' : 'Sign-up is turned off. Ask a workspace admin to create your account.'}</p>
                  )}
                </>
              )}
            </div>
          )}

          {!verification && !employeeAuth && config && config.demoLogins.length > 0 && (
            <section aria-labelledby="demo-title" className="mt-4 rounded-2xl border border-line bg-bg p-5">
              <h2 id="demo-title" className="text-sm font-bold">
                Try the demo
              </h2>
              <p className="mt-0.5 text-[13px] text-fg-soft">A sample workspace with made-up people and messages. Sign in with one click. Open a second browser window as another person to see messages arrive live.</p>
              <ul className="mt-3 space-y-2">
                {config.demoLogins.map((login) => (
                  <li key={login.email}>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => demo(login)}
                      className={cx('flex w-full items-center gap-3 rounded-xl border border-line px-3 py-2.5 text-left hover:border-accent hover:bg-accent-soft disabled:cursor-not-allowed disabled:opacity-60')}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-semibold">
                          {login.name} <span className="font-normal text-fg-mute">· {login.role === 'admin' ? 'Admin' : 'Member'}</span>
                        </span>
                        <span className="block truncate font-mono text-xs text-fg-soft">
                          {login.email}
                        </span>
                      </span>
                      {busy === login.email ? <Spinner size={16} /> : <span className="shrink-0 text-[13px] font-semibold text-accent-text">Sign in</span>}
                    </button>
                  </li>
                ))}
              </ul>
              <p className="mt-3 text-xs text-fg-mute">Demo logins are shared with everyone who visits, so please do not post anything private.</p>
            </section>
          )}
          <p className="mt-4 text-center text-xs text-fg-mute">TeamTalk {config ? `version ${config.version}` : ''}</p>
        </div>
      </main>
    </div>
  );
}
