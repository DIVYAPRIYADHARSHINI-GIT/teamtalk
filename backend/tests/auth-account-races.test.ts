// Deterministic HTTP/PostgreSQL regressions for account-mutation authorization and password races.
// Gates pause real operations, never replace password verification or database locking with fakes.
// Secrets remain in memory: assertions/diagnostics contain only statuses, counts and booleans.
import { randomBytes, scryptSync } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { start, type Running } from '../src/app.ts';
import { employeeMayAuthenticate } from '../src/auth/employee-policy.ts';
import * as passwords from '../src/auth/password.ts';
import * as tokens from '../src/auth/tokens.ts';
import { loadConfig } from '../src/config.ts';
import * as database from '../src/db.ts';
import type { Db } from '../src/db.ts';
import { HttpError } from '../src/http.ts';
import { createUser } from '../src/services/users.ts';
import * as users from '../src/services/users.ts';
import { DATABASE_URL, makeApi, testPassword, type Api, type Reply } from './helpers.ts';

const { db } = database;
const DOMAINS = ['company.test'];
let running: Running | undefined;
let api: Api;
let sequence = 0;
let fixtureIds: number[] = [];
type Account = { id: number; email: string; password: string; token: string; sessionId: string };

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function reached(promise: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Test synchronization point was not reached')), 5000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

type Gate = { entered: Promise<void>; release: () => void; restore: () => void };

function pauseVerification(password: string): Gate {
  const entered = signal();
  const release = signal();
  const original = passwords.verifyPassword;
  let paused = false;
  const spy = vi.spyOn(passwords, 'verifyPassword').mockImplementation(async (input, hash) => {
    const ok = await original(input, hash);
    if (input === password && !paused) {
      paused = true;
      entered.resolve();
      await release.promise;
    }
    return ok;
  });
  return { entered: entered.promise, release: release.resolve, restore: () => spy.mockRestore() };
}

function pauseHashing(): Gate {
  const entered = signal();
  const release = signal();
  const original = passwords.hashPassword;
  const spy = vi.spyOn(passwords, 'hashPassword').mockImplementationOnce(async (password) => {
    const hash = await original(password);
    entered.resolve();
    await release.promise;
    return hash;
  });
  return { entered: entered.promise, release: release.resolve, restore: () => spy.mockRestore() };
}

// PATCH has no hashing await. Entering tx proves HTTP middleware already authorized this request.
// There are no scheduled messages/calls in these databases, so only this request starts a tx here.
function pauseMutation(): Gate {
  const entered = signal();
  const release = signal();
  const original = database.tx;
  const spy = vi.spyOn(database, 'tx').mockImplementationOnce(async (fn) => {
    entered.resolve();
    await release.promise;
    return original(fn);
  });
  return { entered: entered.promise, release: release.resolve, restore: () => spy.mockRestore() };
}

async function resumeAfter(gate: Gate, request: Promise<Reply>, during: () => Promise<void>): Promise<Reply> {
  try {
    await reached(gate.entered);
    await during();
  } finally {
    gate.release();
    try { await request; } finally { gate.restore(); }
  }
  return request;
}

async function boot(employee: boolean): Promise<void> {
  // Add dedicated databases inside the existing throwaway PG, without editing shared setup/helpers.
  const name = employee ? 'teamtalk_auth_races_employee' : 'teamtalk_auth_races_legacy';
  const control = new pg.Client({ connectionString: DATABASE_URL });
  await control.connect();
  try { await control.query(`create database ${name}`); } finally { await control.end(); }
  const url = new URL(DATABASE_URL);
  url.pathname = `/${name}`;
  running = await start(loadConfig({
    NODE_ENV: 'test', PORT: '0', LISTEN_HOST: '127.0.0.1',
    DATABASE_URL: url.toString(), JWT_SECRET: testPassword(),
    DEMO_MODE: 'false', SEED_DEMO: 'false', ALLOW_SIGNUP: 'true',
    EMPLOYEE_AUTH: String(employee), ALLOWED_EMAIL_DOMAINS: DOMAINS.join(','),
    INITIAL_ADMIN_EMAIL: 'owner@company.test', PUBLIC_APP_URL: 'https://app.company.test',
    EMAIL_PROVIDER: employee ? 'test' : 'disabled', EMAIL_FROM: 'verification@company.test', RESEND_API_KEY: '',
    FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false',
  }), () => undefined);
  api = makeApi(`http://127.0.0.1:${running.port}`);
}

async function account(options: {
  admin?: boolean; verified?: boolean; active?: boolean; demo?: boolean;
  outside?: boolean; weak?: boolean; session?: boolean;
} = {}): Promise<Account> {
  const n = ++sequence;
  const email = `race-${n}@${options.outside ? 'outside.test' : 'company.test'}`;
  const password = testPassword();
  const salt = randomBytes(16);
  const hash = options.weak
    ? `scrypt$512$8$1$${salt.toString('base64url')}$${scryptSync(password, salt, 64, { N: 512, r: 8, p: 1 }).toString('base64url')}`
    : await passwords.hashPassword(password);
  const created = await database.tx((t) => createUser(t, {
    name: `Race Fixture ${n}`, email, password: '', passwordHash: hash,
    role: options.admin ? 'admin' : 'member', isDemo: options.demo,
  }));
  const id = created.user.id;
  fixtureIds.push(id);
  await db.query('update users set email_verified_at = $2, is_active = $3 where id = $1',
    [id, options.verified === false ? null : new Date(), options.active !== false]);
  const session = options.session === false ? null : await tokens.createSession(id, 'isolated-auth-race-test');
  const stored = session ? await db.one<{ id: string }>('select id from sessions where user_id = $1', [id]) : undefined;
  return { id, email, password, token: session?.token ?? '', sessionId: stored?.id ?? '' };
}

async function storedHash(user: Account): Promise<string> {
  const row = await db.one<{ password_hash: string }>('select password_hash from users where id = $1', [user.id]);
  if (!row) throw new Error('Missing fixture account');
  return row.password_hash;
}

async function liveSessions(user: Account): Promise<number> {
  return (await db.one<{ n: number }>('select count(*)::int as n from sessions where user_id = $1 and revoked_at is null and expires_at > now()', [user.id]))?.n ?? -1;
}

async function eligibleAdmins(): Promise<number> {
  const rows = await db.many<{ email: string; is_demo: boolean; email_verified_at: Date | null }>(
    "select email, is_demo, email_verified_at from users where role = 'admin' and is_active");
  return rows.filter((row) => employeeMayAuthenticate(row, DOMAINS)).length;
}

const signIn = (user: Account, password = user.password) => api.post('/api/auth/login', null, { email: user.email, password });
const resetPassword = (admin: Account, target: Account) => api.post(`/api/admin/users/${target.id}/reset-password`, admin.token);
const changePassword = (user: Account, newPassword: string) => api.post('/api/auth/password', user.token, { currentPassword: user.password, newPassword });
const unavailable = () => new HttpError(503, 'unavailable', 'Simulated transaction failure.');

// Retire only this test's fixtures. No truncation/deletion, migrations, global setup or helpers change.
afterEach(async () => {
  vi.restoreAllMocks();
  if (fixtureIds.length) await db.query('update users set is_active = false where id = any($1::bigint[])', [fixtureIds]);
  fixtureIds = [];
  tokens.forgetAllSessions();
});

describe('employee account mutation serialization', () => {
  beforeAll(() => boot(true));
  afterAll(async () => { await running?.close(); running = undefined; });

  it.each([
    { label: 'unverified', options: { verified: false } },
    { label: 'outside-domain', options: { outside: true } },
    { label: 'demo', options: { demo: true } },
    { label: 'inactive', options: { active: false } },
  ])('rejects an in-flight demoted admin with an $label spare admin', async ({ options }) => {
    const a = await account({ admin: true });
    const b = await account({ admin: true });
    await account({ admin: true, session: false, ...options });
    const gate = pauseMutation();
    const late = api.patch(`/api/admin/users/${a.id}`, b.token, { role: 'member' });
    const reply = await resumeAfter(gate, late, async () => {
      expect((await api.patch(`/api/admin/users/${b.id}`, a.token, { role: 'member' })).status).toBe(200);
      expect(await eligibleAdmins()).toBe(1);
    });
    expect.soft(reply.status).toBe(403);
    expect.soft(await eligibleAdmins()).toBe(1);
    expect((await db.one<{ role: string }>('select role from users where id = $1', [a.id]))?.role).toBe('admin');
  });

  it('serializes opposing admin demotions before either can take conflicting row locks', async () => {
    const a = await account({ admin: true });
    const b = await account({ admin: true });
    await account({ admin: true, verified: false, session: false });
    const firstLocked = signal();
    const secondReachedLock = signal();
    const release = signal();
    const original = database.tx;
    const errors: string[] = [];
    let number = 0;
    const spy = vi.spyOn(database, 'tx').mockImplementation(async (fn) => {
      const order = ++number;
      let firstUserLock = true;
      try {
        return await original((t) => fn({
          ...t,
          query: async (text, params) => {
            if (order === 2 && /pg_advisory_xact_lock/.test(text)) secondReachedLock.resolve();
            return t.query(text, params);
          },
          one: async (text, params) => {
            const row = await t.one(text, params);
            if (/\bfrom users\b/i.test(text) && /for update/i.test(text) && firstUserLock) {
              firstUserLock = false;
              if (order === 1) { firstLocked.resolve(); await release.promise; }
              if (order === 2) secondReachedLock.resolve();
            }
            return row;
          },
        } as Db));
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code) errors.push(code);
        throw error;
      }
    });
    const first = api.patch(`/api/admin/users/${b.id}`, a.token, { role: 'member' });
    let second: Promise<Reply> | undefined;
    try {
      await reached(firstLocked.promise);
      second = api.patch(`/api/admin/users/${a.id}`, b.token, { role: 'member' });
      // Old code reaches its second target row; fixed code reaches the global mutation lock.
      // Only then let the first continue. This forces the old target-then-all-admins deadlock.
      await reached(secondReachedLock.promise);
    } finally {
      release.resolve();
      await Promise.all([first, second]);
      spy.mockRestore();
    }
    const replies = await Promise.all([first, second!]);
    expect.soft(replies.map((reply) => reply.status).sort()).toEqual([200, 403]);
    expect.soft(errors.includes('40P01')).toBe(false);
    expect(await eligibleAdmins()).toBe(1);
  });

  it.each(['revoked', 'expired', 'deactivated', 'unverified', 'outside-domain', 'demo'] as const)(
    'rechecks a %s actor/session inside a PATCH transaction', async (state) => {
      const actor = await account({ admin: true });
      const target = await account();
      const gate = pauseMutation();
      const request = api.patch(`/api/admin/users/${target.id}`, actor.token, { title: 'Must not be written' });
      const reply = await resumeAfter(gate, request, async () => {
        if (state === 'revoked') expect((await api.post('/api/auth/logout', actor.token)).status).toBe(204);
        if (state === 'expired') await db.query("update sessions set expires_at = now() - interval '1 second' where id = $1", [actor.sessionId]);
        if (state === 'deactivated') await db.query('update users set is_active = false where id = $1', [actor.id]);
        if (state === 'unverified') await db.query('update users set email_verified_at = null where id = $1', [actor.id]);
        if (state === 'outside-domain') await db.query('update users set email = $2 where id = $1', [actor.id, `moved-${actor.id}@outside.test`]);
        if (state === 'demo') await db.query('update users set is_demo = true where id = $1', [actor.id]);
      });
      expect.soft(reply.status).toBe(401);
      expect((await db.one<{ title: string }>('select title from users where id = $1', [target.id]))?.title === '').toBe(true);
    },
  );

  it.each(['demoted', 'revoked'] as const)('rejects a password reset by an actor %s during hashing', async (state) => {
    const admin = await account({ admin: true });
    const actor = await account({ admin: true });
    const target = await account();
    const before = await storedHash(target);
    const gate = pauseHashing();
    const reply = await resumeAfter(gate, resetPassword(actor, target), async () => {
      if (state === 'demoted') expect((await api.patch(`/api/admin/users/${actor.id}`, admin.token, { role: 'member' })).status).toBe(200);
      else expect((await api.post('/api/auth/logout', actor.token)).status).toBe(204);
    });
    expect.soft(reply.status).toBe(state === 'demoted' ? 403 : 401);
    expect.soft((await storedHash(target)) === before).toBe(true);
    expect(await liveSessions(target)).toBe(1);
  });

  it.each([false, true])('rejects a late old-password login after a completed reset (rehash=%s)', async (weak) => {
    const admin = await account({ admin: true });
    const target = await account({ weak });
    const gate = pauseVerification(target.password);
    let resetHash = '';
    let replacement = '';
    const reply = await resumeAfter(gate, signIn(target), async () => {
      const reset = await resetPassword(admin, target);
      expect(reset.status).toBe(200);
      expect(typeof reset.body.temporaryPassword === 'string').toBe(true);
      replacement = reset.body.temporaryPassword;
      resetHash = await storedHash(target);
      expect(await liveSessions(target)).toBe(0);
    });
    expect.soft(reply.status).toBe(401);
    expect.soft(Boolean(reply.body.token)).toBe(false);
    expect.soft((await storedHash(target)) === resetHash).toBe(true);
    expect.soft(await passwords.verifyPassword(replacement, await storedHash(target))).toBe(true);
    expect(await liveSessions(target)).toBe(0);
  });

  it.each([
    { state: 'deactivated', status: 403, sql: 'is_active = false' },
    { state: 'unverified', status: 403, sql: 'email_verified_at = null' },
    { state: 'outside-domain', status: 401, sql: "email = 'moved-login@outside.test'" },
    { state: 'demo', status: 401, sql: 'is_demo = true' },
  ])('does not issue a session when the login account becomes $state during verification', async ({ status, sql }) => {
    const target = await account({ session: false });
    const gate = pauseVerification(target.password);
    const reply = await resumeAfter(gate, signIn(target), async () => {
      await db.query(`update users set ${sql} where id = $1`, [target.id]);
    });
    expect.soft(reply.status).toBe(status);
    expect.soft(Boolean(reply.body.token)).toBe(false);
    expect(await liveSessions(target)).toBe(0);
  });

  it('returns the live role/profile rather than the pre-verification login snapshot', async () => {
    const admin = await account({ admin: true });
    const target = await account({ session: false });
    const gate = pauseVerification(target.password);
    const reply = await resumeAfter(gate, signIn(target), async () => {
      expect((await api.patch(`/api/admin/users/${target.id}`, admin.token, { role: 'admin', title: 'Current profile' })).status).toBe(200);
    });
    expect(reply.status).toBe(200);
    expect.soft(reply.body.user.role === 'admin').toBe(true);
    expect(reply.body.user.title === 'Current profile').toBe(true);
  });

  it('does not let a verified old-password change overwrite a completed admin reset', async () => {
    const admin = await account({ admin: true });
    const target = await account();
    const gate = pauseVerification(target.password);
    let resetHash = '';
    const reply = await resumeAfter(gate, changePassword(target, testPassword()), async () => {
      expect((await resetPassword(admin, target)).status).toBe(200);
      resetHash = await storedHash(target);
    });
    expect.soft(reply.status).toBe(401);
    expect.soft((await storedHash(target)) === resetHash).toBe(true);
    expect(await liveSessions(target)).toBe(0);
  });

  it('rejects an own-password change if its session was logged out during verification', async () => {
    const target = await account();
    const before = await storedHash(target);
    const gate = pauseVerification(target.password);
    const reply = await resumeAfter(gate, changePassword(target, testPassword()), async () => {
      expect((await api.post('/api/auth/logout', target.token)).status).toBe(204);
    });
    expect.soft(reply.status).toBe(401);
    expect((await storedHash(target)) === before).toBe(true);
  });

  it('rejects a stale same-session password change without signing out the winning tab', async () => {
    const target = await account();
    const winningPassword = testPassword();
    let winningHash = '';
    const gate = pauseVerification(target.password);
    const reply = await resumeAfter(gate, changePassword(target, testPassword()), async () => {
      expect((await changePassword(target, winningPassword)).status).toBe(204);
      winningHash = await storedHash(target);
    });
    expect.soft(reply.status).toBe(400);
    expect.soft(reply.body?.error?.code === 'wrong_password').toBe(true);
    expect.soft((await storedHash(target)) === winningHash).toBe(true);
    expect((await api.get('/api/auth/me', target.token)).status).toBe(200);
  });

  it('rolls back both rehash and session insertion if login fails before commit', async () => {
    const target = await account({ weak: true, session: false });
    const before = await storedHash(target);
    const original = tokens.createSession;
    vi.spyOn(tokens, 'createSession').mockImplementationOnce(async (...args) => {
      await original(...args);
      throw unavailable();
    });
    expect((await signIn(target)).status).toBe(503);
    expect.soft((await storedHash(target)) === before).toBe(true);
    expect(await liveSessions(target)).toBe(0);
  });

  it.each(['reset', 'own-password'] as const)('rolls back the %s hash and revocation together on failure', async (operation) => {
    const admin = await account({ admin: true });
    const target = await account();
    await signIn(target); // Another session must also survive a rolled-back operation.
    const before = await storedHash(target);
    const original = tokens.revokeUserSessions;
    vi.spyOn(tokens, 'revokeUserSessions').mockImplementationOnce(async (...args) => {
      await original(...args);
      throw unavailable();
    });
    const reply = operation === 'reset' ? await resetPassword(admin, target) : await changePassword(target, testPassword());
    expect(reply.status).toBe(503);
    expect.soft((await storedHash(target)) === before).toBe(true);
    expect.soft(await liveSessions(target)).toBe(2);
    expect((await api.get('/api/auth/me', target.token)).status).toBe(200);
  });

  it('keeps parallel logins and the changing session valid, revoking only other sessions on password change', async () => {
    const target = await account();
    const logins = await Promise.all([signIn(target), signIn(target)]);
    expect(logins.map((reply) => reply.status)).toEqual([200, 200]);
    expect(await liveSessions(target)).toBe(3);
    // Warm the caches, including two tabs sharing exactly the same original bearer.
    for (const token of [target.token, target.token, ...logins.map((reply) => reply.body.token as string)]) {
      expect((await api.get('/api/auth/me', token)).status).toBe(200);
    }
    const replacement = testPassword();
    expect((await changePassword(target, replacement)).status).toBe(204);
    expect(await liveSessions(target)).toBe(1);
    expect((await api.get('/api/auth/me', target.token)).status).toBe(200);
    expect((await api.get('/api/auth/me', target.token)).status).toBe(200);
    for (const reply of logins) expect((await api.get('/api/auth/me', reply.body.token)).status).toBe(401);
    expect((await signIn(target)).status).toBe(401);
    expect((await signIn(target, replacement)).status).toBe(200);
  });

  it('upgrades a weak non-demo hash once, without changing it on an ordinary later login', async () => {
    const target = await account({ weak: true, session: false });
    const before = await storedHash(target);
    expect((await signIn(target)).status).toBe(200);
    const upgraded = await storedHash(target);
    expect(upgraded === before).toBe(false);
    expect(passwords.needsRehash(upgraded)).toBe(false);
    expect((await signIn(target)).status).toBe(200);
    expect((await storedHash(target)) === upgraded).toBe(true);
    expect(await liveSessions(target)).toBe(2);
  });
});

describe('legacy/demo account mutation compatibility', () => {
  beforeAll(() => boot(false));
  afterAll(async () => { await running?.close(); running = undefined; });

  it.each(['demoted', 'revoked'] as const)('rejects account creation by an actor %s during hashing', async (state) => {
    const admin = await account({ admin: true, verified: false });
    const actor = await account({ admin: true, verified: false });
    const email = `not-created-${++sequence}@company.test`;
    const gate = pauseHashing();
    const request = api.post('/api/admin/users', actor.token, { name: 'Must Not Exist', email, role: 'admin' });
    const reply = await resumeAfter(gate, request, async () => {
      if (state === 'demoted') expect((await api.patch(`/api/admin/users/${actor.id}`, admin.token, { role: 'member' })).status).toBe(200);
      else expect((await api.post('/api/auth/logout', actor.token)).status).toBe(204);
    });
    const created = await db.one<{ id: number }>('select id from users where email = $1', [email]);
    if (created) fixtureIds.push(created.id);
    expect.soft(reply.status).toBe(state === 'demoted' ? 403 : 401);
    expect(Boolean(reply.body.temporaryPassword)).toBe(false);
    expect(Boolean(created)).toBe(false);
  });

  it('still permits a live legacy admin to create an account with a usable temporary password', async () => {
    const admin = await account({ admin: true, verified: false });
    const email = `created-${++sequence}@company.test`;
    const reply = await api.post('/api/admin/users', admin.token, { name: 'Created Account', email, role: 'member' });
    expect(reply.status).toBe(201);
    fixtureIds.push(reply.body.user.id);
    expect((await api.post('/api/auth/login', null, { email, password: reply.body.temporaryPassword })).status).toBe(200);
  });

  it('does not mint a late signup session after an admin reset completed during announcement', async () => {
    const admin = await account({ admin: true, verified: false });
    const email = `signup-${++sequence}@company.test`;
    const password = testPassword();
    const entered = signal();
    const release = signal();
    const original = users.announceUser;
    const spy = vi.spyOn(users, 'announceUser').mockImplementationOnce(async (created) => {
      await original(created);
      entered.resolve();
      await release.promise;
    });
    const gate = { entered: entered.promise, release: release.resolve, restore: () => spy.mockRestore() };
    let target: Account | undefined;
    const reply = await resumeAfter(gate, api.post('/api/auth/signup', null, { name: 'Signup Race', email, password }), async () => {
      const row = await db.one<{ id: number }>('select id from users where email = $1', [email]);
      if (!row) throw new Error('Expected the announced signup account');
      fixtureIds.push(row.id);
      target = { id: row.id, email, password, token: '', sessionId: '' };
      expect((await resetPassword(admin, target)).status).toBe(200);
      expect(await liveSessions(target)).toBe(0);
    });
    expect(reply.status).toBe(201); // Signup precedes reset; its bearer must remain revoked.
    expect.soft(await liveSessions(target!)).toBe(0);
    expect((await api.get('/api/auth/me', reply.body.token)).status).toBe(401);
  });

  it('keeps shared demo logins independent and their weak hash/password/profile immutable', async () => {
    const admin = await account({ admin: true, verified: false });
    const demo = await account({ demo: true, weak: true, verified: false, session: false });
    const before = await storedHash(demo);
    const logins = await Promise.all([signIn(demo), signIn(demo)]);
    expect(logins.map((reply) => reply.status)).toEqual([200, 200]);
    demo.token = logins[0]!.body.token;
    expect((await storedHash(demo)) === before).toBe(true);
    expect((await changePassword(demo, testPassword())).status).toBe(403);
    expect((await resetPassword(admin, demo)).status).toBe(403);
    expect((await api.patch(`/api/admin/users/${demo.id}`, admin.token, { title: 'Not allowed' })).status).toBe(403);
    const demoAdmin = await account({ admin: true, demo: true, verified: false });
    expect((await resetPassword(demoAdmin, demoAdmin)).status).toBe(403);
    expect((await resetPassword(admin, admin)).status).toBe(400);
    expect(await liveSessions(demo)).toBe(2);
    for (const reply of logins) expect((await api.get('/api/auth/me', reply.body.token)).status).toBe(200);
    expect((await storedHash(demo)) === before).toBe(true);
  });
});
