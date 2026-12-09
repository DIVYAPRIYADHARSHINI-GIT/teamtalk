// Real loopback HTTP/WS and PostgreSQL in a NEW database in global-setup's disposable cluster.
// Run this file serially: the existing global setup owns port 54310 and .tmp/test-pg.
// Barriers delay real authorization/SQL; pg_blocking_pids proves ordering, not elapsed sleeps.
// No environment files, live services, reset, external providers, or fabricated sessions/ACL results.
// Executed BEFORE the route fix: npm test -- tests/membership-state.test.ts
//   --testNamePattern '\bread before leave' --maxWorkers=1
// Result: 1 failed, 2 skipped; real POST /api/channels/3/read returned 500 instead of 200.
// Server: membershipDto threw "User 2 is not a member of channel 3" after leave committed.
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MembershipDto, ReadResponse, ServerEvent } from '../src/api.ts';
import { start, type Running } from '../src/app.ts';
import { hashPassword } from '../src/auth/password.ts';
import { authenticate, createSession, forgetAllSessions } from '../src/auth/tokens.ts';
import { loadConfig, type Config } from '../src/config.ts';
import * as database from '../src/db.ts';
import type { Db } from '../src/db.ts';
import * as access from '../src/services/access.ts';
import { stopCallMaintenance } from '../src/services/calls.ts';
import { stopCleanup } from '../src/services/cleanup.ts';
import * as dto from '../src/services/dto.ts';
import { stopScheduler } from '../src/services/scheduler.ts';
import type { AuthUser } from '../src/types.ts';
import { DATABASE_URL, makeApi, Socket, testPassword, type Api, type Reply } from './helpers.ts';

const { db } = database;
const ACCOUNT_GATE = 727_408;
const membershipSql = /^select cm\.channel_id, cm\.notify/i;
const unreadCountSql = /^select count\(\*\) as n from notifications where user_id = \$1 and read_at is null/i;
const OPERATIONS = ['read', 'unread', 'notify'] as const;
type Operation = typeof OPERATIONS[number];
type Person = { id: number; token: string; auth: AuthUser };
type Gate = { entered: Promise<void>; release: () => void; restore: () => void; pid?: number };
type Held = { client: pg.PoolClient; pid: number; finish: (commit?: boolean) => Promise<void> };
type StateEvent = Extract<ServerEvent, { t: 'membership.updated' | 'notifications.read' }>;
let running: Running | undefined;
let config: Config;
let api: Api;
let sequence = 0;
const gates: Gate[] = [];
const holds: Held[] = [];
const requests: Promise<unknown>[] = [];
const sockets: Socket[] = [];

function status(reply: Reply, expected: number): void { expect(reply.status).toBe(expected); }
function errorOnly(reply: Reply, expected: number): void {
  status(reply, expected);
  expect(Object.keys(reply.body)).toEqual(['error']);
  expect(typeof reply.body.error.code).toBe('string');
}
function track<T>(request: Promise<T>): Promise<T> { requests.push(request); return request; }
function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Membership test synchronization point not reached')), 5000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

/** The baseline and fixed handler both pass this real check. Nothing returns a fake membership. */
function pauseAfterMember(channelId: number, userId: number): Gate {
  const entered = signal(); const released = signal();
  const original = access.requireMember;
  let paused = false;
  const gate: Gate = { entered: entered.promise, release: released.resolve, restore: () => spy.mockRestore() };
  const spy = vi.spyOn(access, 'requireMember').mockImplementation(async (t, id, actor) => {
    const result = await original(t, id, actor);
    if (!paused && id === channelId && actor.id === userId) {
      paused = true;
      gate.pid = (await t.one<{ pid: number }>('select pg_backend_pid() as pid'))!.pid;
      entered.resolve();
      await released.promise;
    }
    return result;
  });
  gates.push(gate);
  return gate;
}

/** Wrap only the real transaction connection; never add a query before SET TRANSACTION. */
function afterStatements(after: (t: Db, sql: string, params: unknown[]) => Promise<void>) {
  const original = database.tx;
  return vi.spyOn(database, 'tx').mockImplementation((fn) => original((t) => fn({
    query: async (sql, params = []) => {
      const result = await t.query(sql, params); await after(t, sql, params); return result;
    },
    one: async (sql, params = []) => {
      const result = await t.one(sql, params); await after(t, sql, params); return result;
    },
    many: async (sql, params = []) => {
      const result = await t.many(sql, params); await after(t, sql, params); return result;
    },
  } as Db)));
}
function pauseAfter(matches: (sql: string, params: unknown[]) => boolean, observe?: (t: Db, sql: string, params: unknown[]) => Promise<void>): Gate {
  const entered = signal(); const released = signal();
  let paused = false;
  const gate: Gate = { entered: entered.promise, release: released.resolve, restore: () => spy.mockRestore() };
  const spy = afterStatements(async (t, sql, params) => {
    await observe?.(t, sql, params);
    if (paused || !matches(sql, params)) return;
    paused = true;
    gate.pid = (await t.one<{ pid: number }>('select pg_backend_pid() as pid'))!.pid;
    entered.resolve();
    await released.promise;
  });
  gates.push(gate);
  return gate;
}
async function blockedPid(pattern: string, blocker: number): Promise<number | undefined> {
  return (await db.one<{ pid: number }>(
    `select pid from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()
       and wait_event_type = 'Lock' and query ~* $1 and $2::int = any(pg_blocking_pids(pid))`,
    [pattern, blocker],
  ))?.pid;
}
async function waitForLock(pattern: string, blocker: number): Promise<number> {
  const deadline = performance.now() + 5000;
  for (;;) {
    const pid = await blockedPid(pattern, blocker);
    if (pid !== undefined) return pid;
    if (performance.now() >= deadline) throw new Error('Expected membership PostgreSQL lock wait was not observed');
    await new Promise((resolve) => setTimeout(resolve, 10)); // observation cadence, never evidence of ordering
  }
}
/** On the old handler leave really commits here; on the fixed handler PG proves it must wait. */
async function blocksOrFinishes(request: Promise<Reply>, pattern: string, blocker: number): Promise<boolean> {
  let finished = false;
  void request.then(() => { finished = true; }, () => { finished = true; });
  const deadline = performance.now() + 5000;
  for (;;) {
    if (await blockedPid(pattern, blocker) !== undefined) return true;
    if (finished) return false;
    if (performance.now() >= deadline) throw new Error('Neither revocation completion nor a PG lock wait was observed');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
async function hold(sql: string, params: unknown[] = []): Promise<Held> {
  const client = await database.getPool().connect();
  try {
    await client.query('begin');
    await client.query(sql, params);
    const pid = (await client.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
    let finished = false;
    const held: Held = { client, pid, async finish(commit = false) {
      if (finished) return;
      finished = true;
      try { await client.query(commit ? 'commit' : 'rollback'); } finally { client.release(); }
    } };
    holds.push(held);
    return held;
  } catch (error) { try { await client.query('rollback'); } finally { client.release(); } throw error; }
}
function isStateEvent(event: ServerEvent): event is StateEvent {
  return event.t === 'membership.updated' || event.t === 'notifications.read';
}
function recordEvents() {
  const calls: { userId: number; event: StateEvent }[] = [];
  const original = running!.hub.sendToUser.bind(running!.hub);
  vi.spyOn(running!.hub, 'sendToUser').mockImplementation((userId, event) => {
    if (isStateEvent(event)) calls.push({ userId, event: structuredClone(event) });
    original(userId, event);
  });
  return calls;
}
async function socket(who: Person): Promise<Socket> {
  const ws = await Socket.open(running!.port, who.token);
  sockets.push(ws);
  return ws;
}
async function person(role: 'member' | 'admin' = 'member'): Promise<Person> {
  const n = ++sequence;
  const row = await db.one<{ id: number }>(
    `insert into users (email, handle, name, role, password_hash, email_verified_at)
     values ($1, $2, $3, $4, $5, now()) returning id`,
    [`membership-${n}@company.test`, `membership${n}`, `Membership Fixture ${n}`, role, await hashPassword(testPassword())],
  );
  if (!row) throw new Error('Missing membership fixture user');
  const session = await createSession(row.id, 'isolated membership fixture');
  const auth = await authenticate(session.token);
  if (!auth) throw new Error('Membership fixture did not authenticate');
  return { id: row.id, token: session.token, auth };
}
async function channel(owner: Person, members: Person[], visibility: 'public' | 'private' = 'private', kind: 'channel' | 'dm' | 'group' = 'channel'): Promise<number> {
  const n = ++sequence;
  const row = await db.one<{ id: number }>(
    'insert into channels (kind, name, visibility, dm_key, created_by) values ($1, $2, $3, $4, $5) returning id',
    [kind, kind === 'channel' ? `membership-${n}` : null, visibility, kind === 'channel' ? null : `membership-fixture-${n}`, owner.id],
  );
  if (!row) throw new Error('Missing membership fixture channel');
  for (const who of [owner, ...members]) await db.query('insert into channel_members (channel_id, user_id) values ($1, $2)', [row.id, who.id]);
  return row.id;
}
async function message(channelId: number, author: Person, threadRootId: number | null = null): Promise<number> {
  return (await db.one<{ id: number }>(
    'insert into messages (channel_id, user_id, body, thread_root_id) values ($1, $2, $3, $4) returning id',
    [channelId, author.id, 'Synthetic membership-state message', threadRootId],
  ))!.id;
}
async function notification(user: Person, actor: Person, channelId: number, messageId: number, kind: 'mention' | 'announcement' | 'thread_reply', rootId: number | null = null): Promise<number> {
  return (await db.one<{ id: number }>(
    'insert into notifications (user_id, actor_id, channel_id, message_id, kind, thread_root_id) values ($1, $2, $3, $4, $5, $6) returning id',
    [user.id, actor.id, channelId, messageId, kind, rootId],
  ))!.id;
}
async function fixture(operation: Operation = 'read', visibility: 'public' | 'private' = 'private', role: 'member' | 'admin' = 'member', kind: 'channel' | 'dm' | 'group' = 'channel') {
  const owner = await person('admin'); const actor = await person(role);
  const channelId = await channel(owner, [actor], visibility, kind);
  const first = await message(channelId, owner); const reply = await message(channelId, owner, first);
  const second = await message(channelId, owner); const tailReply = await message(channelId, owner, first);
  const otherChannel = await channel(owner, [actor]); const otherMessage = await message(otherChannel, owner);
  const readIds = [await notification(actor, owner, channelId, first, 'mention'), await notification(actor, owner, channelId, second, 'announcement')];
  await notification(actor, owner, channelId, reply, 'thread_reply', first);
  await notification(actor, owner, otherChannel, otherMessage, 'mention');
  await notification(owner, actor, channelId, first, 'mention'); // a different user's row must stay untouched
  if (operation === 'unread') await db.query('update channel_members set last_read_id = $3 where channel_id = $1 and user_id = $2', [channelId, actor.id, second]);
  const membership = await dto.membershipDto(db, actor.id, channelId);
  return { owner, actor, channelId, first, second, reply, tailReply, otherChannel, otherMessage, readIds, membership };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function write(operation: Operation, f: Fixture): Promise<Reply> {
  const path = `/api/channels/${f.channelId}/${operation}`;
  return track(operation === 'notify' ? api.put(path, f.actor.token, { notify: 'muted' })
    : api.post(path, f.actor.token, operation === 'unread' ? { messageId: f.second } : {}));
}
function expectedState(operation: Operation, f: Fixture): ReadResponse {
  const membership: MembershipDto = { ...f.membership,
    lastReadId: operation === 'read' ? f.second : operation === 'unread' ? f.second - 1 : 0,
    notify: operation === 'notify' ? 'muted' : 'default',
    unread: operation === 'read' ? 0 : operation === 'unread' ? 1 : 2,
    mentions: operation === 'read' ? 0 : 2,
  };
  return { membership, notificationsUnread: operation === 'read' ? 2 : 4 };
}
function expectedEvents(operation: Operation, f: Fixture): StateEvent[] {
  const state = expectedState(operation, f);
  return [{ t: 'membership.updated', ...state }, ...(operation === 'read'
    ? [{ t: 'notifications.read' as const, ids: f.readIds, notificationsUnread: state.notificationsUnread }] : [])];
}
function success(reply: Reply, operation: Operation, f: Fixture): void {
  status(reply, 200);
  const state = expectedState(operation, f);
  expect(reply.body).toEqual(operation === 'notify' ? { membership: state.membership } : state);
}
async function businessState(f: Fixture) {
  return {
    members: await db.many('select to_jsonb(cm) as row from channel_members cm where channel_id = any($1::bigint[]) order by channel_id, user_id', [[f.channelId, f.otherChannel]]),
    notifications: await db.many('select to_jsonb(n) as row from notifications n where channel_id = any($1::bigint[]) order by id', [[f.channelId, f.otherChannel]]),
  };
}

beforeAll(async () => {
  const url = new URL(DATABASE_URL); // Only random credentials injected by the existing global setup.
  if (process.env.NODE_ENV !== 'test' || url.hostname !== 'localhost' || url.port !== '54310'
    || url.pathname !== '/teamtalk_test' || url.username !== 'teamtalk' || !url.password || url.search || url.hash) {
    throw new Error('Membership suite requires the existing disposable test PostgreSQL');
  }
  const name = `teamtalk_membership_${randomBytes(6).toString('hex')}`;
  const control = new pg.Client({ connectionString: url.toString() });
  await control.connect();
  try {
    const row = (await control.query<{ database: string; directory: string }>("select current_database() as database, current_setting('data_directory') as directory")).rows[0];
    if (row?.database !== 'teamtalk_test' || row.directory !== fileURLToPath(new URL('../../.tmp/test-pg', import.meta.url))) throw new Error('Not the disposable test cluster');
    await control.query(`create database ${name}`); // Never reuse or drop a database.
  } finally { await control.end(); }
  url.pathname = `/${name}`;
  config = loadConfig({
    NODE_ENV: 'test', PORT: '0', LISTEN_HOST: '127.0.0.1', DATABASE_URL: url.toString(), JWT_SECRET: testPassword(),
    DEMO_MODE: 'false', SEED_DEMO: 'false', ALLOW_SIGNUP: 'false', PURGE_UNUSED_UPLOADS: 'false',
    EMPLOYEE_AUTH: 'true', ALLOWED_EMAIL_DOMAINS: 'company.test', INITIAL_ADMIN_EMAIL: 'membership-owner@company.test',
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
  for (const held of holds) await held.finish();
  await Promise.allSettled(requests);
  vi.restoreAllMocks();
  for (const ws of sockets) ws.close();
  await Promise.all(sockets.map((ws) => ws.waitClosed()));
  gates.length = 0; holds.length = 0; requests.length = 0; sockets.length = 0;
  forgetAllSessions();
});
afterAll(async () => { await running?.close(); }); // Only global setup cleans its disposable cluster.

describe('actual membership/ACL lock ordering', () => {
  it.each(OPERATIONS)('%s before leave survives the original requireMember/leave/DTO race', async (operation) => {
    const f = await fixture(operation);
    const events = recordEvents();
    const gate = pauseAfterMember(f.channelId, f.actor.id);
    const writing = write(operation, f);
    let leaving: Promise<Reply> | undefined;
    let blocked = false;
    try {
      await within(gate.entered);
      expect(events).toEqual([]);
      leaving = track(api.post(`/api/channels/${f.channelId}/leave`, f.actor.token));
      blocked = await blocksOrFinishes(leaving, 'from channels.*for no key update', gate.pid!);
    } finally {
      gate.release();
      await Promise.all([writing, leaving]);
      gate.restore();
    }
    // Pre-fix this is the original 500, with membershipDto's real "not a member" error.
    success(await writing, operation, f);
    expect(blocked).toBe(true);
    status(await leaving!, 204);
    expect(await db.one('select 1 from channel_members where channel_id = $1 and user_id = $2', [f.channelId, f.actor.id])).toBeUndefined();
    expect(events.filter(({ userId, event }) => userId === f.actor.id && event.t === 'membership.updated').map(({ event }) => event))
      .toEqual([expectedEvents(operation, f)[0]]);
    expect(events.filter(({ userId, event }) => userId === f.actor.id && event.t === 'notifications.read' && event.ids.length > 0).map(({ event }) => event))
      .toEqual(expectedEvents(operation, f).slice(1));
  });

  describe.each(['leave', 'remove'] as const)('%s wins the channel lock', (revocation) => {
    describe.each(['public', 'private'] as const)('%s channel', (visibility) => {
      it.each(OPERATIONS)('%s rechecks membership after the real lock wait and never recreates it', async (operation) => {
        const f = await fixture(operation, visibility, 'admin'); // Admin membership is NOT an override.
        const before = await businessState(f);
        const events = recordEvents();
        const gate = pauseAfter((sql, params) => /^delete from channel_members/i.test(sql) && params[0] === f.channelId && params[1] === f.actor.id);
        const revoking = track(revocation === 'leave' ? api.post(`/api/channels/${f.channelId}/leave`, f.actor.token)
          : api.del(`/api/channels/${f.channelId}/members/${f.actor.id}`, f.owner.token));
        let writing: Promise<Reply> | undefined;
        try {
          await within(gate.entered); // The deletion is real but uncommitted; other snapshots still see membership.
          const freshCheck = vi.spyOn(access, 'requireMember');
          writing = write(operation, f);
          await waitForLock('from channels.*for no key update', gate.pid!);
          expect(freshCheck).not.toHaveBeenCalled(); // Access is checked AFTER, not in the waiting statement's snapshot.
          expect(events).toEqual([]);
        } finally {
          gate.release();
          await Promise.all([revoking, writing]);
          gate.restore();
        }
        status(await revoking, 204);
        errorOnly(await writing!, visibility === 'public' ? 403 : 404);
        expect((await writing!).body).toEqual({ error: visibility === 'public'
          ? { code: 'forbidden', message: 'Join this channel first.' }
          : { code: 'not_found', message: 'That channel does not exist.' } });
        const after = await businessState(f);
        expect(after.members).toEqual(before.members.filter(({ row }) => row.channel_id !== f.channelId || row.user_id !== f.actor.id));
        expect(after.notifications).toEqual(before.notifications.filter(({ row }) => visibility === 'public' || row.channel_id !== f.channelId || row.user_id !== f.actor.id));
        // Only the revocation's existing empty-id unread-count event, never a denied write event.
        expect(events).toEqual([{ userId: f.actor.id, event: { t: 'notifications.read', ids: [], notificationsUnread: visibility === 'public' ? 4 : 1 } }]);
        errorOnly(await write(operation, f), visibility === 'public' ? 403 : 404);
        expect(await businessState(f)).toEqual(after);
        expect(events).toHaveLength(1);
      });
    });
  });
});

describe('one transaction through the DTO and notification count', () => {
  it.each(OPERATIONS)('%s keeps uncommitted state private and sends the same DTO only to the owner after commit', async (operation) => {
    const f = await fixture(operation);
    const mine = [await socket(f.actor), await socket(f.actor)];
    const others = [await socket(f.owner), await socket(await person('admin'))];
    const before = await businessState(f);
    const events = recordEvents();
    const member = vi.spyOn(access, 'requireMember');
    const membership = vi.spyOn(dto, 'membershipDto');
    const count = vi.spyOn(dto, 'unreadNotifications');
    const statements: { t: Db; sql: string }[] = [];
    const gate = pauseAfter((sql, params) => unreadCountSql.test(sql) && params[0] === f.actor.id, async (t, sql) => { statements.push({ t, sql }); });
    const writing = write(operation, f);
    try {
      await within(gate.entered); // Both DTO and count have already been read on the writer connection.
      expect(await businessState(f)).toEqual(before); // A second PG connection cannot see any partial write.
      expect(events).toEqual([]);
      await Promise.all([...mine, ...others].map((ws) => ws.sync()));
      for (const ws of [...mine, ...others]) expect(ws.events.filter(isStateEvent)).toEqual([]);
      await expect(hold('select 1 from channels where id = $1 for no key update nowait', [f.channelId])).rejects.toMatchObject({ code: '55P03' });
      expect(new Set(statements.map(({ t }) => t)).size).toBe(1);
      expect(member).toHaveBeenCalledTimes(1); expect(membership).toHaveBeenCalledTimes(1); expect(count).toHaveBeenCalledTimes(1);
      expect(member.mock.calls[0]![0]).not.toBe(db);
      expect(membership.mock.calls[0]![0]).toBe(member.mock.calls[0]![0]);
      expect(count.mock.calls[0]![0]).toBe(member.mock.calls[0]![0]);
      expect(statements.slice(0, 5).map(({ sql }) => sql)).toEqual([
        'set transaction isolation level read committed', 'select pg_advisory_xact_lock_shared($1)',
        expect.stringMatching(/from users where id = \$1 for share$/),
        expect.stringMatching(/from sessions where id = \$1 and user_id = \$2 and revoked_at is null for share$/),
        'select 1 from channels where id = $1 for no key update',
      ]);
      const mutation = statements.findIndex(({ sql }) => /^update channel_members/i.test(sql));
      const hydration = statements.findIndex(({ sql }) => membershipSql.test(sql));
      expect(mutation).toBeGreaterThan(4); expect(hydration).toBeGreaterThan(mutation);
      expect(unreadCountSql.test(statements.at(-1)!.sql)).toBe(true);
    } finally { gate.release(); await writing; gate.restore(); }
    success(await writing, operation, f);
    expect(events).toEqual(expectedEvents(operation, f).map((event) => ({ userId: f.actor.id, event })));
    await Promise.all([...mine, ...others].map((ws) => ws.sync()));
    for (const ws of mine) expect(ws.events.filter(isStateEvent)).toEqual(expectedEvents(operation, f));
    for (const ws of others) expect(ws.events.filter(isStateEvent)).toEqual([]);
    expect(await dto.membershipDto(db, f.actor.id, f.channelId)).toEqual((await writing).body.membership);
    expect(await dto.unreadNotifications(db, f.actor.id)).toBe(expectedState(operation, f).notificationsUnread);
    const after = await businessState(f);
    expect(after.members.filter(({ row }) => row.user_id !== f.actor.id || row.channel_id !== f.channelId))
      .toEqual(before.members.filter(({ row }) => row.user_id !== f.actor.id || row.channel_id !== f.channelId));
    expect(after.notifications.filter(({ row }) => row.user_id !== f.actor.id || row.channel_id !== f.channelId || row.thread_root_id !== null))
      .toEqual(before.notifications.filter(({ row }) => row.user_id !== f.actor.id || row.channel_id !== f.channelId || row.thread_root_id !== null));
  });
});

describe('fresh account, session and role under the existing lock protocol', () => {
  describe.each(OPERATIONS)('%s', (operation) => {
    it.each(['inactive', 'unverified', 'outside-domain', 'demo', 'revoked', 'expired'] as const)('rejects an already-authenticated request after %s commits', async (change) => {
      const f = await fixture(operation);
      const before = await businessState(f);
      const events = recordEvents();
      const member = vi.spyOn(access, 'requireMember');
      const blocker = await hold('select pg_advisory_xact_lock($1)', [ACCOUNT_GATE]);
      const writing = write(operation, f);
      try {
        const pid = await waitForLock('pg_advisory_xact_lock_shared', blocker.pid);
        expect((await db.one<{ waiting: boolean }>(`select exists (select 1 from pg_locks where pid = $1
          and locktype = 'advisory' and classid = 0 and objid = $2 and objsubid = 1 and mode = 'ShareLock' and not granted) as waiting`, [pid, ACCOUNT_GATE]))?.waiting).toBe(true);
        // Middleware has passed with a real session. Change only this fixture, account -> user -> session.
        await blocker.client.query('select 1 from users where id = $1 for update', [f.actor.id]);
        if (change === 'inactive') await blocker.client.query('update users set is_active = false where id = $1', [f.actor.id]);
        if (change === 'unverified') await blocker.client.query('update users set email_verified_at = null where id = $1', [f.actor.id]);
        if (change === 'outside-domain') await blocker.client.query('update users set email = $2 where id = $1', [f.actor.id, `membership-${f.actor.id}@outside.test`]);
        if (change === 'demo') await blocker.client.query('update users set is_demo = true where id = $1', [f.actor.id]);
        if (change === 'revoked') await blocker.client.query('update sessions set revoked_at = now() where id = $1', [f.actor.auth.sessionId]);
        if (change === 'expired') await blocker.client.query("update sessions set expires_at = now() - interval '1 second' where id = $1", [f.actor.auth.sessionId]);
        expect(member).not.toHaveBeenCalled();
        expect(events).toEqual([]);
        await blocker.finish(true);
      } finally { await blocker.finish(); await writing; }
      errorOnly(await writing, 401);
      expect(member).not.toHaveBeenCalled();
      expect(await businessState(f)).toEqual(before);
      expect(events).toEqual([]);
    });

    it('passes the newly demoted role to membership authorization without inventing a session or denying member rights', async () => {
      const f = await fixture(operation, 'private', 'admin');
      const member = vi.spyOn(access, 'requireMember');
      const blocker = await hold('select pg_advisory_xact_lock($1)', [ACCOUNT_GATE]);
      const writing = write(operation, f);
      try {
        await waitForLock('pg_advisory_xact_lock_shared', blocker.pid);
        await blocker.client.query('update users set role = $2 where id = $1', [f.actor.id, 'member']);
        await blocker.finish(true);
      } finally { await blocker.finish(); await writing; }
      success(await writing, operation, f);
      expect(f.actor.auth.role).toBe('admin'); // This was the actual cached middleware identity.
      expect(member).toHaveBeenCalledTimes(1);
      expect(member.mock.calls[0]![2]).toMatchObject({ id: f.actor.id, role: 'member', sessionId: f.actor.auth.sessionId });
      expect((await db.one<{ n: number }>('select count(*) as n from sessions where user_id = $1', [f.actor.id]))?.n).toBe(1);
    });

    it('orders an admin deactivation after a writer that already holds actor and channel locks', async () => {
      const f = await fixture(operation);
      const events = recordEvents();
      const gate = pauseAfterMember(f.channelId, f.actor.id);
      const writing = write(operation, f);
      let deactivating: Promise<Reply> | undefined;
      try {
        await within(gate.entered);
        deactivating = track(api.patch(`/api/admin/users/${f.actor.id}`, f.owner.token, { isActive: false }));
        await waitForLock('pg_advisory_xact_lock\\(', gate.pid!);
        expect((await db.one<{ held: boolean }>(`select exists (select 1 from pg_locks where pid = $1
          and locktype = 'advisory' and classid = 0 and objid = $2 and objsubid = 1 and mode = 'ShareLock' and granted) as held`, [gate.pid, ACCOUNT_GATE]))?.held).toBe(true);
        expect(events).toEqual([]);
      } finally { gate.release(); await Promise.all([writing, deactivating]); gate.restore(); }
      success(await writing, operation, f); status(await deactivating!, 200);
      expect(events).toEqual(expectedEvents(operation, f).map((event) => ({ userId: f.actor.id, event })));
      errorOnly(await write(operation, f), 401);
      expect(events).toHaveLength(expectedEvents(operation, f).length);
    });
  });

  it.each(['user', 'session'] as const)('rechecks after a direct %s row wait, not only the advisory gate', async (row) => {
    const f = await fixture();
    const before = await businessState(f);
    const events = recordEvents();
    const blocker = await hold(row === 'user' ? 'select 1 from users where id = $1 for update' : 'select 1 from sessions where id = $1 for update',
      [row === 'user' ? f.actor.id : f.actor.auth.sessionId]);
    const writing = write('read', f);
    try {
      await waitForLock(`from ${row === 'user' ? 'users' : 'sessions'}.*for share`, blocker.pid);
      if (row === 'user') await blocker.client.query('update users set is_active = false where id = $1', [f.actor.id]);
      else await blocker.client.query('update sessions set revoked_at = now() where id = $1', [f.actor.auth.sessionId]);
      await blocker.finish(true);
    } finally { await blocker.finish(); await writing; }
    errorOnly(await writing, 401);
    expect(await businessState(f)).toEqual(before); expect(events).toEqual([]);
  });
});

type FaultPoint = 'marker' | 'notifications' | 'membership' | 'count';
async function assertRollback(operation: Operation, point: FaultPoint): Promise<void> {
  const f = await fixture(operation);
  const before = await businessState(f);
  const events = recordEvents();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined); // Expected, injected SQL failure only.
  let injected = false; let code: unknown; let notificationUpdate = false;
  let inside: { last_read_id: number; notify: string } | undefined;
  afterStatements(async (t, sql) => {
    if (/^update notifications set read_at/i.test(sql)) notificationUpdate = true;
    const matches = point === 'marker' ? /^update channel_members/i.test(sql)
      : point === 'notifications' ? /^update notifications set read_at/i.test(sql)
      : point === 'membership' ? membershipSql.test(sql) : unreadCountSql.test(sql);
    if (injected || !matches) return;
    injected = true;
    inside = await t.one('select last_read_id, notify from channel_members where channel_id = $1 and user_id = $2', [f.channelId, f.actor.id]);
    try { await t.query('select 1 / 0'); } // Real PostgreSQL 22012 aborts the transaction, not a mocked DB response.
    catch (error) { code = (error as { code?: string }).code; throw error; }
  });
  errorOnly(await write(operation, f), 500);
  expect(injected).toBe(true); expect(code).toBe('22012');
  const state = expectedState(operation, f);
  expect(inside).toEqual({ last_read_id: state.membership.lastReadId, notify: state.membership.notify });
  expect(notificationUpdate).toBe(operation === 'read' && point !== 'marker');
  expect(await businessState(f)).toEqual(before);
  expect(events).toEqual([]); expect(warning).not.toHaveBeenCalled();
}

describe('rollback never publishes membership or notification state', () => {
  it('rolls back read between the marker update and notification updates', () => assertRollback('read', 'marker'));
  it('rolls back read after notification updates', () => assertRollback('read', 'notifications'));
  describe.each(OPERATIONS)('%s', (operation) => {
    it.each(['membership', 'count'] as const)('rolls back if the %s read fails before commit', (point) => assertRollback(operation, point));
    it('rolls back if its real locked session expires after the DTO/count but before commit', async () => {
      const f = await fixture(operation);
      const expiresAt = Date.now() + 300_000;
      await db.query('update sessions set expires_at = $2 where id = $1', [f.actor.auth.sessionId, new Date(expiresAt)]);
      const before = await businessState(f);
      const events = recordEvents();
      const gate = pauseAfter((sql, params) => unreadCountSql.test(sql) && params[0] === f.actor.id);
      const writing = write(operation, f);
      let restoreClock = () => undefined as void;
      try {
        await within(gate.entered);
        // Only wall time is controlled: actual PG rows/locks/mutations and rollback remain real.
        const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1);
        restoreClock = () => clock.mockRestore();
      } finally { gate.release(); await writing; restoreClock(); gate.restore(); }
      errorOnly(await writing, 401);
      expect(await businessState(f)).toEqual(before); expect(events).toEqual([]);
    });
  });
});

describe('post-commit delivery failure is not a rollback', () => {
  it.each([
    ['read', 'membership.updated'], ['read', 'notifications.read'], ['unread', 'membership.updated'], ['notify', 'membership.updated'],
  ] as const)('%s succeeds even when %s delivery throws, with a fixed safe warning', async (operation, failAt) => {
    const f = await fixture(operation);
    let committed = false;
    const originalTx = database.tx;
    vi.spyOn(database, 'tx').mockImplementation(async (fn) => { const value = await originalTx(fn); committed = true; return value; });
    const attempts: { userId: number; event: StateEvent; committed: boolean }[] = [];
    const originalSend = running!.hub.sendToUser.bind(running!.hub);
    vi.spyOn(running!.hub, 'sendToUser').mockImplementation((userId, event) => {
      if (isStateEvent(event)) attempts.push({ userId, event, committed });
      if (event.t === failAt) throw new Error('Synthetic private payload postgresql://fixture:private@example.invalid/db');
      originalSend(userId, event);
    });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    success(await write(operation, f), operation, f);
    expect(attempts).toEqual(expectedEvents(operation, f).slice(0, failAt === 'notifications.read' ? 2 : 1)
      .map((event) => ({ userId: f.actor.id, event, committed: true })));
    expect(warning.mock.calls).toEqual([['[membership] Change committed; live update unavailable.']]);
    const state = expectedState(operation, f);
    expect(await dto.membershipDto(db, f.actor.id, f.channelId)).toEqual(state.membership);
    expect(await dto.unreadNotifications(db, f.actor.id)).toBe(state.notificationsUnread);
  });
});

describe('unchanged response, marker and notification semantics', () => {
  it('uses only disposable fixtures with providers, seeding and destructive cleanup disabled', async () => {
    expect(config.host).toBe('127.0.0.1'); expect(config.seedDemo).toBe(false); expect(config.demoMode).toBe(false);
    expect(config.purgeUnusedUploads).toBe(false); expect(config.employeeAuth.emailProvider).toBe('test');
    expect(config.calling.stunUrls).toEqual([]); expect(config.calling.turnUrls).toEqual([]);
    expect((await db.one<{ n: number }>('select count(*) as n from email_verifications'))?.n).toBe(0);
  });

  it.each(OPERATIONS)('%s retains authentication and input validation without writes/events', async (operation) => {
    const f = await fixture(operation);
    const before = await businessState(f);
    const events = recordEvents();
    const path = `/api/channels/${f.channelId}/${operation}`;
    const valid = operation === 'read' ? {} : operation === 'unread' ? { messageId: f.second } : { notify: 'muted' };
    const invalid = operation === 'read' ? { lastReadId: 0 } : operation === 'unread' ? { messageId: 'not-an-id' } : { notify: 'invalid' };
    const call = (token: string | null, body: unknown) => operation === 'notify' ? api.put(path, token, body) : api.post(path, token, body);
    errorOnly(await call(null, valid), 401);
    errorOnly(await call('invalid-token', valid), 401);
    errorOnly(await call(f.actor.token, invalid), 400);
    expect(await businessState(f)).toEqual(before); expect(events).toEqual([]);
  });

  it.each(OPERATIONS)('%s does not grant outsider admins membership, leak private channels, or fake success', async (operation) => {
    const outsider = await person('admin');
    const events = recordEvents();
    for (const visibility of ['private', 'public'] as const) {
      const f = await fixture(operation, visibility);
      const before = await businessState(f);
      const denied = await write(operation, { ...f, actor: outsider });
      errorOnly(denied, visibility === 'public' ? 403 : 404);
      const missing = await write(operation, { ...f, actor: outsider, channelId: 999_999_999 });
      errorOnly(missing, 404);
      if (visibility === 'private') expect(denied.body).toEqual(missing.body);
      expect(await businessState(f)).toEqual(before);
    }
    expect((await db.one<{ n: number }>('select count(*) as n from channel_members where user_id = $1', [outsider.id]))?.n).toBe(0);
    expect(events).toEqual([]);
  });

  it('read is bounded, monotonic and idempotent; only matching own top-level notifications become read', async () => {
    const f = await fixture();
    const before = await businessState(f);
    const events = recordEvents();
    const path = `/api/channels/${f.channelId}/read`;
    const partial = await api.post(path, f.actor.token, { lastReadId: f.first });
    status(partial, 200);
    expect(partial.body).toEqual({ membership: { ...f.membership, lastReadId: f.first, unread: 1, mentions: 1 }, notificationsUnread: 3 });
    expect(events).toEqual([
      { userId: f.actor.id, event: { t: 'membership.updated', ...partial.body } },
      { userId: f.actor.id, event: { t: 'notifications.read', ids: [f.readIds[0]], notificationsUnread: 3 } },
    ]);
    events.length = 0;
    expect(f.reply).toBeLessThan(f.second); expect(f.tailReply).toBeGreaterThan(f.second);
    const capped = await api.post(path, f.actor.token, { lastReadId: f.otherMessage });
    success(capped, 'read', f); // Ignores the newer reply and a different channel's newer message.
    expect(events).toEqual([
      { userId: f.actor.id, event: { t: 'membership.updated', ...capped.body } },
      { userId: f.actor.id, event: { t: 'notifications.read', ids: [f.readIds[1]], notificationsUnread: 2 } },
    ]);
    const after = await businessState(f);
    expect(after.notifications.filter(({ row }) => !f.readIds.includes(row.id)))
      .toEqual(before.notifications.filter(({ row }) => !f.readIds.includes(row.id)));
    expect(after.notifications.filter(({ row }) => f.readIds.includes(row.id)).every(({ row }) => row.read_at !== null)).toBe(true);
    events.length = 0;
    expect((await api.post(path, f.actor.token, { lastReadId: f.first })).body).toEqual(capped.body);
    expect((await api.post(path, f.actor.token)).body).toEqual(capped.body); // Omitted body still means newest root.
    expect(await businessState(f)).toEqual(after); // No second read_at rewrite or backward marker move.
    expect(events).toEqual([0, 1].map(() => ({ userId: f.actor.id, event: { t: 'membership.updated', ...capped.body } })));
    // A high existing marker does not make a bounded read consume later notifications.
    await db.query('update notifications set read_at = null where id = $1', [f.readIds[1]]);
    events.length = 0;
    const lower = await api.post(path, f.actor.token, { lastReadId: f.first });
    expect(lower.body).toEqual({ membership: { ...capped.body.membership, mentions: 1 }, notificationsUnread: 3 });
    expect(events).toEqual([{ userId: f.actor.id, event: { t: 'membership.updated', ...lower.body } }]);
  });

  it('read preserves empty-channel zero and existing unread exclusions for own, system and deleted messages', async () => {
    const owner = await person(); const actor = await person(); const id = await channel(owner, [actor]);
    const events = recordEvents();
    const membership = await dto.membershipDto(db, actor.id, id);
    const empty = await api.post(`/api/channels/${id}/read`, actor.token);
    status(empty, 200); expect(empty.body).toEqual({ membership, notificationsUnread: 0 });
    await message(id, actor);
    await db.query("insert into messages (channel_id, user_id, kind, system) values ($1, $2, 'system', $3::jsonb)", [id, owner.id, JSON.stringify({ type: 'created' })]);
    const deleted = await message(id, owner);
    await db.query('update messages set deleted_at = now() where id = $1', [deleted]);
    expect((await dto.membershipDto(db, actor.id, id)).unread).toBe(0);
    const read = await api.post(`/api/channels/${id}/read`, actor.token);
    status(read, 200); expect(read.body).toEqual({ membership: { ...membership, lastReadId: deleted }, notificationsUnread: 0 });
    expect(events.every(({ event }) => event.t === 'membership.updated')).toBe(true);
  });

  it('unread uses the numeric messageId - 1 boundary, never moves forward or reopens notifications', async () => {
    const f = await fixture('unread');
    success(await write('read', f), 'read', f);
    const notifications = (await businessState(f)).notifications;
    const events = recordEvents();
    const unread = await write('unread', f);
    status(unread, 200);
    const state = { membership: { ...f.membership, lastReadId: f.second - 1, unread: 1, mentions: 0 }, notificationsUnread: 2 };
    expect(unread.body).toEqual(state);
    const later = await api.post(`/api/channels/${f.channelId}/unread`, f.actor.token, { messageId: f.otherMessage });
    status(later, 200); expect(later.body).toEqual(state); // No new membership/message-id semantics.
    const all = await api.post(`/api/channels/${f.channelId}/unread`, f.actor.token, { messageId: 1 });
    status(all, 200); expect(all.body).toEqual({ membership: { ...state.membership, lastReadId: 0, unread: 2 }, notificationsUnread: 2 });
    expect((await businessState(f)).notifications).toEqual(notifications);
    expect(events).toEqual([state, state, all.body].map((body) => ({ userId: f.actor.id, event: { t: 'membership.updated', ...body } })));
  });

  it.each(['default', 'all', 'mentions', 'muted'] as const)('notify %s keeps MembershipResponse, marker and notification history unchanged', async (notify) => {
    const f = await fixture('notify');
    const before = await businessState(f);
    const events = recordEvents();
    const membership = { ...f.membership, notify };
    for (let i = 0; i < 2; i++) {
      const reply = await api.put(`/api/channels/${f.channelId}/notify`, f.actor.token, { notify });
      status(reply, 200); expect(reply.body).toEqual({ membership });
    }
    expect((await businessState(f)).notifications).toEqual(before.notifications);
    expect(events).toEqual([0, 1].map(() => ({ userId: f.actor.id, event: { t: 'membership.updated', membership, notificationsUnread: 4 } })));
  });

  it.each(OPERATIONS)('%s still works for archived/default/announcement channels and preserves hidden DMs/groups', async (operation) => {
    for (const kind of ['channel', 'dm', 'group'] as const) {
      const f = await fixture(operation, 'private', 'member', kind);
      if (kind === 'channel') await db.query('update channels set archived_at = now(), is_announcement = true, is_default = true where id = $1', [f.channelId]);
      else await db.query('update channel_members set hidden = true where channel_id = $1 and user_id = $2', [f.channelId, f.actor.id]);
      f.membership = await dto.membershipDto(db, f.actor.id, f.channelId);
      success(await write(operation, f), operation, f);
    }
  });
});
