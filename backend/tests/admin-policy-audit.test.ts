// Real app + real isolated PostgreSQL. No alternate router, fake DB, provider calls, reset or env URL.
// One NEW database in the existing throwaway global setup; shared setup/helpers remain unchanged.
// Credentials and full snapshots stay in memory; assertions only format safe fields/counts/booleans.
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AdminAuditAction, AdminAuditEventDto, AdminAuditResponse, AdminPermissionsResponse, Role } from '../src/api.ts';
import { start, type Running } from '../src/app.ts';
import { hashPassword, verifyPassword } from '../src/auth/password.ts';
import { mayAdminister, permissionOverview, ROLE_POLICY } from '../src/auth/role-policy.ts';
import * as tokens from '../src/auth/tokens.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { db, tx } from '../src/db.ts';
import { ADMIN_AUDIT_ACTIONS } from '../src/services/admin-audit.ts';
import { createUser } from '../src/services/users.ts';
import { DATABASE_URL, makeApi, Socket, testPassword, type Api, type Reply } from './helpers.ts';

const DATABASE_NAME = 'teamtalk_admin_policy_audit_test';
const READ_PATHS = ['/api/admin/permissions', '/api/admin/audit'];
const AUDIT_COLUMNS = ['id', 'created_at', 'action', 'actor_id', 'actor_name', 'target_id', 'target_name', 'role_from', 'role_to', 'active_from', 'active_to', 'profile_fields'];
const secrets: string[] = [];
let running: Running;
let api: Api;
let config: Config;
let admin: Person;
let member: Person;
let peer: Person;
let outsider: Person;
let general: number;
let sequence = 0;
type Person = { id: number; name: string; email: string; password: string; token: string };

function status(reply: Reply, expected: number): void { expect(reply.status).toBe(expected); }

async function safeDatabaseStep<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    const safeCode = typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'unavailable';
    throw new Error(`Isolated audit database operation failed (${safeCode}); database details withheld`);
  }
}

async function signIn(who: Pick<Person, 'email' | 'password'>, password = who.password): Promise<string> {
  const reply = await api.post('/api/auth/login', null, { email: who.email, password });
  status(reply, 200);
  expect(typeof reply.body.token === 'string').toBe(true);
  secrets.push(reply.body.token);
  return reply.body.token;
}

/** Only bootstrap/fixture preparation bypasses HTTP. Every operation under test uses the real app. */
async function person(role: Role = 'member', demo = false): Promise<Person> {
  const n = ++sequence;
  const name = `Policy Person ${n}`;
  const email = `policy-${n}@company.test`;
  const password = testPassword();
  const passwordHash = await hashPassword(password);
  secrets.push(email, password, passwordHash);
  const created = await safeDatabaseStep(() => tx((t) => createUser(t, { name, email, role, password: '', passwordHash, isDemo: demo })));
  const token = await signIn({ email, password });
  return { id: created.user.id, name, email, password, token };
}

async function auditPage(query = 'limit=100', token = admin.token): Promise<AdminAuditResponse> {
  const reply = await api.get(`/api/admin/audit${query ? `?${query}` : ''}`, token);
  status(reply, 200);
  return reply.body as AdminAuditResponse;
}

async function allEvents(): Promise<AdminAuditEventDto[]> {
  const events: AdminAuditEventDto[] = [];
  let cursor: number | null = null;
  do {
    const page = await auditPage(`limit=100${cursor === null ? '' : `&before=${cursor}`}`);
    events.push(...page.events);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return events;
}

const eventsFor = async (id: number) => (await allEvents()).filter((event) => event.targetId === id).reverse();
const auditRows = () => db.many('select * from admin_account_audit order by id');
const auditCount = async () => (await db.one<{ n: number }>('select count(*)::int as n from admin_account_audit'))!.n;

async function accountSnapshot(): Promise<Record<string, unknown[]>> {
  const result: Record<string, unknown[]> = {};
  for (const table of ['users', 'sessions', 'channel_members', 'scheduled_messages', 'admin_account_audit']) {
    // Closed, test-owned table names. Do not print these rows (users/sessions contain secrets).
    result[table] = (await db.many<{ row: unknown }>(`select to_jsonb(r) as row from ${table} r order by to_jsonb(r)::text`)).map((r) => r.row);
  }
  return result;
}

async function currentAccount(id: number) {
  const row = await db.one<{ name: string; title: string; role: Role; is_active: boolean; password_hash: string }>(
    'select name, title, role, is_active, password_hash from users where id = $1', [id]);
  if (!row) throw new Error('Missing isolated fixture account');
  return row;
}

async function expectNoSecrets(): Promise<void> {
  const serialized = JSON.stringify({ stored: await auditRows(), response: await allEvents() });
  expect(secrets.every((value) => value.length > 0 && !serialized.includes(value)), 'No email, credential, hash, title or unrelated request/content sentinel in history').toBe(true);
  const columns = await db.many<{ column_name: string }>(`select column_name from information_schema.columns
    where table_schema = 'public' and table_name = 'admin_account_audit' order by ordinal_position`);
  expect(columns.map((row) => row.column_name)).toEqual(AUDIT_COLUMNS);
  for (const event of await allEvents()) {
    expect(Object.keys(event).sort()).toEqual(['id', 'createdAt', 'action', 'actorId', 'actorName', 'targetId', 'targetName', 'changes'].sort());
    expect(ADMIN_AUDIT_ACTIONS.includes(event.action)).toBe(true);
    expect([...event.actorName].length).toBeLessThanOrEqual(60);
    expect([...event.targetName].length).toBeLessThanOrEqual(60);
  }
}

beforeAll(async () => {
  const url = new URL(DATABASE_URL); // Injected by global-setup, never loaded from the environment.
  expect(process.env.NODE_ENV === 'test' && url.protocol === 'postgresql:' && url.hostname === 'localhost'
    && url.port === '54310' && url.pathname === '/teamtalk_test' && url.username === 'teamtalk'
    && url.password.length > 0 && url.search === '' && url.hash === '').toBe(true);
  const control = new pg.Client({ connectionString: url.toString() });
  await safeDatabaseStep(async () => {
    await control.connect();
    try {
      const result = await control.query<{ database: string; directory: string }>(
        "select current_database() as database, current_setting('data_directory') as directory");
      const identity = result.rows[0];
      if (identity?.database !== 'teamtalk_test' || identity.directory !== fileURLToPath(new URL('../../.tmp/test-pg', import.meta.url))) {
        throw new Error('Refusing a database outside the throwaway global setup');
      }
      await control.query(`create database ${DATABASE_NAME}`); // Collision fails; never reuse/drop a database.
    } finally { await control.end(); }
  });
  url.pathname = `/${DATABASE_NAME}`;
  config = loadConfig({
    NODE_ENV: 'test', PORT: '0', LISTEN_HOST: '127.0.0.1', DATABASE_URL: url.toString(), JWT_SECRET: testPassword(),
    DEMO_MODE: 'true', SEED_DEMO: 'false', ALLOW_SIGNUP: 'true', EMPLOYEE_AUTH: 'false', EMAIL_PROVIDER: 'disabled',
    PURGE_UNUSED_UPLOADS: 'false', FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false',
    CALL_STUN_URLS: '', CALL_TURN_URLS: '', PUBLIC_APP_URL: 'http://127.0.0.1',
  });
  secrets.push(config.jwtSecret);
  running = await start(config, () => undefined);
  api = makeApi(`http://127.0.0.1:${running.port}`);
  expect((await db.one<{ name: string }>('select current_database() as name'))?.name).toBe(DATABASE_NAME);
  admin = await person('admin'); member = await person(); peer = await person(); outsider = await person();
  general = (await db.one<{ id: number }>("select id from channels where name = 'general'"))!.id;
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await running?.close(); }); // Global setup alone owns cluster cleanup.

describe('two-role policy and admin-only read API', () => {
  it('uses only Admin/Member and reports scoped permissions with explicit audit/demo limitations', async () => {
    expect(Object.keys(ROLE_POLICY)).toEqual(['admin', 'member']);
    expect([mayAdminister('admin'), mayAdminister('member'), mayAdminister(undefined)]).toEqual([true, false, false]);
    const reply = await api.get('/api/admin/permissions', admin.token);
    status(reply, 200);
    expect(reply.headers.get('cache-control')).toBe('no-store');
    const body = reply.body as AdminPermissionsResponse;
    expect(body.roles).toEqual(['admin', 'member']);
    expect(new Set(body.rules.map((rule) => rule.id)).size).toBe(body.rules.length);
    expect(body.rules.every((rule) => Object.values(rule).every((value) => typeof value === 'string' && value.length > 0))).toBe(true);
    expect(body.rules.find((rule) => rule.id === 'content.read')?.boundary).toMatch(/No admin exception for unjoined private channels/);
    expect(body.rules.find((rule) => rule.id === 'messages.edit')?.admin).toBe('Own text messages only');
    expect(body.rules.find((rule) => rule.id === 'meetings.manage')?.boundary).toMatch(/No admin override of the organizer boundary/);
    expect(body.rules.find((rule) => rule.id === 'channels.export')?.boundary).toMatch(/Direct conversations are not supported/);
    expect(body.notice).toMatch(/no backfilled history/);
    expect(body.notice).toMatch(/not tamper-proof/);
    expect(body.notice).toMatch(/TRUNCATE CASCADE/);
    expect(body.notice).toMatch(/demo admin login is public/);
    const employee = permissionOverview({ employeeAuth: true, demoMode: false });
    expect(employee.rules.find((rule) => rule.id === 'accounts.create')?.admin).toBe('Not available in employee mode');
  });

  it.each(READ_PATHS)('%s admits admins but not members or anonymous requests, before query validation', async (path) => {
    status(await api.get(path, admin.token), 200);
    status(await api.get(path, member.token), 403);
    status(await api.get(path), 401);
    status(await api.get(`${path}?limit=invalid`, member.token), 403);
    status(await api.get(`${path}?limit=invalid`), 401);
  });

  it('starts empty, with no backfilled bootstrap/signup or read events', async () => {
    expect(await auditPage()).toEqual({ events: [], nextCursor: null });
    const email = `signup-${++sequence}@company.test`;
    const password = testPassword();
    secrets.push(email, password);
    status(await api.post('/api/auth/signup', null, { name: 'Unlogged Signup', email, password }), 201);
    expect(await auditCount()).toBe(0);
  });
});

describe('successful admin account writes and minimal accurate history', () => {
  it.each(['member', 'admin'] as const)('persists an admin-created %s and exactly one creation event, without credentials/request metadata', async (role) => {
    const email = `created-${++sequence}@company.test`;
    const title = `title-canary-${testPassword()}`;
    const metadata = testPassword();
    secrets.push(email, title, metadata);
    const reply = await api.post('/api/admin/users', admin.token, {
      name: "New O'Neil", email, role, title,
      password: metadata, token: metadata, hash: metadata, ip: metadata, userAgent: metadata, changes: { arbitrary: metadata },
    });
    status(reply, 201);
    const id: number = reply.body.user.id;
    const password: string = reply.body.temporaryPassword;
    secrets.push(password);
    const stored = await currentAccount(id);
    secrets.push(stored.password_hash);
    expect(stored.name === "New O'Neil" && stored.title === title && stored.role === role && stored.is_active).toBe(true);
    expect(await verifyPassword(password, stored.password_hash)).toBe(true);
    const rows = await eventsFor(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'account.created', actorId: admin.id, actorName: admin.name, targetId: id, targetName: "New O'Neil", changes: {} });
    expect(Number.isFinite(Date.parse(rows[0]!.createdAt))).toBe(true);
    expect((await db.one<{ n: number }>('select count(*)::int as n from channel_members where user_id = $1', [id]))?.n).toBe(2);
    await signIn({ email, password });
    await expectNoSecrets();
  });

  it('records distinct promotion/demotion transitions and takes effect on warm sessions', async () => {
    const target = await person();
    status(await api.get('/api/admin/permissions', target.token), 403);
    status(await api.patch(`/api/admin/users/${target.id}`, admin.token, { role: 'admin' }), 200);
    status(await api.get('/api/admin/audit', target.token), 200);
    expect((await currentAccount(target.id)).role).toBe('admin');
    status(await api.patch(`/api/admin/users/${target.id}`, admin.token, { role: 'member' }), 200);
    status(await api.get('/api/admin/audit', target.token), 403);
    status(await api.get('/api/auth/me', target.token), 200); // Demotion does not destroy a valid member session.
    expect((await eventsFor(target.id)).map((event) => ({ action: event.action, changes: event.changes }))).toEqual([
      { action: 'account.role_changed', changes: { role: { from: 'member', to: 'admin' } } },
      { action: 'account.role_changed', changes: { role: { from: 'admin', to: 'member' } } },
    ]);
  });

  it('records deactivation/activation, revokes sessions, and never resurrects old sessions on activation', async () => {
    const target = await person();
    const second = await signIn(target);
    for (const token of [target.token, second]) status(await api.get('/api/auth/me', token), 200);
    status(await api.patch(`/api/admin/users/${target.id}`, admin.token, { isActive: false }), 200);
    expect((await currentAccount(target.id)).is_active).toBe(false);
    for (const token of [target.token, second]) status(await api.get('/api/auth/me', token), 401);
    status(await api.patch(`/api/admin/users/${target.id}`, admin.token, { isActive: true }), 200);
    expect((await currentAccount(target.id)).is_active).toBe(true);
    for (const token of [target.token, second]) status(await api.get('/api/auth/me', token), 401);
    await signIn(target);
    expect((await eventsFor(target.id)).map((event) => ({ action: event.action, changes: event.changes }))).toEqual([
      { action: 'account.deactivated', changes: { active: { from: true, to: false } } },
      { action: 'account.activated', changes: { active: { from: false, to: true } } },
    ]);
  });

  it('records each category of a mixed PATCH once, but only profile field names, never title values', async () => {
    const target = await person();
    const title = `private-title-${testPassword()}`;
    secrets.push(title);
    status(await api.patch(`/api/admin/users/${target.id}`, admin.token, { name: 'Renamed Target', title, role: 'admin', isActive: false }), 200);
    const stored = await currentAccount(target.id);
    expect(stored.name === 'Renamed Target' && stored.title === title && stored.role === 'admin' && !stored.is_active).toBe(true);
    const events = await eventsFor(target.id);
    expect(events.map((event) => ({ action: event.action, changes: event.changes }))).toEqual([
      { action: 'account.role_changed', changes: { role: { from: 'member', to: 'admin' } } },
      { action: 'account.deactivated', changes: { active: { from: true, to: false } } },
      { action: 'account.profile_changed', changes: { fields: ['name', 'title'] } },
    ]);
    expect(events.every((event) => event.actorId === admin.id && event.targetName === 'Renamed Target')).toBe(true);
    expect(new Set(events.map((event) => event.createdAt)).size).toBe(1);
    await expectNoSecrets();
  });

  it('uses locked, bounded name snapshots and keeps earlier names after later profile edits', async () => {
    const actor = await person('admin');
    const target = await person();
    status(await api.get('/api/admin/permissions', actor.token), 200); // Cache the OLD actor name.
    const legacyActorName = 'A'.repeat(59) + '🙂' + 'extra';
    const legacyTargetName = 'T'.repeat(59) + '🙂' + 'extra';
    await db.query('update users set name = $2 where id = $1', [actor.id, legacyActorName]);
    await db.query('update users set name = $2 where id = $1', [target.id, legacyTargetName]);
    status(await api.patch(`/api/admin/users/${target.id}`, actor.token, { title: 'Snapshot check' }), 200);
    const first = (await eventsFor(target.id))[0]!;
    expect(first.actorName).toBe('A'.repeat(59) + '🙂');
    expect(first.targetName).toBe('T'.repeat(59) + '🙂');
    expect(first.changes).toEqual({ fields: ['title'] });
    status(await api.patch(`/api/admin/users/${actor.id}`, actor.token, { name: 'Current Actor' }), 200);
    const self = (await eventsFor(actor.id))[0]!;
    expect(self.actorName).toBe(first.actorName);
    expect(self.targetName).toBe('Current Actor');
    status(await api.patch('/api/me', target.token, { name: 'Current Target' }), 200); // Not an admin account action.
    expect((await eventsFor(target.id))[0]).toEqual(first);
    expect(await eventsFor(target.id)).toHaveLength(1);
  });

  it('logs password reset with no secret, atomically revokes both old sessions and persists the replacement hash', async () => {
    const target = await person();
    const second = await signIn(target);
    const old = await currentAccount(target.id);
    for (const token of [target.token, second]) status(await api.get('/api/auth/me', token), 200);
    const reply = await api.post(`/api/admin/users/${target.id}/reset-password`, admin.token, { ignoredSecret: testPassword() });
    status(reply, 200);
    const replacement: string = reply.body.temporaryPassword;
    const stored = await currentAccount(target.id);
    secrets.push(replacement, stored.password_hash);
    expect(stored.password_hash === old.password_hash).toBe(false);
    expect(await verifyPassword(replacement, stored.password_hash)).toBe(true);
    expect(await verifyPassword(target.password, stored.password_hash)).toBe(false);
    for (const token of [target.token, second]) status(await api.get('/api/auth/me', token), 401);
    await signIn(target, replacement);
    expect(await eventsFor(target.id)).toEqual([expect.objectContaining({
      action: 'account.password_reset', actorId: admin.id, targetId: target.id, targetName: target.name, changes: {},
    })]);
    await expectNoSecrets();
  });

  it('serializes identical concurrent PATCHes into one change and one event', async () => {
    const target = await person();
    const replies = await Promise.all([1, 2].map(() => api.patch(`/api/admin/users/${target.id}`, admin.token, { title: 'One change only' })));
    expect(replies.map((reply) => reply.status)).toEqual([200, 200]);
    expect((await currentAccount(target.id)).title).toBe('One change only');
    expect(await eventsFor(target.id)).toEqual([expect.objectContaining({ action: 'account.profile_changed', changes: { fields: ['title'] } })]);
  });
});

describe('no-op, invalid and denied writes', () => {
  it.each([true, false])('does not rewrite rows, revoke sessions, broadcast or log no-ops (active=%s)', async (active) => {
    const target = await person();
    if (!active) await db.query('update users set is_active = false where id = $1', [target.id]);
    const before = await accountSnapshot();
    const version = await db.one('select xmin::text as row_version from users where id = $1', [target.id]);
    const broadcast = vi.spyOn(running.hub, 'broadcast');
    const disconnect = vi.spyOn(running.hub, 'disconnectUser');
    const forget = vi.spyOn(tokens, 'forgetUser');
    for (const input of [{}, { name: target.name, title: '', role: 'member', isActive: active }, { arbitrary: 'ignored' }]) {
      status(await api.patch(`/api/admin/users/${target.id}`, admin.token, input), 200);
    }
    expect(isDeepStrictEqual(await accountSnapshot(), before), 'No-op data and audit are unchanged, including sessions').toBe(true);
    expect(await db.one('select xmin::text as row_version from users where id = $1', [target.id])).toEqual(version);
    expect(broadcast.mock.calls.length + disconnect.mock.calls.length + forget.mock.calls.length).toBe(0);
  });

  it('leaves data/history untouched on member/anonymous, self, demo, malformed, missing and duplicate writes', async () => {
    const target = await person();
    const demo = await person('member', true);
    const before = await accountSnapshot();
    for (const token of [member.token, undefined]) {
      const code = token ? 403 : 401;
      status(await api.post('/api/admin/users', token, { name: 'Denied Create', email: 'denied@company.test', role: 'admin' }), code);
      status(await api.patch(`/api/admin/users/${target.id}`, token, { role: 'admin', name: 'Denied Rename' }), code);
      status(await api.post(`/api/admin/users/${target.id}/reset-password`, token), code);
    }
    for (const input of [{ role: 'member' }, { isActive: false }]) status(await api.patch(`/api/admin/users/${admin.id}`, admin.token, input), 403);
    status(await api.post(`/api/admin/users/${admin.id}/reset-password`, admin.token), 400);
    for (const input of [{ role: 'admin' }, { isActive: false }, { name: 'Changed Demo' }, { title: 'Changed Demo' }]) {
      status(await api.patch(`/api/admin/users/${demo.id}`, admin.token, input), 403);
    }
    status(await api.post(`/api/admin/users/${demo.id}/reset-password`, admin.token), 403);
    for (const input of [{ name: 'x' }, { title: 'x'.repeat(61) }, { role: 'owner' }, { isActive: 'true' }]) {
      status(await api.patch(`/api/admin/users/${target.id}`, admin.token, input), 400);
    }
    status(await api.patch('/api/admin/users/999999999', admin.token, { title: 'Missing' }), 404);
    status(await api.post('/api/admin/users/999999999/reset-password', admin.token), 404);
    status(await api.post('/api/admin/users', admin.token, { name: 'Duplicate', email: target.email, role: 'member' }), 409);
    expect(isDeepStrictEqual(await accountSnapshot(), before)).toBe(true);
  });

  it('rechecks the actor role from the database under the existing mutation lock, not a warm cached role', async () => {
    const actor = await person('admin');
    const target = await person();
    status(await api.get('/api/admin/permissions', actor.token), 200);
    // Test-only direct write leaves a deliberately warm cache, so only the locked write gate can catch it.
    await db.query("update users set role = 'member' where id = $1", [actor.id]);
    const before = await accountSnapshot();
    status(await api.patch(`/api/admin/users/${target.id}`, actor.token, { role: 'admin' }), 403);
    expect(isDeepStrictEqual(await accountSnapshot(), before)).toBe(true);
    tokens.forgetUser(actor.id);
  });
});

describe('real audit-insert failure rolls back the entire account transaction', () => {
  it.each([
    { operation: 'create', action: 'account.created' },
    { operation: 'role', action: 'account.role_changed' },
    { operation: 'activate', action: 'account.activated' },
    { operation: 'deactivate', action: 'account.deactivated' },
    { operation: 'profile', action: 'account.profile_changed' },
    { operation: 'reset', action: 'account.password_reset' },
    { operation: 'mixed-final-event', action: 'account.profile_changed' },
  ] as const)('$operation: a PostgreSQL CHECK failure rolls back data, earlier events and revocation', async ({ operation, action }) => {
    const target = await person();
    const second = await signIn(target);
    if (operation === 'activate') {
      await db.query('update users set is_active = false where id = $1', [target.id]);
      tokens.forgetUser(target.id);
    } else {
      for (const token of [target.token, second]) status(await api.get('/api/auth/me', token), 200);
    }
    if (operation === 'deactivate' || operation === 'mixed-final-event') {
      status(await api.post('/api/scheduled', target.token, {
        channelId: general, body: 'Must remain pending after rollback', sendAt: new Date(Date.now() + 3_600_000).toISOString(),
      }), 201);
    }
    const before = await accountSnapshot();
    // NOT VALID skips old rows, but PostgreSQL enforces this test-owned constraint on each new insert.
    // The action comes only from the closed literals above; no SQL/request/persistence mocks are used.
    await db.query(`alter table admin_account_audit add constraint isolated_audit_failure check (action <> '${action}') not valid`);
    const forget = vi.spyOn(tokens, 'forgetUser');
    const disconnect = vi.spyOn(running.hub, 'disconnectUser');
    const broadcast = vi.spyOn(running.hub, 'broadcast');
    vi.spyOn(console, 'error').mockImplementation(() => undefined); // Expected generic server error, no database details printed.
    try {
      let reply: Reply;
      if (operation === 'create') {
        reply = await api.post('/api/admin/users', admin.token, { name: 'Rolled Back Create', email: `rollback-${++sequence}@company.test`, role: 'member' });
      } else if (operation === 'reset') {
        reply = await api.post(`/api/admin/users/${target.id}/reset-password`, admin.token);
      } else {
        const changes = operation === 'role' ? { role: 'admin' }
          : operation === 'activate' ? { isActive: true }
            : operation === 'deactivate' ? { isActive: false }
              : operation === 'profile' ? { name: 'Rolled Back Profile', title: 'Not committed' }
                : { role: 'admin', isActive: false, name: 'Rolled Back Mixed', title: 'Not committed' };
        reply = await api.patch(`/api/admin/users/${target.id}`, admin.token, changes);
      }
      status(reply, 500);
      expect(reply.body.error?.code).toBe('server_error');
      expect(Boolean(reply.body.temporaryPassword)).toBe(false);
      expect(isDeepStrictEqual(await accountSnapshot(), before), 'Account, memberships, scheduled work, sessions and ALL events rolled back').toBe(true);
      expect(forget.mock.calls.length + disconnect.mock.calls.length + broadcast.mock.calls.length).toBe(0);
      for (const token of [target.token, second]) status(await api.get('/api/auth/me', token), operation === 'activate' ? 401 : 200);
    } finally {
      await db.query('alter table admin_account_audit drop constraint isolated_audit_failure');
    }
  });
});

describe('admin read/write access after committed revocation and role/status changes', () => {
  it.each(['demoted', 'deactivated', 'reset', 'logged-out'] as const)('blocks a warmed %s admin and leaves unrelated sessions working', async (state) => {
    const actor = await person('admin');
    const target = await person();
    for (const path of READ_PATHS) status(await api.get(path, actor.token), 200);
    if (state === 'demoted') status(await api.patch(`/api/admin/users/${actor.id}`, admin.token, { role: 'member' }), 200);
    if (state === 'deactivated') status(await api.patch(`/api/admin/users/${actor.id}`, admin.token, { isActive: false }), 200);
    if (state === 'reset') status(await api.post(`/api/admin/users/${actor.id}/reset-password`, admin.token), 200);
    if (state === 'logged-out') status(await api.post('/api/auth/logout', actor.token), 204);
    const before = await accountSnapshot();
    const code = state === 'demoted' ? 403 : 401;
    for (const path of READ_PATHS) status(await api.get(path, actor.token), code);
    status(await api.patch(`/api/admin/users/${target.id}`, actor.token, { role: 'admin' }), code);
    status(await api.post(`/api/admin/users/${target.id}/reset-password`, actor.token), code);
    expect(isDeepStrictEqual(await accountSnapshot(), before)).toBe(true);
    for (const path of READ_PATHS) status(await api.get(path, admin.token), 200);
  });
});

describe('bounded, stable, filtered exclusive-id pagination', () => {
  it('defaults to 25, caps at 100 and walks without duplicates/gaps while new rows arrive', async () => {
    const target = await person();
    for (let i = 0; i < 105; i++) status(await api.patch(`/api/admin/users/${target.id}`, admin.token, { title: `Paging ${i}` }), 200);
    const expected = (await db.many<{ id: number }>('select id from admin_account_audit order by id desc')).map((row) => row.id);
    const defaults = await auditPage('');
    expect(defaults.events.map((event) => event.id)).toEqual(expected.slice(0, 25));
    expect(defaults.nextCursor).toBe(expected[24]);
    expect((await auditPage('limit=100')).events).toHaveLength(100);
    const first = await auditPage('limit=17');
    expect(first.events.map((event) => event.id)).toEqual(expected.slice(0, 17));
    status(await api.patch(`/api/admin/users/${target.id}`, admin.token, { title: 'Inserted between pages' }), 200);
    const seen = first.events.map((event) => event.id);
    let cursor = first.nextCursor;
    while (cursor !== null) {
      const page = await auditPage(`limit=17&before=${cursor}`);
      expect(page.events.every((event) => event.id < cursor!)).toBe(true);
      seen.push(...page.events.map((event) => event.id));
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(seen.length);
    expect(await auditPage('before=1')).toEqual({ events: [], nextCursor: null });
    expect((await auditPage(`before=${Number.MAX_SAFE_INTEGER}&limit=1`)).events).toHaveLength(1);
  });

  it('filters before applying the limit and remains stable when a new matching action arrives', async () => {
    const target = await person();
    for (const role of ['admin', 'member', 'admin', 'member'] as const) status(await api.patch(`/api/admin/users/${target.id}`, admin.token, { role }), 200);
    const expected = (await db.many<{ id: number }>("select id from admin_account_audit where action = 'account.role_changed' order by id desc")).map((row) => row.id);
    const first = await auditPage('action=account.role_changed&limit=2');
    expect(first.events.map((event) => event.id)).toEqual(expected.slice(0, 2));
    status(await api.patch(`/api/admin/users/${target.id}`, admin.token, { role: 'admin' }), 200);
    const seen = first.events.map((event) => event.id);
    let cursor = first.nextCursor;
    while (cursor !== null) {
      const page = await auditPage(`action=account.role_changed&limit=2&before=${cursor}`);
      expect(page.events.every((event) => event.action === 'account.role_changed' && event.id < cursor!)).toBe(true);
      seen.push(...page.events.map((event) => event.id));
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(expected);
    for (const action of ADMIN_AUDIT_ACTIONS) {
      const page = await auditPage(`action=${action}&limit=100`);
      expect(page.events.every((event) => event.action === action)).toBe(true);
    }
  });

  it.each([
    'before=0', 'before=-1', 'before=1.5', 'before=1e3', 'before=', 'before=9007199254740992',
    'before=1&before=2', 'before=%20', 'limit=0', 'limit=-1', 'limit=101', 'limit=1.5',
    'limit=', 'limit=1&limit=2', 'action=unknown.action', 'action=', 'action=account.created&action=account.activated',
    'action=ACCOUNT.CREATED', 'unexpected=value',
  ])('rejects invalid query %s with no data/history change', async (query) => {
    const before = await auditRows();
    status(await api.get(`/api/admin/audit?${query}`, admin.token), 400);
    expect(isDeepStrictEqual(await auditRows(), before)).toBe(true);
  });
});

describe('read-only audit API, bounded storage and identity lifetime', () => {
  it.each(['post', 'put', 'patch', 'del'] as const)('has no %s audit endpoint, for either the collection or a row', async (method) => {
    const id = (await auditPage('limit=1')).events[0]!.id;
    const before = await accountSnapshot();
    for (const path of ['/api/admin/audit', `/api/admin/audit/${id}`]) {
      status(await api[method](path, admin.token), 404);
      status(await api[method](path, member.token), 403);
      status(await api[method](path), 401);
    }
    expect(isDeepStrictEqual(await accountSnapshot(), before)).toBe(true);
  });

  it.each([
    { action: 'unrecognized', from: null, to: null, activeFrom: null, activeTo: null, fields: [] },
    { action: 'account.role_changed', from: 'member', to: 'member', activeFrom: null, activeTo: null, fields: [] },
    { action: 'account.role_changed', from: 'member', to: 'owner', activeFrom: null, activeTo: null, fields: [] },
    { action: 'account.activated', from: null, to: null, activeFrom: true, activeTo: false, fields: [] },
    { action: 'account.activated', from: null, to: null, activeFrom: null, activeTo: null, fields: [] },
    { action: 'account.profile_changed', from: null, to: null, activeFrom: null, activeTo: null, fields: ['email'] },
    { action: 'account.profile_changed', from: null, to: null, activeFrom: null, activeTo: null, fields: ['name', 'name'] },
    { action: 'account.password_reset', from: null, to: null, activeFrom: null, activeTo: null, fields: ['title'] },
  ])('the database rejects a non-allowlisted $action change shape', async (input) => {
    const before = await auditCount();
    let rejected = false;
    try {
      await db.query(`insert into admin_account_audit
        (action, actor_id, actor_name, target_id, target_name, role_from, role_to, active_from, active_to, profile_fields)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [input.action, admin.id, admin.name, member.id, member.name, input.from, input.to, input.activeFrom, input.activeTo, input.fields]);
    } catch (error) { rejected = (error as { code?: string }).code === '23514'; }
    expect(rejected).toBe(true);
    expect(await auditCount()).toBe(before);
  });

  it('the database bounds name snapshots independently of HTTP validation', async () => {
    const before = await auditCount();
    for (const name of ['', 'x'.repeat(61)]) {
      let rejected = false;
      try {
        await db.query(`insert into admin_account_audit (action, actor_id, actor_name, target_id, target_name)
          values ('account.password_reset', $1, $2, $3, $4)`, [admin.id, name, member.id, member.name]);
      } catch (error) { rejected = (error as { code?: string }).code === '23514'; }
      expect(rejected).toBe(true);
    }
    expect(await auditCount()).toBe(before);
  });

  it('keeps audit snapshots with null identities after deletion of ONLY two new throwaway fixtures', async () => {
    const actor = await person('admin');
    const target = await person();
    status(await api.patch(`/api/admin/users/${target.id}`, actor.token, { title: 'FK fixture' }), 200);
    const event = (await eventsFor(target.id))[0]!;
    // This database was newly created and cluster-identity checked above. These two fixtures have
    // no message/channel ownership. No real account, existing workspace or reset is touched.
    expect((await db.one<{ name: string }>('select current_database() as name'))?.name).toBe(DATABASE_NAME);
    await db.query('delete from users where id = any($1::bigint[])', [[actor.id, target.id]]);
    const retained = (await allEvents()).find((item) => item.id === event.id);
    expect(retained).toEqual({ ...event, actorId: null, targetId: null });
    const fks = await db.many<{ confdeltype: string }>(`select confdeltype from pg_constraint
      where conrelid = 'admin_account_audit'::regclass and contype = 'f'`);
    expect(fks.map((row) => row.confdeltype)).toEqual(['n', 'n']); // SET NULL, not DELETE CASCADE.
  });

  it('contains only the explicit safe DTO/storage fields and no captured secrets', async () => {
    await expectNoSecrets();
  });
});

describe('unchanged privacy and resource-owner boundaries in the real app', () => {
  const conversations: { kind: 'private' | 'dm' | 'group'; id: number; messageId: number; fileId: number; marker: string }[] = [];
  let adminSocket: Socket;
  let outsiderSocket: Socket;
  let beforeAudit: number;
  beforeAll(async () => {
    beforeAudit = await auditCount();
    adminSocket = await Socket.open(running.port, admin.token);
    outsiderSocket = await Socket.open(running.port, outsider.token);
    const third = await person();
    for (const kind of ['private', 'dm', 'group'] as const) {
      const created = kind === 'private'
        ? await api.post('/api/channels', member.token, { name: 'policy-private', visibility: 'private', memberIds: [peer.id] })
        : await api.post('/api/dms', member.token, { userIds: kind === 'dm' ? [peer.id] : [peer.id, third.id] });
      status(created, kind === 'private' ? 201 : 200);
      const id: number = created.body.channel.id;
      const marker = `privateauditmarker${kind}`;
      secrets.push(marker);
      const form = new FormData();
      form.append('file', new Blob([marker], { type: 'text/plain' }), `${kind}-private.txt`);
      const uploaded = await api.post(`/api/channels/${id}/files`, member.token, form);
      status(uploaded, 201);
      const fileId: number = uploaded.body.file.id;
      const message = await api.post(`/api/channels/${id}/messages`, member.token, { body: marker, fileIds: [fileId] });
      status(message, 201);
      conversations.push({ kind, id, messageId: message.body.message.id, fileId, marker });
    }
  });
  afterAll(async () => {
    adminSocket?.close(); outsiderSocket?.close();
    if (adminSocket) await adminSocket.waitClosed();
    if (outsiderSocket) await outsiderSocket.waitClosed();
  });

  it.each(['private', 'dm', 'group'] as const)('does not give admins/outsiders read, search, file, edit, export or live access to an unjoined %s', async (kind) => {
    const c = conversations.find((item) => item.kind === kind)!;
    status(await api.get(`/api/channels/${c.id}/messages`, member.token), 200);
    const before = await db.one('select * from messages where id = $1', [c.messageId]);
    for (const who of [admin, outsider]) {
      for (const path of [`/api/channels/${c.id}`, `/api/channels/${c.id}/members`, `/api/channels/${c.id}/messages`, `/api/channels/${c.id}/files`, `/api/messages/${c.messageId}`, `/api/files/${c.fileId}`]) {
        status(await api.get(path, who.token), 404);
      }
      status(await api.patch(`/api/messages/${c.messageId}`, who.token, { body: 'Not allowed' }), 404);
      status(await api.del(`/api/messages/${c.messageId}`, who.token), 404);
      const boot = await api.get('/api/bootstrap', who.token);
      status(boot, 200);
      expect(boot.body.channels.some((channel: { id: number }) => channel.id === c.id)).toBe(false);
      const signed = boot.body.fileToken.token as string;
      status(await api.get(`/api/files/${c.fileId}?token=${encodeURIComponent(signed)}`), 404);
      for (const type of ['messages', 'files']) {
        const search = await api.get(`/api/search?q=${c.marker}&type=${type}`, who.token);
        status(search, 200);
        expect(search.body.total).toBe(0);
      }
    }
    for (const format of ['csv', 'pdf']) status(await api.get(`/api/admin/channels/${c.id}/export?format=${format}`, admin.token), kind === 'private' ? 403 : 404);
    expect(isDeepStrictEqual(await db.one('select * from messages where id = $1', [c.messageId]), before)).toBe(true);
    for (const socket of [adminSocket, outsiderSocket]) {
      await socket.sync();
      expect(socket.all('message.created').some((event) => event.message.channelId === c.id)).toBe(false);
      expect(socket.all('channel.joined').some((event) => event.channel.id === c.id)).toBe(false);
    }
    expect(await auditCount()).toBe(beforeAudit);
  });

  it('permits admin archive/restore of an unjoined private channel without granting content access or creating audit events', async () => {
    const c = conversations.find((item) => item.kind === 'private')!;
    const listed = await api.get('/api/admin/channels', admin.token);
    status(listed, 200);
    expect(listed.body.channels.find((channel: { id: number }) => channel.id === c.id)?.canRead).toBe(false);
    expect(listed.body.channels.every((channel: { kind: string }) => channel.kind === 'channel')).toBe(true);
    status(await api.post(`/api/admin/channels/${c.id}/archive`, admin.token), 200);
    expect((await db.one<{ archived_at: Date | null }>('select archived_at from channels where id = $1', [c.id]))?.archived_at).not.toBeNull();
    status(await api.get(`/api/channels/${c.id}/messages`, admin.token), 404);
    status(await api.post(`/api/admin/channels/${c.id}/unarchive`, admin.token), 200);
    expect((await db.one<{ archived_at: Date | null }>('select archived_at from channels where id = $1', [c.id]))?.archived_at).toBeNull();
    // Joining by invitation grants ordinary content access, not an admin override.
    status(await api.post(`/api/channels/${c.id}/members`, member.token, { userIds: [admin.id] }), 200);
    status(await api.get(`/api/admin/channels/${c.id}/export?format=csv`, admin.token), 200);
    status(await api.get(`/api/files/${c.fileId}`, admin.token), 200);
    status(await api.del(`/api/channels/${c.id}/members/${admin.id}`, member.token), 204);
    status(await api.get(`/api/admin/channels/${c.id}/export?format=csv`, admin.token), 403);
    expect(await auditCount()).toBe(beforeAudit);
  });

  it('keeps creator/member management boundaries and author-only edits, with scoped admin deletion', async () => {
    const created = await api.post('/api/channels', member.token, { name: 'policy-public', visibility: 'public', memberIds: [peer.id] });
    status(created, 201);
    const id: number = created.body.channel.id;
    status(await api.patch(`/api/channels/${id}`, peer.token, { name: 'denied-name' }), 403);
    status(await api.patch(`/api/channels/${id}`, admin.token, { name: 'denied-unjoined-admin' }), 403);
    status(await api.patch(`/api/channels/${id}`, peer.token, { topic: 'Any joined member' }), 200);
    status(await api.patch(`/api/channels/${id}`, member.token, { name: 'creator-renamed' }), 200);
    status(await api.post(`/api/channels/${general}/archive`, admin.token), 403);
    const sent = await api.post(`/api/channels/${id}/messages`, member.token, { body: 'Author-owned text' });
    status(sent, 201);
    const messageId: number = sent.body.message.id;
    for (const who of [peer, admin]) status(await api.patch(`/api/messages/${messageId}`, who.token, { body: 'Not the author' }), 403);
    status(await api.del(`/api/messages/${messageId}`, peer.token), 403);
    expect((await db.one<{ body: string }>('select body from messages where id = $1', [messageId]))?.body).toBe('Author-owned text');
    status(await api.patch(`/api/messages/${messageId}`, member.token, { body: 'Author edited' }), 200);
    status(await api.post(`/api/channels/${id}/messages`, peer.token, { body: 'Keep the thread', threadRootId: messageId }), 201);
    status(await api.del(`/api/messages/${messageId}`, admin.token), 200); // Readable public channel; retains the thread root.
    const tombstone = await db.one<{ body: string; deleted_at: Date | null }>('select body, deleted_at from messages where id = $1', [messageId]);
    expect(tombstone?.body === '' && tombstone.deleted_at !== null).toBe(true);
    expect(await auditCount()).toBe(beforeAudit);
  });

  it('allows member announcement replies, but only admins may create/post announcements', async () => {
    status(await api.post('/api/channels', member.token, { name: 'denied-announcement', visibility: 'public', isAnnouncement: true }), 403);
    const created = await api.post('/api/channels', admin.token, { name: 'policy-announcement', visibility: 'public', isAnnouncement: true, memberIds: [member.id] });
    status(created, 201);
    const id: number = created.body.channel.id;
    status(await api.post(`/api/channels/${id}/messages`, member.token, { body: 'Denied top-level' }), 403);
    const sent = await api.post(`/api/channels/${id}/messages`, admin.token, { body: 'Allowed announcement' });
    status(sent, 201);
    status(await api.post(`/api/channels/${id}/messages`, member.token, { body: 'Allowed reply', threadRootId: sent.body.message.id }), 201);
    expect(await auditCount()).toBe(beforeAudit);
  });

  it('does not let a participant admin override the meeting organizer or an outsider admin see the invitation', async () => {
    const participantAdmin = await person('admin');
    const dm = await api.post('/api/dms', member.token, { userIds: [participantAdmin.id] });
    status(dm, 200);
    const invited = await api.post('/api/meetings', member.token, {
      channelId: dm.body.channel.id, title: 'Organizer controlled', kind: 'voice', timeZone: 'Asia/Kolkata',
      startsAt: new Date(Date.now() + 3_600_000).toISOString(), endsAt: new Date(Date.now() + 7_200_000).toISOString(),
    });
    status(invited, 201);
    const id: string = invited.body.meeting.id;
    const before = await db.one('select * from meetings where id = $1', [id]);
    for (const who of [participantAdmin, admin]) {
      const code = who === participantAdmin ? 403 : 404;
      status(await api.patch(`/api/meetings/${id}`, who.token, { title: 'Denied override' }), code);
      status(await api.post(`/api/meetings/${id}/cancel`, who.token), code);
    }
    status(await api.get(`/api/meetings/${id}/calendar`, admin.token), 404);
    expect(isDeepStrictEqual(await db.one('select * from meetings where id = $1', [id]), before)).toBe(true);
    status(await api.patch(`/api/meetings/${id}`, member.token, { title: 'Organizer updated' }), 200);
    status(await api.post(`/api/meetings/${id}/cancel`, member.token), 200);
    expect((await db.one<{ status: string }>('select status from meetings where id = $1', [id]))?.status).toBe('cancelled');
    expect(await auditCount()).toBe(beforeAudit);
  });
});

describe('durable app restart', () => {
  it('preserves all audit rows, original timestamps, account state and ledger without backfill on restart', async () => {
    const stored = await auditRows();
    const events = await allEvents();
    const ledger = await db.many('select * from schema_migrations order by version');
    const account = await currentAccount(admin.id);
    expect(stored.length).toBeGreaterThan(100);
    await running.close();
    running = await start(config, () => undefined);
    api = makeApi(`http://127.0.0.1:${running.port}`);
    expect(isDeepStrictEqual(await auditRows(), stored)).toBe(true);
    expect(await allEvents()).toEqual(events);
    expect(await db.many('select * from schema_migrations order by version')).toEqual(ledger);
    expect(isDeepStrictEqual(await currentAccount(admin.id), account)).toBe(true);
    for (const path of READ_PATHS) status(await api.get(path, admin.token), 200);
    await expectNoSecrets();
    const actions = new Set(events.map((event) => event.action));
    expect([...actions].sort()).toEqual([...ADMIN_AUDIT_ACTIONS].sort() satisfies AdminAuditAction[]);
  });
});
