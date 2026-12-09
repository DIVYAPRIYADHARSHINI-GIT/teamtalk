// Real loopback HTTP + PostgreSQL; no mocked search results or alternate router.
// A NEW database in the existing disposable global setup, never an environment/live database.
// Only synthetic inserts and search GETs; no reset/drop/delete or shared fixture/setup edits.
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEARCH_MAX_OFFSET } from '../../shared/search-limits.ts';
import type { SearchResponse } from '../src/api.ts';
import { start, type Running } from '../src/app.ts';
import { hashPassword } from '../src/auth/password.ts';
import { createSession } from '../src/auth/tokens.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { db } from '../src/db.ts';
import { stopCallMaintenance } from '../src/services/calls.ts';
import { stopCleanup } from '../src/services/cleanup.ts';
import { stopScheduler } from '../src/services/scheduler.ts';
import { DATABASE_URL, makeApi, testPassword, type Api, type Reply } from './helpers.ts';

const DATABASE_NAME = 'teamtalk_search_pagination_test';
const QUERY = 'paginationsentinel';
const MATCHES = SEARCH_MAX_OFFSET + 73;
const BASE_TIME = '2026-01-01T00:00:00Z';
const TYPES = ['messages', 'files'] as const;
type SearchType = SearchResponse['type'];
type Person = { id: number; token: string };
type Fixture = { channelId: number; messages: number[]; files: number[] };
type Options = Record<string, string | number>;
let running: Running | undefined;
let config: Config;
let api: Api;
let reader: Person;
let outsider: Person;
let readable: Fixture;
let publicChannel: Fixture;
let hiddenChannel: Fixture;
let hiddenDm: Fixture;
let initialState: unknown[];
let sequence = 0;

async function safeStep<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    throw new Error(`Isolated search-pagination fixture failed (${typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'unavailable'}); details withheld`);
  }
}

async function person(role: 'member' | 'admin' = 'member'): Promise<Person> {
  const n = ++sequence;
  const passwordHash = await hashPassword(testPassword());
  const row = await safeStep(() => db.one<{ id: number }>(
    `insert into users (email, handle, name, role, password_hash, email_verified_at)
     values ($1, $2, $3, $4, $5, now()) returning id`,
    [`pagination-${n}@company.test`, `pagination${n}`, `Pagination Fixture ${n}`, role, passwordHash],
  ));
  if (!row) throw new Error('Missing search-pagination fixture user');
  const session = await safeStep(() => createSession(row.id, 'isolated search-pagination fixture'));
  return { id: row.id, token: session.token };
}

async function fixture(people: Person[], count: number, visibility: 'private' | 'public' = 'private', kind: 'channel' | 'dm' = 'channel'): Promise<Fixture> {
  const n = ++sequence;
  const channel = await db.one<{ id: number }>(
    'insert into channels (kind, name, visibility, dm_key, created_by) values ($1, $2, $3, $4, $5) returning id',
    [kind, kind === 'channel' ? `pagination-${n}` : null, visibility,
      kind === 'dm' ? people.map((p) => p.id).sort((a, b) => a - b).join(':') : null, people[0]!.id],
  );
  if (!channel) throw new Error('Missing search-pagination fixture channel');
  for (const who of people) await db.query('insert into channel_members (channel_id, user_id) values ($1, $2)', [channel.id, who.id]);
  const body = `${QUERY} synthetic pagination fixture`;
  const messages = await db.many<{ id: number }>(
    `insert into messages (channel_id, user_id, body, created_at)
     select $1, $2, $3, $4::timestamptz + n * interval '1 second'
       from generate_series(1, $5::integer) as n returning id`,
    [channel.id, people[0]!.id, body, BASE_TIME, count],
  );
  const bytes = Buffer.from(body);
  const files = await db.many<{ id: number }>(
    `insert into files (uploader_id, channel_id, message_id, name, ext, mime, kind, size, sha256, data, content_text, created_at)
     select $1, $2, m.id, $3 || '-' || m.id || '.txt', 'txt', 'text/plain', 'document', $4, $5, $6, $7, m.created_at
       from messages m where m.id = any($8::bigint[]) order by m.id returning id`,
    [people[0]!.id, channel.id, QUERY, bytes.length, createHash('sha256').update(bytes).digest('hex'), bytes, body, messages.map((m) => m.id)],
  );
  return { channelId: channel.id, messages: messages.map((m) => m.id).sort((a, b) => b - a), files: files.map((f) => f.id).sort((a, b) => b - a) };
}

function request(type: SearchType, options: Options = {}, who = reader): Promise<Reply> {
  const query = new URLSearchParams({ q: QUERY, type });
  for (const [key, value] of Object.entries(options)) query.set(key, String(value));
  return api.get(`/api/search?${query}`, who.token);
}

async function page(type: SearchType, options: Options = {}, who = reader): Promise<SearchResponse> {
  const reply = await request(type, options, who);
  expect(reply.status).toBe(200);
  expect(reply.headers.get('cache-control')).toBe('no-store');
  const result = reply.body as SearchResponse;
  expect(result.type).toBe(type);
  expect(type === 'messages' ? result.files : result.messages).toEqual([]);
  return result;
}

function ids(result: SearchResponse): number[] {
  return result.type === 'messages' ? result.messages.map((m) => m.message.id) : result.files.map((f) => f.file.id);
}

function expectPage(result: SearchResponse, allIds: number[], offset: number, limit: number): void {
  expect(result).toMatchObject({ total: allIds.length, offset });
  expect(ids(result)).toEqual(allIds.slice(offset, offset + limit));
}

function errorOnly(reply: Reply, status: number): void {
  expect(reply.status).toBe(status);
  expect(Object.keys(reply.body)).toEqual(['error']);
}

async function databaseSnapshot(): Promise<unknown[]> {
  const tables = await db.many<{ name: string }>("select tablename as name from pg_tables where schemaname = 'public' order by tablename");
  const snapshot: unknown[] = [];
  for (const { name } of tables) {
    if (!/^[a-z_]+$/.test(name)) throw new Error('Unexpected fixture table name');
    // Includes attachment bytes and full timestamp precision, not only counts or driver Dates.
    snapshot.push([name, await db.many(`select to_jsonb(r) as row from "${name}" r order by to_jsonb(r)::text`)]);
  }
  snapshot.push(['sequences', await db.many("select sequencename, last_value from pg_sequences where schemaname = 'public' order by sequencename")]);
  return snapshot;
}

beforeAll(async () => {
  // Same strict fixture guards as the isolated task/call-history suites; credentials are injected.
  const url = new URL(DATABASE_URL);
  expect(process.env.NODE_ENV === 'test' && url.hostname === 'localhost' && url.port === '54310'
    && url.pathname === '/teamtalk_test' && url.username === 'teamtalk' && url.password.length > 0 && !url.search && !url.hash).toBe(true);
  const control = new pg.Client({ connectionString: url.toString() });
  await safeStep(async () => {
    await control.connect();
    try {
      const row = (await control.query<{ database: string; directory: string }>("select current_database() as database, current_setting('data_directory') as directory")).rows[0];
      if (row?.database !== 'teamtalk_test' || row.directory !== fileURLToPath(new URL('../../.tmp/test-pg', import.meta.url))) throw new Error('Not the disposable setup');
      await control.query(`create database ${DATABASE_NAME}`); // Fail on collision; never reuse or drop.
    } finally { await control.end(); }
  });
  url.pathname = `/${DATABASE_NAME}`;
  config = loadConfig({
    NODE_ENV: 'test', PORT: '0', LISTEN_HOST: '127.0.0.1', DATABASE_URL: url.toString(), JWT_SECRET: testPassword(),
    DEMO_MODE: 'false', SEED_DEMO: 'false', ALLOW_SIGNUP: 'false', EMPLOYEE_AUTH: 'false', EMAIL_PROVIDER: 'disabled',
    PURGE_UNUSED_UPLOADS: 'false', CALLS_ENABLED: 'false', CALL_STUN_URLS: '', CALL_TURN_URLS: '',
    FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false',
  });
  running = await start(config, () => undefined);
  stopScheduler(); stopCleanup(); await stopCallMaintenance(); // Stop workers BEFORE inserting fixtures.
  api = makeApi(`http://127.0.0.1:${running.port}`);
  expect((await db.one<{ name: string }>('select current_database() as name'))?.name).toBe(DATABASE_NAME);
  reader = await person();
  outsider = await person('admin'); // An admin still cannot read another person's private conversations.
  const peer = await person();
  readable = await fixture([reader], MATCHES);
  publicChannel = await fixture([outsider], 7, 'public');
  hiddenChannel = await fixture([outsider, peer], 23);
  hiddenDm = await fixture([outsider, peer], 29, 'private', 'dm');
  initialState = await databaseSnapshot();
});

afterAll(async () => { await running?.close(); }); // Existing global setup alone owns disposable PG cleanup.

it('keeps the 2000 offset bound and uses only guarded local fixtures with real authentication', async () => {
  expect(SEARCH_MAX_OFFSET).toBe(2000);
  expect(config.host).toBe('127.0.0.1');
  expect(config.seedDemo).toBe(false);
  expect(config.purgeUnusedUploads).toBe(false);
  expect(config.linkPreviews).toBe(false);
  expect(config.employeeAuth.emailProvider).toBe('disabled');
  expect(config.calling.stunUrls).toEqual([]);
  expect(config.calling.turnUrls).toEqual([]);
  for (const type of TYPES) {
    errorOnly(await api.get(`/api/search?type=${type}&q=${QUERY}`), 401);
    expect(readable[type]).toHaveLength(MATCHES);
  }
});

describe.each(TYPES)('%s pagination', (type) => {
  it.each(['newest', 'relevance'] as const)('returns the full last legal default-sized page and uncapped total with %s sorting', async (sort) => {
    const options = { channelId: readable.channelId, sort };
    const first = await page(type, options);
    expectPage(first, readable[type], 0, 20);
    expect(first.hasMore).toBe(true);
    const last = await page(type, { ...options, offset: SEARCH_MAX_OFFSET });
    expectPage(last, readable[type], SEARCH_MAX_OFFSET, 20);
    expect(last.total).toBe(MATCHES);
    expect(last.total).toBeGreaterThan(SEARCH_MAX_OFFSET + ids(last).length);
    expect(last.hasMore).toBe(false);
  });

  it.each([1, 20, 37, 50])('offers the exact boundary but never a next offset beyond it with limit=%i', async (limit) => {
    const options = { channelId: readable.channelId, limit };
    const before = SEARCH_MAX_OFFSET - limit;
    const legal = await page(type, { ...options, offset: before });
    expectPage(legal, readable[type], before, limit);
    expect(legal.hasMore).toBe(true);
    expect(legal.offset + ids(legal).length).toBe(SEARCH_MAX_OFFSET);

    // Checking only the current offset would wrongly offer 2001 from these unaligned pages.
    const crossing = await page(type, { ...options, offset: before + 1 });
    expectPage(crossing, readable[type], before + 1, limit);
    expect(crossing.offset + ids(crossing).length).toBe(SEARCH_MAX_OFFSET + 1);
    expect(crossing.hasMore).toBe(false);

    const last = await page(type, { ...options, offset: SEARCH_MAX_OFFSET });
    expectPage(last, readable[type], SEARCH_MAX_OFFSET, limit);
    expect(last.hasMore).toBe(false);
  });

  it('follows every offered default-sized page without requesting 2020, losing rows, or inventing a smaller total', async () => {
    const loaded: number[] = [];
    let offset = 0;
    let requests = 0;
    for (;;) {
      expect(offset).toBeLessThanOrEqual(SEARCH_MAX_OFFSET);
      const result = await page(type, { channelId: readable.channelId, offset });
      requests++;
      expectPage(result, readable[type], offset, 20);
      loaded.push(...ids(result));
      const nextOffset = result.offset + ids(result).length;
      if (!result.hasMore) {
        expect(result.offset).toBe(SEARCH_MAX_OFFSET);
        expect(nextOffset).toBe(SEARCH_MAX_OFFSET + 20);
        break;
      }
      expect(nextOffset).toBeGreaterThan(offset);
      expect(nextOffset).toBeLessThanOrEqual(SEARCH_MAX_OFFSET);
      offset = nextOffset;
    }
    expect(requests).toBe(101);
    expect(loaded).toEqual(readable[type].slice(0, SEARCH_MAX_OFFSET + 20));
    expect(new Set(loaded).size).toBe(loaded.length);
    expect(loaded.length).toBeLessThan(MATCHES);
  });

  it('still rejects explicit over-ceiling offsets with HTTP 400 rather than clamping them', async () => {
    for (const offset of [SEARCH_MAX_OFFSET + 1, SEARCH_MAX_OFFSET + 20, SEARCH_MAX_OFFSET + 50]) {
      const reply = await request(type, { offset });
      errorOnly(reply, 400);
      expect(reply.body.error.code).toBe('validation');
      expect(Object.keys(reply.body.error.fields)).toEqual(['offset']);
    }
  });

  it('keeps page rows and full totals scoped, including at the ceiling, without leaking private channels or DMs', async () => {
    const visibleIds = [...readable[type], ...publicChannel[type]].sort((a, b) => b - a);
    for (const offset of [0, SEARCH_MAX_OFFSET - 20, SEARCH_MAX_OFFSET]) {
      const result = await page(type, { offset, sort: 'newest' });
      expectPage(result, visibleIds, offset, 20);
      expect(result.total).toBe(MATCHES + 7);
      expect(result.hasMore).toBe(offset < SEARCH_MAX_OFFSET);
    }
    for (const hidden of [hiddenChannel, hiddenDm]) errorOnly(await request(type, { channelId: hidden.channelId }), 404);
    errorOnly(await request(type, { channelId: readable.channelId }, outsider), 404);
    const outsiderIds = [...publicChannel[type], ...hiddenChannel[type], ...hiddenDm[type]].sort((a, b) => b - a);
    expectPage(await page(type, { sort: 'newest' }, outsider), outsiderIds, 0, 20);
    const byOutsider = await page(type, { userId: outsider.id });
    expectPage(byOutsider, publicChannel[type], 0, 20);
    expect(byOutsider.hasMore).toBe(false);
  });

  it('applies the same ceiling to filter-only searches without changing channel/author/date scope or totals', async () => {
    const options = { q: '', channelId: readable.channelId, userId: reader.id, from: BASE_TIME, to: '2026-01-02T00:00:00Z' };
    const last = await page(type, { ...options, offset: SEARCH_MAX_OFFSET });
    expectPage(last, readable[type], SEARCH_MAX_OFFSET, 20);
    expect(last.hasMore).toBe(false);
    const narrowed = { ...options, from: '2026-01-01T00:00:01Z', to: '2026-01-01T00:00:08Z', limit: 5 };
    const narrowedIds = readable[type].slice(-7);
    const first = await page(type, narrowed);
    expectPage(first, narrowedIds, 0, 5);
    expect(first.hasMore).toBe(true);
    const tail = await page(type, { ...narrowed, offset: 5 });
    expectPage(tail, narrowedIds, 5, 5);
    expect(tail.hasMore).toBe(false);
  });

  it('still reports honest totals and no continuation when a small or empty result is exhausted', async () => {
    const first = await page(type, { channelId: publicChannel.channelId, limit: 5 });
    expectPage(first, publicChannel[type], 0, 5);
    expect(first.hasMore).toBe(true);
    const last = await page(type, { channelId: publicChannel.channelId, offset: 5, limit: 5 });
    expectPage(last, publicChannel[type], 5, 5);
    expect(last.hasMore).toBe(false);
    const empty = await page(type, { q: 'nonmatchingpaginationfixture', offset: SEARCH_MAX_OFFSET });
    expectPage(empty, [], SEARCH_MAX_OFFSET, 20);
    expect(empty.hasMore).toBe(false);
  });
});

it('leaves every fixture row, attachment byte, and sequence unchanged after successful, exhausted and rejected searches', async () => {
  for (const type of TYPES) {
    await page(type, { offset: SEARCH_MAX_OFFSET });
    await page(type, { channelId: publicChannel.channelId, offset: 5 });
    errorOnly(await request(type, { offset: SEARCH_MAX_OFFSET + 20 }), 400);
    errorOnly(await request(type, { channelId: hiddenDm.channelId }), 404);
  }
  // Boolean comparison avoids exposing session/password material if the snapshot differs.
  expect(isDeepStrictEqual(await databaseSnapshot(), initialState)).toBe(true);
});
