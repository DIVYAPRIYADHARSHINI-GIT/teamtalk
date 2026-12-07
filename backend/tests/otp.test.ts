// Focused OTP integration coverage: isolated real PostgreSQL + in-memory test mail only.
// Secrets stay in memory; assertions compare booleans so failure reports cannot print credentials.
import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { start, type Running } from '../src/app.ts';
import { createSession } from '../src/auth/tokens.ts';
import { ConfigError, loadConfig } from '../src/config.ts';
import { db, tx } from '../src/db.ts';
import { createUser } from '../src/services/users.ts';
import { setVerificationTestSender, verificationMailContent, type VerificationMail } from '../src/services/verification-mail.ts';
import { OTP_DATABASE_URL, makeApi, testPassword, type Api, type Reply } from './helpers.ts';

// Test-only RNG interception proves leading zeros without any production bypass/injection setting.
vi.mock('node:crypto', async (original) => {
  const crypto = await original<typeof import('node:crypto')>();
  return { ...crypto, randomInt: vi.fn(crypto.randomInt) };
});
const OWNER = 'owner@company.test';
const ORIGIN = 'https://otp.company.test';
const SECRET = testPassword();
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const otherCode = (code: string) => ((Number(code) + 1) % 1_000_000).toString().padStart(6, '0');
function env(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { NODE_ENV: 'test', PORT: '0', LISTEN_HOST: '127.0.0.1', DATABASE_URL: OTP_DATABASE_URL, JWT_SECRET: SECRET,
    EMPLOYEE_AUTH: 'true', ALLOWED_EMAIL_DOMAINS: 'company.test,work.test', INITIAL_ADMIN_EMAIL: OWNER, PUBLIC_APP_URL: ORIGIN,
    EMAIL_PROVIDER: 'test', RESEND_API_KEY: '', DEMO_MODE: 'false', SEED_DEMO: 'false', ALLOW_SIGNUP: 'true',
    CORS_ORIGIN: ORIGIN, FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false', ...overrides };
}
type OtpMail = Extract<VerificationMail, { method: 'otp' }>;
type Row = { id: string; token_hash: string; verification_method: string; created_at: Date; sent_at: Date | null; used_at: Date | null;
  otp_hash: string; otp_attempts: number; otp_expires_at: Date; otp_verified_at: Date | null; otp_proof_hash: string | null; otp_proof_expires_at: Date | null };

it('defaults to OTP, retains explicit link mode, validates the enum, and keeps the 75-mail budget', () => {
  expect(loadConfig(env()).employeeAuth.verificationMethod).toBe('otp');
  expect(loadConfig(env()).employeeAuth.emailsPerDay).toBe(75);
  expect(loadConfig(env({ EMAIL_VERIFICATION_METHOD: 'link' })).employeeAuth.verificationMethod).toBe('link');
  let caught: unknown;
  try { loadConfig(env({ EMAIL_VERIFICATION_METHOD: randomBytes(12).toString('hex') })); } catch (error) { caught = error; }
  expect(caught instanceof ConfigError).toBe(true);
  expect(caught instanceof Error && caught.message.includes('EMAIL_VERIFICATION_METHOD') && !caught.message.includes(SECRET)).toBe(true);
});

describe('numeric mailbox verification', () => {
  let running: Running | undefined;
  let api: Api;
  const mailbox: VerificationMail[] = [];
  const secrets = [SECRET];
  let genericOtpError: string | undefined;
  const capture = async (mail: VerificationMail) => { mailbox.push({ ...mail }); if (mail.code) secrets.push(mail.code); };
  const mailFor = (email: string) => mailbox.filter((mail) => mail.to === email);
  const latest = (email: string): OtpMail => {
    const mail = mailFor(email).at(-1);
    if (!mail || mail.method !== 'otp') throw new Error('Expected a captured OTP delivery');
    return mail;
  };
  const noLeaks = (reply: Reply, values = secrets) => {
    const text = JSON.stringify(reply.body);
    for (const value of values) expect(text.includes(value)).toBe(false);
  };
  const accepted = (reply: Reply) => {
    expect(reply.status).toBe(202);
    expect(reply.body.verificationRequired === true && reply.body.method === 'otp').toBe(true);
    expect(Object.keys(reply.body).sort()).toEqual(['message', 'method', 'verificationRequired']);
    expect(reply.headers.has('set-cookie')).toBe(false);
    noLeaks(reply);
  };
  const rejected = (reply: Reply, code = 'invalid_verification_otp', status = 400) => {
    expect(reply.status).toBe(status);
    expect(reply.body.error?.code === code).toBe(true);
    expect(Boolean(reply.body.token || reply.body.proof || reply.body.user || reply.body.verified)).toBe(false);
    expect(reply.headers.has('set-cookie')).toBe(false);
    noLeaks(reply);
    if (code === 'invalid_verification_otp') {
      genericOtpError ??= reply.body.error.message as string;
      expect(reply.body.error.message === genericOtpError).toBe(true);
      expect(Object.keys(reply.body.error).sort()).toEqual(['code', 'message']);
    }
  };
  const restart = async (overrides: NodeJS.ProcessEnv = {}) => {
    await running?.close(); running = undefined;
    running = await start(loadConfig(env(overrides)), () => undefined);
    api = makeApi(`http://127.0.0.1:${running.port}`);
  };
  const request = async (email: string) => {
    const before = mailFor(email).length;
    accepted(await api.post('/api/auth/signup', null, { email, name: 'OTP Employee' }));
    expect(mailFor(email).length).toBe(before + 1);
    return latest(email);
  };
  const row = async (mail: VerificationMail): Promise<Row> => {
    const entry = await db.one<Row>('select * from email_verifications where id = $1', [mail.requestId]);
    if (!entry) throw new Error('Expected a durable OTP reservation');
    return entry;
  };
  const check = (mail: OtpMail, code = mail.code, email = mail.to) => api.post('/api/auth/verification/otp/check', null, { email, code });
  const exchange = async (mail: OtpMail) => {
    const reply = await check(mail);
    expect(reply.status).toBe(200);
    expect(Object.keys(reply.body).sort()).toEqual(['expiresAt', 'proof']);
    expect(typeof reply.body.proof === 'string' && /^[A-Za-z0-9_-]{43}$/.test(reply.body.proof)).toBe(true);
    expect(Date.parse(reply.body.expiresAt) > Date.now() && Date.parse(reply.body.expiresAt) <= Date.now() + 600_000).toBe(true);
    expect(reply.headers.has('set-cookie')).toBe(false);
    expect(reply.headers.get('cache-control') === 'no-store').toBe(true);
    noLeaks(reply);
    const proof = reply.body.proof as string; secrets.push(proof);
    return proof;
  };
  const complete = async (proof: string, password = testPassword()) => {
    secrets.push(password);
    const reply = await api.post('/api/auth/verification/complete', null, { token: proof, password });
    noLeaks(reply); return reply;
  };
  const verified = (reply: Reply) => {
    expect(reply.status).toBe(200);
    expect(reply.body.verified === true).toBe(true);
    expect(Object.keys(reply.body).sort()).toEqual(['message', 'verified']);
    expect(reply.headers.has('set-cookie')).toBe(false);
  };
  const noAccount = async (email: string) => {
    expect(Boolean(await db.one('select 1 from users where email = $1', [email]))).toBe(false);
    expect((await db.one<{ n: number }>('select count(*) as n from sessions s join users u on u.id = s.user_id where u.email = $1', [email]))?.n).toBe(0);
  };
  const cooldown = (mail: VerificationMail) => db.query("update email_verifications set created_at = created_at - interval '90 seconds' where id = $1", [mail.requestId]);
  const resend = async (mail: OtpMail) => {
    await cooldown(mail);
    vi.mocked(randomInt).mockImplementationOnce(() => Number(otherCode(mail.code)));
    accepted(await api.post('/api/auth/verification/resend', null, { email: mail.to }));
    return latest(mail.to);
  };
  const legacy = (email: string, role: 'admin' | 'member' = 'member') => tx((t) => createUser(t, { email, name: 'Legacy OTP Employee', password: testPassword(), role }));

  beforeAll(async () => {
    const url = new URL(OTP_DATABASE_URL);
    expect(['localhost', '127.0.0.1'].includes(url.hostname) && url.port === '54310' && url.pathname === '/teamtalk_otp_test').toBe(true);
    expect(process.env.NODE_ENV === 'test').toBe(true);
    setVerificationTestSender(capture);
    await restart();
  });
  afterEach(() => { setVerificationTestSender(capture); vi.mocked(randomInt).mockReset(); });
  afterAll(async () => { await running?.close(); setVerificationTestSender(null); });

  it('exposes only the public OTP method and company policy', async () => {
    const reply = await api.get('/api/config');
    expect(reply.body.workspace.employeeAuth).toEqual({ allowedDomains: ['company.test', 'work.test'], verificationRequired: true, verificationMethod: 'otp' });
    expect(reply.body.demoLogins.length).toBe(0); noLeaks(reply);
  });

  it('mails six digits with leading zeros, stores only challenge-bound HMAC, and creates no account', async () => {
    const small = randomBytes(1)[0];
    vi.mocked(randomInt).mockImplementationOnce(() => small);
    const mail = await request('leading@company.test');
    expect(/^[0-9]{6}$/.test(mail.code) && mail.code.startsWith('0') && Number(mail.code) === small).toBe(true);
    expect(mail.link === '' && mail.expiresMinutes === 10).toBe(true);
    const entry = await row(mail);
    const expected = createHmac('sha256', SECRET).update(JSON.stringify(['teamtalk/email-verification/otp/v1', mail.requestId, mail.to, mail.code])).digest('hex');
    expect(entry.otp_hash === expected && entry.otp_hash !== sha(mail.code)).toBe(true);
    expect(/^[a-f0-9]{64}$/.test(entry.token_hash) && entry.verification_method === 'otp').toBe(true);
    expect(entry.otp_attempts === 0 && entry.otp_verified_at === null && entry.otp_proof_hash === null).toBe(true);
    expect(entry.otp_expires_at.getTime() - entry.created_at.getTime()).toBe(600_000);
    const content = verificationMailContent(mail, 'Test Workspace', ORIGIN);
    for (const text of [content.text, content.html]) {
      expect(text.includes(mail.code) && text.includes(`${ORIGIN}/verify-email`) && text.includes('10 minutes') && text.includes('5 attempts') && text.includes('share')).toBe(true);
      const urls = text.match(/https?:[^\s"<>]+/g) ?? [];
      expect(urls.length > 0 && urls.every((url) => url === `${ORIGIN}/verify-email`)).toBe(true);
    }
    await noAccount(mail.to);
  });

  it('correct code returns only a hashed one-use proof, never an account or session', async () => {
    const mail = await request('proof@company.test');
    const proof = await exchange(mail);
    const entry = await row(mail);
    expect(entry.otp_verified_at !== null && entry.otp_proof_hash === sha(proof) && entry.used_at === null).toBe(true);
    await noAccount(mail.to);
    rejected(await api.get('/api/bootstrap', proof), 'unauthorized', 401);
    rejected(await check(mail));
  });

  it('serializes concurrent correct exchanges so a code issues exactly one proof', async () => {
    const mail = await request('exchange-race@company.test');
    const replies = await Promise.all([check(mail), check(mail)]);
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 400]);
    rejected(replies.find((reply) => reply.status === 400)!);
    await noAccount(mail.to);
  });

  it('commits five wrong attempts across a restart, then refuses even the correct code', async () => {
    const mail = await request('restart-attempts@company.test');
    for (let i = 0; i < 2; i++) rejected(await check(mail, otherCode(mail.code)));
    expect((await row(mail)).otp_attempts).toBe(2);
    await restart();
    for (let i = 0; i < 3; i++) rejected(await check(mail, otherCode(mail.code)));
    rejected(await check(mail));
    expect((await row(mail)).otp_attempts).toBe(5);
    await noAccount(mail.to);
  });

  it('caps concurrent wrong guesses at five durable attempts without rollback or overflow', async () => {
    const mail = await request('guess-race@company.test');
    const replies = await Promise.all(Array.from({ length: 9 }, () => check(mail, otherCode(mail.code))));
    replies.forEach((reply) => rejected(reply));
    expect((await row(mail)).otp_attempts).toBe(5); rejected(await check(mail));
  });

  it('uses only the latest delivered code and never falls back after it is exchanged', async () => {
    const first = await request('resend@company.test');
    const second = await resend(first);
    rejected(await check(first));
    await exchange(second);
    rejected(await check(first)); rejected(await check(second));
    expect((await row(first)).otp_verified_at === null).toBe(true);
  });

  it('includes a used newest delivery instead of falling back to an older unused code', async () => {
    const first = await request('used-latest@company.test');
    const second = await resend(first);
    await db.query('update email_verifications set used_at = now() where id = $1', [second.requestId]);
    rejected(await check(first)); rejected(await check(second));
  });

  it('a newly delivered code also supersedes an older password-completion proof', async () => {
    const first = await request('superseded-proof@company.test');
    const proof = await exchange(first);
    const second = await resend(first);
    rejected(await complete(proof), 'invalid_verification');
    verified(await complete(await exchange(second)));
  });

  it('a failed resend is unusable but leaves the previous confirmed code usable', async () => {
    const first = await request('failed-resend@company.test');
    await cooldown(first);
    vi.mocked(randomInt).mockImplementationOnce(() => Number(otherCode(first.code)));
    setVerificationTestSender(async (mail) => { await capture(mail); throw new Error(testPassword()); });
    rejected(await api.post('/api/auth/verification/resend', null, { email: first.to }), 'verification_email_unavailable', 503);
    const failed = latest(first.to);
    expect((await row(failed)).sent_at === null && (await row(failed)).used_at !== null).toBe(true);
    rejected(await check(failed));
    await exchange(first); await noAccount(first.to);
  });

  it('pending delivery cannot exchange a code or activate an account', async () => {
    let release!: () => void;
    let ready!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const captured = new Promise<void>((resolve) => { ready = resolve; });
    setVerificationTestSender(async (mail) => { await capture(mail); ready(); await held; });
    const email = 'pending@company.test';
    const pending = api.post('/api/auth/signup', null, { email, name: 'Pending OTP' });
    try {
      await captured;
      const mail = latest(email);
      expect((await row(mail)).sent_at === null).toBe(true);
      rejected(await check(mail)); await noAccount(email);
    } finally { release(); accepted(await pending); }
    await exchange(latest(email));
  });

  it('an entirely failed initial delivery does not activate or exchange', async () => {
    setVerificationTestSender(async (mail) => { await capture(mail); throw new Error(testPassword()); });
    const email = 'mail-failure@company.test';
    rejected(await api.post('/api/auth/signup', null, { email, name: 'Failed Mail' }), 'verification_email_unavailable', 503);
    rejected(await check(latest(email))); await noAccount(email);
    // A manual retry during the reservation cooldown is generic, not another provider attempt.
    const count = mailFor(email).length;
    accepted(await api.post('/api/auth/verification/resend', null, { email }));
    expect(mailFor(email).length).toBe(count);
  });

  it('rejects an expired code with the same generic error and no account', async () => {
    const mail = await request('expired-code@company.test');
    await db.query("update email_verifications set otp_expires_at = now() - interval '1 second' where id = $1", [mail.requestId]);
    rejected(await check(mail)); await noAccount(mail.to);
  });

  it('rejects an expired proof, and an exchanged code cannot replace it', async () => {
    const mail = await request('expired-proof@company.test');
    const proof = await exchange(mail);
    await db.query("update email_verifications set otp_proof_expires_at = now() - interval '1 second' where id = $1", [mail.requestId]);
    rejected(await complete(proof), 'invalid_verification'); rejected(await check(mail)); await noAccount(mail.to);
  });

  it('rejects wrong email, non-company domains and malformed codes without reflecting values', async () => {
    const mail = await request('bound-mailbox@company.test');
    for (const email of ['unknown@company.test', 'another@work.test', 'person@outside.test', 'person@sub.company.test']) rejected(await check(mail, mail.code, email));
    for (const code of [Number(mail.code), mail.code.slice(1), `${mail.code}${randomBytes(1).toString('hex')}`]) {
      const reply = await api.post('/api/auth/verification/otp/check', null, { email: mail.to, code });
      rejected(reply, 'validation');
    }
    const reply = await api.post('/api/auth/signup', null, { name: 'Wrong Domain', email: 'person@company.test.outside.test' });
    rejected(reply, 'company_email_required');
    await noAccount(mail.to);
  });

  it('never accepts an OTP row legacy token_hash, even after code proof or in link mode', async () => {
    const mail = await request('legacy-token@company.test');
    const opaque = randomBytes(32).toString('base64url'); secrets.push(opaque);
    await db.query('update email_verifications set token_hash = $2 where id = $1', [mail.requestId, sha(opaque)]);
    rejected(await complete(opaque), 'invalid_verification');
    const proof = await exchange(mail);
    rejected(await complete(opaque), 'invalid_verification');
    await restart({ EMAIL_VERIFICATION_METHOD: 'link' });
    try { rejected(await complete(opaque), 'invalid_verification'); rejected(await complete(proof), 'invalid_verification'); }
    finally { await restart(); }
  });

  it('requires an acceptable password after proof, then creates a member but still requires sign-in', async () => {
    const mail = await request('member@company.test');
    const proof = await exchange(mail);
    rejected(await complete(proof, randomBytes(2).toString('hex')), 'validation');
    await noAccount(mail.to);
    const password = testPassword(); verified(await complete(proof, password));
    const user = await db.one<{ role: string; email_verified_at: Date | null }>('select role, email_verified_at from users where email = $1', [mail.to]);
    expect(user?.role === 'member' && user.email_verified_at !== null).toBe(true);
    expect((await db.one<{ n: number }>('select count(*) as n from sessions s join users u on u.id=s.user_id where u.email=$1', [mail.to]))?.n).toBe(0);
    rejected(await api.get('/api/bootstrap'), 'unauthorized', 401);
    const login = await api.post('/api/auth/login', null, { email: mail.to, password });
    expect(login.status).toBe(200); expect(typeof login.body.token === 'string').toBe(true);
    rejected(await complete(proof), 'invalid_verification'); rejected(await check(mail));
  });

  it('serializes concurrent password completion and consumes all email challenges', async () => {
    const first = await request('complete-race@company.test');
    const second = await resend(first);
    const proof = await exchange(second);
    const replies = await Promise.all([complete(proof), complete(proof)]);
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 400]);
    rejected(replies.find((reply) => reply.status === 400)!, 'invalid_verification');
    expect((await row(first)).used_at !== null && (await row(second)).used_at !== null).toBe(true);
  });

  it('claims the known owner only after proof and password, and never claims it twice', async () => {
    const mail = await request(OWNER);
    const proof = await exchange(mail);
    await noAccount(OWNER);
    expect(Boolean(await db.one('select 1 from employee_auth_bootstrap'))).toBe(false);
    verified(await complete(proof));
    expect((await db.one<{ role: string }>('select role from users where email=$1', [OWNER]))?.role).toBe('admin');
    await db.query("update users set role='member', email_verified_at=null where email=$1", [OWNER]);
    const again = await resend(mail); verified(await complete(await exchange(again)));
    expect((await db.one<{ role: string }>('select role from users where email=$1', [OWNER]))?.role).toBe('member');
    expect((await db.one<{ n: number }>('select count(*) as n from employee_auth_bootstrap'))?.n).toBe(1);
  });

  it('discards old unverified roles and revokes every pre-verification session', async () => {
    const email = 'legacy-admin@company.test';
    const old = await legacy(email, 'admin');
    const session = await createSession(old.user.id, 'OTP fixture'); secrets.push(session.token);
    const first = await request(email); const second = await resend(first);
    verified(await complete(await exchange(second)));
    expect((await db.one<{ role: string }>('select role from users where id=$1', [old.user.id]))?.role).toBe('member');
    expect((await db.one<{ n: number }>('select count(*) as n from sessions where user_id=$1 and revoked_at is null', [old.user.id]))?.n).toBe(0);
    expect((await row(first)).used_at !== null && (await row(second)).used_at !== null).toBe(true);
    rejected(await api.get('/api/bootstrap', session.token), 'unauthorized', 401);
  });

  it('honors current allowSignup at completion but permits an existing unverified employee', async () => {
    const newcomer = await request('signup-closed@company.test'); const newProof = await exchange(newcomer);
    await legacy('existing-closed@company.test');
    const existing = await request('existing-closed@company.test'); const existingProof = await exchange(existing);
    await restart({ ALLOW_SIGNUP: 'false' });
    try {
      rejected(await complete(newProof), 'forbidden', 403); await noAccount(newcomer.to);
      verified(await complete(existingProof));
    } finally { await restart(); }
  });

  it('fails closed when an account is disabled or marked demo after proof', async () => {
    for (const mode of ['disabled', 'demo']) {
      const email = `${mode}-after-proof@company.test`;
      const account = await legacy(email); const mail = await request(email); const proof = await exchange(mail);
      await db.query('update users set is_active=$2, is_demo=$3 where id=$1', [account.user.id, mode !== 'disabled', mode === 'demo']);
      rejected(await complete(proof), 'invalid_verification');
      expect((await db.one<{ email_verified_at: Date | null }>('select email_verified_at from users where id=$1', [account.user.id]))?.email_verified_at === null).toBe(true);
    }
  });

  it('checks the current company policy at both code exchange and password completion', async () => {
    const unchecked = await request('removed@work.test');
    const checked = await request('removed-proof@work.test'); const proof = await exchange(checked);
    await restart({ ALLOWED_EMAIL_DOMAINS: 'company.test' });
    try { rejected(await check(unchecked)); rejected(await complete(proof), 'invalid_verification'); await noAccount(checked.to); }
    finally { await restart(); }
  });

  it('retains exact link-mode public bodies but refuses link completion when switched to OTP', async () => {
    await restart({ EMAIL_VERIFICATION_METHOD: 'link' });
    let token = '';
    try {
      const config = await api.get('/api/config');
      expect(Object.keys(config.body.workspace.employeeAuth).sort()).toEqual(['allowedDomains', 'verificationRequired']);
      const reply = await api.post('/api/auth/signup', null, { name: 'Link Compatibility', email: 'compat@company.test' });
      expect(reply.status).toBe(202);
      expect(Object.keys(reply.body).sort()).toEqual(['message', 'verificationRequired']);
      const mail = mailFor('compat@company.test').at(-1)!;
      try { token = new URLSearchParams(new URL(mail.link).hash.slice(1)).get('token') ?? ''; }
      catch { throw new Error('The compatibility mail did not contain a valid URL'); }
      expect(mail.code === undefined && /^[A-Za-z0-9_-]{43}$/.test(token)).toBe(true);
      secrets.push(token);
      noLeaks(reply);
      rejected(await api.post('/api/auth/verification/otp/check', null, { email: mail.to, code: randomInt(0, 1_000_000).toString().padStart(6, '0') }));
    } finally { await restart(); }
    rejected(await complete(token), 'invalid_verification');
    await restart({ EMAIL_VERIFICATION_METHOD: 'link' });
    try { verified(await complete(token)); } finally { await restart(); }
  });

  it('keeps cooldown and five-per-email hourly reservations durable across restarts', async () => {
    let mail = await request('mail-budget@company.test');
    accepted(await api.post('/api/auth/verification/resend', null, { email: mail.to }));
    expect(mailFor(mail.to).length).toBe(1);
    for (let i = 1; i < 5; i++) mail = await resend(mail);
    await cooldown(mail); await restart();
    accepted(await api.post('/api/auth/verification/resend', null, { email: mail.to }));
    expect(mailFor(mail.to).length).toBe(5);
    await db.query("update email_verifications set created_at=created_at-interval '65 minutes' where email=$1", [mail.to]);
    accepted(await api.post('/api/auth/verification/resend', null, { email: mail.to }));
    expect(mailFor(mail.to).length).toBe(6);
  });

  it('serializes the rolling global mail budget and keeps it across restart', async () => {
    const count = (await db.one<{ n: number }>("select count(*) as n from email_verifications where created_at > now()-interval '24 hours'"))!.n;
    const limit = String(count + 1); expect(count + 1 <= 75).toBe(true);
    await restart({ VERIFICATION_EMAILS_PER_DAY: limit });
    try {
      const emails = ['global-one@company.test', 'global-two@company.test'];
      const replies = await Promise.all(emails.map((email) => api.post('/api/auth/signup', null, { email, name: 'Budget OTP' })));
      expect(replies.map((reply) => reply.status).sort()).toEqual([202, 429]);
      rejected(replies.find((reply) => reply.status === 429)!, 'email_quota', 429);
      const winner = latest(emails[replies.findIndex((reply) => reply.status === 202)]);
      const loser = emails[replies.findIndex((reply) => reply.status === 429)];
      await restart({ VERIFICATION_EMAILS_PER_DAY: limit });
      rejected(await api.post('/api/auth/signup', null, { email: loser, name: 'Budget OTP' }), 'email_quota', 429);
      await db.query("update email_verifications set created_at=created_at-interval '25 hours' where id=$1", [winner.requestId]);
      accepted(await api.post('/api/auth/signup', null, { email: loser, name: 'Budget OTP' }));
    } finally { await restart(); }
  });

  it('returns identical accepted responses for unknown, verified and disabled mailboxes', async () => {
    const replies: Reply[] = [];
    for (const email of ['unknown-resend@company.test', 'member@company.test', 'disabled-after-proof@company.test']) {
      const count = mailFor(email).length;
      const reply = await api.post('/api/auth/verification/resend', null, { email });
      accepted(reply); replies.push(reply);
      expect(mailFor(email).length).toBe(count);
    }
    expect(replies.every((reply) => reply.body.message === replies[0].body.message)).toBe(true);
  });

  it('applies the 20-per-15-minute IP limit to code checks', async () => {
    await restart({ RATE_LIMITS: 'true' });
    try {
      const body = { email: 'rate-unknown@company.test', code: randomInt(0, 1_000_000).toString().padStart(6, '0') };
      for (let i = 0; i < 20; i++) rejected(await api.post('/api/auth/verification/otp/check', null, body));
      const limited = await api.post('/api/auth/verification/otp/check', null, body);
      rejected(limited, 'rate_limited', 429);
      expect(Number(limited.headers.get('retry-after')) > 0).toBe(true);
    } finally { await restart(); }
  });
});
