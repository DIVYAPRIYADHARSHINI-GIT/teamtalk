// UNRUN source/denial regressions for the parent serial suite. No successful reset in this file.
// Each reset request is guarded so even a regression cannot reach seed locks or destructive SQL.
// Real local PG and real authorization; only transaction timing and the fail-closed safety guard vary.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Role } from '../src/api.ts';
import { start, type Running } from '../src/app.ts';
import { hashPassword } from '../src/auth/password.ts';
import { authenticate, createSession } from '../src/auth/tokens.ts';
import { loadConfig } from '../src/config.ts';
import * as database from '../src/db.ts';
import type { Db } from '../src/db.ts';
import { stopScheduler } from '../src/services/scheduler.ts';
import { createUser } from '../src/services/users.ts';
import { DATABASE_URL, makeApi, testPassword, type Api, type Reply } from './helpers.ts';

const { db } = database;
const DATABASE_NAME = 'teamtalk_admin_reset_denial_test';
const ACCOUNT_GATE = 727_408;
type Person = { id: number; token: string; sessionId: string };
let running: Running | undefined;
let api: Api;
let admin: Person;
let member: Person;
let sequence = 0;

function status(reply: Reply, expected: number): void { expect(reply.status).toBe(expected); }
function denied(reply: Reply, expected: number): void {
  status(reply, expected);
  expect(Object.keys(reply.body)).toEqual(['error']);
}
async function safeDatabaseStep<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    throw new Error(`Isolated reset-denial database operation failed (${typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'unavailable'}); details withheld`);
  }
}
async function person(role: Role = 'member'): Promise<Person> {
  const n = ++sequence;
  const passwordHash = await hashPassword(testPassword());
  const created = await safeDatabaseStep(() => database.tx((t) => createUser(t, {
    name: `Reset Denial Person ${n}`, email: `reset-denial-${n}@company.test`, role, password: '', passwordHash,
  })));
  const session = await createSession(created.user.id, 'isolated reset denial fixture');
  const actor = await authenticate(session.token);
  if (!actor) throw new Error('Reset denial fixture did not authenticate');
  return { id: actor.id, token: session.token, sessionId: actor.sessionId };
}
async function snapshot(): Promise<Record<string, unknown[]>> {
  const rows: Record<string, unknown[]> = {};
  for (const table of ['users', 'sessions', 'channels', 'channel_members', 'messages', 'files', 'admin_account_audit', 'schema_migrations']) {
    // Closed table names in a brand-new test database. Never print credential-containing snapshots.
    rows[table] = (await db.many<{ row: unknown }>(`select to_jsonb(r) as row from ${table} r order by to_jsonb(r)::text`)).map((r) => r.row);
  }
  return rows;
}
function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Reset denial transaction was not reached')), 5000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

/** Only authorization statements may reach PG. A broken guard fails the test WITHOUT resetting data. */
function guardedResetTransaction(pause = true) {
  const entered = signal(); const released = signal();
  if (!pause) released.resolve();
  const original = database.tx;
  const steps: string[] = [];
  let blocked = false;
  const check = (sql: string, params: unknown[]) => {
    if (/^set transaction isolation level read committed$/i.test(sql)) { steps.push('isolation'); return; }
    if (/^select pg_advisory_xact_lock\(\$1\)$/i.test(sql) && params[0] === ACCOUNT_GATE) { steps.push('account gate'); return; }
    if (/^select .+ from users where id = \$1 for update$/i.test(sql)) { steps.push('current user'); return; }
    if (/^select expires_at from sessions where id = \$1 and user_id = \$2 and revoked_at is null for update$/i.test(sql)) { steps.push('current session'); return; }
    blocked = true;
    throw new Error('Reset denial safety guard blocked non-authorization work');
  };
  const spy = vi.spyOn(database, 'tx').mockImplementationOnce(async (fn) => {
    entered.resolve();
    await released.promise;
    return original((t) => fn({
      ...t,
      query: (sql, params = []) => { check(sql, params); return t.query(sql, params); },
      one: (sql, params = []) => { check(sql, params); return t.one(sql, params); },
      many: (sql, params = []) => { check(sql, params); return t.many(sql, params); },
    } as Db));
  });
  return {
    entered: entered.promise, release: released.resolve, restore: () => spy.mockRestore(),
    steps, wasBlocked: () => blocked, wasEntered: () => spy.mock.calls.length !== 0,
  };
}

beforeAll(async () => {
  const url = new URL(DATABASE_URL); // Only the random credentials supplied by global setup.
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
      await control.query(`create database ${DATABASE_NAME}`); // No reuse, drop, truncate or audit cleanup.
    } finally { await control.end(); }
  });
  url.pathname = `/${DATABASE_NAME}`;
  const config = loadConfig({
    NODE_ENV: 'test', PORT: '0', LISTEN_HOST: '127.0.0.1', DATABASE_URL: url.toString(), JWT_SECRET: testPassword(),
    DEMO_MODE: 'true', SEED_DEMO: 'false', ALLOW_SIGNUP: 'false', EMAIL_PROVIDER: 'disabled',
    FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false',
    CALLS_ENABLED: 'false', CALL_STUN_URLS: '', CALL_TURN_URLS: '',
  });
  expect(config.purgeUnusedUploads).toBe(false);
  expect(config.employeeAuth.verificationMethod).toBe('otp');
  expect(config.seedDemo).toBe(false);
  running = await start(config, () => undefined);
  stopScheduler();
  api = makeApi(`http://127.0.0.1:${running.port}`);
  expect((await db.one<{ name: string }>('select current_database() as name'))?.name).toBe(DATABASE_NAME);
  admin = await person('admin'); member = await person();
  // Nonempty audit/content canaries must survive every denial; never clear history to test this.
  status(await api.patch(`/api/admin/users/${member.id}`, admin.token, { title: 'Preserved audit canary' }), 200);
  const general = (await db.one<{ id: number }>("select id from channels where name = 'general'"))!.id;
  const form = new FormData();
  form.append('file', new Blob(['Preserved synthetic file'], { type: 'text/plain' }), 'reset-denial-canary.txt');
  const uploaded = await api.post(`/api/channels/${general}/files`, member.token, form);
  status(uploaded, 201);
  status(await api.post(`/api/channels/${general}/messages`, member.token, { body: 'Preserved synthetic message', fileIds: [uploaded.body.file.id] }), 201);
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await running?.close(); }); // Global setup owns this throwaway cluster's lifetime.

describe('demo reset actor authorization, source and DENIAL ONLY', () => {
  it('passes the actual HTTP actor and rechecks it after preparation, before seed/table locks', () => {
    const routes = readFileSync(new URL('../src/routes/admin.ts', import.meta.url), 'utf8');
    expect(routes).toMatch(/resetDemo\(undefined,\s*me\(req\)\)/);
    const source = readFileSync(new URL('../src/services/seed.ts', import.meta.url), 'utf8');
    const reset = source.slice(source.indexOf('export async function resetDemo('), source.indexOf('export async function syncDemoCredentials('));
    const prepare = reset.indexOf('await prepare()');
    const transaction = reset.indexOf('return tx(');
    const authorize = reset.indexOf('await lockAdminMutation(t, actor)');
    const seedLock = reset.indexOf('[SEED_LOCK]');
    const tableLock = reset.indexOf('`truncate table');
    expect(prepare).toBeGreaterThan(0);
    expect(transaction).toBeGreaterThan(prepare);
    expect(authorize).toBeGreaterThan(transaction);
    expect(seedLock).toBeGreaterThan(authorize);
    expect(tableLock).toBeGreaterThan(seedLock);
  });

  it('denies member and anonymous requests without starting a reset transaction or changing history', async () => {
    const before = await snapshot();
    for (const token of [member.token, undefined]) {
      const guard = guardedResetTransaction(false);
      try {
        denied(await api.post('/api/admin/demo/reset', token), token ? 403 : 401);
        expect(guard.wasEntered()).toBe(false);
        expect(guard.wasBlocked()).toBe(false);
      } finally { guard.release(); guard.restore(); }
    }
    expect(isDeepStrictEqual(await snapshot(), before), 'All fixture rows, sessions and audit history survive denial').toBe(true);
  });

  it.each(['demoted', 'deactivated', 'revoked', 'expired'] as const)('denies a %s actor captured before delayed preparation, without ever acquiring a seed/table lock', async (loss) => {
    const actor = await person('admin');
    status(await api.get('/api/admin/permissions', actor.token), 200);
    const guard = guardedResetTransaction();
    const request = api.post('/api/admin/demo/reset', actor.token);
    let before: Record<string, unknown[]> | undefined;
    try {
      // Reaching this point means HTTP middleware admitted the request and real prepare() finished.
      await within(guard.entered);
      if (loss === 'demoted') status(await api.patch(`/api/admin/users/${actor.id}`, admin.token, { role: 'member' }), 200);
      if (loss === 'deactivated') status(await api.patch(`/api/admin/users/${actor.id}`, admin.token, { isActive: false }), 200);
      if (loss === 'revoked') status(await api.post('/api/auth/logout', actor.token), 204);
      if (loss === 'expired') await db.query("update sessions set expires_at = now() - interval '1 minute' where id = $1", [actor.sessionId]);
      before = await snapshot();
    } finally {
      guard.release();
      try { await request; } finally { guard.restore(); }
    }
    denied(await request, loss === 'demoted' ? 403 : 401);
    expect(guard.wasBlocked(), 'Authorization itself rejected before any seed/table statement was attempted').toBe(false);
    expect(guard.steps.slice(0, 3)).toEqual(['isolation', 'account gate', 'current user']);
    if (loss !== 'deactivated') expect(guard.steps[3]).toBe('current session');
    expect(before !== undefined && isDeepStrictEqual(await snapshot(), before), 'Denied reset leaves all fixture data and nonempty audit history intact').toBe(true);
    expect((await db.one<{ n: number }>('select count(*) as n from admin_account_audit'))!.n).toBeGreaterThan(0);
    status(await api.get('/api/admin/permissions', admin.token), 200);
  });
});
