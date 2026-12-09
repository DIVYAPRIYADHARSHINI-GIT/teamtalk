// Real loopback HTTP + PostgreSQL in a NEW database owned by the existing disposable setup.
// No environment database, reset, deletion, live calls, WebSockets, media, email or relay requests.
// Metadata is inserted as synthetic fixtures; workers stop BEFORE any fixture is inserted.
// Timing gates delay real SQL; they never fabricate authorization or database results.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CallHistoryResponse, CallKind, CallState } from '../src/api.ts';
import { start, type Running } from '../src/app.ts';
import { hashPassword } from '../src/auth/password.ts';
import { authenticate, createSession } from '../src/auth/tokens.ts';
import { loadConfig, type Config } from '../src/config.ts';
import * as database from '../src/db.ts';
import type { Db } from '../src/db.ts';
import * as access from '../src/services/access.ts';
import * as calls from '../src/services/calls.ts';
import { stopCleanup } from '../src/services/cleanup.ts';
import { stopScheduler } from '../src/services/scheduler.ts';
import type { AuthUser } from '../src/types.ts';
import { DATABASE_URL, makeApi, testPassword, type Api, type Reply } from './helpers.ts';

const { db } = database;
const DATABASE_NAME = 'teamtalk_call_history_test';
const ACCOUNT_GATE = 727_408;
const HISTORY_KEYS = ['id', 'channelId', 'callerId', 'calleeId', 'kind', 'state', 'createdAt', 'answeredAt', 'startedAt', 'endedAt', 'reason'].sort();
const BASE_TIME = '2026-01-01T10:00:00.123456Z';
const CURSOR_ID = '11111111-1111-4111-8111-111111111111';
const cursorPayload = { v: 1, createdAt: BASE_TIME, id: CURSOR_ID };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
const rawCursor = (value: string) => Buffer.from(value, 'utf8').toString('base64url');
type Person = { id: number; token: string; auth: AuthUser };
let running: Running | undefined;
let config: Config;
let api: Api;
let sequence = 0;
let validator: Person;
const secrets: string[] = [];

function status(reply: Reply, expected: number): void { expect(reply.status).toBe(expected); }
function errorOnly(reply: Reply, expected: number): void {
  status(reply, expected);
  expect(Object.keys(reply.body)).toEqual(['error']);
  expect(typeof reply.body.error.code).toBe('string');
}
async function safeStep<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    throw new Error(`Isolated call-history fixture failed (${typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'unavailable'}); details withheld`);
  }
}
async function session(id: number): Promise<Person> {
  const created = await safeStep(() => createSession(id, 'isolated call-history fixture'));
  const auth = await authenticate(created.token);
  if (!auth) throw new Error('Call-history fixture could not authenticate');
  secrets.push(created.token, auth.sessionId);
  return { id, token: created.token, auth };
}
async function person(role: 'member' | 'admin' = 'member'): Promise<Person> {
  const n = ++sequence;
  const email = `history-${n}@company.test`;
  const password = testPassword();
  const hash = await hashPassword(password);
  secrets.push(email, password, hash);
  const row = await safeStep(() => db.one<{ id: number }>(
    `insert into users (email, handle, name, role, password_hash, email_verified_at)
     values ($1, $2, $3, $4, $5, now()) returning id`,
    [email, `history${n}`, `History Fixture ${n}`, role, hash],
  ));
  if (!row) throw new Error('Missing call-history fixture user');
  return session(row.id);
}
async function conversation(people: Person[], kind: 'dm' | 'group' | 'channel' = 'dm', visibility: 'public' | 'private' = 'private'): Promise<number> {
  const n = ++sequence;
  const row = await safeStep(() => db.one<{ id: number }>(
    `insert into channels (kind, name, visibility, dm_key, created_by) values ($1, $2, $3, $4, $5) returning id`,
    [kind, kind === 'channel' ? `history-${n}` : null, kind === 'channel' ? visibility : 'private',
      kind === 'channel' ? null : `history-fixture-${n}`, people[0]?.id ?? null],
  ));
  if (!row) throw new Error('Missing call-history fixture channel');
  for (const who of people) await safeStep(() => db.query('insert into channel_members (channel_id, user_id) values ($1, $2)', [row.id, who.id]));
  return row.id;
}
async function pair() {
  const a = await person(); const b = await person();
  return { a, b, channelId: await conversation([a, b]) };
}
type CallInput = { id?: string; createdAt?: string; kind?: CallKind; state?: CallState; meetingId?: string };
async function call(channelId: number, caller: Person, callee: Person, input: CallInput = {}): Promise<string> {
  const id = input.id ?? randomUUID();
  const state = input.state ?? 'ended';
  const answered = !['ringing', 'missed'].includes(state);
  const connected = ['active', 'ended'].includes(state);
  const terminal = ['ended', 'declined', 'missed', 'failed'].includes(state);
  const reasons: Partial<Record<CallState, string>> = { ended: 'hangup', declined: 'declined', missed: 'ring_timeout', failed: 'connection_timeout' };
  const callerClient = randomUUID(); const calleeClient = answered ? randomUUID() : null;
  secrets.push(callerClient); if (calleeClient) secrets.push(calleeClient);
  await safeStep(() => db.query(
    `insert into calls (id, channel_id, caller_id, callee_id, caller_client_id, callee_client_id,
       caller_session_id, callee_session_id, meeting_id, kind, state, created_at, answered_at, started_at,
       ended_at, expires_at, caller_connected_at, callee_connected_at, caller_lease_expires_at, callee_lease_expires_at, reason)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz,
       case when $13 then $12::timestamptz + interval '1 second' end,
       case when $14 then $12::timestamptz + interval '2 seconds' end,
       case when $15 then $12::timestamptz + interval '90 seconds' end,
       $12::timestamptz + interval '45 seconds',
       case when $14 then $12::timestamptz + interval '2 seconds' end,
       case when $14 then $12::timestamptz + interval '2 seconds' end,
       case when $13 then $12::timestamptz + interval '75 seconds' end,
       case when $13 then $12::timestamptz + interval '75 seconds' end, $16)`,
    [id, channelId, caller.id, callee.id, callerClient, calleeClient, caller.auth.sessionId,
      answered ? callee.auth.sessionId : null, input.meetingId ?? null, input.kind ?? 'voice', state,
      input.createdAt ?? BASE_TIME, answered, connected, terminal, reasons[state] ?? null],
  ));
  return id;
}
async function history(who: Person, query = ''): Promise<CallHistoryResponse> {
  const reply = await api.get(`/api/calls/history${query ? `?${query}` : ''}`, who.token);
  status(reply, 200); expect(reply.headers.get('cache-control')).toBe('no-store');
  expect(Object.keys(reply.body).sort()).toEqual(['calls', 'nextCursor']);
  return reply.body;
}
const ids = (page: CallHistoryResponse) => page.calls.map((row) => row.id);
const continuation = (cursor: string, limit = 25) => `before=${encodeURIComponent(cursor)}&limit=${limit}`;
async function databaseSnapshot(): Promise<unknown[]> {
  const tables = await db.many<{ name: string }>("select tablename as name from pg_tables where schemaname = 'public' order by tablename");
  const snapshot: unknown[] = [];
  for (const { name } of tables) {
    if (!/^[a-z_]+$/.test(name)) throw new Error('Unexpected fixture table name');
    // JSONB keeps all timestamp precision; comparing driver Dates would conceal microsecond writes.
    snapshot.push([name, await db.many(`select to_jsonb(r) as row from "${name}" r order by to_jsonb(r)::text`)]);
  }
  return snapshot;
}
function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Call-history synchronization point not reached')), 5000); })]); }
  finally { if (timer) clearTimeout(timer); }
}
function pauseAfterMany(pattern: RegExp) {
  const entered = signal(); const release = signal(); const original = database.tx; let paused = false;
  const spy = vi.spyOn(database, 'tx').mockImplementation((fn) => original((t) => fn({ ...t,
    many: async (sql, params = []) => {
      const rows = await t.many(sql, params);
      if (!paused && pattern.test(sql)) { paused = true; entered.resolve(); await release.promise; }
      return rows;
    },
  } as Db)));
  return { entered: entered.promise, release: release.resolve, restore: () => spy.mockRestore() };
}
async function waitForAccountGate(): Promise<void> {
  const end = Date.now() + 5000;
  for (;;) {
    const row = await db.one<{ waiting: boolean }>(`select exists (select 1 from pg_stat_activity a join pg_locks l on l.pid = a.pid
      where a.datname = current_database() and a.pid <> pg_backend_pid() and l.locktype = 'advisory'
      and l.classid = 0 and l.objid = $1 and l.objsubid = 1 and not l.granted
      and cardinality(pg_blocking_pids(a.pid)) > 0) as waiting`, [ACCOUNT_GATE]);
    if (row?.waiting) return;
    if (Date.now() >= end) throw new Error('Expected real account-gate wait was not observed');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeAll(async () => {
  const url = new URL(DATABASE_URL); // Only global-setup's injected random credentials.
  expect(process.env.NODE_ENV === 'test' && url.hostname === 'localhost' && url.port === '54310'
    && url.pathname === '/teamtalk_test' && url.username === 'teamtalk' && url.password.length > 0 && !url.search && !url.hash).toBe(true);
  const control = new pg.Client({ connectionString: url.toString() });
  await safeStep(async () => {
    await control.connect();
    try {
      const row = (await control.query<{ database: string; directory: string }>("select current_database() as database, current_setting('data_directory') as directory")).rows[0];
      if (row?.database !== 'teamtalk_test' || row.directory !== fileURLToPath(new URL('../../.tmp/test-pg', import.meta.url))) throw new Error('Not the disposable setup');
      await control.query(`create database ${DATABASE_NAME}`); // Fail on collision; never reuse/drop a database.
    } finally { await control.end(); }
  });
  url.pathname = `/${DATABASE_NAME}`;
  config = loadConfig({ NODE_ENV: 'test', PORT: '0', LISTEN_HOST: '127.0.0.1', DATABASE_URL: url.toString(), JWT_SECRET: testPassword(),
    DEMO_MODE: 'false', SEED_DEMO: 'false', ALLOW_SIGNUP: 'false', PURGE_UNUSED_UPLOADS: 'false',
    EMPLOYEE_AUTH: 'true', ALLOWED_EMAIL_DOMAINS: 'company.test', INITIAL_ADMIN_EMAIL: 'history-admin@company.test',
    PUBLIC_APP_URL: 'http://127.0.0.1:5310', EMAIL_PROVIDER: 'test', EMAIL_VERIFICATION_METHOD: 'link',
    CALLS_ENABLED: 'true', CALL_STUN_URLS: '', CALL_TURN_URLS: '', CALL_TURN_SHARED_SECRET: '',
    FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false' });
  secrets.push(config.jwtSecret, url.password);
  running = await start(config, () => undefined);
  stopScheduler(); stopCleanup(); await calls.stopCallMaintenance();
  api = makeApi(`http://127.0.0.1:${running.port}`);
  expect((await db.one<{ name: string }>('select current_database() as name'))?.name).toBe(DATABASE_NAME);
  validator = await person();
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { await running?.close(); }); // Global setup alone owns disposable PG cleanup.

describe('participant-scoped display history', () => {
  it('uses only the isolated fixture and requires a real authenticated session', async () => {
    expect(config.host).toBe('127.0.0.1'); expect(config.seedDemo).toBe(false); expect(config.purgeUnusedUploads).toBe(false);
    expect(config.employeeAuth.emailProvider).toBe('test'); expect(config.calling.stunUrls).toEqual([]); expect(config.calling.turnUrls).toEqual([]);
    expect((await db.one<{ n: number }>('select count(*) as n from email_verifications'))?.n).toBe(0);
    errorOnly(await api.get('/api/calls/history'), 401);
    errorOnly(await api.get('/api/calls/history', 'invalid-token'), 401);
    expect(await history(validator)).toEqual({ calls: [], nextCursor: null });
  });

  it('returns real outgoing and incoming calls across own DMs, never outsiders or an Admin override', async () => {
    const { a, b, channelId } = await pair(); const c = await person(); const admin = await person('admin'); const outsider = await person();
    const ac = await conversation([a, c]); const bc = await conversation([b, c]);
    const outgoing = await call(channelId, a, b, { createdAt: '2026-02-02T00:00:00.000001Z', kind: 'video' });
    const incoming = await call(ac, c, a, { createdAt: '2026-02-01T00:00:00.000001Z', state: 'missed' });
    const unrelated = await call(bc, b, c, { createdAt: '2026-02-03T00:00:00.000001Z' });
    expect(ids(await history(a))).toEqual([outgoing, incoming]);
    expect(ids(await history(b))).toEqual([unrelated, outgoing]);
    expect(ids(await history(c))).toEqual([unrelated, incoming]);
    expect(await history(admin)).toEqual({ calls: [], nextCursor: null });
    expect(await history(outsider)).toEqual({ calls: [], nextCursor: null });
    const adminDm = await conversation([admin, b]); const ownAdminCall = await call(adminDm, b, admin);
    expect(ids(await history(admin))).toEqual([ownAdminCall]);
  });

  it('does not require old call sessions, online presence, availability or visible-in-sidebar membership', async () => {
    const { a, b, channelId } = await pair(); const id = await call(channelId, a, b);
    await db.query('update sessions set revoked_at = now() where user_id = any($1::bigint[])', [[a.id, b.id]]);
    await db.query("update users set availability = 'dnd' where id = $1", [b.id]);
    await db.query("update channel_members set hidden = true, notify = 'muted' where channel_id = $1", [channelId]);
    const current = await session(a.id);
    expect(ids(await history(current))).toEqual([id]);
  });

  it.each(['public', 'private'] as const)('excludes %s named-channel records even when both original people are members', async (visibility) => {
    const a = await person(); const b = await person();
    const named = await conversation([a, b], 'channel', visibility);
    await conversation([a, b]); // They are eligible DM counterparts, but this call belongs to a channel.
    await call(named, a, b);
    expect(await history(a)).toEqual({ calls: [], nextCursor: null });
  });

  it('excludes group-DMs even if they happen to have only two members', async () => {
    const a = await person(); const b = await person();
    await conversation([a, b]); const group = await conversation([a, b], 'group'); await call(group, a, b);
    expect(await history(a)).toEqual({ calls: [], nextCursor: null });
  });
});

describe('bounded keyset pagination', () => {
  it('defaults to 25, supports 100, and returns a partial final page with no cursor', async () => {
    const { a, b, channelId } = await pair();
    const inserted: string[] = [];
    for (let i = 0; i < 127; i++) inserted.push(await call(channelId, i % 2 ? b : a, i % 2 ? a : b));
    const expected = inserted.sort().reverse();
    const defaults = await history(a); expect(ids(defaults)).toEqual(expected.slice(0, 25)); expect(typeof defaults.nextCursor).toBe('string');
    const first = await history(a, 'limit=100'); expect(ids(first)).toEqual(expected.slice(0, 100)); expect(typeof first.nextCursor).toBe('string');
    const last = await history(a, continuation(first.nextCursor!, 100));
    expect(ids(last)).toEqual(expected.slice(100)); expect(last.nextCursor).toBeNull();
  });

  it('orders timestamp ties by UUID DESC and preserves sub-millisecond boundaries without gaps or duplicates', async () => {
    const { a, b, channelId } = await pair();
    const fixtures = [
      ['00000000-0000-4000-8000-000000000004', '2026-03-01T12:00:00.123456Z'],
      ['00000000-0000-4000-8000-000000000003', '2026-03-01T12:00:00.123456Z'],
      ['00000000-0000-4000-8000-000000000002', '2026-03-01T12:00:00.123456Z'],
      ['00000000-0000-4000-8000-000000000007', '2026-03-01T12:00:00.123455Z'],
      ['00000000-0000-4000-8000-000000000005', '2026-03-01T12:00:00.123001Z'],
      ['00000000-0000-4000-8000-000000000006', '2026-03-01T12:00:00.123000Z'],
      ['00000000-0000-4000-8000-000000000001', '2026-03-01T12:00:00.122999Z'],
    ];
    for (const index of [4, 1, 6, 2, 0, 5, 3]) {
      const [id, createdAt] = fixtures[index]!; await call(channelId, a, b, { id, createdAt });
    }
    const seen: string[] = []; let cursor: string | null = null;
    for (let pageNumber = 0; pageNumber < 4; pageNumber++) {
      const page = await history(a, cursor ? continuation(cursor, 2) : 'limit=2');
      expect(ids(page)).toEqual(fixtures.slice(pageNumber * 2, pageNumber * 2 + 2).map(([id]) => id));
      seen.push(...ids(page)); cursor = page.nextCursor;
      if (pageNumber < 3) {
        expect(typeof cursor).toBe('string');
        expect(JSON.parse(Buffer.from(cursor!, 'base64url').toString('utf8'))).toEqual({ v: 1,
          createdAt: fixtures[pageNumber * 2 + 1]![1], id: fixtures[pageNumber * 2 + 1]![0] });
      } else { expect(cursor).toBeNull(); expect(page.calls).toHaveLength(1); }
    }
    expect(seen).toEqual(fixtures.map(([id]) => id)); expect(new Set(seen).size).toBe(fixtures.length);
    const exact = await history(a, 'limit=7'); expect(exact.nextCursor).toBeNull();
  });

  it('does not repeat earlier rows when a newer call is inserted between pages', async () => {
    const { a, b, channelId } = await pair();
    const older = await call(channelId, a, b, { createdAt: '2026-01-01T00:00:00.000001Z' });
    const newer = await call(channelId, b, a, { createdAt: '2026-01-02T00:00:00.000001Z' });
    const first = await history(a, 'limit=1'); expect(ids(first)).toEqual([newer]);
    await call(channelId, a, b, { createdAt: '2026-01-03T00:00:00.000001Z' });
    const second = await history(a, continuation(first.nextCursor!, 1)); expect(ids(second)).toEqual([older]); expect(second.nextCursor).toBeNull();
  });

  it('filters ineligible histories before LIMIT/lookahead, with neither short pages nor hidden-only cursors', async () => {
    const { a, b, channelId } = await pair(); const hidden = await person(); const hiddenDm = await conversation([a, hidden]);
    const visible: string[] = [];
    for (let i = 0; i < 3; i++) visible.push(await call(channelId, a, b));
    for (let i = 0; i < 30; i++) await call(hiddenDm, a, hidden, { createdAt: '2026-02-01T00:00:00.123456Z' });
    await db.query('update users set email_verified_at = null where id = $1', [hidden.id]);
    const first = await history(a, 'limit=2'); expect(ids(first)).toEqual(visible.sort().reverse().slice(0, 2));
    const last = await history(a, continuation(first.nextCursor!, 2)); expect(ids(last)).toEqual(visible.slice(2)); expect(last.nextCursor).toBeNull();
    expect((await history(a, 'limit=3')).nextCursor).toBeNull();
    await db.query('update users set is_active = false where id = $1', [b.id]);
    expect(await history(a, 'limit=1')).toEqual({ calls: [], nextCursor: null });
  });

  it('treats replayed and forged cursors only as boundaries, not authority for an outsider or Admin', async () => {
    const { a, b, channelId } = await pair(); const outsider = await person(); const admin = await person('admin');
    await call(channelId, a, b); await call(channelId, b, a);
    const first = await history(a, 'limit=1');
    for (const who of [outsider, admin]) {
      expect(await history(who, continuation(first.nextCursor!, 1))).toEqual({ calls: [], nextCursor: null });
      expect(await history(who, continuation(encode({ ...cursorPayload, createdAt: '9999-12-31T23:59:59.999999Z' }), 100))).toEqual({ calls: [], nextCursor: null });
    }
    const ownDm = await conversation([admin, outsider]); const own = await call(ownDm, admin, outsider, { createdAt: '2025-01-01T00:00:00.000001Z' });
    expect(ids(await history(admin, continuation(first.nextCursor!, 100)))).toEqual([own]);
  });

  it('continues by the stored tuple after the cursor row becomes inaccessible and rechecks remaining membership', async () => {
    const { a, b, channelId } = await pair(); const c = await person(); const ac = await conversation([a, c]);
    const older = await call(ac, c, a, { createdAt: '2026-01-01T00:00:00.123455Z' });
    await call(channelId, a, b, { createdAt: '2026-01-01T00:00:00.123456Z' });
    const first = await history(a, 'limit=1');
    await db.query('update channels set archived_at = now() where id = $1', [channelId]);
    expect(ids(await history(a, continuation(first.nextCursor!, 1)))).toEqual([older]);
    await db.query('update channels set archived_at = now() where id = $1', [ac]);
    expect(await history(a, continuation(first.nextCursor!, 1))).toEqual({ calls: [], nextCursor: null });
  });
});

const invalidQueries = [
  ['zero limit', 'limit=0'], ['negative limit', 'limit=-1'], ['over maximum', 'limit=101'], ['oversized integer', 'limit=999999999999999999999999'],
  ['empty limit', 'limit='], ['fraction', 'limit=1.5'], ['exponent', 'limit=1e2'], ['leading zero', 'limit=025'], ['plus sign', 'limit=%2B1'],
  ['whitespace', 'limit=%2025'], ['boolean', 'limit=true'], ['infinity', 'limit=Infinity'], ['duplicate limit', 'limit=1&limit=2'],
  ['limit array', 'limit[]=25'], ['nested limit', 'limit[value]=25'], ['unknown actor', 'userId=1'], ['unknown channel', 'channelId=1'],
  ['unknown role scope', 'scope=all'], ['unknown offset', 'offset=0'], ['empty cursor', 'before='], ['duplicate cursor', `before=${encode(cursorPayload)}&before=${encode(cursorPayload)}`],
  ['cursor array', `before[]=${encode(cursorPayload)}`], ['nested cursor', `before[id]=${CURSOR_ID}`], ['prototype key', '__proto__=anything'],
];
const invalidCursors: [string, string][] = [
  ['not encoded JSON', 'not-a-cursor'], ['raw timestamp', BASE_TIME], ['raw UUID', CURSOR_ID], ['bad alphabet', '!bad!'],
  ['padded base64', `${encode(cursorPayload)}=`], ['oversized cursor', 'a'.repeat(257)], ['invalid UTF-8', Buffer.from([255]).toString('base64url')],
  ['null', encode(null)], ['array', encode([cursorPayload])], ['string', encode('cursor')], ['unknown version', encode({ ...cursorPayload, v: 2 })],
  ['missing timestamp', encode({ v: 1, id: CURSOR_ID })], ['missing id', encode({ v: 1, createdAt: BASE_TIME })],
  ['unknown cursor field', encode({ ...cursorPayload, userId: 1 })], ['duplicate JSON key', rawCursor(`{"v":1,"createdAt":"${BASE_TIME}","id":"${CURSOR_ID}","v":1}`)],
  ['noncanonical JSON', rawCursor(JSON.stringify(cursorPayload, null, 1))], ['uppercase UUID', encode({ ...cursorPayload, id: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' })],
  ['invalid UUID', encode({ ...cursorPayload, id: 'not-a-uuid' })], ['numeric UUID', encode({ ...cursorPayload, id: 1 })],
  ...['2026-02-30T10:00:00.123456Z', '2025-02-29T10:00:00.123456Z', '2026-01-01T24:00:00.123456Z',
    '0000-01-01T00:00:00.123456Z', 'infinity', '2026-01-01T00:00:00.123456', '2026-01-01T00:00:00.123456+01:00',
    '2026-01-01T00:00:00.123Z', '2026-01-01T00:00:00.1234567Z', "2026-01-01'; select 1; --"].map((createdAt): [string, string] => [`invalid timestamp ${createdAt}`, encode({ ...cursorPayload, createdAt })]),
];
describe('strict query and opaque-cursor validation', () => {
  it.each(invalidQueries)('rejects %s', async (_label, query) => { errorOnly(await api.get(`/api/calls/history?${query}`, validator.token), 400); });
  it.each(invalidCursors)('rejects cursor: %s', async (_label, cursor) => { errorOnly(await api.get(`/api/calls/history?${continuation(cursor)}`, validator.token), 400); });
});

const accountChanges = [
  ['inactive', 'is_active = false'], ['unverified', 'email_verified_at = null'], ['demo identity', 'is_demo = true'],
  ['noncompany email', "email = 'history-ineligible@outside.test'"], ['company subdomain', "email = 'history-ineligible@sub.company.test'"],
  ['malformed email', "email = 'history@@company.test'"],
] as const;
describe('fresh actor/session/participant checks', () => {
  it.each(['revoked', 'expired'] as const)('denies a %s session even with a warm middleware cache', async (change) => {
    const { a, b, channelId } = await pair(); await call(channelId, a, b); await history(a);
    expect((await authenticate(a.token)) !== null).toBe(true);
    await db.query(`update sessions set ${change === 'revoked' ? 'revoked_at = now()' : "expires_at = now() - interval '1 second'"} where id = $1`, [a.auth.sessionId]);
    const before = await databaseSnapshot();
    errorOnly(await api.get('/api/calls/history', a.token), 401);
    expect(isDeepStrictEqual(before, await databaseSnapshot())).toBe(true);
  });

  it.each(accountChanges)('denies a now-%s actor without trusting cached eligibility', async (_label, change) => {
    const { a, b, channelId } = await pair(); await call(channelId, a, b); await history(a);
    await db.query(`update users set ${change} where id = $1`, [a.id]);
    try { errorOnly(await api.get('/api/calls/history', a.token), 401); }
    finally { // Restore only this synthetic email to avoid uniqueness collisions with later cases.
      if (change.startsWith('email =')) await db.query('update users set email = $2 where id = $1', [a.id, a.auth.email]);
    }
  });

  it.each(accountChanges)('hides history for a now-%s peer in either caller/callee direction', async (_label, change) => {
    const { a, b, channelId } = await pair(); await call(channelId, a, b); await call(channelId, b, a); await history(a);
    await db.query(`update users set ${change} where id = $1`, [b.id]);
    try { expect(await history(a)).toEqual({ calls: [], nextCursor: null }); }
    finally { if (change.startsWith('email =')) await db.query('update users set email = $2 where id = $1', [b.id, b.auth.email]); }
  });

  it('uses the freshly locked role after an Admin demotion, without broadening private history', async () => {
    const admin = await person('admin'); const b = await person(); const outsider = await person();
    const ownDm = await conversation([admin, b]); const otherDm = await conversation([b, outsider]);
    const own = await call(ownDm, admin, b); await call(otherDm, b, outsider);
    await history(admin);
    await db.query("update users set role = 'member' where id = $1", [admin.id]);
    expect((await authenticate(admin.token))?.role).toBe('admin'); // Deliberately stale, real cache.
    const observed: string[] = []; const original = access.withContentActor;
    vi.spyOn(access, 'withContentActor').mockImplementation((user, action) => original(user, (t, actor) => {
      observed.push(actor.role); return action(t, actor);
    }));
    expect(ids(await history(admin))).toEqual([own]); expect(observed).toEqual(['member']);
  });

  it.each(['actor', 'peer'] as const)('rechecks %s changes committed while waiting for the existing account gate', async (target) => {
    const { a, b, channelId } = await pair(); await call(channelId, a, b); await history(a);
    const locker = await database.getPool().connect(); let committed = false; let request: Promise<Reply> | undefined;
    try {
      await locker.query('begin'); await locker.query('select pg_advisory_xact_lock($1)', [ACCOUNT_GATE]);
      request = api.get('/api/calls/history', a.token);
      await waitForAccountGate();
      await locker.query('update users set is_active = false where id = $1', [target === 'actor' ? a.id : b.id]);
      await locker.query('commit'); committed = true;
      const reply = await within(request);
      if (target === 'actor') errorOnly(reply, 401);
      else { status(reply, 200); expect(reply.body).toEqual({ calls: [], nextCursor: null }); }
    } finally {
      try { if (!committed) await locker.query('rollback'); } finally { locker.release(); }
      if (request) await request;
    }
  });

  it('rejects a session that expires after the page SELECT but before the guarded response', async () => {
    const { a, b, channelId } = await pair(); await call(channelId, a, b);
    const expiresAt = Date.now() + 1500;
    await db.query('update sessions set expires_at = $2 where id = $1', [a.auth.sessionId, new Date(expiresAt)]);
    const before = await databaseSnapshot(); const gate = pauseAfterMany(/from calls c/);
    const request = api.get('/api/calls/history', a.token);
    try {
      await within(gate.entered);
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiresAt - Date.now() + 20)));
    } finally { gate.release(); await request; gate.restore(); }
    errorOnly(await request, 401);
    expect(isDeepStrictEqual(before, await databaseSnapshot())).toBe(true);
  });

  it('follows the existing employee-mode switch while still requiring active accounts', async () => {
    const { a, b, channelId } = await pair(); const id = await call(channelId, a, b);
    await db.query('update users set is_demo = true, email_verified_at = null where id = $1', [b.id]);
    expect(await history(a)).toEqual({ calls: [], nextCursor: null });
    config.employeeAuth.enabled = false;
    try {
      expect(ids(await history(a))).toEqual([id]);
      await db.query('update users set is_active = false where id = $1', [b.id]);
      expect(await history(a)).toEqual({ calls: [], nextCursor: null });
    } finally { config.employeeAuth.enabled = true; }
  });
});

describe('current original one-to-one membership', () => {
  it.each(['archived', 'caller removed', 'callee removed', 'peer replaced', 'third member', 'changed to group'] as const)(
    'filters %s even if it changes after the counterpart lookup', async (change) => {
      const { a, b, channelId } = await pair(); const other = await person(); const parking = await conversation([]);
      await call(channelId, a, b); await call(channelId, b, a); expect((await history(a)).calls).toHaveLength(2);
      const gate = pauseAfterMany(/from channel_members own/); const request = api.get('/api/calls/history?limit=1', a.token);
      try {
        await within(gate.entered);
        if (change === 'archived') await db.query('update channels set archived_at = now() where id = $1', [channelId]);
        else if (change === 'caller removed' || change === 'callee removed') {
          // Move only the synthetic membership instead of deleting anything. The original DM
          // has really lost that membership, while the row remains in a separate fixture channel.
          await db.query('update channel_members set channel_id = $3 where channel_id = $1 and user_id = $2',
            [channelId, change === 'caller removed' ? a.id : b.id, parking]);
        } else if (change === 'peer replaced') await db.query('update channel_members set user_id = $3 where channel_id = $1 and user_id = $2', [channelId, b.id, other.id]);
        else if (change === 'third member') await db.query('insert into channel_members (channel_id, user_id) values ($1, $2)', [channelId, other.id]);
        else await db.query("update channels set kind = 'group' where id = $1", [channelId]);
      } finally { gate.release(); await request; gate.restore(); }
      const reply = await request; status(reply, 200); expect(reply.body).toEqual({ calls: [], nextCursor: null });
      expect(await history(a)).toEqual({ calls: [], nextCursor: null });
    },
  );

  it('rejects mismatched original participants even when each is an eligible counterpart in another DM', async () => {
    const { a, b, channelId } = await pair(); const other = await person(); await conversation([a, other]);
    await call(channelId, a, other); await call(channelId, other, a);
    expect(await history(a)).toEqual({ calls: [], nextCursor: null });
    expect(await history(b)).toEqual({ calls: [], nextCursor: null });
  });
});

describe('DTO privacy and strictly observational history', () => {
  it('returns only the DTO allowlist and an identity-free cursor, excluding all control/transport metadata', async () => {
    const { a, b, channelId } = await pair(); const meetingId = randomUUID();
    await safeStep(() => db.query(`insert into meetings (id, channel_id, organizer_id, participant_id, title, kind, starts_at, ends_at, time_zone)
      values ($1, $2, $3, $4, 'Synthetic history invite', 'video', $5::timestamptz, $5::timestamptz + interval '30 minutes', 'UTC')`,
    [meetingId, channelId, a.id, b.id, BASE_TIME]));
    secrets.push(meetingId);
    const id = await call(channelId, a, b, { kind: 'video', meetingId });
    await call(channelId, b, a, { createdAt: '2025-12-31T10:00:00.123456Z', state: 'missed' });
    const previous = config.calling;
    config.calling = { ...previous, turnUrls: ['turn:relay.invalid:3478'], turnSharedSecret: testPassword() };
    secrets.push(config.calling.turnSharedSecret, ...config.calling.turnUrls);
    try {
      const page = await history(a, 'limit=1'); expect(page.calls).toHaveLength(1);
      const row = page.calls[0]!;
      expect(Object.keys(row).sort()).toEqual(HISTORY_KEYS);
      expect(row).toEqual({ id, channelId, callerId: a.id, calleeId: b.id, kind: 'video', state: 'ended', createdAt: BASE_TIME,
        answeredAt: '2026-01-01T10:00:01.123456Z', startedAt: '2026-01-01T10:00:02.123456Z', endedAt: '2026-01-01T10:01:30.123456Z', reason: 'hangup' });
      const cursorText = Buffer.from(page.nextCursor!, 'base64url').toString('utf8');
      expect(Object.keys(JSON.parse(cursorText)).sort()).toEqual(['createdAt', 'id', 'v']);
      const serialized = JSON.stringify(page) + cursorText;
      expect(secrets.some((secret) => serialized.includes(secret))).toBe(false);
      for (const field of ['email', 'callerClientId', 'calleeClientId', 'callerSessionId', 'calleeSessionId', 'meetingId', 'expiresAt', 'sdp', 'candidate', 'iceServers', 'credential', 'password_hash']) {
        expect(serialized.includes(`"${field}"`)).toBe(false);
      }
    } finally { config.calling = previous; }
  });

  it('leaves every persisted table unchanged, including expired live calls, and invokes no control or maintenance path', async () => {
    const { a, b, channelId } = await pair(); const outsider = await person();
    const states: CallState[] = ['ringing', 'connecting', 'active', 'ended', 'declined', 'missed', 'failed'];
    for (const state of states) await call(channelId, a, b, { state });
    const before = await databaseSnapshot();
    const getCall = vi.spyOn(calls, 'getCall'); const expire = vi.spyOn(calls, 'expireCalls');
    const maintenance = vi.spyOn(calls, 'startCallMaintenance'); const configRead = vi.spyOn(calls, 'callConfig');
    const announce = vi.spyOn(running!.hub, 'sendToUser');
    const statements: string[] = []; const original = database.tx;
    vi.spyOn(database, 'tx').mockImplementation((fn) => original((t) => fn({
      query: (sql, params) => { statements.push(sql); return t.query(sql, params); },
      one: (sql, params) => { statements.push(sql); return t.one(sql, params); },
      many: (sql, params) => { statements.push(sql); return t.many(sql, params); },
    } as Db)));
    const enabled = config.calling.enabled; config.calling.enabled = false;
    try {
      for (const who of [a, b]) {
        const page = await history(who, 'limit=100');
        expect(page.calls.map((row) => row.state).sort()).toEqual([...states].sort());
        expect(page.nextCursor).toBeNull();
        for (const row of page.calls) expect(Object.keys(row).sort()).toEqual(HISTORY_KEYS);
      }
      expect(await history(outsider)).toEqual({ calls: [], nextCursor: null });
      errorOnly(await api.get('/api/calls/history?limit=0', a.token), 400);
      errorOnly(await api.get(`/api/calls/history?before=${encode({ ...cursorPayload, v: 9 })}`, a.token), 400);
    } finally { config.calling.enabled = enabled; }
    expect(statements.length > 0).toBe(true);
    expect(statements.every((sql) => /^\s*select\b/i.test(sql) || sql === 'set transaction isolation level read committed')).toBe(true);
    expect(getCall).not.toHaveBeenCalled(); expect(expire).not.toHaveBeenCalled(); expect(maintenance).not.toHaveBeenCalled();
    expect(configRead).not.toHaveBeenCalled(); expect(announce).not.toHaveBeenCalled();
    expect(isDeepStrictEqual(before, await databaseSnapshot())).toBe(true);
  });
});
