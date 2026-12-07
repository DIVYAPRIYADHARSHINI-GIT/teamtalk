// Real HTTP/WebSocket/PostgreSQL integration tests for the company-mailbox boundary.
// Intentionally ordered: migrate a populated legacy workspace, then keep the SAME database
// through employee-mode restarts. Only global-setup.ts owns database creation/cleanup.
// Mail, passwords and bearer/file/verification tokens stay in memory. Assertions involving
// secrets compare booleans, never whole auth responses or raw secret values (even on failure).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { start, type Running } from '../src/app.ts';
import { isCompanyEmail, parseCompanyDomains } from '../src/auth/employee-policy.ts';
import { createSession } from '../src/auth/tokens.ts';
import { ConfigError, loadConfig } from '../src/config.ts';
import { closeDb, db } from '../src/db.ts';
import { makeFileToken } from '../src/services/files.ts';
import { runDue } from '../src/services/scheduler.ts';
import { setVerificationTestSender, type VerificationMail } from '../src/services/verification-mail.ts';
import { CLOSE_UNAUTHORIZED } from '../src/ws/hub.ts';
import { EMPLOYEE_DATABASE_URL, makeApi, Socket, testPassword, type Api, type Reply } from './helpers.ts';

const DOMAINS = ['company.test', 'work.test'];
const OWNER_EMAIL = 'owner@company.test';
const PUBLIC_APP_URL = 'https://app.company.test';
const JWT_SECRET = testPassword();
const MEMBER_EMAIL = 'member@company.test';
const ATTACKER_PASSWORD = testPassword();
const MEMBER_PASSWORD = testPassword();
const OWNER_PASSWORD = testPassword();
const FILE_CONTENT = 'This legacy attachment must survive enabling employee authentication.\n';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

// Explicit environment objects: never inherit developer/provider credentials or live hosts.
function employeeEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test', PORT: '0', LISTEN_HOST: '127.0.0.1',
    DATABASE_URL: EMPLOYEE_DATABASE_URL, JWT_SECRET,
    EMPLOYEE_AUTH: 'true', ALLOWED_EMAIL_DOMAINS: DOMAINS.join(','),
    INITIAL_ADMIN_EMAIL: OWNER_EMAIL, PUBLIC_APP_URL,
    EMAIL_VERIFICATION_METHOD: 'link',
    EMAIL_PROVIDER: 'test', EMAIL_FROM: 'verification@company.test', RESEND_API_KEY: '',
    // Deliberately hostile host flags: employee mode must override BOTH of these.
    DEMO_MODE: 'true', SEED_DEMO: 'true', ALLOW_SIGNUP: 'true',
    FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false',
    CORS_ORIGIN: PUBLIC_APP_URL,
    ...overrides,
  };
}

// Used only by loadConfig tests. No server/transport is ever started with this object.
function productionEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return employeeEnv({ NODE_ENV: 'production', EMAIL_PROVIDER: 'resend', RESEND_API_KEY: testPassword(), ...overrides });
}

function expectConfigError(env: NodeJS.ProcessEnv, setting: string): void {
  let caught: unknown;
  try { loadConfig(env); } catch (error) { caught = error; }
  expect(caught instanceof ConfigError).toBe(true);
  const message = caught instanceof Error ? caught.message : '';
  expect(message.includes(setting)).toBe(true);
  // No matcher receives a secret as its actual/expected value or diagnostic message.
  for (const value of [env.DATABASE_URL, env.JWT_SECRET, env.RESEND_API_KEY, env.INITIAL_ADMIN_EMAIL,
    env.EMAIL_FROM, env.ALLOWED_EMAIL_DOMAINS, env.PUBLIC_APP_URL]) {
    if (value) expect(message.includes(value)).toBe(false);
  }
}

const rejectedEmails = [
  { label: 'unrelated domain', email: 'person@outside.test' },
  { label: 'suffix appended to the company domain', email: 'person@company.test.outside.test' },
  { label: 'lookalike domain prefix', email: 'person@notcompany.test' },
  { label: 'unlisted subdomain', email: 'person@sub.company.test' },
  { label: 'trailing DNS dot', email: 'person@company.test.' },
  { label: 'two at signs', email: 'person@company.test@outside.test' },
  { label: 'missing local part', email: '@company.test' },
  { label: 'embedded whitespace', email: 'per son@company.test' },
  { label: 'control character', email: 'per\u0000son@company.test' },
  { label: 'domain port', email: 'person@company.test:443' },
  { label: 'domain path', email: 'person@company.test/path' },
  { label: 'Cyrillic domain lookalike', email: 'person@c\u043empany.test' },
  { label: 'Unicode fullwidth at sign', email: 'person\uff20company.test' },
  { label: 'Unicode DNS separator', email: 'person@company\u3002test' },
  // U+212A lowercases to ASCII k: reject it BEFORE normalising the address.
  { label: 'Unicode Kelvin-sign case folding', email: 'unicode-policy@wor\u212a.test' },
];

describe('employee-auth configuration and exact domain policy', () => {
  it('normalises and deduplicates explicit domains, but forces demo/seeding off', () => {
    const config = loadConfig(employeeEnv({ ALLOWED_EMAIL_DOMAINS: ' COMPANY.TEST, work.test,company.test, ', INITIAL_ADMIN_EMAIL: ' OWNER@COMPANY.TEST ' }));
    expect(config.employeeAuth.enabled).toBe(true);
    expect(config.employeeAuth.allowedDomains).toEqual(DOMAINS);
    expect(config.employeeAuth.initialAdminEmail === OWNER_EMAIL).toBe(true);
    expect(config.employeeAuth.emailProvider === 'test').toBe(true);
    expect(config.employeeAuth.resendApiKey.length === 0).toBe(true);
    expect(config.employeeAuth.emailsPerDay).toBe(75);
    expect(config.demoMode).toBe(false);
    expect(config.seedDemo).toBe(false);
    expect(parseCompanyDomains(' COMPANY.TEST,work.test, company.test,, ')).toEqual(DOMAINS);
  });

  it('accepts case-normalised exact domains, including a normal plus-address', () => {
    for (const email of ['person@company.test', ' PERSON@COMPANY.TEST ', 'person+qa@work.test']) {
      expect(isCompanyEmail(email, DOMAINS)).toBe(true);
    }
  });

  it.each(rejectedEmails)('rejects $label in the pure company-email policy', ({ email }) => {
    expect(isCompanyEmail(email, DOMAINS)).toBe(false);
  });

  it.each([
    { label: 'wildcard', value: '*.company.test' },
    { label: 'at sign', value: '@company.test' },
    { label: 'URL', value: 'https://company.test' },
    { label: 'port', value: 'company.test:443' },
    { label: 'path', value: 'company.test/path' },
    { label: 'trailing dot', value: 'company.test.' },
    { label: 'empty DNS label', value: 'company..test' },
    { label: 'Unicode lookalike', value: 'c\u043empany.test' },
    { label: 'Unicode case-folding lookalike', value: 'wor\u212a.test' },
  ])('rejects an allowlist containing a $label', ({ value }) => {
    expectConfigError(employeeEnv({ ALLOWED_EMAIL_DOMAINS: value }), 'ALLOWED_EMAIL_DOMAINS');
  });

  it.each([
    { label: 'test transport in production', patch: { EMAIL_PROVIDER: 'test' }, setting: 'EMAIL_PROVIDER' },
    { label: 'missing domains', patch: { ALLOWED_EMAIL_DOMAINS: '' }, setting: 'ALLOWED_EMAIL_DOMAINS' },
    { label: 'missing owner', patch: { INITIAL_ADMIN_EMAIL: '' }, setting: 'INITIAL_ADMIN_EMAIL' },
    { label: 'malformed owner', patch: { INITIAL_ADMIN_EMAIL: 'owner@@company.test' }, setting: 'INITIAL_ADMIN_EMAIL' },
    { label: 'non-company owner', patch: { INITIAL_ADMIN_EMAIL: 'owner@outside.test' }, setting: 'INITIAL_ADMIN_EMAIL' },
    { label: 'missing public origin', patch: { PUBLIC_APP_URL: '' }, setting: 'PUBLIC_APP_URL' },
    { label: 'remote HTTP origin', patch: { PUBLIC_APP_URL: 'http://app.company.test' }, setting: 'PUBLIC_APP_URL' },
    { label: 'production loopback HTTP', patch: { PUBLIC_APP_URL: 'http://127.0.0.1:5310' }, setting: 'PUBLIC_APP_URL' },
    { label: 'origin with a path', patch: { PUBLIC_APP_URL: `${PUBLIC_APP_URL}/chat` }, setting: 'PUBLIC_APP_URL' },
    { label: 'origin with a query', patch: { PUBLIC_APP_URL: `${PUBLIC_APP_URL}/?private=value` }, setting: 'PUBLIC_APP_URL' },
    { label: 'origin with a fragment', patch: { PUBLIC_APP_URL: `${PUBLIC_APP_URL}/#private` }, setting: 'PUBLIC_APP_URL' },
    { label: 'origin with credentials', patch: { PUBLIC_APP_URL: `https://fixture:${testPassword()}@app.company.test` }, setting: 'PUBLIC_APP_URL' },
    { label: 'disabled provider', patch: { EMAIL_PROVIDER: 'disabled' }, setting: 'EMAIL_PROVIDER' },
    { label: 'missing provider key', patch: { RESEND_API_KEY: '' }, setting: 'RESEND_API_KEY' },
    { label: 'missing sender', patch: { EMAIL_FROM: '' }, setting: 'EMAIL_FROM' },
    { label: 'malformed sender', patch: { EMAIL_FROM: 'invalid-private-sender' }, setting: 'EMAIL_FROM' },
  ])('fails closed for $label without exposing configured values', ({ patch, setting }) => {
    expectConfigError(productionEnv(patch), setting);
  });

  it('also refuses the test provider in development and with employee mode off', () => {
    expectConfigError(employeeEnv({ NODE_ENV: 'development' }), 'EMAIL_PROVIDER');
    expectConfigError(productionEnv({ EMPLOYEE_AUTH: 'false', EMAIL_PROVIDER: 'test' }), 'EMAIL_PROVIDER');
  });

  it('permits loopback HTTP only in test configuration, never arbitrary HTTP hosts', () => {
    for (const origin of ['http://127.0.0.1:5310', 'http://localhost:5310']) {
      expect(loadConfig(employeeEnv({ PUBLIC_APP_URL: origin })).employeeAuth.publicAppUrl === origin).toBe(true);
    }
    expectConfigError(employeeEnv({ PUBLIC_APP_URL: 'http://app.company.test' }), 'PUBLIC_APP_URL');
    expectConfigError(employeeEnv({ NODE_ENV: 'development', EMAIL_PROVIDER: 'resend', RESEND_API_KEY: testPassword(), PUBLIC_APP_URL: 'http://localhost:5310' }), 'PUBLIC_APP_URL');
  });

  it('validates production delivery settings without sending any mail', () => {
    const config = loadConfig(productionEnv());
    expect(config.env === 'production').toBe(true);
    expect(config.employeeAuth.emailProvider === 'resend').toBe(true);
    expect(config.employeeAuth.publicAppUrl === PUBLIC_APP_URL).toBe(true);
    expect(config.fastPasswordHash).toBe(false);
    expect(config.demoMode).toBe(false);
    expect(config.seedDemo).toBe(false);
  });

  it('caps the configurable daily delivery budget at 100', () => {
    expect(loadConfig(employeeEnv({ VERIFICATION_EMAILS_PER_DAY: '100' })).employeeAuth.emailsPerDay).toBe(100);
    for (const value of ['0', '101', '1.5', 'not-a-number']) {
      expectConfigError(employeeEnv({ VERIFICATION_EMAILS_PER_DAY: value }), 'VERIFICATION_EMAILS_PER_DAY');
    }
  });
});

type Login = { token: string; id: number };
type LegacyAccount = Login & { email: string; password: string; fileToken: string };
type AccountRow = { id: number; email: string; name: string; role: string; is_active: boolean; is_demo: boolean; email_verified_at: Date | null };
type VerificationRow = { id: string; email: string; name: string; token_hash: string; created_at: Date; expires_at: Date; sent_at: Date | null; used_at: Date | null };

// This installed Vitest runs ordinary tests in declaration order; no concurrent suite is requested.
describe('employee email verification against the isolated PostgreSQL database', () => {
  let running: Running | undefined;
  let api: Api;
  const sockets = new Set<Socket>();
  const mailbox: VerificationMail[] = [];
  const legacy: Record<string, LegacyAccount> = {};
  let genericMessage: string | undefined;
  let general = 0;
  let announcements = 0;
  let legacyFile = 0;
  let legacyMessage = 0;
  let legacyScheduled = 0;
  let memberMail: VerificationMail;
  let pendingMail: VerificationMail;
  let member: Login;
  let owner: Login;
  let dailyBudgetMail: VerificationMail;

  const captureMail = async (message: VerificationMail): Promise<void> => { mailbox.push({ ...message }); };
  const mailFor = (email: string) => mailbox.filter((message) => message.to === email);
  const latestMail = (email: string): VerificationMail => {
    const mail = mailFor(email).at(-1);
    if (!mail) throw new Error('Expected an in-memory verification delivery');
    return mail;
  };

  function tokenFrom(mail: VerificationMail): string {
    // URL parsing errors can include their input; replace them with a secret-free diagnostic.
    let url: URL;
    try { url = new URL(mail.link); } catch { throw new Error('Verification delivery has an invalid URL'); }
    expect(url.origin === PUBLIC_APP_URL).toBe(true);
    expect(url.pathname === '/verify-email').toBe(true);
    expect(url.search.length === 0).toBe(true);
    expect(url.username.length === 0 && url.password.length === 0).toBe(true);
    const fragment = new URLSearchParams(url.hash.slice(1));
    const token = fragment.get('token') ?? '';
    expect(/^[A-Za-z0-9_-]{43}$/.test(token)).toBe(true);
    expect(url.hash === `#token=${token}`).toBe(true);
    expect([...fragment.keys()].length).toBe(1);
    return token;
  }

  function expectNoSecrets(reply: Reply, secrets: string[]): void {
    const text = JSON.stringify(reply.body);
    for (const secret of secrets) if (secret) expect(text.includes(secret)).toBe(false);
  }

  function expectAccepted(reply: Reply): void {
    expect(reply.status).toBe(202);
    expect(reply.body.verificationRequired === true).toBe(true);
    expect(Object.keys(reply.body).sort()).toEqual(['message', 'verificationRequired']);
    expect(typeof reply.body.message === 'string' && reply.body.message.length > 0).toBe(true);
    expect(reply.headers.has('set-cookie')).toBe(false);
    expect(reply.headers.get('cache-control') === 'no-store').toBe(true);
    if (genericMessage === undefined) genericMessage = reply.body.message as string;
    else expect(reply.body.message === genericMessage).toBe(true);
  }

  function expectVerified(reply: Reply): void {
    expect(reply.status).toBe(200);
    expect(reply.body.verified === true).toBe(true);
    expect(Object.keys(reply.body).sort()).toEqual(['message', 'verified']);
    expect(typeof reply.body.message === 'string' && reply.body.message.length > 0).toBe(true);
    expect(reply.headers.has('set-cookie')).toBe(false);
  }

  function expectError(reply: Reply, status: number, code?: string): void {
    expect(reply.status).toBe(status);
    if (code) expect(reply.body.error?.code === code).toBe(true);
    expect(Boolean(reply.body.token || reply.body.verified)).toBe(false);
    expect(reply.headers.has('set-cookie')).toBe(false);
  }

  function readLogin(reply: Reply, status = 200): Login {
    expect(reply.status).toBe(status);
    expect(typeof reply.body.token === 'string' && reply.body.token.length > 0).toBe(true);
    expect(Number.isSafeInteger(reply.body.user?.id) && reply.body.user.id > 0).toBe(true);
    return { token: reply.body.token as string, id: reply.body.user.id as number };
  }

  async function login(email: string, password: string): Promise<Login> {
    return readLogin(await api.post('/api/auth/login', null, { email, password }));
  }

  async function fileToken(token: string): Promise<string> {
    const reply = await api.get('/api/files/token', token);
    expect(reply.status).toBe(200);
    expect(typeof reply.body.token === 'string' && reply.body.token.length > 0).toBe(true);
    return reply.body.token as string;
  }

  async function stop(): Promise<void> {
    for (const socket of sockets) socket.close();
    try { await running?.close(); }
    finally {
      running = undefined;
      await Promise.all([...sockets].map((socket) => socket.waitClosed(1500).catch(() => undefined)));
      sockets.clear();
    }
  }

  async function restart(overrides: NodeJS.ProcessEnv = {}): Promise<void> {
    await stop();
    // Same database AND signing key: denial of old credentials must not be caused by key rotation.
    running = await start(loadConfig(employeeEnv(overrides)), () => undefined);
    api = makeApi(`http://127.0.0.1:${running.port}`);
  }

  async function socketWith(token: string, accepted: boolean): Promise<Socket> {
    if (!running) throw new Error('The isolated test server is not running');
    const socket = new Socket(running.port);
    sockets.add(socket); // Track BEFORE awaiting auth, including failed handshakes.
    await socket.opened;
    socket.send({ t: 'auth', token });
    if (accepted) await socket.wait('ready');
    else {
      expect(await socket.waitClosed()).toBe(CLOSE_UNAUTHORIZED);
      expect(socket.all('ready').length).toBe(0);
      expect(socket.all('error').some((event) => event.code === 'unauthorized')).toBe(true);
    }
    return socket;
  }

  async function account(email: string): Promise<AccountRow | undefined> {
    return db.one<AccountRow>('select id, email, name, role, is_active, is_demo, email_verified_at from users where email = $1', [email]);
  }

  async function verification(mail: VerificationMail): Promise<VerificationRow> {
    const row = await db.one<VerificationRow>('select * from email_verifications where id = $1', [mail.requestId]);
    if (!row) throw new Error('Expected a durable verification reservation');
    return row;
  }

  async function counts(): Promise<{ users: number; sessions: number; verifications: number }> {
    const row = await db.one<{ users: number; sessions: number; verifications: number }>(`select
      (select count(*)::int from users) as users,
      (select count(*)::int from sessions) as sessions,
      (select count(*)::int from email_verifications) as verifications`);
    if (!row) throw new Error('Could not inspect fixture row counts');
    return row;
  }

  async function emailCounts(email: string): Promise<{ users: number; sessions: number; verifications: number }> {
    const row = await db.one<{ users: number; sessions: number; verifications: number }>(`select
      (select count(*)::int from users where email = $1) as users,
      (select count(*)::int from sessions s join users u on u.id = s.user_id where u.email = $1) as sessions,
      (select count(*)::int from email_verifications where email = $1) as verifications`, [email]);
    if (!row) throw new Error('Could not inspect recipient fixture counts');
    return row;
  }

  async function activeSessionCount(userId: number): Promise<number> {
    return (await db.one<{ n: number }>('select count(*)::int as n from sessions where user_id = $1 and revoked_at is null', [userId]))?.n ?? -1;
  }

  async function contentSnapshot() {
    // Server-side fingerprints compare ALL stored messages/files, including file bytes, without
    // serialising private conversation content or credential-bearing rows into test diagnostics.
    return db.one<{ users: number; messages: number; files: number; memberships: number; channels: number; user_ids: string; message_data: string; file_data: string; membership_data: string }>(`select
      (select count(*)::int from users) as users,
      (select count(*)::int from messages) as messages,
      (select count(*)::int from files) as files,
      (select count(*)::int from channel_members) as memberships,
      (select count(*)::int from channels) as channels,
      (select md5(coalesce(jsonb_agg(id order by id)::text, '[]')) from users) as user_ids,
      (select md5(coalesce(jsonb_agg(to_jsonb(m) order by m.id)::text, '[]')) from messages m) as message_data,
      (select md5(coalesce(jsonb_agg(to_jsonb(f) order by f.id)::text, '[]')) from files f) as file_data,
      (select md5(coalesce(jsonb_agg(to_jsonb(cm) order by cm.channel_id, cm.user_id)::text, '[]')) from channel_members cm) as membership_data`);
  }

  async function requestMail(email: string, name = 'Mailbox Employee', extra: Record<string, unknown> = {}): Promise<VerificationMail> {
    const before = mailFor(email).length;
    expectAccepted(await api.post('/api/auth/signup', null, { name, email, ...extra }));
    expect(mailFor(email).length).toBe(before + 1);
    return latestMail(email);
  }

  async function complete(mail: VerificationMail, password: string): Promise<Reply> {
    const token = tokenFrom(mail);
    const reply = await api.post('/api/auth/verification/complete', null, { token, password });
    expectNoSecrets(reply, [token, password, mail.link]);
    return reply;
  }

  async function pastCooldown(mail: VerificationMail): Promise<void> {
    // Move only this isolated fixture's reservation time; no fake JS clock, sleeps or DB deletes.
    await db.query("update email_verifications set created_at = created_at - interval '90 seconds' where id = $1", [mail.requestId]);
  }

  async function assertCredentialsRejected(token: string, signedFileToken: string): Promise<void> {
    for (const path of ['/api/auth/me', '/api/bootstrap', '/api/files/token', `/api/channels/${general}/messages`, `/api/files/${legacyFile}`]) {
      expectError(await api.get(path, token), 401);
    }
    expectError(await api.get(`/api/files/${legacyFile}?token=${encodeURIComponent(signedFileToken)}`), 401);
    await socketWith(token, false);
  }

  beforeAll(async () => {
    // Guard the fixture connection before any application startup writes to a database.
    const url = new URL(EMPLOYEE_DATABASE_URL);
    expect(['localhost', '127.0.0.1'].includes(url.hostname)).toBe(true);
    expect(url.port === '54310' && url.pathname === '/teamtalk_employee_test').toBe(true);
    expect(process.env.NODE_ENV === 'test').toBe(true);
    setVerificationTestSender(captureMail);
    await restart({ EMPLOYEE_AUTH: 'false', EMAIL_PROVIDER: 'disabled' });

    const publicConfig = await api.get('/api/config');
    expect(publicConfig.status).toBe(200);
    const demo = (publicConfig.body.demoLogins as { role: string; email: string; password: string }[]).find((entry) => entry.role === 'admin');
    if (!demo) throw new Error('The legacy fixture must expose its seeded demo login');
    const demoLogin = await login(demo.email, demo.password);
    legacy.demo = { ...demoLogin, email: demo.email, password: demo.password, fileToken: await fileToken(demoLogin.token) };

    for (const [key, name, email] of [
      ['employee', 'Legacy Employee', 'legacy@company.test'],
      ['pending', 'Pending Employee', 'pending@company.test'],
      ['inactive', 'Inactive Employee', 'inactive@company.test'],
      ['outsider', 'Former Outsider', 'outsider@outside.test'],
      ['shared', 'Shared Company Demo', 'shared@company.test'],
    ]) {
      const password = testPassword();
      const auth = readLogin(await api.post('/api/auth/signup', null, { name, email, password }), 201);
      legacy[key] = { ...auth, email, password, fileToken: await fileToken(auth.token) };
    }
    await db.query("update users set role = 'admin' where id = $1", [legacy.employee.id]);
    await db.query('update users set is_active = false where id = $1', [legacy.inactive.id]);
    await db.query('update users set email_verified_at = now() where id = $1', [legacy.outsider.id]);
    await db.query('update users set is_demo = true, email_verified_at = now() where id = $1', [legacy.shared.id]);

    const boot = await api.get('/api/bootstrap', legacy.demo.token);
    expect(boot.status).toBe(200);
    const channels = boot.body.channels as { id: number; name: string | null }[];
    general = channels.find((channel) => channel.name === 'general')?.id ?? 0;
    announcements = channels.find((channel) => channel.name === 'announcements')?.id ?? 0;
    expect(general > 0 && announcements > 0).toBe(true);
    const form = new FormData();
    form.append('file', new Blob([FILE_CONTENT], { type: 'text/plain' }), 'employee-migration-fixture.txt');
    const uploaded = await api.post(`/api/channels/${general}/files`, legacy.employee.token, form);
    expect(uploaded.status).toBe(201);
    legacyFile = uploaded.body.file.id as number;
    const posted = await api.post(`/api/channels/${general}/messages`, legacy.employee.token, { body: 'Preserved employee migration fixture', fileIds: [legacyFile] });
    expect(posted.status).toBe(201);
    legacyMessage = posted.body.message.id as number;
    const scheduled = await api.post('/api/scheduled', legacy.employee.token, { channelId: general, body: 'Unverified legacy scheduled fixture', sendAt: new Date(Date.now() + 3600_000).toISOString() });
    expect(scheduled.status).toBe(201);
    legacyScheduled = scheduled.body.item.id as number;
    expect((await api.get(`/api/files/${legacyFile}?token=${encodeURIComponent(legacy.demo.fileToken)}`)).status).toBe(200);
    await socketWith(legacy.demo.token, true);
    await socketWith(legacy.employee.token, true);
  });

  afterAll(async () => {
    try { await stop(); }
    finally {
      setVerificationTestSender(null);
      mailbox.length = 0;
      // Also release the pool if startup failed before returning a Running instance.
      await closeDb();
    }
  });

  it('disables verification endpoints in legacy mode, then preserves every stored row on the employee-mode restart', async () => {
    expectError(await api.post('/api/auth/verification/resend', null, { email: legacy.employee.email }), 404);
    expectError(await api.post('/api/auth/verification/complete', null, { token: randomBytes(32).toString('base64url'), password: testPassword() }), 404);
    const before = await contentSnapshot();
    expect(Boolean(before && before.users > 0 && before.messages > 0 && before.files > 0)).toBe(true);
    await restart();
    expect(await contentSnapshot()).toEqual(before);
    expect(mailbox.length).toBe(0);
    expect((await counts()).verifications).toBe(0);
    expect((await db.one<{ n: number }>('select count(*)::int as n from employee_auth_bootstrap'))?.n).toBe(0);
    expect((await db.one<{ n: number }>('select count(*)::int as n from sessions where revoked_at is null'))?.n).toBe(0);
    for (const key of ['demo', 'shared', 'outsider', 'inactive']) {
      expect((await account(legacy[key].email))?.is_active).toBe(false);
    }
    const employee = await account(legacy.employee.email);
    expect(employee?.is_active).toBe(true);
    expect(employee?.email_verified_at === null).toBe(true);
    expect(employee?.role === 'admin').toBe(true); // Historical role is NOT mailbox proof.
    const health = await api.get('/health');
    expect(health.status).toBe(200);
    expect(health.body.ok === true && health.body.db === 'ok').toBe(true);
  });

  it('publishes only safe employee settings, with no demo credentials or private owner/provider settings', async () => {
    const reply = await api.get('/api/config');
    expect(reply.status).toBe(200);
    expect(reply.body.workspace.demoMode).toBe(false);
    expect(reply.body.workspace.allowSignup).toBe(true);
    expect(reply.body.workspace.employeeAuth.verificationRequired).toBe(true);
    expect(reply.body.workspace.employeeAuth.allowedDomains).toEqual(DOMAINS);
    expect(Array.isArray(reply.body.demoLogins) && reply.body.demoLogins.length === 0).toBe(true);
    expect(Object.keys(reply.body.workspace.employeeAuth).sort()).toEqual(['allowedDomains', 'verificationRequired']);
    expectNoSecrets(reply, [OWNER_EMAIL, JWT_SECRET, EMPLOYEE_DATABASE_URL, legacy.demo.password]);
    const text = JSON.stringify(reply.body).toLowerCase();
    for (const key of ['initialadminemail', 'initial_admin_email', 'resendapikey', 'resend_api_key', 'emailprovider', 'emailfrom', 'jwtsecret', 'databaseurl']) {
      expect(text.includes(key)).toBe(false);
    }
    // There is no HTTP mailbox/test-adapter surface; authenticated unknown routes are not 2xx either.
    for (const path of ['/api/auth/verification/mailbox', '/api/test/mailbox', '/api/debug/mailbox']) {
      expect((await api.get(path)).status >= 400).toBe(true);
    }
  });

  it('rejects all legacy JWTs over REST, WebSocket and signed downloads with the unchanged signing key', async () => {
    for (const fixture of Object.values(legacy)) await assertCredentialsRejected(fixture.token, fixture.fileToken);
  });

  it('distinguishes eligible unverified credentials from wrong, demo, non-company and inactive logins', async () => {
    const before = await counts();
    expectError(await api.post('/api/auth/login', null, { email: legacy.employee.email, password: legacy.employee.password }), 403, 'email_verification_required');
    expectError(await api.post('/api/auth/login', null, { email: legacy.employee.email, password: testPassword() }), 401, 'invalid_credentials');
    expectError(await api.post('/api/auth/login', null, { email: 'unknown@company.test', password: testPassword() }), 401, 'invalid_credentials');
    for (const key of ['demo', 'shared', 'outsider']) {
      expectError(await api.post('/api/auth/login', null, { email: legacy[key].email, password: legacy[key].password }), 401, 'invalid_credentials');
    }
    expectError(await api.post('/api/auth/login', null, { email: legacy.inactive.email, password: legacy.inactive.password }), 403, 'deactivated');
    expect(await counts()).toEqual(before);
  });

  it('prevents an unverified legacy account from communicating through a previously queued message', async () => {
    expect((await account(legacy.employee.email))?.email_verified_at === null).toBe(true);
    await db.query("update scheduled_messages set send_at = now() - interval '1 minute' where id = $1", [legacyScheduled]);
    await runDue();
    const scheduled = await db.one<{ status: string; sent_message_id: number | null }>('select status, sent_message_id from scheduled_messages where id=$1', [legacyScheduled]);
    expect(scheduled?.status).toBe('failed');
    expect(scheduled?.sent_message_id).toBeNull();
    expect((await db.one<{ n: number }>('select count(*)::int as n from messages where body=$1', ['Unverified legacy scheduled fixture']))?.n).toBe(0);
  });

  it.each(rejectedEmails)('rejects $label at both enrollment endpoints without queuing mail', async ({ email }) => {
    const before = await counts();
    const deliveries = mailbox.length;
    expectError(await api.post('/api/auth/signup', null, { name: 'Domain Boundary', email }), 400);
    expectError(await api.post('/api/auth/verification/resend', null, { email }), 400);
    expect(mailbox.length).toBe(deliveries);
    expect(await counts()).toEqual(before);
  });

  it('normalises signup, ignores caller-supplied password/role/proof, and stores only a token digest before proof', async () => {
    const before = await counts();
    const reply = await api.post('/api/auth/signup', null, {
      name: '  Mailbox   Member  ', email: ' MEMBER@COMPANY.TEST ', password: ATTACKER_PASSWORD,
      role: 'admin', isActive: true, emailVerifiedAt: '2000-01-01T00:00:00.000Z',
    });
    expectAccepted(reply);
    expectNoSecrets(reply, [ATTACKER_PASSWORD]);
    memberMail = latestMail(MEMBER_EMAIL);
    expect(mailFor(MEMBER_EMAIL).length).toBe(1);
    expect(memberMail.to === MEMBER_EMAIL && memberMail.name === 'Mailbox Member').toBe(true);
    expect(memberMail.expiresMinutes).toBe(30);
    expect(/^[0-9a-f-]{36}$/.test(memberMail.requestId)).toBe(true);
    const token = tokenFrom(memberMail);
    const row = await verification(memberMail);
    expect(/^[a-f0-9]{64}$/.test(row.token_hash)).toBe(true);
    expect(row.token_hash === sha256(token)).toBe(true);
    expect(row.token_hash === token).toBe(false);
    expect(row.email === MEMBER_EMAIL && row.name === 'Mailbox Member').toBe(true);
    expect(row.sent_at !== null && row.used_at === null).toBe(true);
    expect((row.expires_at.getTime() - row.created_at.getTime()) / 60_000).toBe(30);
    expect(row.expires_at.getTime() > Date.now()).toBe(true);
    for (const secret of [token, memberMail.link, ATTACKER_PASSWORD]) expect(JSON.stringify(row).includes(secret)).toBe(false);
    expectNoSecrets(reply, [token, memberMail.link]);
    expect(await counts()).toEqual({ ...before, verifications: before.verifications + 1 });
    expect((await emailCounts(MEMBER_EMAIL)).users).toBe(0);
    expectError(await api.post('/api/auth/login', null, { email: MEMBER_EMAIL, password: ATTACKER_PASSWORD }), 401);
    expectError(await api.get('/api/bootstrap'), 401);
    expectError(await api.get('/api/bootstrap', token), 401); // A mailbox link is not an auth token.
    await socketWith(token, false);
  });

  it('never activates from a GET/link prefetch and does not consume the token for weak passwords', async () => {
    const token = tokenFrom(memberMail);
    const before = await counts();
    const get = await api.get(`/api/auth/verification/complete?token=${encodeURIComponent(token)}`);
    expect([401, 404, 405].includes(get.status)).toBe(true);
    expectNoSecrets(get, [token]);
    const letters = [...randomBytes(12)].map((n) => String.fromCharCode(97 + n % 26)).join('');
    const digits = [...randomBytes(12)].map((n) => String(n % 10)).join('');
    for (const password of [testPassword().slice(0, 4), letters, digits, testPassword().repeat(5)]) {
      const reply = await complete(memberMail, password);
      expectError(reply, 400, 'validation');
      expect(typeof reply.body.error?.fields?.password === 'string').toBe(true);
      expect((await verification(memberMail)).used_at === null).toBe(true);
    }
    expect(await counts()).toEqual(before);
    expect((await account(MEMBER_EMAIL)) === undefined).toBe(true);
  });

  it('rejects malformed, unknown and tampered tokens without consuming the valid enrollment', async () => {
    const token = tokenFrom(memberMail);
    const tampered = `${token[0] === 'A' ? 'B' : 'A'}${token.slice(1)}`;
    const before = await counts();
    for (const invalid of ['', 'short', 'A'.repeat(42), 'A'.repeat(44), '!'.repeat(43), 'A'.repeat(201), randomBytes(32).toString('base64url'), tampered]) {
      const password = testPassword();
      const reply = await api.post('/api/auth/verification/complete', null, { token: invalid, password });
      expectError(reply, 400);
      expectNoSecrets(reply, [token, password, invalid.length >= 43 ? invalid : '']);
    }
    for (const body of [{ token }, { password: testPassword() }, { token, password: null }]) {
      expectError(await api.post('/api/auth/verification/complete', null, body), 400);
    }
    expect((await verification(memberMail)).used_at === null).toBe(true);
    expect(await counts()).toEqual(before);
  });

  it('makes the first verified employee a member with the mailbox owner chosen password and no automatic session', async () => {
    expectVerified(await complete(memberMail, MEMBER_PASSWORD));
    const user = await account(MEMBER_EMAIL);
    expect(user?.role === 'member' && user.is_active && !user.is_demo && user.email_verified_at !== null).toBe(true);
    expect((await emailCounts(MEMBER_EMAIL)).users).toBe(1);
    expect((await emailCounts(MEMBER_EMAIL)).sessions).toBe(0);
    expect((await verification(memberMail)).used_at !== null).toBe(true);
    expect((await db.one<{ n: number }>('select count(*)::int as n from employee_auth_bootstrap'))?.n).toBe(0);
    expectError(await api.get('/api/bootstrap'), 401);
    expectError(await api.post('/api/auth/login', null, { email: MEMBER_EMAIL, password: ATTACKER_PASSWORD }), 401);
    member = await login(' MEMBER@COMPANY.TEST ', MEMBER_PASSWORD);
    expect(member.id === user?.id).toBe(true);
    const boot = await api.get('/api/bootstrap', member.token);
    expect(boot.status).toBe(200);
    expect(boot.body.me.role === 'member' && boot.body.me.isDemo === false).toBe(true);
    expect(boot.body.memberships.some((entry: { channelId: number }) => entry.channelId === general)).toBe(true);
    expectError(await api.get('/api/admin/users', member.token), 403);
    await socketWith(member.token, true);
    const download = await api.get(`/api/files/${legacyFile}?token=${encodeURIComponent(await fileToken(member.token))}`);
    expect(download.status).toBe(200);
    expect(Buffer.isBuffer(download.body) && download.body.toString('utf8') === FILE_CONTENT).toBe(true);
    const history = await api.get(`/api/channels/${general}/messages?around=${legacyMessage}`, member.token);
    expect(history.status).toBe(200);
    expect(history.body.messages.some((message: { id: number }) => message.id === legacyMessage)).toBe(true);
  });

  it('rejects replay without replacing the chosen password or issuing a session', async () => {
    const before = await counts();
    const otherPassword = testPassword();
    expectError(await complete(memberMail, otherPassword), 400, 'invalid_verification');
    expect(await counts()).toEqual(before);
    expectError(await api.post('/api/auth/login', null, { email: MEMBER_EMAIL, password: otherPassword }), 401);
    expect((await api.get('/api/auth/me', member.token)).status).toBe(200);
  });

  it('still delivers a verified employee scheduled message exactly once', async () => {
    const body = 'Verified employee scheduled fixture';
    const queued = await api.post('/api/scheduled', member.token, { channelId: general, body, sendAt: new Date(Date.now() + 3600_000).toISOString() });
    expect(queued.status).toBe(201);
    const id = queued.body.item.id as number;
    await db.query("update scheduled_messages set send_at = now() - interval '1 minute' where id = $1", [id]);
    await runDue();
    await runDue();
    const sent = await db.one<{ status: string; sent_message_id: number | null }>('select status, sent_message_id from scheduled_messages where id=$1', [id]);
    expect(sent?.status).toBe('sent');
    expect(Number.isSafeInteger(sent?.sent_message_id)).toBe(true);
    expect((await db.one<{ n: number }>('select count(*)::int as n from messages where body=$1', [body]))?.n).toBe(1);
  });

  it('revokes every pre-proof session on completion and distrusts an old unverified admin role', async () => {
    // Model a session inserted by a legacy process AFTER startup revoked the original sessions.
    // This signed, unrevoked row must still fail sessionUser's mailbox guard on all three paths.
    const agent = `employee-auth-fixture/${randomUUID()}`;
    const stale = await createSession(legacy.employee.id, agent);
    const sid = await db.one<{ id: string }>('select id from sessions where user_agent = $1', [agent]);
    if (!sid) throw new Error('Expected the stale-session fixture');
    const signedFile = makeFileToken(JWT_SECRET, sid.id, legacy.employee.id).token;
    expect(await activeSessionCount(legacy.employee.id)).toBe(1);
    await assertCredentialsRejected(stale.token, signedFile);
    expectAccepted(await api.post('/api/auth/verification/resend', null, { email: legacy.employee.email }));
    const mail = latestMail(legacy.employee.email);
    const before = await emailCounts(legacy.employee.email);
    const password = testPassword();
    expectVerified(await complete(mail, password));
    expect(await emailCounts(legacy.employee.email)).toEqual(before); // Existing row reused; no implicit login.
    const user = await account(legacy.employee.email);
    expect(user?.id).toBe(legacy.employee.id);
    expect(user?.role === 'member' && user.email_verified_at !== null).toBe(true);
    expect(await activeSessionCount(legacy.employee.id)).toBe(0);
    await assertCredentialsRejected(stale.token, signedFile);
    await assertCredentialsRejected(legacy.employee.token, legacy.employee.fileToken);
    expectError(await api.post('/api/auth/login', null, { email: legacy.employee.email, password: legacy.employee.password }), 401);
    const recovered = await login(legacy.employee.email, password);
    expect(recovered.id).toBe(legacy.employee.id);
    expectError(await api.get('/api/admin/overview', recovered.token), 403);
  });

  it('awards initial admin only when the configured owner proves the mailbox, independently of signup order', async () => {
    const mail = await requestMail(' OWNER@COMPANY.TEST '.trim().toLowerCase(), 'Configured Owner');
    expect((await account(OWNER_EMAIL)) === undefined).toBe(true);
    expect((await db.one<{ n: number }>('select count(*)::int as n from employee_auth_bootstrap'))?.n).toBe(0);
    expectVerified(await complete(mail, OWNER_PASSWORD));
    const user = await account(OWNER_EMAIL);
    expect(user?.role === 'admin' && user.email_verified_at !== null).toBe(true);
    expect((await emailCounts(OWNER_EMAIL)).sessions).toBe(0);
    const claim = await db.one<{ email: string; user_id: number; singleton: boolean }>('select email, user_id, singleton from employee_auth_bootstrap');
    expect(claim?.email === OWNER_EMAIL && claim.user_id === user?.id && claim.singleton).toBe(true);
    owner = await login(OWNER_EMAIL, OWNER_PASSWORD);
    expect((await api.get('/api/admin/overview', owner.token)).status).toBe(200);
    expectError(await api.get('/api/admin/overview', member.token), 403);
  });

  it('uses the same generic resend answer for unknown, verified, inactive, demo and eligible existing accounts', async () => {
    const before = mailbox.length;
    for (const email of ['no-enrollment@company.test', MEMBER_EMAIL, OWNER_EMAIL, legacy.inactive.email, legacy.shared.email]) {
      expectAccepted(await api.post('/api/auth/verification/resend', null, { email }));
    }
    expect(mailbox.length).toBe(before);
    expect((await emailCounts('no-enrollment@company.test')).verifications).toBe(0);
    expectAccepted(await api.post('/api/auth/verification/resend', null, { email: legacy.pending.email }));
    pendingMail = latestMail(legacy.pending.email);
    expect(mailbox.length).toBe(before + 1);
    expect(pendingMail.name === 'Pending Employee').toBe(true);
    expect((await account(legacy.pending.email))?.email_verified_at === null).toBe(true);
    expectAccepted(await api.post('/api/auth/signup', null, { name: 'Attacker Rename', email: MEMBER_EMAIL, password: testPassword() }));
    expectAccepted(await api.post('/api/auth/signup', null, { name: 'Attacker Rename', email: legacy.pending.email, password: testPassword() }));
    expect(mailbox.length).toBe(before + 1);
    expect((await account(MEMBER_EMAIL))?.name === 'Mailbox Member').toBe(true);
    expect((await account(legacy.pending.email))?.name === 'Pending Employee').toBe(true);
  });

  it('forbids admin-created employee accounts and retains normal role/channel authorization', async () => {
    const before = await counts();
    for (const token of [member.token, owner.token]) {
      const reply = await api.post('/api/admin/users', token, { name: 'Cannot Bypass Proof', email: 'admin-created@company.test', role: 'admin' });
      expectError(reply, 403);
      expect(Object.hasOwn(reply.body, 'temporaryPassword')).toBe(false);
    }
    expect(await counts()).toEqual(before);
    expect((await account('admin-created@company.test')) === undefined).toBe(true);
    expectError(await api.patch(`/api/admin/users/${owner.id}`, member.token, { isActive: false }), 403);
    expectError(await api.post(`/api/channels/${announcements}/messages`, member.token, { body: 'Not allowed for a member' }), 403);

    const created = await api.post('/api/channels', owner.token, { name: 'employee-private', visibility: 'private' });
    expect(created.status).toBe(201);
    const channel = created.body.channel.id as number;
    const form = new FormData();
    form.append('file', new Blob(['Private integration fixture'], { type: 'text/plain' }), 'employee-private.txt');
    const upload = await api.post(`/api/channels/${channel}/files`, owner.token, form);
    expect(upload.status).toBe(201);
    const id = upload.body.file.id as number;
    expect((await api.post(`/api/channels/${channel}/messages`, owner.token, { body: 'Private attachment', fileIds: [id] })).status).toBe(201);
    expectError(await api.get(`/api/channels/${channel}/messages`, member.token), 404);
    expectError(await api.get(`/api/files/${id}`, member.token), 404);
    expectError(await api.get(`/api/files/${id}?token=${encodeURIComponent(await fileToken(member.token))}`), 404);
    expect((await api.get(`/api/files/${id}`, owner.token)).status).toBe(200);
  });

  it('cannot promote or reactivate unverified, non-company or demo accounts, nor complete a disabled pending account', async () => {
    expectError(await api.patch(`/api/admin/users/${legacy.pending.id}`, owner.token, { role: 'admin' }), 403);
    expect((await api.patch(`/api/admin/users/${legacy.pending.id}`, owner.token, { isActive: false })).status).toBe(200);
    for (const key of ['pending', 'inactive', 'outsider', 'shared', 'demo']) {
      expectError(await api.patch(`/api/admin/users/${legacy[key].id}`, owner.token, { isActive: true }), 403);
      if (key !== 'demo') expectError(await api.patch(`/api/admin/users/${legacy[key].id}`, owner.token, { role: 'admin' }), 403);
      expect((await account(legacy[key].email))?.is_active).toBe(false);
    }
    const before = mailbox.length;
    expectError(await complete(pendingMail, testPassword()), 400, 'invalid_verification');
    expectAccepted(await api.post('/api/auth/verification/resend', null, { email: legacy.pending.email }));
    expect(mailbox.length).toBe(before);
    expect((await account(legacy.pending.email))?.email_verified_at === null).toBe(true);
    expect((await account(legacy.pending.email))?.is_active).toBe(false);
    expect(await activeSessionCount(legacy.pending.id)).toBe(0);
  });

  it('still permits explicit promotion and demotion of a verified employee and invalidates cached roles', async () => {
    expectError(await api.get('/api/admin/users', member.token), 403); // Warm the member session cache.
    expect((await api.patch(`/api/admin/users/${member.id}`, owner.token, { role: 'admin' })).status).toBe(200);
    expect((await api.get('/api/admin/users', member.token)).status).toBe(200);
    expect((await api.patch(`/api/admin/users/${member.id}`, owner.token, { role: 'member' })).status).toBe(200);
    expectError(await api.get('/api/admin/users', member.token), 403);
    expect((await db.one<{ n: number }>('select count(*)::int as n from employee_auth_bootstrap'))?.n).toBe(1);
  });

  it('does not re-award the singleton initial-owner claim after a restart with a different configured owner', async () => {
    const replacement = 'replacement-owner@company.test';
    try {
      await restart({ INITIAL_ADMIN_EMAIL: replacement });
      const mail = await requestMail(replacement, 'Replacement Owner');
      const password = testPassword();
      expectVerified(await complete(mail, password));
      expect((await account(replacement))?.role === 'member').toBe(true);
      const auth = await login(replacement, password);
      expectError(await api.get('/api/admin/users', auth.token), 403);
      expect((await api.get('/api/admin/users', owner.token)).status).toBe(200);
      const claims = await db.many<{ email: string; user_id: number }>('select email, user_id from employee_auth_bootstrap');
      expect(claims.length).toBe(1);
      expect(claims[0]?.email === OWNER_EMAIL && claims[0].user_id === owner.id).toBe(true);
    } finally { await restart(); }
  });

  it('enforces the durable cooldown for duplicate and concurrent requests, including after restart', async () => {
    const email = 'cooldown@company.test';
    const first = await requestMail(email, 'Cooldown Employee');
    const before = await counts();
    const replies = await Promise.all([
      api.post('/api/auth/verification/resend', null, { email }),
      api.post('/api/auth/verification/resend', null, { email: email.toUpperCase() }),
      api.post('/api/auth/signup', null, { email, name: 'Renamed During Cooldown' }),
    ]);
    for (const reply of replies) expectAccepted(reply);
    expect(mailFor(email).length).toBe(1);
    expect(await counts()).toEqual(before);
    await restart();
    expectAccepted(await api.post('/api/auth/verification/resend', null, { email }));
    expect(mailFor(email).length).toBe(1);
    expect(await counts()).toEqual(before);
    await pastCooldown(first);
    expectAccepted(await api.post('/api/auth/verification/resend', null, { email }));
    const second = latestMail(email);
    expect(mailFor(email).length).toBe(2);
    expect(second.name === 'Cooldown Employee').toBe(true);
    expect(tokenFrom(first) === tokenFrom(second)).toBe(false);
    expect((await verification(first)).used_at === null).toBe(true);
    expect((await emailCounts(email)).users).toBe(0);
    expect((await emailCounts(email)).sessions).toBe(0);
  });

  it('coalesces parallel first signups into one durable delivery, not just repeated requests after the first send', async () => {
    const email = 'parallel-signup@company.test';
    const before = await counts();
    const replies = await Promise.all(Array.from({ length: 4 }, () => api.post('/api/auth/signup', null, { email, name: 'Parallel Signup' })));
    for (const reply of replies) expectAccepted(reply);
    expect(mailFor(email).length).toBe(1);
    expect(await counts()).toEqual({ ...before, verifications: before.verifications + 1 });
    expect((await emailCounts(email)).users).toBe(0);
  });

  it('consumes every outstanding link when an older delivered link completes, preventing later password replacement', async () => {
    const email = 'multiple-links@company.test';
    const first = await requestMail(email, 'Multiple Links');
    await pastCooldown(first);
    expectAccepted(await api.post('/api/auth/verification/resend', null, { email }));
    const second = latestMail(email);
    await pastCooldown(second);
    expectAccepted(await api.post('/api/auth/verification/resend', null, { email }));
    const third = latestMail(email);
    expect(mailFor(email).length).toBe(3);
    const password = testPassword();
    expectVerified(await complete(first, password));
    for (const mail of [first, second, third]) expect((await verification(mail)).used_at !== null).toBe(true);
    const before = await counts();
    const rejectedPassword = testPassword();
    for (const mail of [second, third]) expectError(await complete(mail, rejectedPassword), 400, 'invalid_verification');
    expect(await counts()).toEqual(before);
    expect((await emailCounts(email)).users).toBe(1);
    expect((await emailCounts(email)).sessions).toBe(0);
    expectError(await api.post('/api/auth/login', null, { email, password: rejectedPassword }), 401);
    await login(email, password);
  });

  it.each([
    { label: 'the same token', differentLinks: false },
    { label: 'two outstanding tokens for one email', differentLinks: true },
  ])('allows exactly one parallel completion winner for $label', async ({ differentLinks }) => {
    const email = differentLinks ? 'race-links@company.test' : 'race-token@company.test';
    const first = await requestMail(email, differentLinks ? 'Distinct Link Race' : 'Same Link Race');
    let second = first;
    if (differentLinks) {
      await pastCooldown(first);
      expectAccepted(await api.post('/api/auth/verification/resend', null, { email }));
      second = latestMail(email);
    }
    const passwords = [testPassword(), testPassword()];
    const replies = await Promise.all([complete(first, passwords[0]), complete(second, passwords[1])]);
    expect(replies.map((reply) => reply.status).sort((a, b) => a - b)).toEqual([200, 400]);
    const winner = replies.findIndex((reply) => reply.status === 200);
    expectVerified(replies[winner]);
    expectError(replies[1 - winner], 400, 'invalid_verification');
    expect((await emailCounts(email)).users).toBe(1);
    expect((await emailCounts(email)).sessions).toBe(0);
    for (const mail of mailFor(email)) expect((await verification(mail)).used_at !== null).toBe(true);
    const user = await account(email);
    expect(user?.role === 'member' && user.email_verified_at !== null).toBe(true);
    const memberships = await db.one<{ n: number }>('select count(*)::int as n from channel_members where user_id = $1', [user?.id]);
    expect(memberships?.n).toBe(2);
    expectError(await api.post('/api/auth/login', null, { email, password: passwords[1 - winner] }), 401);
    await login(email, passwords[winner]);
  });

  it('rejects expired delivered links without activating an account', async () => {
    const email = 'expired@company.test';
    const mail = await requestMail(email, 'Expired Enrollment');
    await db.query(`update email_verifications set created_at = now() - interval '31 minutes',
      sent_at = now() - interval '31 minutes', expires_at = now() - interval '1 second' where id = $1`, [mail.requestId]);
    const before = await counts();
    expectError(await complete(mail, testPassword()), 400, 'invalid_verification');
    expect((await verification(mail)).used_at === null).toBe(true);
    expect(await counts()).toEqual(before);
    expect((await emailCounts(email)).users).toBe(0);
  });

  it('requires confirmed delivery, even if a real link is submitted while the test transport is still sending', async () => {
    const email = 'delivery-in-flight@company.test';
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let arrived!: (message: VerificationMail) => void;
    const arrival = new Promise<VerificationMail>((resolve) => { arrived = resolve; });
    setVerificationTestSender(async (message) => { await captureMail(message); arrived(message); await gate; });
    const request = api.post('/api/auth/signup', null, { email, name: 'Pending Delivery' });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const mail = await Promise.race([arrival, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('The test mail transport was not reached')), 4000);
      })]);
      const row = await verification(mail);
      expect(row.sent_at === null && row.used_at === null).toBe(true);
      expectError(await complete(mail, testPassword()), 400, 'invalid_verification');
      expect((await emailCounts(email)).users).toBe(0);
      expect((await verification(mail)).used_at === null).toBe(true);
      release();
      expectAccepted(await request);
      expect((await verification(mail)).sent_at !== null).toBe(true);
      expectVerified(await complete(mail, testPassword()));
      expect((await emailCounts(email)).sessions).toBe(0);
    } finally {
      if (timer) clearTimeout(timer);
      release();
      await request;
      setVerificationTestSender(captureMail);
    }
  });

  it('fails closed on a transport failure, burns the captured link, and retains its durable reservation', async () => {
    const email = 'provider-failure@company.test';
    setVerificationTestSender(async (message) => { await captureMail(message); throw new Error('Simulated verification delivery failure'); });
    try {
      const before = await counts();
      const reply = await api.post('/api/auth/signup', null, { email, name: 'Failed Delivery' });
      expectError(reply, 503, 'verification_email_unavailable');
      const mail = latestMail(email);
      expectNoSecrets(reply, [mail.link, tokenFrom(mail)]);
      const row = await verification(mail);
      expect(row.sent_at === null && row.used_at !== null).toBe(true);
      expect(await counts()).toEqual({ ...before, verifications: before.verifications + 1 });
      expectError(await complete(mail, testPassword()), 400, 'invalid_verification');
      expectAccepted(await api.post('/api/auth/verification/resend', null, { email }));
      expect(mailFor(email).length).toBe(1);
      expect((await emailCounts(email)).users).toBe(0);
      expect((await emailCounts(email)).sessions).toBe(0);
    } finally { setVerificationTestSender(captureMail); }
  });

  it('also fails closed if no in-process test sender was installed', async () => {
    const email = 'missing-adapter@company.test';
    setVerificationTestSender(null);
    try {
      expectError(await api.post('/api/auth/signup', null, { email, name: 'Missing Adapter' }), 503, 'verification_email_unavailable');
      const row = await db.one<{ sent: boolean; used: boolean }>('select sent_at is not null as sent, used_at is not null as used from email_verifications where email = $1', [email]);
      expect(row?.sent === false && row.used === true).toBe(true);
      expect((await emailCounts(email)).users).toBe(0);
      expect((await emailCounts(email)).sessions).toBe(0);
      expect(mailFor(email).length).toBe(0);
    } finally { setVerificationTestSender(captureMail); }
  });

  it('does not let mailbox links or new signups resurrect a deactivated verified account', async () => {
    const email = 'deactivated@company.test';
    const password = testPassword();
    const mail = await requestMail(email, 'Deactivated Employee');
    expectVerified(await complete(mail, password));
    const auth = await login(email, password);
    const signedFile = await fileToken(auth.token);
    const socket = await socketWith(auth.token, true);
    expect((await api.get('/api/auth/me', auth.token)).status).toBe(200); // Warm the session cache.
    expect((await api.patch(`/api/admin/users/${auth.id}`, owner.token, { isActive: false })).status).toBe(200);
    expect(await socket.waitClosed()).toBe(CLOSE_UNAUTHORIZED);
    await assertCredentialsRejected(auth.token, signedFile);
    expectError(await api.post('/api/auth/login', null, { email, password }), 403, 'deactivated');
    const before = await counts();
    const deliveries = mailbox.length;
    expectAccepted(await api.post('/api/auth/signup', null, { email, name: 'Resurrection Attempt', password: testPassword() }));
    expectAccepted(await api.post('/api/auth/verification/resend', null, { email }));
    expectError(await complete(mail, testPassword()), 400, 'invalid_verification');
    expect(await counts()).toEqual(before);
    expect(mailbox.length).toBe(deliveries);
    expect((await account(email))?.is_active).toBe(false);
    // An authenticated admin may still restore a verified employee, but old sessions stay revoked.
    expect((await api.patch(`/api/admin/users/${auth.id}`, owner.token, { isActive: true })).status).toBe(200);
    await assertCredentialsRejected(auth.token, signedFile);
    await login(email, password);
  });

  it('rechecks current allowed domains for pending links and existing REST/WebSocket/file sessions after restart', async () => {
    const email = 'policy-verified@work.test';
    const pendingEmail = 'policy-pending@work.test';
    const password = testPassword();
    const verifiedMail = await requestMail(email, 'Domain Policy Employee');
    expectVerified(await complete(verifiedMail, password));
    const auth = await login(email, password);
    const signedFile = await fileToken(auth.token);
    const pending = await requestMail(pendingEmail, 'Pending Policy Employee');
    const before = await contentSnapshot();
    try {
      await restart({ ALLOWED_EMAIL_DOMAINS: 'company.test' });
      expect(await contentSnapshot()).toEqual(before);
      await assertCredentialsRejected(auth.token, signedFile);
      expectError(await api.post('/api/auth/login', null, { email, password }), 401, 'invalid_credentials');
      expectError(await complete(pending, testPassword()), 400, 'invalid_verification');
      expectError(await api.post('/api/auth/verification/resend', null, { email: pendingEmail }), 400, 'company_email_required');
      expect((await emailCounts(pendingEmail)).users).toBe(0);
      expect((await verification(pending)).used_at === null).toBe(true);
      expect((await account(email))?.is_active).toBe(false);
      expect((await api.get('/api/auth/me', member.token)).status).toBe(200); // Still-eligible employees retain access.
    } finally { await restart(); }
    expect((await account(email))?.is_active).toBe(false); // Restoring a domain is not an account reactivation.
    await assertCredentialsRejected(auth.token, signedFile);
  });

  it('honours signup closure for pending new accounts while allowing existing unverified employees to finish', async () => {
    const email = 'closed-signup@company.test';
    const mail = await requestMail(email, 'Closed Signup');
    const before = await counts();
    try {
      await restart({ ALLOW_SIGNUP: 'false' });
      expectError(await complete(mail, testPassword()), 403, 'forbidden');
      expectError(await api.post('/api/auth/signup', null, { email: 'new-when-closed@company.test', name: 'Closed Registration' }), 403);
      expectAccepted(await api.post('/api/auth/verification/resend', null, { email }));
      expect((await verification(mail)).used_at === null).toBe(true);
      expect(await counts()).toEqual(before);
      expect((await api.get('/api/auth/me', member.token)).status).toBe(200);
    } finally { await restart(); }
    expectVerified(await complete(mail, testPassword()));
  });

  it('enforces five durable reservations per recipient per hour, separately from the 60-second cooldown', async () => {
    const email = 'hourly-limit@company.test';
    let mail = await requestMail(email, 'Hourly Limited Employee');
    for (let delivered = 1; delivered < 5; delivered++) {
      await pastCooldown(mail);
      expectAccepted(await api.post('/api/auth/verification/resend', null, { email }));
      mail = latestMail(email);
      expect(mailFor(email).length).toBe(delivered + 1);
    }
    await pastCooldown(mail); // A sixth attempt is outside cooldown, but still inside the hourly window.
    const before = await counts();
    expectAccepted(await api.post('/api/auth/verification/resend', null, { email }));
    expectAccepted(await api.post('/api/auth/signup', null, { email, name: 'Cannot Reset Recipient Budget' }));
    expect(mailFor(email).length).toBe(5);
    expect(await counts()).toEqual(before);
    await restart();
    expectAccepted(await api.post('/api/auth/verification/resend', null, { email: email.toUpperCase() }));
    expect(mailFor(email).length).toBe(5);
    expect(await counts()).toEqual(before);
    await db.query(`update email_verifications set created_at = now() - interval '65 minutes',
      sent_at = now() - interval '65 minutes', expires_at = now() - interval '35 minutes' where email = $1`, [email]);
    expectAccepted(await api.post('/api/auth/verification/resend', null, { email }));
    expect(mailFor(email).length).toBe(6);
    expect((await emailCounts(email)).verifications).toBe(6);
    expect((await emailCounts(email)).users).toBe(0);
    expect((await emailCounts(email)).sessions).toBe(0);
  });

  it('reserves the default global 75-per-day budget atomically across simultaneous recipients without activation', async () => {
    const row = await db.one<{ n: number }>("select count(*)::int as n from email_verifications where created_at > now() - interval '24 hours'");
    const used = row?.n ?? -1;
    expect(used >= 0 && used < 74).toBe(true);
    const before = await counts();
    // All quota reservations go through real HTTP and the in-process mail adapter, including the
    // earlier failed/expired/used links; no synthetic budget rows or provider/network calls.
    for (let i = used; i < 74; i++) await requestMail(`daily-fill-${i}@company.test`, 'Daily Budget Fixture');
    const emails = ['daily-race-one@company.test', 'daily-race-two@company.test'];
    const deliveries = mailbox.length;
    const replies = await Promise.all(emails.map((email) => api.post('/api/auth/signup', null, { email, name: 'Daily Budget Race' })));
    expect(replies.map((reply) => reply.status).sort((a, b) => a - b)).toEqual([202, 429]);
    const winner = replies.findIndex((reply) => reply.status === 202);
    expectAccepted(replies[winner]);
    expectError(replies[1 - winner], 429, 'email_quota');
    dailyBudgetMail = latestMail(emails[winner]);
    expect(mailbox.length).toBe(deliveries + 1);
    expect(mailFor(emails[1 - winner]).length).toBe(0);
    for (const email of emails) {
      expect((await emailCounts(email)).users).toBe(0);
      expect((await emailCounts(email)).sessions).toBe(0);
    }
    const after = await counts();
    expect(after.users).toBe(before.users);
    expect(after.sessions).toBe(before.sessions);
    expect((await db.one<{ n: number }>("select count(*)::int as n from email_verifications where created_at > now() - interval '24 hours'"))?.n).toBe(75);
  });

  it('keeps the global quota across restart, gives safe generic no-op resends, and reopens capacity only outside 24 hours', async () => {
    const before = await counts();
    const deliveries = mailbox.length;
    await restart();
    const email = 'daily-after-restart@company.test';
    expectError(await api.post('/api/auth/signup', null, { email, name: 'Still Over Budget' }), 429, 'email_quota');
    for (const recipient of ['unknown-at-quota@company.test', MEMBER_EMAIL, OWNER_EMAIL, legacy.inactive.email]) {
      expectAccepted(await api.post('/api/auth/verification/resend', null, { email: recipient }));
    }
    expect(await counts()).toEqual(before);
    expect(mailbox.length).toBe(deliveries);
    expect((await emailCounts(email)).users).toBe(0);
    await db.query(`update email_verifications set created_at = now() - interval '25 hours',
      sent_at = now() - interval '25 hours', expires_at = now() - interval '24 hours 30 minutes' where id = $1`, [dailyBudgetMail.requestId]);
    expectAccepted(await api.post('/api/auth/signup', null, { email, name: 'Budget Slot Reopened' }));
    expect(mailbox.length).toBe(deliveries + 1);
    expect(await counts()).toEqual({ ...before, verifications: before.verifications + 1 });
    expect((await db.one<{ n: number }>("select count(*)::int as n from email_verifications where created_at > now() - interval '24 hours'"))?.n).toBe(75);
    expect((await emailCounts(email)).users).toBe(0);
    expect((await emailCounts(email)).sessions).toBe(0);
  });

  it('fails closed rather than reopening an employee database when its deployment flag is omitted', async () => {
    let rejected = false;
    try {
      await restart({ EMPLOYEE_AUTH: 'false', EMAIL_PROVIDER: 'disabled' });
    } catch (error) {
      rejected = error instanceof Error && error.message.includes('reopening it as a public demo is refused');
    } finally {
      await closeDb();
      await restart();
    }
    expect(rejected).toBe(true);
    expect((await api.get('/api/auth/me', owner.token)).status).toBe(200);
    expect((await api.get('/api/config')).body.demoLogins.length).toBe(0);
  });
});
