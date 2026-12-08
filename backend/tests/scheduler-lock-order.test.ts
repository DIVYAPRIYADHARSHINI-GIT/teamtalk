// SOURCE-DERIVED / UNRUN: parent owns serial execution against the existing throwaway PostgreSQL.
// Real app, loopback HTTP, PG transactions/FKs/locks. No env file, live provider, reset or test removal.
// Gates delay real statements; lock assertions observe pg_locks + pg_blocking_pids, not elapsed sleeps.
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { start, type Running } from '../src/app.ts';
import { hashPassword } from '../src/auth/password.ts';
import { authenticate, createSession, forgetAllSessions } from '../src/auth/tokens.ts';
import { loadConfig, type Config } from '../src/config.ts';
import * as database from '../src/db.ts';
import type { Db } from '../src/db.ts';
import { HttpError } from '../src/http.ts';
import { stopCallMaintenance } from '../src/services/calls.ts';
import { stopCleanup } from '../src/services/cleanup.ts';
import * as messages from '../src/services/messages.ts';
import { runDue, stopScheduler } from '../src/services/scheduler.ts';
import { DATABASE_URL, makeApi, testPassword, type Api, type Reply } from './helpers.ts';

const { db } = database;
const ACCOUNT_LOCK = 727_408;
const channelLock = /from channels where id = \$1 for no key update/i;
const workerClaim = /from scheduled_messages[\s\S]*for update skip locked/i;
const queueClaim = /from scheduled_messages[\s\S]*for update$/i;
const lastAuthorRead = /^select id, role, is_active, email, is_demo, email_verified_at from users where id = \$1$/i;
type Person = { id: number; handle: string; token: string; sessionId: string };
type Queued = { id: number; body: string; send_at: Date };
type Gate = { entered: Promise<void>; release: () => void; restore: () => void; pid?: number };
let running: Running | undefined;
let config: Config;
let api: Api;
let sequence = 0;
let fixtureUsers: number[] = [];
const gates: Gate[] = [];

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function within<T>(promise: Promise<T>, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Scheduler test synchronization point was not reached')), ms);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
function status(reply: Reply, expected: number): void { expect(reply.status).toBe(expected); }
function errorOnly(reply: Reply, expected: number): void {
  status(reply, expected);
  expect(Object.keys(reply.body)).toEqual(['error']);
  expect(typeof reply.body.error.code).toBe('string');
}
const future = () => new Date(Date.now() + 600_000).toISOString();

/** No extra statement before SET TRANSACTION: obtaining a snapshot there would change the test. */
function afterStatements(after: (t: Db, sql: string, params: unknown[]) => Promise<void>) {
  const original = database.tx;
  return vi.spyOn(database, 'tx').mockImplementation((fn) => original((t) => fn({
    query: async (sql, params = []) => {
      const result = await t.query(sql, params);
      await after(t, sql, params);
      return result;
    },
    one: async (sql, params = []) => {
      const result = await t.one(sql, params);
      await after(t, sql, params);
      return result;
    },
    many: async (sql, params = []) => {
      const result = await t.many(sql, params);
      await after(t, sql, params);
      return result;
    },
  } as Db)));
}
function pauseAfter(matches: (sql: string, params: unknown[]) => boolean): Gate {
  const entered = signal(); const release = signal();
  let paused = false;
  const gate: Gate = { entered: entered.promise, release: release.resolve, restore: () => spy.mockRestore() };
  const spy = afterStatements(async (t, sql, params) => {
    if (paused || !matches(sql, params)) return;
    paused = true;
    gate.pid = (await t.one<{ pid: number }>('select pg_backend_pid() as pid'))!.pid;
    entered.resolve();
    await release.promise;
  });
  gates.push(gate);
  return gate;
}
/** The HTTP middleware has attached the real actor, but its authoritative transaction has not begun. */
function pauseNextTransaction(): Gate {
  const entered = signal(); const release = signal();
  const original = database.tx;
  const spy = vi.spyOn(database, 'tx').mockImplementationOnce(async (fn) => {
    entered.resolve();
    await release.promise;
    return original(fn);
  });
  const gate = { entered: entered.promise, release: release.resolve, restore: () => spy.mockRestore() };
  gates.push(gate);
  return gate;
}

/** Poll only for a specific, actually blocked PG statement, returning its real backend PID. */
async function waitForLock(pattern: string, blocker: number): Promise<number> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const row = await db.one<{ pid: number }>(
      `select pid from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()
         and wait_event_type = 'Lock' and query ~* $1 and $2::int = any(pg_blocking_pids(pid))`,
      [pattern, blocker],
    );
    if (row) return row.pid;
    if (Date.now() >= deadline) throw new Error('Expected scheduler PostgreSQL lock wait was not observed');
    await new Promise((resolve) => setTimeout(resolve, 10)); // polling cadence, never evidence of blocking
  }
}
async function accountLock(pid: number, mode: 'ShareLock' | 'ExclusiveLock', granted: boolean): Promise<void> {
  const row = await db.one<{ held: boolean }>(
    `select exists (select 1 from pg_locks where pid = $1 and locktype = 'advisory'
       and classid = 0 and objid = $2 and objsubid = 1 and mode = $3 and granted = $4) as held`,
    [pid, ACCOUNT_LOCK, mode, granted],
  );
  expect(row?.held).toBe(true);
}
async function hold(sql: string, params: unknown[] = []) {
  const client = await database.getPool().connect();
  try {
    await client.query('begin');
    await client.query(sql, params);
    const pid = (await client.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
    let finished = false;
    return {
      client, pid,
      async finish(commit = false) {
        if (finished) return;
        finished = true;
        try { await client.query(commit ? 'commit' : 'rollback'); } finally { client.release(); }
      },
    };
  } catch (err) { try { await client.query('rollback'); } finally { client.release(); } throw err; }
}
async function queueRowIsFree(id: number): Promise<void> {
  const lock = await hold('select 1 from scheduled_messages where id = $1 for update nowait', [id]);
  await lock.finish();
}
async function person(role: 'admin' | 'member' = 'member', session = true): Promise<Person> {
  const n = ++sequence;
  const row = await db.one<{ id: number; handle: string }>(
    `insert into users (email, handle, name, role, password_hash, email_verified_at)
     values ($1, $2, $3, $4, $5, now()) returning id, handle`,
    [`scheduler-${n}@company.test`, `scheduler${n}`, `Scheduler Fixture ${n}`, role, await hashPassword(testPassword())],
  );
  if (!row) throw new Error('Missing scheduler fixture account');
  fixtureUsers.push(row.id);
  if (!session) return { ...row, token: '', sessionId: '' };
  const created = await createSession(row.id, 'isolated scheduler fixture');
  const auth = await authenticate(created.token);
  if (!auth) throw new Error('Scheduler fixture did not authenticate');
  return { ...row, token: created.token, sessionId: auth.sessionId };
}
async function channel(owner: Person, members: Person[] = [], announcement = false): Promise<number> {
  const reply = await api.post('/api/channels', owner.token, {
    name: `scheduler-channel-${++sequence}`, visibility: 'private', isAnnouncement: announcement, memberIds: members.map((p) => p.id),
  });
  status(reply, 201);
  return reply.body.channel.id;
}
async function queued(author: Person, channelId: number, body = `Scheduled fixture ${++sequence}`): Promise<Queued> {
  const row = await db.one<Queued>(
    `insert into scheduled_messages (user_id, channel_id, body, send_at)
     values ($1, $2, $3, now() - interval '1 second') returning id, body, send_at`, [author.id, channelId, body],
  );
  if (!row) throw new Error('Missing scheduled fixture');
  return row;
}
async function scheduleState(id: number) {
  return db.one<{ status: string; error: string | null; sent_message_id: number | null; body: string; send_at: Date }>(
    'select status, error, sent_message_id, body, send_at from scheduled_messages where id = $1', [id],
  );
}
async function bodyCount(item: Queued): Promise<number> {
  return (await db.one<{ n: number }>('select count(*) as n from messages where body = $1', [item.body]))!.n;
}
async function auditFor(target: Person) {
  return db.many('select action, actor_id, target_id, role_from, role_to, active_from, active_to from admin_account_audit where target_id = $1 order by id', [target.id]);
}
async function businessState(c: number) {
  return {
    channel: await db.one('select last_message_at from channels where id = $1', [c]),
    members: await db.many('select user_id, last_read_id, hidden from channel_members where channel_id = $1 order by user_id', [c]),
    messages: await db.many('select id, user_id, body, reply_count, last_reply_at from messages where channel_id = $1 order by id', [c]),
    notifications: await db.many('select id, user_id, message_id, read_at from notifications where channel_id = $1 order by id', [c]),
  };
}
const changeAccount = (admin: Person, author: Person, change: 'deactivation' | 'demotion') =>
  api.patch(`/api/admin/users/${author.id}`, admin.token, change === 'deactivation' ? { isActive: false } : { role: 'member' });
const changeAcl = (owner: Person, author: Person, c: number, change: 'remove' | 'archive') =>
  change === 'remove' ? api.del(`/api/channels/${c}/members/${author.id}`, owner.token) : api.post(`/api/channels/${c}/archive`, owner.token);

beforeAll(async () => {
  const url = new URL(DATABASE_URL);
  if (!['localhost', '127.0.0.1'].includes(url.hostname) || url.port !== '54310') throw new Error('Scheduler suite requires the existing local throwaway PostgreSQL');
  const name = `teamtalk_scheduler_${randomBytes(6).toString('hex')}`;
  const control = new pg.Client({ connectionString: DATABASE_URL });
  await control.connect();
  try { await control.query(`create database ${name}`); } finally { await control.end(); }
  url.pathname = `/${name}`;
  config = loadConfig({
    NODE_ENV: 'test', PORT: '0', LISTEN_HOST: '127.0.0.1', DATABASE_URL: url.toString(), JWT_SECRET: testPassword(),
    DEMO_MODE: 'false', SEED_DEMO: 'false', ALLOW_SIGNUP: 'false',
    EMPLOYEE_AUTH: 'true', ALLOWED_EMAIL_DOMAINS: 'company.test', INITIAL_ADMIN_EMAIL: 'owner@company.test',
    PUBLIC_APP_URL: 'http://127.0.0.1:5310', EMAIL_PROVIDER: 'test', EMAIL_VERIFICATION_METHOD: 'link',
    CALLS_ENABLED: 'false', CALL_STUN_URLS: '', CALL_TURN_URLS: '', CALL_TURN_SHARED_SECRET: '',
    FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false',
  });
  running = await start(config, () => undefined);
  stopScheduler(); stopCleanup(); await stopCallMaintenance();
  api = makeApi(`http://127.0.0.1:${running.port}`);
});
afterEach(async () => {
  for (const gate of gates) gate.release();
  gates.length = 0;
  vi.restoreAllMocks();
  // Retain test history; only retire this case's still-pending synthetic queue, never purge/reset.
  if (fixtureUsers.length) await db.query(
    `update scheduled_messages set status = 'failed', error = 'Fixture retired after test case.' where user_id = any($1::bigint[]) and status = 'pending'`,
    [fixtureUsers],
  );
  fixtureUsers = [];
  forgetAllSessions();
});
afterAll(async () => { await running?.close(); });

describe('sessionless worker and exactly-once claims', () => {
  it('is confined to local fixtures, without OTP, upload purging or schema changes', async () => {
    expect(config.host).toBe('127.0.0.1');
    expect(config.purgeUnusedUploads).toBe(false);
    expect(config.employeeAuth.verificationMethod).toBe('link');
    expect((await db.one<{ n: number }>('select count(*) as n from email_verifications'))!.n).toBe(0);
    expect((await db.one<{ present: boolean }>("select to_regclass('admin_account_audit') is not null as present"))!.present).toBe(true);
  });

  it('delivers once for a verified, active, offline author with ZERO session rows', async () => {
    const owner = await person(); const author = await person('member', false);
    const c = await channel(owner, [author]); const item = await queued(author, c);
    expect((await db.one<{ n: number }>('select count(*) as n from sessions where user_id = $1', [author.id]))!.n).toBe(0);
    expect(running!.hub.isOnline(author.id)).toBe(false);
    expect(await runDue()).toBe(1);
    expect(await runDue()).toBe(0);
    expect(await scheduleState(item.id)).toMatchObject({ status: 'sent', error: null });
    expect(await bodyCount(item)).toBe(1);
    expect(await auditFor(author)).toEqual([]);
  });

  it('serializes two real workers and commits exactly one message/notification', async () => {
    const owner = await person(); const author = await person();
    const c = await channel(owner, [author]); const item = await queued(author, c, `One delivery for @${owner.handle}`);
    const gate = pauseAfter((sql, params) => workerClaim.test(sql) && params[0] === item.id);
    const first = runDue(); let second: Promise<number> | undefined;
    try {
      await within(gate.entered);
      await accountLock(gate.pid!, 'ShareLock', true);
      second = runDue();
      const waiting = await waitForLock('from channels.*for no key update', gate.pid!);
      await accountLock(waiting, 'ShareLock', true);
    } finally { gate.release(); try { await Promise.all([first, second]); } finally { gate.restore(); } }
    expect((await first) + (await second!)).toBe(1);
    const state = await scheduleState(item.id);
    expect(state?.status).toBe('sent'); expect(await bodyCount(item)).toBe(1);
    expect((await db.one<{ n: number }>('select count(*) as n from notifications where message_id = $1 and user_id = $2', [state!.sent_message_id, owner.id]))!.n).toBe(1);
    expect(await runDue()).toBe(0);
  });

  it('SKIP LOCKED leaves a separately claimed row untouched until a later pass', async () => {
    const owner = await person(); const c = await channel(owner); const item = await queued(owner, c);
    const lock = await hold('select 1 from scheduled_messages where id = $1 for update', [item.id]);
    try { expect(await within(runDue())).toBe(0); expect((await scheduleState(item.id))?.status).toBe('pending'); }
    finally { await lock.finish(); }
    expect(await runDue()).toBe(1); expect(await runDue()).toBe(0); expect(await bodyCount(item)).toBe(1);
  });
});

describe('account/user before channel before scheduled', () => {
  it.each(['deactivation', 'demotion'] as const)('rechecks after %s wins the exclusive account guard, without holding a scheduled row', async (change) => {
    const owner = await person('admin'); const author = await person('admin');
    const c = await channel(owner, [author], change === 'demotion'); const item = await queued(author, c);
    const gate = pauseAfter((sql, params) => /from users where id = \$1 for update/i.test(sql) && params[0] === author.id);
    const changing = changeAccount(owner, author, change); let worker: Promise<number> | undefined;
    try {
      await within(gate.entered); await accountLock(gate.pid!, 'ExclusiveLock', true);
      worker = runDue();
      const waiting = await waitForLock('pg_advisory_xact_lock_shared', gate.pid!);
      await accountLock(waiting, 'ShareLock', false);
      await queueRowIsFree(item.id);
    } finally { gate.release(); try { await Promise.all([changing, worker]); } finally { gate.restore(); } }
    status(await changing, 200); expect(await worker!).toBe(change === 'deactivation' ? 0 : 1);
    expect(await scheduleState(item.id)).toMatchObject({ status: 'failed', sent_message_id: null });
    expect(await bodyCount(item)).toBe(0);
    const audit = await auditFor(author);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: change === 'deactivation' ? 'account.deactivated' : 'account.role_changed', actor_id: owner.id, target_id: author.id });
  });

  it.each(['deactivation', 'demotion'] as const)('keeps authority through commit when the worker precedes %s, including admin notification FKs', async (change) => {
    const owner = await person('admin'); const author = await person('admin');
    const c = await channel(owner, [author], change === 'demotion'); const item = await queued(author, c, `Locked authority for @${owner.handle}`);
    const gate = pauseAfter((sql, params) => lastAuthorRead.test(sql) && params[0] === author.id);
    const worker = runDue(); let changing: Promise<Reply> | undefined;
    try {
      await within(gate.entered); await accountLock(gate.pid!, 'ShareLock', true);
      changing = changeAccount(owner, author, change);
      const waiting = await waitForLock('pg_advisory_xact_lock\\(', gate.pid!);
      await accountLock(waiting, 'ExclusiveLock', false);
    } finally { gate.release(); try { await Promise.all([worker, changing]); } finally { gate.restore(); } }
    expect(await worker).toBe(1); status(await changing!, 200);
    const state = await scheduleState(item.id);
    expect(state?.status).toBe('sent'); expect(await bodyCount(item)).toBe(1);
    expect((await db.one<{ n: number }>('select count(*) as n from notifications where message_id = $1 and user_id = $2', [state!.sent_message_id, owner.id]))!.n).toBe(1);
    expect(await auditFor(author)).toHaveLength(1); expect(await runDue()).toBe(0);
  });

  it.each([
    { label: 'inactive', sql: 'update users set is_active = false where id = $1' },
    { label: 'unverified', sql: 'update users set email_verified_at = null where id = $1' },
    { label: 'outside company', sql: "update users set email = 'outside-' || id || '@outside.test' where id = $1" },
    { label: 'demo', sql: 'update users set is_demo = true where id = $1' },
  ])('rechecks $label eligibility after a real user SHARE wait', async ({ sql }) => {
    const owner = await person(); const author = await person();
    const c = await channel(owner, [author]); const item = await queued(author, c);
    const lock = await hold('select 1 from users where id = $1 for update', [author.id]);
    const worker = runDue();
    try {
      const waiting = await waitForLock('from users.*for share', lock.pid);
      await accountLock(waiting, 'ShareLock', true);
      await queueRowIsFree(item.id);
      await lock.client.query(sql, [author.id]); await lock.finish(true);
    } finally { await lock.finish(); await worker; }
    expect(await worker).toBe(1); expect(await bodyCount(item)).toBe(0);
    expect(await scheduleState(item.id)).toMatchObject({ status: 'failed', sent_message_id: null });
    expect((await scheduleState(item.id))?.error).toBeTruthy();
  });

  it('blocks a direct eligibility update on user SHARE even after the inserter last read the author', async () => {
    const owner = await person(); const author = await person();
    const c = await channel(owner, [author]); const item = await queued(author, c);
    const gate = pauseAfter((sql, params) => lastAuthorRead.test(sql) && params[0] === author.id);
    const worker = runDue(); let changing: Promise<unknown> | undefined;
    try {
      await within(gate.entered);
      changing = db.query('update users set email_verified_at = null where id = $1', [author.id]);
      await waitForLock('update users set email_verified_at', gate.pid!);
    } finally { gate.release(); try { await Promise.all([worker, changing]); } finally { gate.restore(); } }
    expect(await worker).toBe(1); expect(await bodyCount(item)).toBe(1);
    expect((await scheduleState(item.id))?.status).toBe('sent');
    expect((await db.one<{ email_verified_at: Date | null }>('select email_verified_at from users where id = $1', [author.id]))!.email_verified_at).toBeNull();
  });

  it('does not trust a candidate author changed while the shared account guard was awaited', async () => {
    const owner = await person(); const author = await person(); const replacement = await person('member', false);
    const c = await channel(owner, [author, replacement]); const item = await queued(author, c);
    const lock = await hold('select pg_advisory_xact_lock($1)', [ACCOUNT_LOCK]);
    const worker = runDue();
    try {
      await waitForLock('pg_advisory_xact_lock_shared', lock.pid);
      await lock.client.query('update scheduled_messages set user_id = $2 where id = $1', [item.id, replacement.id]);
      await lock.finish(true);
    } finally { await lock.finish(); await worker; }
    expect(await worker).toBe(0); expect(await bodyCount(item)).toBe(0);
    expect(await runDue()).toBe(1); expect(await bodyCount(item)).toBe(1);
    expect((await db.one<{ user_id: number }>('select user_id from messages where body = $1', [item.body]))!.user_id).toBe(replacement.id);
  });
});

describe('channel ACL and queue serialization', () => {
  it.each(['remove', 'archive'] as const)('rechecks a winning channel %s and records only the failed diagnostic', async (change) => {
    const owner = await person(); const author = await person();
    const c = await channel(owner, [author]); const item = await queued(author, c);
    const gate = pauseAfter((sql, params) => channelLock.test(sql) && params[0] === c);
    const changing = changeAcl(owner, author, c, change); let worker: Promise<number> | undefined;
    try {
      await within(gate.entered); worker = runDue();
      await waitForLock('from channels.*for no key update', gate.pid!);
      await queueRowIsFree(item.id);
    } finally { gate.release(); try { await Promise.all([changing, worker]); } finally { gate.restore(); } }
    status(await changing, change === 'remove' ? 204 : 200); expect(await worker!).toBe(1);
    expect(await scheduleState(item.id)).toMatchObject({ status: 'failed', sent_message_id: null });
    expect((await scheduleState(item.id))?.error).toBeTruthy(); expect(await bodyCount(item)).toBe(0);
  });

  it.each(['remove', 'archive'] as const)('allows an already-permitted worker to finish before channel %s', async (change) => {
    const owner = await person(); const author = await person();
    const c = await channel(owner, [author]); const item = await queued(author, c);
    const gate = pauseAfter((sql, params) => workerClaim.test(sql) && params[0] === item.id);
    const worker = runDue(); let changing: Promise<Reply> | undefined;
    try {
      await within(gate.entered); changing = changeAcl(owner, author, c, change);
      await waitForLock('from channels.*for no key update', gate.pid!);
    } finally { gate.release(); try { await Promise.all([worker, changing]); } finally { gate.restore(); } }
    expect(await worker).toBe(1); status(await changing!, change === 'remove' ? 204 : 200);
    expect((await scheduleState(item.id))?.status).toBe('sent'); expect(await bodyCount(item)).toBe(1);
    expect(await runDue()).toBe(0);
  });

  it.each(['edit', 'cancel'] as const)('honors %s committed ahead of the worker, rechecking due/status after its channel wait', async (action) => {
    const owner = await person(); const c = await channel(owner); const item = await queued(owner, c);
    const sendAt = future();
    const gate = pauseAfter((sql, params) => queueClaim.test(sql) && params[0] === item.id);
    const changing = action === 'edit' ? api.patch(`/api/scheduled/${item.id}`, owner.token, { body: 'Edited before claim', sendAt }) : api.del(`/api/scheduled/${item.id}`, owner.token);
    let worker: Promise<number> | undefined;
    try {
      await within(gate.entered); worker = runDue();
      await waitForLock('from channels.*for no key update', gate.pid!);
    } finally { gate.release(); try { await Promise.all([changing, worker]); } finally { gate.restore(); } }
    status(await changing, action === 'edit' ? 200 : 204); expect(await worker!).toBe(0); expect(await bodyCount(item)).toBe(0);
    if (action === 'edit') expect(await scheduleState(item.id)).toMatchObject({ status: 'pending', body: 'Edited before claim', send_at: new Date(sendAt) });
    else expect(await scheduleState(item.id)).toBeUndefined();
  });

  it.each(['edit', 'send', 'cancel'] as const)('preserves %s semantics when the worker commits first', async (action) => {
    const owner = await person(); const c = await channel(owner); const item = await queued(owner, c);
    const gate = pauseAfter((sql, params) => workerClaim.test(sql) && params[0] === item.id);
    const worker = runDue(); let changing: Promise<Reply> | undefined;
    try {
      await within(gate.entered);
      changing = action === 'edit' ? api.patch(`/api/scheduled/${item.id}`, owner.token, { body: 'Too late', sendAt: future() })
        : action === 'send' ? api.post(`/api/scheduled/${item.id}/send`, owner.token) : api.del(`/api/scheduled/${item.id}`, owner.token);
      await waitForLock('from channels.*for no key update', gate.pid!);
    } finally { gate.release(); try { await Promise.all([worker, changing]); } finally { gate.restore(); } }
    expect(await worker).toBe(1); status(await changing!, action === 'edit' ? 400 : action === 'send' ? 404 : 204);
    expect(await bodyCount(item)).toBe(1); // cancelling a sent history row must NOT delete its message
    if (action === 'cancel') expect(await scheduleState(item.id)).toBeUndefined();
    else expect((await scheduleState(item.id))?.status).toBe('sent');
    expect(await runDue()).toBe(0);
  });
});

describe('savepoint diagnostics versus transaction retries', () => {
  it('rolls back even a late content rejection, retaining only the intentional failed schedule', async () => {
    const owner = await person(); const author = await person();
    const c = await channel(owner, [author]); const item = await queued(author, c, `Rolled-back notification for @${owner.handle}`);
    const before = await businessState(c);
    const original = messages.insertMessage;
    const spy = vi.spyOn(messages, 'insertMessage').mockImplementationOnce(async (...args) => {
      await original(...args); // real message, unread mark and notification have all been inserted
      throw new HttpError(403, 'fixture_rejection', 'Synthetic late content rejection.');
    });
    try { expect(await runDue()).toBe(1); } finally { spy.mockRestore(); }
    expect(await businessState(c)).toEqual(before);
    expect(await scheduleState(item.id)).toMatchObject({ status: 'failed', error: 'Synthetic late content rejection.', sent_message_id: null });
    expect(await auditFor(author)).toEqual([]); expect(await runDue()).toBe(0);
  });

  it('keeps account/user/channel locks outside a rejected savepoint while removal and deactivation wait', async () => {
    const owner = await person('admin'); const author = await person('admin');
    const c = await channel(owner, [author]); const item = await queued(author, c);
    status(await api.post(`/api/channels/${c}/archive`, owner.token), 200);
    const gate = pauseAfter((sql) => /^rollback to savepoint sending$/i.test(sql));
    const worker = runDue(); let removing: Promise<Reply> | undefined; let deactivating: Promise<Reply> | undefined;
    try {
      await within(gate.entered); await accountLock(gate.pid!, 'ShareLock', true);
      removing = changeAcl(owner, author, c, 'remove');
      await waitForLock('from channels.*for no key update', gate.pid!);
      deactivating = changeAccount(owner, author, 'deactivation');
      const waiting = await waitForLock('pg_advisory_xact_lock\\(', gate.pid!);
      await accountLock(waiting, 'ExclusiveLock', false);
    } finally { gate.release(); try { await Promise.all([worker, removing, deactivating]); } finally { gate.restore(); } }
    expect(await worker).toBe(1); status(await removing!, 204); status(await deactivating!, 200);
    const state = await scheduleState(item.id);
    expect(state).toMatchObject({ status: 'failed', sent_message_id: null });
    expect(state?.error).toMatch(/archived/); // deactivation must not overwrite the already-failed reason
    expect(await bodyCount(item)).toBe(0); expect(await auditFor(author)).toHaveLength(1);
  });

  it.each(['08006', '40001', '40P01', '55P03'])('leaves content/queue unchanged for PostgreSQL %s, then retries exactly once', async (code) => {
    const owner = await person(); const author = await person();
    const c = await channel(owner, [author]); const item = await queued(author, c, `Transient notification for @${owner.handle}`);
    const before = await businessState(c); const waiting = await scheduleState(item.id);
    let injected = false;
    const spy = afterStatements(async (t, sql, params) => {
      if (injected || !/insert into notifications/i.test(sql) || params[5] !== author.id) return;
      injected = true;
      // Controlled server-side fault after real writes. Not a claim of a natural network outage/deadlock.
      await t.query(`do $$ begin raise exception using errcode = '${code}', message = 'Synthetic scheduler database failure'; end $$`);
    });
    try { await expect(runDue()).rejects.toMatchObject({ code }); } finally { spy.mockRestore(); }
    expect(injected).toBe(true); expect(await businessState(c)).toEqual(before);
    expect(await scheduleState(item.id)).toEqual(waiting); expect(await auditFor(author)).toEqual([]);
    expect(await runDue()).toBe(1); expect(await runDue()).toBe(0); expect(await bodyCount(item)).toBe(1);
  });

  it('rolls back a real cancelled PG statement after content writes and retries later (57014)', async () => {
    const owner = await person(); const author = await person();
    const c = await channel(owner, [author]); const item = await queued(author, c, `Cancelled transaction for @${owner.handle}`);
    const before = await businessState(c); const waiting = await scheduleState(item.id);
    const key = 2_000_000 + ++sequence; // private test-only lock, not an application/account/quota key
    const lock = await hold('select pg_advisory_xact_lock($1)', [key]);
    const entered = signal(); let workerPid = 0; let injected = false;
    const spy = afterStatements(async (t, sql, params) => {
      if (injected || !/insert into notifications/i.test(sql) || params[5] !== author.id) return;
      injected = true;
      workerPid = (await t.one<{ pid: number }>('select pg_backend_pid() as pid'))!.pid;
      entered.resolve();
      await t.query('select pg_advisory_xact_lock($1)', [key]);
    });
    // Attach the rejection handler before cancellation so an expected DB error is never unhandled.
    const worker = runDue().then((handled) => ({ handled, code: '' }), (err: unknown) => ({ handled: -1, code: (err as { code?: string }).code }));
    try {
      await within(entered.promise);
      expect(await waitForLock('pg_advisory_xact_lock\\(', lock.pid)).toBe(workerPid);
      expect((await db.one<{ cancelled: boolean }>('select pg_cancel_backend($1) as cancelled', [workerPid]))!.cancelled).toBe(true);
      expect(await within(worker)).toEqual({ handled: -1, code: '57014' });
    } finally { await lock.finish(); try { await worker; } finally { spy.mockRestore(); } }
    expect(await businessState(c)).toEqual(before); expect(await scheduleState(item.id)).toEqual(waiting);
    expect(await runDue()).toBe(1); expect(await runDue()).toBe(0); expect(await bodyCount(item)).toBe(1);
  });

  it('retains unexpected-error bookkeeping without blocking an unrelated permitted item or writing audit events', async () => {
    const owner = await person(); const author = await person();
    const c = await channel(owner, [author]); const first = await queued(author, c, `Unexpected failure for @${owner.handle}`);
    const second = await queued(author, c);
    let injected = false;
    const spy = afterStatements(async (t, sql, params) => {
      if (injected || !/insert into notifications/i.test(sql) || params[5] !== author.id) return;
      injected = true;
      await t.query("do $$ begin raise exception using errcode = '23514', message = 'Synthetic unrelated constraint failure'; end $$");
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try { expect(await runDue()).toBe(2); } finally { spy.mockRestore(); log.mockRestore(); }
    expect(await scheduleState(first.id)).toMatchObject({ status: 'failed', sent_message_id: null });
    expect((await scheduleState(first.id))?.error).toMatch(/server error/);
    expect((await scheduleState(second.id))?.status).toBe('sent');
    expect(await bodyCount(first)).toBe(0); expect(await bodyCount(second)).toBe(1);
    expect(await auditFor(author)).toEqual([]); expect(await runDue()).toBe(0);
  });
});

type QueueAction = 'list' | 'create' | 'edit' | 'send' | 'cancel';
function queueRequest(action: QueueAction, author: Person, c: number, item: Queued): Promise<Reply> {
  if (action === 'list') return api.get('/api/scheduled', author.token);
  if (action === 'create') return api.post('/api/scheduled', author.token, { channelId: c, body: 'New queued request', sendAt: future() });
  if (action === 'edit') return api.patch(`/api/scheduled/${item.id}`, author.token, { body: 'Edited queued request', sendAt: future() });
  if (action === 'send') return api.post(`/api/scheduled/${item.id}/send`, author.token);
  return api.del(`/api/scheduled/${item.id}`, author.token);
}

describe('authoritative HTTP queue actor and ACL', () => {
  it.each((['list', 'create', 'edit', 'send', 'cancel'] as const).flatMap((action) =>
    (['revoked', 'expired', 'inactive', 'unverified'] as const).map((state) => ({ action, state })),
  ))('rejects a delayed $action for a now-$state actor without changing the queue', async ({ action, state }) => {
    const author = await person(); const c = await channel(author); const item = await queued(author, c);
    const before = await scheduleState(item.id); const content = await businessState(c);
    const gate = pauseNextTransaction(); const request = queueRequest(action, author, c, item);
    try {
      await within(gate.entered);
      // Keep the middleware snapshot deliberately stale; the transaction must read actual PG state.
      if (state === 'revoked') await db.query('update sessions set revoked_at = now() where id = $1', [author.sessionId]);
      if (state === 'expired') await db.query("update sessions set expires_at = now() - interval '1 second' where id = $1", [author.sessionId]);
      if (state === 'inactive') await db.query('update users set is_active = false where id = $1', [author.id]);
      if (state === 'unverified') await db.query('update users set email_verified_at = null where id = $1', [author.id]);
    } finally { gate.release(); try { await request; } finally { gate.restore(); } }
    errorOnly(await request, 401);
    expect(await scheduleState(item.id)).toEqual(before); expect(await businessState(c)).toEqual(content);
    expect((await db.one<{ n: number }>('select count(*) as n from scheduled_messages where user_id = $1', [author.id]))!.n).toBe(1);
    expect(await auditFor(author)).toEqual([]);
  });

  it.each(['create', 'edit', 'send'] as const)('uses the current role for a delayed announcement %s', async (action) => {
    const owner = await person('admin'); const author = await person('admin');
    const c = await channel(owner, [author], true); const item = await queued(author, c); const before = await scheduleState(item.id);
    const gate = pauseNextTransaction(); const request = queueRequest(action, author, c, item);
    try { await within(gate.entered); status(await changeAccount(owner, author, 'demotion'), 200); }
    finally { gate.release(); try { await request; } finally { gate.restore(); } }
    errorOnly(await request, 403); expect(await scheduleState(item.id)).toEqual(before); expect(await bodyCount(item)).toBe(0);
    expect((await db.one<{ n: number }>('select count(*) as n from scheduled_messages where user_id = $1', [author.id]))!.n).toBe(1);
    expect(await auditFor(author)).toHaveLength(1);
  });

  it.each((['create', 'edit', 'send'] as const).flatMap((action) =>
    (['remove', 'archive'] as const).map((change) => ({ action, change })),
  ))('rechecks ACL for $action after a winning channel $change; still permits own-list/cancel', async ({ action, change }) => {
    const owner = await person(); const author = await person();
    const c = await channel(owner, [author]); const item = await queued(author, c); const before = await scheduleState(item.id);
    const gate = pauseAfter((sql, params) => channelLock.test(sql) && params[0] === c);
    const changing = changeAcl(owner, author, c, change); let request: Promise<Reply> | undefined;
    try {
      await within(gate.entered); request = queueRequest(action, author, c, item);
      await waitForLock('from channels.*for no key update', gate.pid!);
      await queueRowIsFree(item.id);
    } finally { gate.release(); try { await Promise.all([changing, request]); } finally { gate.restore(); } }
    status(await changing, change === 'remove' ? 204 : 200); errorOnly(await request!, change === 'remove' ? 404 : 403);
    expect(await scheduleState(item.id)).toEqual(before); expect(await bodyCount(item)).toBe(0);
    expect((await db.one<{ n: number }>('select count(*) as n from scheduled_messages where user_id = $1', [author.id]))!.n).toBe(1);
    const history = await api.get('/api/scheduled', author.token); status(history, 200);
    expect(history.body.items.some((row: { id: number }) => row.id === item.id)).toBe(true);
    status(await api.del(`/api/scheduled/${item.id}`, author.token), 204);
  });

  it('keeps other users out of queue reads, edits, send-now and cancellation', async () => {
    const author = await person(); const outsider = await person(); const c = await channel(author); const item = await queued(author, c);
    const before = await scheduleState(item.id);
    const listed = await api.get('/api/scheduled', outsider.token); status(listed, 200);
    expect(listed.body.items.some((row: { id: number }) => row.id === item.id)).toBe(false);
    for (const action of ['edit', 'send', 'cancel'] as const) errorOnly(await queueRequest(action, outsider, c, item), 404);
    expect(await scheduleState(item.id)).toEqual(before); expect(await bodyCount(item)).toBe(0);
  });

  it('retains failed-retry/sent/history-dismissal statuses without resending a terminal item', async () => {
    const author = await person(); const c = await channel(author); const item = await queued(author, c);
    status(await api.post(`/api/channels/${c}/archive`, author.token), 200);
    expect(await runDue()).toBe(1); expect((await scheduleState(item.id))?.status).toBe('failed');
    status(await api.post(`/api/channels/${c}/unarchive`, author.token), 200);
    errorOnly(await api.patch(`/api/scheduled/${item.id}`, author.token, { body: 'No new time' }), 400);
    errorOnly(await api.post(`/api/scheduled/${item.id}/send`, author.token), 404);
    const retry = await api.patch(`/api/scheduled/${item.id}`, author.token, { sendAt: future() }); status(retry, 200);
    expect(retry.body.item).toMatchObject({ status: 'pending', error: null });
    status(await api.post(`/api/scheduled/${item.id}/send`, author.token), 200);
    expect(await runDue()).toBe(1); expect(await bodyCount(item)).toBe(1);
    errorOnly(await api.patch(`/api/scheduled/${item.id}`, author.token, { sendAt: future() }), 400);
    errorOnly(await api.post(`/api/scheduled/${item.id}/send`, author.token), 404);
    status(await api.del(`/api/scheduled/${item.id}`, author.token), 204);
    expect(await bodyCount(item)).toBe(1); expect(await runDue()).toBe(0);
  });
});

describe('committed queue response versus notification-only failure', () => {
  it.each(['create', 'edit', 'cancel'] as const)('returns committed %s success without waiting for a failing pending-count notification', async (action) => {
    const author = await person(); const c = await channel(author); const item = await queued(author, c);
    const entered = signal(); const release = signal(); const logged = signal();
    const original = db.one;
    const spy = vi.spyOn(db, 'one').mockImplementation(async (sql, params = []) => {
      if (/^select count\(\*\) as n from scheduled_messages where user_id = \$1 and status = 'pending'$/i.test(sql) && params[0] === author.id) {
        entered.resolve();
        await release.promise;
        throw Object.assign(new Error('Synthetic post-commit pending-count read failure'), { code: 'ECONNRESET' });
      }
      return original(sql, params);
    });
    const log = vi.spyOn(console, 'warn').mockImplementation((message) => {
      if (String(message).startsWith('[scheduled] change committed;')) logged.resolve();
    });
    const request = queueRequest(action, author, c, item);
    try {
      await within(entered.promise);
      // The notification read is STILL held. A correct HTTP response has already succeeded.
      status(await within(request), action === 'create' ? 201 : action === 'edit' ? 200 : 204);
      const rows = await db.many<{ id: number; body: string }>('select id, body from scheduled_messages where user_id = $1', [author.id]);
      expect(rows).toHaveLength(action === 'create' ? 2 : action === 'edit' ? 1 : 0);
      if (action === 'create') expect(rows.filter((row) => row.body === 'New queued request')).toHaveLength(1);
      if (action === 'edit') expect(rows[0]?.body).toBe('Edited queued request');
    } finally {
      release.resolve();
      try { await request; await within(logged.promise); } finally { spy.mockRestore(); log.mockRestore(); }
    }
    expect(await auditFor(author)).toEqual([]); expect(await bodyCount(item)).toBe(0);
  });

  it.each(['announcement-read', 'pending-count'] as const)('does not fail/requeue a committed worker send when its %s fails', async (phase) => {
    const author = await person(); const c = await channel(author); const item = await queued(author, c);
    const originalMany = db.many; const originalOne = db.one;
    let injected = false;
    const failAfterCommit = async () => {
      const stored = (await db.query<{ status: string }>('select status from scheduled_messages where id = $1', [item.id])).rows[0];
      expect(stored?.status).toBe('sent'); // visible to another connection: the write really committed
      injected = true;
      throw Object.assign(new Error('Synthetic post-commit worker read failure'), { code: 'ECONNRESET' });
    };
    const many = vi.spyOn(db, 'many').mockImplementation(async (sql, params = []) => {
      if (!injected && phase === 'announcement-read' && /^select id from channels where id = any/i.test(sql)) return failAfterCommit();
      return originalMany(sql, params);
    });
    const one = vi.spyOn(db, 'one').mockImplementation(async (sql, params = []) => {
      if (!injected && phase === 'pending-count' && /^select count\(\*\) as n from scheduled_messages where user_id/i.test(sql)) return failAfterCommit();
      return originalOne(sql, params);
    });
    const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try { expect(await runDue()).toBe(1); } finally { many.mockRestore(); one.mockRestore(); log.mockRestore(); }
    expect(injected).toBe(true); expect((await scheduleState(item.id))?.status).toBe('sent');
    expect(await bodyCount(item)).toBe(1); expect(await runDue()).toBe(0); expect(await auditFor(author)).toEqual([]);
  });
});
