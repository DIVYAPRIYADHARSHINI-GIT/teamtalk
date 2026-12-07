// Real local PostgreSQL + HTTP regressions. Gates retain actual query results, never fake auth.
// Assertions/diagnostics retain only names, booleans and counts; credentials/rows stay in memory.
import { randomBytes } from 'node:crypto';
import { decodeJwt } from 'jose';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { start, type Running } from '../src/app.ts';
import * as tokens from '../src/auth/tokens.ts';
import { loadConfig } from '../src/config.ts';
import * as database from '../src/db.ts';
import { stopCleanup } from '../src/services/cleanup.ts';
import { createUser } from '../src/services/users.ts';
import { DATABASE_URL, makeApi, testPassword, type Api } from './helpers.ts';

const { db } = database;
const signingSecret = testPassword();
let running: Running | undefined;
let api: Api;
let sequence = 0;
type Account = { id: number; email: string; password: string };
type Session = Account & { token: string; sessionId: string };

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

type Gate = {
  entered: Promise<void>; released: Promise<void>; release: () => void;
  enter: (present?: boolean) => void; sawRow: () => boolean;
};
let gates: Gate[] = [];
function checkpoint(): Gate {
  const entered = signal();
  const released = signal();
  let sawRow = false;
  const gate: Gate = {
    entered: entered.promise, released: released.promise, release: released.resolve,
    enter: (present = false) => { sawRow = present; entered.resolve(); },
    sawRow: () => sawRow,
  };
  gates.push(gate);
  return gate;
}

async function reached(promise: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Session-cache test gate was not reached')), 5000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

async function during<T>(gate: Gate, request: Promise<T>, mutation: () => Promise<void>): Promise<T> {
  try {
    await reached(gate.entered);
    await mutation();
  } finally {
    gate.release();
    await request;
  }
  return request;
}

// PostgreSQL itself raises this transient SQLSTATE. No fabricated AuthUser/null/error response.
// This exercises error propagation at the query boundary, not a physical network outage.
async function postgresFailure(): Promise<void> {
  await db.query("do $$ begin raise exception 'session_cache_test_transient' using errcode = '08006'; end $$");
}

function sessionReads() {
  const original = database.one;
  const counts = new Map<string, number>();
  const waiting: { sessionId: string; gate: Gate; claimed: boolean }[] = [];
  const failures = new Set<string>();
  vi.spyOn(database, 'one').mockImplementation(async <T extends database.Row>(text: string, params: unknown[] = []) => {
    const sid = /from sessions s join users u/i.test(text) && typeof params[0] === 'string' ? params[0] : null;
    if (sid) counts.set(sid, (counts.get(sid) ?? 0) + 1);
    const paused = waiting.find((entry) => !entry.claimed && entry.sessionId === sid);
    if (paused) paused.claimed = true;
    if (sid && failures.delete(sid)) await postgresFailure();
    const row = await original<T>(text, params);
    if (paused) {
      paused.gate.enter(Boolean(row));
      await paused.gate.released;
    }
    return row;
  });
  return {
    count: (session: Session) => counts.get(session.sessionId) ?? 0,
    pause: (session: Session) => {
      const gate = checkpoint();
      waiting.push({ sessionId: session.sessionId, gate, claimed: false });
      return gate;
    },
    failNext: (session: Session) => { failures.add(session.sessionId); },
  };
}

function pauseRevocation(session: Session): Gate {
  const original = database.query;
  const gate = checkpoint();
  let claimed = false;
  vi.spyOn(database, 'query').mockImplementation(async <T extends database.Row>(text: string, params: unknown[] = []) => {
    if (!claimed && /update sessions set revoked_at/i.test(text) && params[0] === session.sessionId) {
      claimed = true;
      gate.enter();
      await gate.released;
    }
    return original<T>(text, params);
  });
  return gate;
}

async function login(account: Account): Promise<Session> {
  const reply = await api.post('/api/auth/login', null, { email: account.email, password: account.password });
  expect(reply.status).toBe(200);
  const token: unknown = reply.body?.token;
  if (typeof token !== 'string') throw new Error('Fixture login did not return a token');
  const { sid } = decodeJwt(token);
  if (typeof sid !== 'string') throw new Error('Fixture login did not return a session identity');
  return { ...account, token, sessionId: sid };
}

async function account(admin = false): Promise<Session> {
  const n = ++sequence;
  const email = `session-cache-${n}@company.test`;
  const password = testPassword();
  const created = await database.tx((t) => createUser(t, {
    name: `Session Cache Fixture ${n}`, email, password, role: admin ? 'admin' : 'member',
  }));
  const id = created.user.id;
  await db.query('update users set email_verified_at = now() where id = $1', [id]);
  return login({ id, email, password });
}

const meStatus = async (session: Session) => (await api.get('/api/auth/me', session.token)).status;
const adminStatus = async (session: Session) => (await api.get('/api/admin/overview', session.token)).status;
async function liveSessions(account: Account): Promise<number> {
  return (await db.one<{ n: number }>('select count(*)::int as n from sessions where user_id = $1 and revoked_at is null and expires_at > now()', [account.id]))?.n ?? -1;
}

beforeAll(async () => {
  // A new database inside the existing throwaway global PG; no shared setup/helper edits or data reset.
  const url = new URL(DATABASE_URL);
  if (url.hostname !== 'localhost' || url.port !== '54310') throw new Error('Refusing a non-test database');
  const name = `teamtalk_session_cache_${randomBytes(8).toString('hex')}`;
  const control = new pg.Client({ connectionString: DATABASE_URL });
  await control.connect();
  try { await control.query(`create database ${name}`); } finally { await control.end(); }
  url.pathname = `/${name}`;
  running = await start(loadConfig({
    NODE_ENV: 'test', PORT: '0', LISTEN_HOST: '127.0.0.1',
    DATABASE_URL: url.toString(), JWT_SECRET: signingSecret, SESSION_DAYS: '7',
    DEMO_MODE: 'false', SEED_DEMO: 'false', ALLOW_SIGNUP: 'true',
    EMPLOYEE_AUTH: 'true', ALLOWED_EMAIL_DOMAINS: 'company.test',
    INITIAL_ADMIN_EMAIL: 'owner@company.test', PUBLIC_APP_URL: 'https://app.company.test',
    EMAIL_PROVIDER: 'test', EMAIL_FROM: 'verification@company.test', RESEND_API_KEY: '',
    FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false',
  }), () => undefined);
  stopCleanup(); // No housekeeping DELETE statements; global setup owns scratch cleanup.
  api = makeApi(`http://127.0.0.1:${running.port}`);
});

afterEach(() => {
  for (const gate of gates) gate.release();
  gates = [];
  vi.restoreAllMocks();
  tokens.initTokens(signingSecret, 7);
});
afterAll(async () => { await running?.close(); });

describe('session cache invalidation across committed mutations', () => {
  it('rejects a refill made while logout is waiting to commit without revoking sibling sessions', async () => {
    const target = await account();
    const sibling = await login(target);
    const unrelated = await account();
    for (const session of [target, sibling, unrelated]) expect(await meStatus(session)).toBe(200);
    const reads = sessionReads();
    const gate = pauseRevocation(target);
    const logout = await during(gate, api.post('/api/auth/logout', target.token), async () => {
      expect(await meStatus(target)).toBe(200); // Revocation has not run; the old code refills here.
      expect(await liveSessions(target)).toBe(2);
    });
    expect(logout.status).toBe(204);
    expect.soft(await meStatus(target)).toBe(401);
    expect(await liveSessions(target)).toBe(1);
    for (const session of [sibling, unrelated]) {
      expect(await meStatus(session)).toBe(200);
      expect(reads.count(session)).toBe(0);
    }
  });

  it('does not return or cache an old read released after completed logout', async () => {
    const target = await account();
    const reads = sessionReads();
    const gate = reads.pause(target);
    const late = await during(gate, meStatus(target), async () => {
      expect(gate.sawRow()).toBe(true);
      expect((await api.post('/api/auth/logout', target.token)).status).toBe(204);
      expect(await liveSessions(target)).toBe(0);
    });
    expect.soft(late).toBe(401);
    expect(await meStatus(target)).toBe(401);
  });

  it('invalidates cold and warm sessions after direct revokeUserSessions', async () => {
    const target = await account();
    const sibling = await login(target);
    const unrelated = await account();
    for (const session of [sibling, unrelated]) expect(await meStatus(session)).toBe(200);
    const reads = sessionReads();
    const gate = reads.pause(target);
    const late = await during(gate, meStatus(target), async () => {
      expect(gate.sawRow()).toBe(true);
      await tokens.revokeUserSessions(target.id);
      expect(await liveSessions(target)).toBe(0);
    });
    expect.soft(late).toBe(401);
    expect.soft(await meStatus(target)).toBe(401);
    expect(await meStatus(sibling)).toBe(401);
    expect(await meStatus(unrelated)).toBe(200);
    expect(reads.count(unrelated)).toBe(0);
  });

  it('cannot refill a reset session after the admin transaction commits and calls forgetUser', async () => {
    const admin = await account(true);
    const target = await account();
    const sibling = await login(target);
    expect(await meStatus(sibling)).toBe(200);
    const reads = sessionReads();
    const gate = reads.pause(target);
    const late = await during(gate, meStatus(target), async () => {
      expect(gate.sawRow()).toBe(true);
      expect((await api.post(`/api/admin/users/${target.id}/reset-password`, admin.token)).status).toBe(200);
      expect(await liveSessions(target)).toBe(0);
    });
    expect.soft(late).toBe(401);
    expect.soft(await meStatus(target)).toBe(401);
    expect(await meStatus(sibling)).toBe(401);
    expect(await meStatus(admin)).toBe(200);
  });

  it('keeps the changing session and shared tabs valid while rejecting another in-flight session', async () => {
    const target = await account();
    const sibling = await login(target);
    const unrelated = await account();
    expect(await meStatus(unrelated)).toBe(200);
    const reads = sessionReads();
    const keptGate = reads.pause(target);
    const revokedGate = reads.pause(sibling);
    const kept = meStatus(target);
    const revoked = meStatus(sibling);
    try {
      await reached(Promise.all([keptGate.entered, revokedGate.entered]).then(() => undefined));
      expect(keptGate.sawRow() && revokedGate.sawRow()).toBe(true);
      expect((await api.post('/api/auth/password', target.token, {
        currentPassword: target.password, newPassword: testPassword(),
      })).status).toBe(204);
      expect(await liveSessions(target)).toBe(1);
    } finally {
      keptGate.release();
      revokedGate.release();
      await Promise.all([kept, revoked]);
    }
    expect.soft(await revoked).toBe(401);
    expect(await kept).toBe(200);
    const count = reads.count(target);
    expect(await meStatus(target)).toBe(200);
    expect(await meStatus(target)).toBe(200); // Same-origin tabs intentionally share this bearer.
    expect(reads.count(target)).toBe(count);
    expect(await meStatus(unrelated)).toBe(200);
    expect(reads.count(unrelated)).toBe(0);
  });

  it('rechecks a delayed admin role without falsely signing out a now-valid member', async () => {
    const admin = await account(true);
    const target = await account(true);
    const sibling = await login(target);
    expect(await adminStatus(sibling)).toBe(200);
    const reads = sessionReads();
    const gate = reads.pause(target);
    const late = await during(gate, adminStatus(target), async () => {
      expect((await api.patch(`/api/admin/users/${target.id}`, admin.token, { role: 'member' })).status).toBe(200);
    });
    expect.soft(late).toBe(403);
    expect.soft(await adminStatus(target)).toBe(403);
    expect(await adminStatus(sibling)).toBe(403);
    expect(await meStatus(target)).toBe(200);
    expect(await meStatus(sibling)).toBe(200);
  });

  it('rejects a late deactivated session and does not resurrect it on reactivation', async () => {
    const admin = await account(true);
    const target = await account();
    const reads = sessionReads();
    const gate = reads.pause(target);
    const late = await during(gate, meStatus(target), async () => {
      expect((await api.patch(`/api/admin/users/${target.id}`, admin.token, { isActive: false })).status).toBe(200);
    });
    expect.soft(late).toBe(401);
    expect.soft(await meStatus(target)).toBe(401);
    expect((await api.patch(`/api/admin/users/${target.id}`, admin.token, { isActive: true })).status).toBe(200);
    expect(await meStatus(target)).toBe(401);
    expect(await meStatus(await login(target))).toBe(200);
  });

  it('retries an old negative read after activation rather than falsely returning signed out', async () => {
    const admin = await account(true);
    const target = await account();
    // Fixture starts inactive with an unrevoked session; activation must not return the old null.
    await db.query('update users set is_active = false where id = $1', [target.id]);
    const reads = sessionReads();
    const gate = reads.pause(target);
    const late = await during(gate, meStatus(target), async () => {
      expect(gate.sawRow()).toBe(false);
      expect((await api.patch(`/api/admin/users/${target.id}`, admin.token, { isActive: true })).status).toBe(200);
    });
    expect.soft(late).toBe(200);
    expect(await meStatus(target)).toBe(200);
  });

  it('refreshes an in-flight same-user rename and resumes ordinary cache hits', async () => {
    const admin = await account(true);
    const target = await account();
    const reads = sessionReads();
    const gate = reads.pause(target);
    const late = await during(gate, tokens.sessionUser(target.sessionId, target.id), async () => {
      expect((await api.patch(`/api/admin/users/${target.id}`, admin.token, { name: 'Current Cache Fixture' })).status).toBe(200);
      for (let i = 0; i < 100; i++) tokens.forgetUser(target.id);
    });
    expect.soft(late?.name === 'Current Cache Fixture').toBe(true);
    expect(await meStatus(target)).toBe(200);
    expect(await meStatus(target)).toBe(200);
    expect(reads.count(target)).toBe(2);
  });

  it.each([
    { name: 'unverified', update: 'email_verified_at = null' },
    { name: 'outside-domain', update: "email = 'changed-cache@outside.test'" },
    { name: 'demo', update: 'is_demo = true' },
  ])('rejects the old eligible row after forgetUser for $name', async ({ update }) => {
    const target = await account();
    const reads = sessionReads();
    const gate = reads.pause(target);
    const late = await during(gate, meStatus(target), async () => {
      expect(gate.sawRow()).toBe(true);
      await db.query(`update users set ${update} where id = $1`, [target.id]);
      tokens.forgetUser(target.id);
    });
    expect.soft(late).toBe(401);
    expect(await meStatus(target)).toBe(401);
  });

  it.each(['forgetAllSessions', 'initTokens'] as const)('invalidates warm and in-flight snapshots through %s', async (operation) => {
    const target = await account(true);
    const sibling = await login(target);
    const unrelated = await account();
    expect(await adminStatus(sibling)).toBe(200);
    const reads = sessionReads();
    const gate = reads.pause(target);
    const late = await during(gate, adminStatus(target), async () => {
      expect(gate.sawRow()).toBe(true);
      await db.query("update users set role = 'member' where id = $1", [target.id]);
      if (operation === 'initTokens') tokens.initTokens(signingSecret, 7);
      else tokens.forgetAllSessions();
      expect(await adminStatus(sibling)).toBe(403);
    });
    expect.soft(late).toBe(403);
    expect.soft(await adminStatus(target)).toBe(403);
    expect(await meStatus(target)).toBe(200);
    expect(await meStatus(unrelated)).toBe(200);
  });

  it('does not accept an old signing key when initTokens runs during authentication', async () => {
    const target = await account();
    const reads = sessionReads();
    const gate = reads.pause(target);
    let replacement: Session | undefined;
    const late = await during(gate, meStatus(target), async () => {
      tokens.initTokens(testPassword(), 7);
      replacement = await login(target);
    });
    expect.soft(late).toBe(401);
    expect(await meStatus(target)).toBe(401);
    expect(await meStatus(replacement!)).toBe(200);
  });
});

describe('expiry, cache isolation and database failures', () => {
  it.each([0, 1])('rejects a warm hit at database expiry plus %i milliseconds within the cache TTL', async (offset) => {
    const target = await account();
    const expiry = new Date(Date.now() + 10_000);
    await db.query('update sessions set expires_at = $2 where id = $1', [target.sessionId, expiry]);
    const reads = sessionReads();
    expect(await meStatus(target)).toBe(200);
    expect(reads.count(target)).toBe(1);
    const cachedAt = Date.now();
    // Only the application clock advances. The real JWT is long-lived; no timers/sleeps drive the race.
    vi.spyOn(Date, 'now').mockReturnValue(expiry.getTime() + offset);
    expect(Date.now() - cachedAt < 15_000).toBe(true);
    expect.soft(await meStatus(target)).toBe(401);
    expect(await meStatus(target)).toBe(401);
  });

  it('does not cache or return a real database row that expires while its read is paused', async () => {
    const target = await account();
    const expiry = new Date(Date.now() + 10_000);
    await db.query('update sessions set expires_at = $2 where id = $1', [target.sessionId, expiry]);
    const reads = sessionReads();
    const gate = reads.pause(target);
    const late = await during(gate, meStatus(target), async () => {
      expect(gate.sawRow()).toBe(true);
      vi.spyOn(Date, 'now').mockReturnValue(expiry.getTime() + 1);
    });
    expect.soft(late).toBe(401);
    expect(await meStatus(target)).toBe(401);
  });

  it('still refreshes the cache after its TTL and then serves ordinary hits', async () => {
    const target = await account(true);
    const reads = sessionReads();
    expect(await adminStatus(target)).toBe(200);
    await db.query("update users set role = 'member' where id = $1", [target.id]);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16_000);
    expect(await adminStatus(target)).toBe(403);
    expect(await meStatus(target)).toBe(200);
    expect(reads.count(target)).toBe(2);
  });

  it('keeps same-session tabs and an independent login cached without per-request database checks', async () => {
    const target = await account();
    const sibling = await login(target);
    const reads = sessionReads();
    for (const session of [target, target, sibling, target, sibling]) expect(await meStatus(session)).toBe(200);
    expect(reads.count(target)).toBe(1);
    expect(reads.count(sibling)).toBe(1);
    expect(await liveSessions(target)).toBe(2);
  });

  it('leaves unrelated-user pending reads and cached sessions untouched by invalidation', async () => {
    const target = await account();
    const sibling = await login(target);
    const unrelated = await account();
    expect(await meStatus(sibling)).toBe(200);
    const reads = sessionReads();
    const gate = reads.pause(target);
    const late = await during(gate, meStatus(target), async () => {
      await tokens.revokeUserSessions(unrelated.id);
      for (let i = 0; i < 100; i++) tokens.forgetUser(unrelated.id);
    });
    expect(late).toBe(200);
    expect(await meStatus(target)).toBe(200);
    expect(await meStatus(sibling)).toBe(200);
    expect(reads.count(target)).toBe(1);
    expect(reads.count(sibling)).toBe(0);
  });

  it('does not invalidate another pending session of the same user on single-session revocation', async () => {
    const target = await account();
    const sibling = await login(target);
    const reads = sessionReads();
    const gate = reads.pause(target);
    const late = await during(gate, meStatus(target), async () => { await tokens.revokeSession(sibling.sessionId); });
    expect(late).toBe(200);
    expect(await meStatus(target)).toBe(200);
    expect(reads.count(target)).toBe(1);
    expect(await meStatus(sibling)).toBe(401);
  });

  it('keeps subject binding and malformed identity rejection without signing out a valid owner', async () => {
    const target = await account();
    const unrelated = await account();
    const reads = sessionReads();
    expect(await meStatus(target)).toBe(200);
    expect((await tokens.sessionUser('not-a-session', target.id)) === null).toBe(true);
    expect((await tokens.sessionUser(target.sessionId, 0)) === null).toBe(true);
    expect(reads.count(target)).toBe(1);
    expect((await tokens.sessionUser(target.sessionId, unrelated.id)) === null).toBe(true);
    expect(await meStatus(target)).toBe(200);
    expect(await liveSessions(target)).toBe(1);
  });

  it('returns transient read failures as HTTP 503 and recovers the same token without signout', async () => {
    const target = await account();
    const reads = sessionReads();
    reads.failNext(target);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const failed = await api.get('/api/auth/me', target.token);
    expect(failed.status).toBe(503);
    expect(failed.body?.error?.code === 'unavailable').toBe(true);
    expect(failed.headers.get('retry-after') === '3').toBe(true);
    expect(await liveSessions(target)).toBe(1);
    expect(await meStatus(target)).toBe(200);
    expect(await meStatus(target)).toBe(200);
    expect(reads.count(target)).toBe(2);
  });

  it('propagates a transient revalidation failure rather than reusing stale admin data or signing out', async () => {
    const target = await account(true);
    const reads = sessionReads();
    const gate = reads.pause(target);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const late = await during(gate, adminStatus(target), async () => {
      await db.query("update users set role = 'member' where id = $1", [target.id]);
      tokens.forgetUser(target.id);
      reads.failNext(target);
    });
    expect.soft(late).toBe(503);
    expect.soft(await adminStatus(target)).toBe(403);
    expect(await meStatus(target)).toBe(200);
    expect(await liveSessions(target)).toBe(1);
  });

  it('does not sign out a live session when the revocation statement fails', async () => {
    const target = await account();
    expect(await meStatus(target)).toBe(200);
    const original = database.query;
    let failed = false;
    vi.spyOn(database, 'query').mockImplementation(async <T extends database.Row>(text: string, params: unknown[] = []) => {
      if (!failed && /update sessions set revoked_at/i.test(text) && params[0] === target.sessionId) {
        failed = true;
        await postgresFailure();
      }
      return original<T>(text, params);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect((await api.post('/api/auth/logout', target.token)).status).toBe(503);
    expect(await liveSessions(target)).toBe(1);
    expect(await meStatus(target)).toBe(200);
  });
});
