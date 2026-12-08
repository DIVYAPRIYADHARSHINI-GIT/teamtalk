// Source-derived regressions for content authorization. NOT an executed-baseline report.
// Real loopback HTTP, PostgreSQL transactions/FKs and WS; no alternate app, providers or reset.
// Gates pause real statements/transactions, never fake authorization or a database outcome.
// The parent must execute this suite serially: existing global setup owns the throwaway PG.
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CallDto, MessageDto } from '../src/api.ts';
import { start, type Running } from '../src/app.ts';
import { hashPassword } from '../src/auth/password.ts';
import { authenticate, createSession } from '../src/auth/tokens.ts';
import { loadConfig, type Config } from '../src/config.ts';
import * as database from '../src/db.ts';
import type { Db } from '../src/db.ts';
import { expireCalls } from '../src/services/calls.ts';
import { runDue, stopScheduler } from '../src/services/scheduler.ts';
import { DATABASE_URL, makeApi, Socket, testPassword, type Api, type Reply } from './helpers.ts';

const { db } = database;
type Person = { id: number; token: string; handle: string; sessionId: string };
let running: Running | undefined;
let api: Api;
let config: Config;
let sequence = 0;
const sockets: Socket[] = [];
const calls: string[] = [];
const channelLockSql = /from channels where id = \$1 for no key update/i;
const messageInsertSql = /insert into messages as m/i;

function status(reply: Reply, expected: number): void { expect(reply.status).toBe(expected); }
function errorOnly(reply: Reply, expected: number): void {
  status(reply, expected);
  expect(Object.keys(reply.body)).toEqual(['error']);
  expect(typeof reply.body.error.code).toBe('string');
}
function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function within<T>(promise: Promise<T>, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Content test synchronization point was not reached')), ms);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
type Gate = { entered: Promise<void>; release: () => void; restore: () => void };

/** Reaching tx proves real HTTP middleware has already attached the request's actor. */
function pauseNextTransaction(): Gate {
  const entered = signal();
  const released = signal();
  const original = database.tx;
  const spy = vi.spyOn(database, 'tx').mockImplementationOnce(async (fn) => {
    entered.resolve();
    await released.promise;
    return original(fn);
  });
  return { entered: entered.promise, release: released.resolve, restore: () => spy.mockRestore() };
}

/** Pause AFTER a selected real statement, keeping its database locks until released. */
function pauseAfterStatement(matches: (sql: string, params: unknown[]) => boolean): Gate {
  const entered = signal();
  const released = signal();
  const original = database.tx;
  let paused = false;
  const spy = vi.spyOn(database, 'tx').mockImplementation((fn) => original((t) => fn({
    ...t,
    one: async (sql, params = []) => {
      const row = await t.one(sql, params);
      if (!paused && matches(sql, params)) {
        paused = true;
        entered.resolve();
        await released.promise;
      }
      return row;
    },
  } as Db)));
  return { entered: entered.promise, release: released.resolve, restore: () => spy.mockRestore() };
}

async function during(gate: Gate, request: Promise<Reply>, change: () => Promise<void>): Promise<Reply> {
  try {
    await within(gate.entered);
    await change();
  } finally {
    gate.release();
    try { await request; } finally { gate.restore(); }
  }
  return request;
}

/** Observe an actual PG lock wait, not a sleep-based assumption that a request is blocked. */
async function waitForDbWait(pattern: string): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const row = await db.one<{ blocked: boolean }>(
      `select exists (select 1 from pg_stat_activity
        where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock'
          and query ~* $1 and cardinality(pg_blocking_pids(pid)) > 0) as blocked`, [pattern],
    );
    if (row?.blocked) return;
    if (Date.now() >= deadline) throw new Error('Expected content PostgreSQL lock wait was not observed');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
async function hold(sql: string, params: unknown[]) {
  const client = await database.getPool().connect();
  try {
    await client.query('begin');
    await client.query(sql, params);
  } catch (error) { await client.query('rollback'); client.release(); throw error; }
  let finished = false;
  return {
    client,
    async finish(commit = false) {
      if (finished) return;
      finished = true;
      try { await client.query(commit ? 'commit' : 'rollback'); } finally { client.release(); }
    },
  };
}

async function person(role: 'member' | 'admin' = 'member'): Promise<Person> {
  const n = ++sequence;
  const row = await db.one<{ id: number; handle: string }>(
    `insert into users (email, handle, name, role, password_hash, email_verified_at)
     values ($1, $2, $3, $4, $5, now()) returning id, handle`,
    [`content-${n}@company.test`, `content${n}`, `Content Fixture ${n}`, role, await hashPassword(testPassword())],
  );
  if (!row) throw new Error('Missing content fixture account');
  const session = await createSession(row.id, 'isolated content integration fixture');
  const auth = await authenticate(session.token);
  if (!auth) throw new Error('Content fixture did not authenticate');
  return { ...row, token: session.token, sessionId: auth.sessionId };
}
async function channel(owner: Person, members: Person[] = [], announcement = false, visibility: 'private' | 'public' = 'private'): Promise<number> {
  const reply = await api.post('/api/channels', owner.token, {
    name: `content-channel-${++sequence}`, visibility, isAnnouncement: announcement, memberIds: members.map((p) => p.id),
  });
  status(reply, 201);
  return reply.body.channel.id;
}
async function say(who: Person, channelId: number, body = 'Synthetic project update', extra: Record<string, unknown> = {}): Promise<MessageDto> {
  const reply = await api.post(`/api/channels/${channelId}/messages`, who.token, { body, clientId: randomUUID(), ...extra });
  status(reply, 201);
  return reply.body.message;
}
async function poll(who: Person, channelId: number): Promise<MessageDto> {
  const reply = await api.post(`/api/channels/${channelId}/polls`, who.token, {
    question: 'Which project review slot?', options: ['Morning', 'Afternoon'], clientId: randomUUID(),
  });
  status(reply, 201);
  return reply.body.message;
}
async function socket(who: Person): Promise<Socket> {
  const opened = await Socket.open(running!.port, who.token);
  sockets.push(opened);
  return opened;
}
async function rowsForClient(who: Person, clientId: string): Promise<number> {
  return (await db.one<{ n: number }>('select count(*) as n from messages where user_id = $1 and client_id = $2', [who.id, clientId]))!.n;
}

/** Only this channel's business state; not a claim that all HTTP errors have no database effects. */
async function contentState(channelId: number) {
  return {
    channel: await db.one('select name, topic, description, archived_at, archived_by, last_message_at from channels where id = $1', [channelId]),
    members: await db.many('select user_id, last_read_id, notify, hidden from channel_members where channel_id = $1 order by user_id', [channelId]),
    messages: await db.many('select id, user_id, body, client_id, reply_count, last_reply_at, edited_at, deleted_at, pinned_at, pinned_by, previews, previews_hidden from messages where channel_id = $1 order by id', [channelId]),
    files: await db.many('select id, message_id from files where channel_id = $1 order by id', [channelId]),
    notifications: await db.many('select id, user_id, message_id, read_at from notifications where channel_id = $1 order by id', [channelId]),
    polls: await db.many('select p.* from polls p join messages m on m.id = p.message_id where m.channel_id = $1 order by p.message_id', [channelId]),
    votes: await db.many('select v.* from poll_votes v join messages m on m.id = v.message_id where m.channel_id = $1 order by v.option_id, v.user_id', [channelId]),
    acks: await db.many('select a.* from message_acks a join messages m on m.id = a.message_id where m.channel_id = $1 order by a.message_id, a.user_id', [channelId]),
  };
}

beforeAll(async () => {
  // Extra database in the EXISTING disposable PG. Never read environment files or point at a live DB.
  const url = new URL(DATABASE_URL);
  if (!['localhost', '127.0.0.1'].includes(url.hostname) || url.port !== '54310') throw new Error('Content suite requires the existing local test PostgreSQL');
  const name = `teamtalk_content_${randomBytes(6).toString('hex')}`;
  const control = new pg.Client({ connectionString: DATABASE_URL });
  await control.connect();
  try { await control.query(`create database ${name}`); } finally { await control.end(); }
  url.pathname = `/${name}`;
  config = loadConfig({
    NODE_ENV: 'test', PORT: '0', LISTEN_HOST: '127.0.0.1', DATABASE_URL: url.toString(), JWT_SECRET: testPassword(),
    DEMO_MODE: 'false', SEED_DEMO: 'false', ALLOW_SIGNUP: 'false',
    // Already-verified normal fixtures; no OTP or email route is called. Test transport cannot send mail.
    EMPLOYEE_AUTH: 'true', ALLOWED_EMAIL_DOMAINS: 'company.test', INITIAL_ADMIN_EMAIL: 'owner@company.test',
    PUBLIC_APP_URL: 'http://127.0.0.1:5310', EMAIL_PROVIDER: 'test', EMAIL_VERIFICATION_METHOD: 'link',
    CALLS_ENABLED: 'true', CALL_STUN_URLS: '', CALL_TURN_URLS: '', CALL_TURN_SHARED_SECRET: '',
    FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false',
  });
  running = await start(config, () => undefined);
  stopScheduler(); // only explicit runDue calls below may process this suite's scheduled fixtures
  api = makeApi(`http://127.0.0.1:${running.port}`);
});
afterEach(async () => {
  vi.restoreAllMocks();
  // Retain history: only end our live call fixtures and close our sockets, never purge/reset data.
  if (calls.length) {
    await db.query("update calls set expires_at = $2 where id = any($1::uuid[]) and state in ('ringing', 'connecting', 'active')", [[...calls], new Date(0)]);
    await expireCalls();
    calls.length = 0;
  }
  for (const ws of sockets) ws.close();
  await Promise.all(sockets.map((ws) => ws.waitClosed()));
  sockets.length = 0;
});
afterAll(async () => { await running?.close(); });

describe('durable authorized writes and guarded retries', () => {
  it('keeps the fixture server local, OTP unused and upload purging at its false default', async () => {
    expect(config.host).toBe('127.0.0.1');
    expect(config.purgeUnusedUploads).toBe(false);
    expect(config.employeeAuth.verificationMethod).toBe('link');
    expect((await db.one<{ n: number }>('select count(*) as n from email_verifications'))!.n).toBe(0);
  });

  it('persists member posts, edits, replies, reactions, pins, bookmarks and poll votes', async () => {
    const owner = await person(); const peer = await person();
    const c = await channel(owner, [peer]);
    const message = await say(owner, c, `Review with @${peer.handle}`);
    expect(await rowsForClient(owner, message.clientId!)).toBe(1);
    status(await api.get(`/api/messages/${message.id}`, peer.token), 200);
    const reply = await say(peer, c, 'Review confirmed', { threadRootId: message.id });
    status(await api.patch(`/api/messages/${message.id}`, owner.token, { body: `Updated review with @${peer.handle}` }), 200);
    status(await api.post(`/api/messages/${message.id}/reactions`, peer.token, { emoji: '👍', on: true }), 200);
    status(await api.post(`/api/messages/${message.id}/pin`, peer.token), 200);
    status(await api.post(`/api/messages/${message.id}/save`, peer.token), 200);
    const ballot = await poll(owner, c);
    const optionId = ballot.poll!.options[0]!.id;
    status(await api.post(`/api/messages/${ballot.id}/poll/vote`, peer.token, { optionIds: [optionId] }), 200);
    expect(await db.one('select body, reply_count, pinned_by from messages where id = $1', [message.id]))
      .toEqual({ body: `Updated review with @${peer.handle}`, reply_count: 1, pinned_by: peer.id });
    expect((await db.one<{ thread_root_id: number }>('select thread_root_id from messages where id = $1', [reply.id]))!.thread_root_id).toBe(message.id);
    expect((await db.one<{ n: number }>('select count(*) as n from notifications where message_id = $1 and user_id = $2', [message.id, peer.id]))!.n).toBe(1);
    expect((await db.one<{ n: number }>('select count(*) as n from reactions where message_id = $1 and user_id = $2', [message.id, peer.id]))!.n).toBe(1);
    expect((await db.one<{ n: number }>('select count(*) as n from saved_messages where message_id = $1 and user_id = $2', [message.id, peer.id]))!.n).toBe(1);
    expect((await db.one<{ option_id: number }>('select option_id from poll_votes where message_id = $1 and user_id = $2', [ballot.id, peer.id]))!.option_id).toBe(optionId);
    const before = await contentState(c);
    errorOnly(await api.post(`/api/messages/${ballot.id}/poll/vote`, peer.token, { optionIds: [999_999_999] }), 400);
    expect(await contentState(c)).toEqual(before);
  });

  it('preserves read-based dedupe for archived channels and departed public members', async () => {
    const owner = await person(); const writer = await person();
    const c = await channel(owner, [writer], false, 'public');
    const original = await say(writer, c);
    const retry = () => api.post(`/api/channels/${c}/messages`, writer.token, { body: 'Ignored retry text', clientId: original.clientId });
    status(await retry(), 200);
    status(await api.post(`/api/channels/${c}/leave`, writer.token), 204);
    status(await retry(), 200);
    status(await api.post(`/api/channels/${c}/archive`, owner.token), 200);
    const archived = await retry();
    status(archived, 200);
    expect(archived.body.message.id).toBe(original.id);
    expect(await rowsForClient(writer, original.clientId!)).toBe(1);
    errorOnly(await api.post(`/api/channels/${c}/messages`, writer.token, { body: 'Not a retry', clientId: randomUUID() }), 403);
  });

  it('does not hydrate a removed private member retry or expose later metadata to an outsider admin', async () => {
    const owner = await person('admin'); const writer = await person(); const outsider = await person('admin');
    const c = await channel(owner, [writer]);
    const original = await say(writer, c);
    status(await api.del(`/api/channels/${c}/members/${writer.id}`, owner.token), 204);
    status(await api.post(`/api/messages/${original.id}/pin`, owner.token), 200);
    status(await api.post(`/api/messages/${original.id}/reactions`, owner.token, { emoji: '👍', on: true }), 200);
    const before = await contentState(c);
    errorOnly(await api.post(`/api/channels/${c}/messages`, writer.token, { body: original.body, clientId: original.clientId }), 404);
    for (const who of [writer, outsider]) errorOnly(await api.get(`/api/messages/${original.id}`, who.token), 404);
    expect(await contentState(c)).toEqual(before);
  });

  it.each(['allowed', 'membership-revoked', 'session-revoked'] as const)('rechecks access after a real unique-conflict rollback: %s', async (state) => {
    const owner = await person(); const writer = await person();
    const c = await channel(owner, [writer]);
    const clientId = randomUUID();
    const originalTx = database.tx;
    const recovery = signal(); const release = signal();
    let attempts = 0; let injected = false; let sawUnique = false; let storedId = 0;
    const spy = vi.spyOn(database, 'tx').mockImplementation(async (fn) => {
      const attempt = ++attempts;
      if (attempt === 2) { recovery.resolve(); await release.promise; }
      return originalTx((t) => fn({
        ...t,
        one: async (sql, params = []) => {
          if (!injected && messageInsertSql.test(sql) && params[8] === clientId) {
            injected = true;
            // Ordinary synthetic fixture committed between the lookup and INSERT. NO mocked 23505.
            storedId = (await db.one<{ id: number }>(
              'insert into messages (channel_id, user_id, body, client_id) values ($1, $2, $3, $4) returning id',
              [c, writer.id, 'First committed synthetic message', clientId],
            ))!.id;
          }
          try { return await t.one(sql, params); }
          catch (error) {
            if (messageInsertSql.test(sql)) sawUnique = (error as { code?: string }).code === '23505';
            throw error;
          }
        },
      } as Db));
    });
    const request = api.post(`/api/channels/${c}/messages`, writer.token, { body: 'Retried synthetic message', clientId });
    try {
      await within(recovery.promise);
      if (state === 'membership-revoked') status(await api.del(`/api/channels/${c}/members/${writer.id}`, owner.token), 204);
      if (state === 'session-revoked') status(await api.post('/api/auth/logout', writer.token), 204);
    } finally {
      release.resolve();
      try { await request; } finally { spy.mockRestore(); }
    }
    const result = await request;
    expect(sawUnique).toBe(true);
    expect(await rowsForClient(writer, clientId)).toBe(1);
    if (state === 'membership-revoked') errorOnly(result, 404);
    else if (state === 'session-revoked') errorOnly(result, 401);
    else { status(result, 200); expect(result.body.message.id).toBe(storedId); }
  });

  it('rolls back an inserted reply and partial file attachment when business validation rejects the batch', async () => {
    const owner = await person(); const peer = await person();
    const c = await channel(owner, [peer]);
    const root = await say(owner, c);
    const form = new FormData();
    form.append('file', new Blob(['Synthetic review notes'], { type: 'text/plain' }), 'review-notes.txt');
    const upload = await api.post(`/api/channels/${c}/files`, peer.token, form);
    status(upload, 201);
    const fileId: number = upload.body.file.id;
    const clientId = randomUUID();
    const before = await contentState(c);
    errorOnly(await api.post(`/api/channels/${c}/messages`, peer.token, {
      body: `Notes for @${owner.handle}`, threadRootId: root.id, clientId, fileIds: [fileId, 999_999_999],
    }), 400);
    expect(await contentState(c)).toEqual(before);
    expect(await rowsForClient(peer, clientId)).toBe(0);
    const accepted = await say(peer, c, `Notes for @${owner.handle}`, { threadRootId: root.id, clientId, fileIds: [fileId] });
    expect((await db.one<{ message_id: number }>('select message_id from files where id = $1', [fileId]))!.message_id).toBe(accepted.id);
    expect((await db.one<{ reply_count: number }>('select reply_count from messages where id = $1', [root.id]))!.reply_count).toBe(1);
  });
});

describe('authoritative delayed HTTP actors', () => {
  it.each(['create-announcement', 'post-announcement', 'pin', 'delete', 'poll-close', 'previews', 'rename', 'remove-member', 'archive', 'admin-archive'] as const)(
    'rejects a delayed demoted admin: %s', async (action) => {
      const owner = await person('admin'); const actor = await person('admin'); const peer = await person();
      const c = await channel(owner, action === 'admin-archive' ? [peer] : [actor, peer], action === 'post-announcement' || action === 'pin');
      const message = await say(owner, c);
      const ballot = await poll(owner, c);
      const before = await contentState(c);
      const countBefore = (await db.one<{ n: number }>('select count(*) as n from channels'))!.n;
      const gate = pauseNextTransaction();
      let request: Promise<Reply>;
      switch (action) {
        case 'create-announcement': request = api.post('/api/channels', actor.token, { name: `delayed-news-${++sequence}`, visibility: 'private', isAnnouncement: true }); break;
        case 'post-announcement': request = api.post(`/api/channels/${c}/messages`, actor.token, { body: 'Delayed announcement', clientId: randomUUID() }); break;
        case 'pin': request = api.post(`/api/messages/${message.id}/pin`, actor.token); break;
        case 'delete': request = api.del(`/api/messages/${message.id}`, actor.token); break;
        case 'poll-close': request = api.post(`/api/messages/${ballot.id}/poll/close`, actor.token); break;
        case 'previews': request = api.del(`/api/messages/${message.id}/previews`, actor.token); break;
        case 'rename': request = api.patch(`/api/channels/${c}`, actor.token, { name: `delayed-name-${++sequence}` }); break;
        case 'remove-member': request = api.del(`/api/channels/${c}/members/${peer.id}`, actor.token); break;
        case 'archive': request = api.post(`/api/channels/${c}/archive`, actor.token); break;
        case 'admin-archive': request = api.post(`/api/admin/channels/${c}/archive`, actor.token); break;
      }
      const result = await during(gate, request, async () => {
        status(await api.patch(`/api/admin/users/${actor.id}`, owner.token, { role: 'member' }), 200);
      });
      errorOnly(result, 403);
      expect(await contentState(c)).toEqual(before);
      expect((await db.one<{ n: number }>('select count(*) as n from channels'))!.n).toBe(countBefore);
    },
  );

  it.each(['edit', 'delete', 'poll-close', 'archive'] as const)('preserves independent author/creator rights after demotion: %s', async (action) => {
    const owner = await person('admin'); const author = await person('admin');
    const c = await channel(author, [owner]);
    const message = await say(author, c); const ballot = await poll(author, c);
    const gate = pauseNextTransaction();
    const request = action === 'edit' ? api.patch(`/api/messages/${message.id}`, author.token, { body: 'Author edit after demotion' })
      : action === 'delete' ? api.del(`/api/messages/${message.id}`, author.token)
      : action === 'poll-close' ? api.post(`/api/messages/${ballot.id}/poll/close`, author.token)
      : api.post(`/api/channels/${c}/archive`, author.token);
    const result = await during(gate, request, async () => {
      status(await api.patch(`/api/admin/users/${author.id}`, owner.token, { role: 'member' }), 200);
    });
    status(result, 200);
    if (action === 'edit') expect((await db.one<{ body: string }>('select body from messages where id = $1', [message.id]))!.body).toBe('Author edit after demotion');
    if (action === 'delete') expect(await db.one('select id from messages where id = $1', [message.id])).toBeUndefined();
    if (action === 'poll-close') expect((await db.one<{ closed_by: number }>('select closed_by from polls where message_id = $1', [ballot.id]))!.closed_by).toBe(author.id);
    if (action === 'archive') expect((await db.one<{ archived_by: number }>('select archived_by from channels where id = $1', [c]))!.archived_by).toBe(author.id);
  });

  it('hydrates a readable announcement retry with the current member role, without admin ack counts', async () => {
    const owner = await person('admin'); const author = await person('admin');
    const c = await channel(owner, [author], true);
    const original = await say(author, c);
    const gate = pauseNextTransaction();
    const request = api.post(`/api/channels/${c}/messages`, author.token, { body: original.body, clientId: original.clientId });
    const result = await during(gate, request, async () => {
      status(await api.patch(`/api/admin/users/${author.id}`, owner.token, { role: 'member' }), 200);
    });
    status(result, 200);
    expect(result.body.message.id).toBe(original.id);
    expect(result.body.message.ack).toBeUndefined();
  });

  it.each(['revoked', 'expired', 'inactive', 'unverified', 'outside-domain', 'demo'] as const)('rejects a delayed duplicate for a now-%s actor/session', async (state) => {
    const owner = await person(); const actor = await person();
    const c = await channel(owner, [actor]);
    const original = await say(actor, c);
    const before = await contentState(c);
    const gate = pauseNextTransaction();
    const request = api.post(`/api/channels/${c}/messages`, actor.token, { body: original.body, clientId: original.clientId });
    const result = await during(gate, request, async () => {
      if (state === 'revoked') status(await api.post('/api/auth/logout', actor.token), 204);
      if (state === 'expired') await db.query("update sessions set expires_at = now() - interval '1 second' where id = $1", [actor.sessionId]);
      if (state === 'inactive') await db.query('update users set is_active = false where id = $1', [actor.id]);
      if (state === 'unverified') await db.query('update users set email_verified_at = null where id = $1', [actor.id]);
      if (state === 'outside-domain') await db.query('update users set email = $2 where id = $1', [actor.id, `changed-${actor.id}@outside.test`]);
      if (state === 'demo') await db.query('update users set is_demo = true where id = $1', [actor.id]);
    });
    errorOnly(result, 401);
    expect(await contentState(c)).toEqual(before);
  });

  it('rolls back a new write if the locked HTTP session expires while its transaction is delayed', async () => {
    const actor = await person(); const peer = await person();
    const c = await channel(actor, [peer]);
    const before = await contentState(c);
    const expiresAt = Date.now() + 1500;
    await db.query('update sessions set expires_at = $2 where id = $1', [actor.sessionId, new Date(expiresAt)]);
    const gate = pauseAfterStatement((sql, params) => messageInsertSql.test(sql) && params[0] === c);
    const request = api.post(`/api/channels/${c}/messages`, actor.token, { body: `Delayed note for @${peer.handle}`, clientId: randomUUID() });
    const result = await during(gate, request, async () => {
      while (Date.now() <= expiresAt) await new Promise((resolve) => setTimeout(resolve, 20));
    });
    errorOnly(result, 401);
    expect(await contentState(c)).toEqual(before);
  });
});

describe('content/ACL lock ordering with real PostgreSQL waits', () => {
  it.each(['remove', 'archive'] as const)('sees %s committed before the posting channel lock, and inserts nothing', async (change) => {
    const owner = await person(); const writer = await person();
    const c = await channel(owner, [writer]); const root = await say(owner, c);
    const lock = await hold('select 1 from channels where id = $1 for no key update', [c]);
    const clientId = randomUUID();
    const request = api.post(`/api/channels/${c}/messages`, writer.token, { body: 'Queued reply', threadRootId: root.id, clientId });
    try {
      await waitForDbWait('from channels.*for no key update');
      if (change === 'remove') await lock.client.query('delete from channel_members where channel_id = $1 and user_id = $2', [c, writer.id]);
      else await lock.client.query('update channels set archived_at = now(), archived_by = $2 where id = $1', [c, owner.id]);
      await lock.finish(true);
    } finally { await lock.finish(); await request; }
    errorOnly(await request, change === 'remove' ? 404 : 403);
    expect(await rowsForClient(writer, clientId)).toBe(0);
    expect((await db.one<{ reply_count: number }>('select reply_count from messages where id = $1', [root.id]))!.reply_count).toBe(0);
  });

  it.each(['remove', 'archive'] as const)('keeps a permitted reply ahead of a competing %s while waiting on its root', async (change) => {
    const owner = await person(); const writer = await person();
    const c = await channel(owner, [writer]); const root = await say(owner, c);
    const lock = await hold('select 1 from messages where id = $1 for update', [root.id]);
    const clientId = randomUUID();
    const posting = api.post(`/api/channels/${c}/messages`, writer.token, { body: 'Ordered reply', threadRootId: root.id, clientId });
    let changing: Promise<Reply> | undefined;
    try {
      await waitForDbWait('from messages.*for update');
      changing = change === 'remove' ? api.del(`/api/channels/${c}/members/${writer.id}`, owner.token) : api.post(`/api/channels/${c}/archive`, owner.token);
      await waitForDbWait('from channels.*for no key update');
    } finally {
      await lock.finish();
      await Promise.all([posting, changing]);
    }
    status(await posting, 201);
    status(await changing!, change === 'remove' ? 204 : 200);
    expect(await rowsForClient(writer, clientId)).toBe(1);
    expect((await db.one<{ reply_count: number }>('select reply_count from messages where id = $1', [root.id]))!.reply_count).toBe(1);
    errorOnly(await api.post(`/api/channels/${c}/messages`, writer.token, { body: 'Later new message', clientId: randomUUID() }), change === 'remove' ? 404 : 403);
  });

  it('orders account demotion after an already-locked writer without a notification FK inversion', async () => {
    const admin = await person('admin'); const writer = await person('admin');
    const c = await channel(admin, [writer]);
    const gate = pauseAfterStatement((sql, params) => channelLockSql.test(sql) && params[0] === c);
    const posting = api.post(`/api/channels/${c}/messages`, writer.token, { body: `Review for @${admin.handle}`, clientId: randomUUID() });
    let demoting: Promise<Reply> | undefined;
    try {
      await within(gate.entered);
      demoting = api.patch(`/api/admin/users/${writer.id}`, admin.token, { role: 'member' });
      await waitForDbWait('pg_advisory_xact_lock\\(');
    } finally {
      gate.release();
      try { await Promise.all([posting, demoting]); } finally { gate.restore(); }
    }
    const result = await posting;
    status(result, 201); status(await demoting!, 200);
    expect((await db.one<{ n: number }>('select count(*) as n from notifications where message_id = $1 and user_id = $2', [result.body.message.id, admin.id]))!.n).toBe(1);
    expect((await db.one<{ role: string }>('select role from users where id = $1', [writer.id]))!.role).toBe('member');
  });

  it('allows simultaneous cross-user notification FKs without exclusive actor-row deadlocks', async () => {
    const a = await person(); const b = await person();
    const ca = await channel(a, [b]); const cb = await channel(b, [a]);
    const bothLocked = signal(); const release = signal();
    const original = database.tx;
    let arrivals = 0;
    const spy = vi.spyOn(database, 'tx').mockImplementation((fn) => original((t) => fn({
      ...t,
      one: async (sql, params = []) => {
        const row = await t.one(sql, params);
        if (/from users where id = \$1 for (share|update|no key update)/i.test(sql) && [a.id, b.id].includes(Number(params[0]))) {
          if (++arrivals === 2) bothLocked.resolve();
          await release.promise;
        }
        return row;
      },
    } as Db)));
    const first = api.post(`/api/channels/${ca}/messages`, a.token, { body: `Hello @${b.handle}`, clientId: randomUUID() });
    const second = api.post(`/api/channels/${cb}/messages`, b.token, { body: `Hello @${a.handle}`, clientId: randomUUID() });
    try { await within(bothLocked.promise); }
    finally { release.resolve(); try { await Promise.all([first, second]); } finally { spy.mockRestore(); } }
    const replies = await Promise.all([first, second]);
    for (const reply of replies) status(reply, 201);
    expect((await db.one<{ n: number }>('select count(*) as n from notifications where message_id = any($1::bigint[])', [replies.map((r) => r.body.message.id)]))!.n).toBe(2);
    const bad = await Promise.all([
      api.post(`/api/channels/${ca}/messages`, a.token, { body: 'Wrong root', threadRootId: replies[1]!.body.message.id }),
      api.post(`/api/channels/${cb}/messages`, b.token, { body: 'Wrong root', threadRootId: replies[0]!.body.message.id }),
    ]);
    for (const reply of bad) errorOnly(reply, 404);
  });

  it('permits call/meeting FK inserts while content holds shared actors/sessions and a NO KEY UPDATE channel lock', async () => {
    const a = await person(); const b = await person();
    await socket(a); await socket(b);
    const opened = await api.post('/api/dms', a.token, { userIds: [b.id] }); status(opened, 200);
    const c: number = opened.body.channel.id;
    const gate = pauseAfterStatement((sql, params) => channelLockSql.test(sql) && params[0] === c);
    const posting = api.post(`/api/channels/${c}/messages`, a.token, { body: 'Meeting preparation', clientId: randomUUID() });
    try {
      await within(gate.entered);
      const meeting = await within(api.post('/api/meetings', a.token, {
        channelId: c, title: 'Synthetic review', kind: 'voice', timeZone: 'Asia/Kolkata',
        startsAt: new Date(Date.now() + 60_000).toISOString(), endsAt: new Date(Date.now() + 120_000).toISOString(),
      }));
      status(meeting, 201);
      expect(Boolean(await db.one('select 1 from meetings where id = $1', [meeting.body.meeting.id]))).toBe(true);
      const ringing = await within(api.post('/api/calls', a.token, { channelId: c, kind: 'voice', clientId: randomUUID(), meetingId: meeting.body.meeting.id }));
      status(ringing, 201); calls.push(ringing.body.call.id);
      expect(Boolean(await db.one('select 1 from calls where id = $1', [ringing.body.call.id]))).toBe(true);
    } finally { gate.release(); try { await posting; } finally { gate.restore(); } }
    status(await posting, 201);
  });
});

describe('private acknowledgement audience and worker semantics', () => {
  it.each(['private', 'public'] as const)('sends initial and updated ack counts only to admin readers of a %s channel', async (visibility) => {
    const owner = await person('admin'); const reader = await person('admin'); const outsider = await person('admin');
    const former = await person('admin'); const member = await person();
    const c = await channel(owner, [reader, former, member], true, visibility);
    const watchers = new Map<number, Socket>();
    for (const who of [owner, reader, outsider, former, member]) watchers.set(who.id, await socket(who));
    status(await api.del(`/api/channels/${c}/members/${former.id}`, owner.token), 204);
    const message = await say(owner, c);
    await watchers.get(reader.id)!.wait('ack.count', (event) => event.messageId === message.id && event.ack.count === 0);
    const acked = await api.post(`/api/messages/${message.id}/ack`, member.token);
    status(acked, 200); expect(acked.body.ack).toBeUndefined();
    await watchers.get(reader.id)!.wait('ack.count', (event) => event.messageId === message.id && event.ack.count === 1);
    await Promise.all([...watchers.values()].map((ws) => ws.sync()));
    for (const who of [owner, reader]) expect(watchers.get(who.id)!.all('ack.count').filter((event) => event.messageId === message.id).map((event) => event.ack.count)).toEqual([0, 1]);
    const beforeDeniedAcks = await contentState(c);
    for (const who of [outsider, former]) {
      const received = watchers.get(who.id)!.all('ack.count').filter((event) => event.messageId === message.id);
      expect(received.map((event) => event.ack.count)).toEqual(visibility === 'public' ? [0, 1] : []);
      if (visibility === 'private') errorOnly(await api.get(`/api/messages/${message.id}/acks`, who.token), 404);
      errorOnly(await api.post(`/api/messages/${message.id}/ack`, who.token), visibility === 'private' ? 404 : 403);
    }
    expect(await contentState(c)).toEqual(beforeDeniedAcks);
    expect(watchers.get(member.id)!.all('ack.count').some((event) => event.messageId === message.id)).toBe(false);
    expect((await db.one<{ n: number }>('select count(*) as n from message_acks where message_id = $1 and user_id = $2', [message.id, member.id]))!.n).toBe(1);
    expect((await db.one<{ read: boolean }>('select read_at is not null as read from notifications where message_id = $1 and user_id = $2', [message.id, member.id]))!.read).toBe(true);
  });

  it('delivers a permitted scheduled message for an offline verified user with no live session', async () => {
    const owner = await person(); const author = await person();
    const c = await channel(owner, [author]);
    const sendAt = new Date(Date.now() + 120_000);
    const queued = await api.post('/api/scheduled', author.token, { channelId: c, body: 'Offline scheduled review', sendAt: sendAt.toISOString() });
    status(queued, 201);
    status(await api.post('/api/auth/logout', author.token), 204);
    expect(running!.hub.isOnline(author.id)).toBe(false);
    expect((await db.one<{ n: number }>('select count(*) as n from sessions where user_id = $1 and revoked_at is null and expires_at > now()', [author.id]))!.n).toBe(0);
    expect(await runDue(new Date(sendAt.getTime() + 1))).toBe(1);
    const stored = await db.one<{ status: string; sent_message_id: number }>('select status, sent_message_id from scheduled_messages where id = $1', [queued.body.item.id]);
    expect(stored?.status).toBe('sent');
    expect((await db.one<{ body: string }>('select body from messages where id = $1', [stored!.sent_message_id]))!.body).toBe('Offline scheduled review');
  });

  it.each(['role', 'unverified', 'membership', 'archive'] as const)('applies committed worker %s restrictions across ACL waits; records failure but no sent message', async (change) => {
    const owner = await person('admin'); const author = await person('admin');
    const c = await channel(owner, [author], change === 'role');
    const sendAt = new Date(Date.now() + 120_000);
    const queued = await api.post('/api/scheduled', author.token, { channelId: c, body: 'Queued eligibility review', sendAt: sendAt.toISOString() });
    status(queued, 201);
    const before = (await db.one<{ n: number }>('select count(*) as n from messages where channel_id = $1', [c]))!.n;
    const lock = await hold('select 1 from channels where id = $1 for no key update', [c]);
    // Worker authority is now locked BEFORE the channel. An account revocation that must win
    // commits before the worker starts, rather than awaiting it while deliberately retaining the
    // worker's channel blocker. scheduler-lock-order.test.ts separately observes the inverse order.
    if (change === 'role') status(await api.patch(`/api/admin/users/${author.id}`, owner.token, { role: 'member' }), 200);
    if (change === 'unverified') await db.query('update users set email_verified_at = null where id = $1', [author.id]);
    const worker = runDue(new Date(sendAt.getTime() + 1));
    try {
      await waitForDbWait('from channels.*for no key update');
      if (change === 'membership') await lock.client.query('delete from channel_members where channel_id = $1 and user_id = $2', [c, author.id]);
      if (change === 'archive') await lock.client.query('update channels set archived_at = now(), archived_by = $2 where id = $1', [c, owner.id]);
      await lock.finish(true);
    } finally { await lock.finish(); await worker; }
    expect(await worker).toBe(1);
    const result = await db.one<{ status: string; error: string | null; sent_message_id: number | null }>('select status, error, sent_message_id from scheduled_messages where id = $1', [queued.body.item.id]);
    expect(result?.status).toBe('failed');
    expect(result?.sent_message_id).toBeNull();
    expect(Boolean(result?.error)).toBe(true); // diagnostic state is an intended DB effect, not a content write
    expect((await db.one<{ n: number }>('select count(*) as n from messages where channel_id = $1', [c]))!.n).toBe(before);
  });

  it('does not mistake an expired-signal HTTP conflict for a promise of zero database effects', async () => {
    const a = await person(); const b = await person();
    await socket(a); const peer = await socket(b);
    const opened = await api.post('/api/dms', a.token, { userIds: [b.id] }); status(opened, 200);
    const ringing = await api.post('/api/calls', a.token, { channelId: opened.body.channel.id, kind: 'voice', clientId: randomUUID() });
    status(ringing, 201);
    const call: CallDto = ringing.body.call; calls.push(call.id);
    await db.query("update calls set expires_at = now() - interval '1 second' where id = $1", [call.id]);
    const rejected = await api.post(`/api/calls/${call.id}/signal`, a.token, {
      clientId: call.callerClientId, signalId: randomUUID(),
      payload: { type: 'candidate', candidate: { candidate: '', sdpMid: null, sdpMLineIndex: null } },
    });
    errorOnly(rejected, 409);
    expect(await db.one('select state, reason, ended_at is not null as ended from calls where id = $1', [call.id]))
      .toEqual({ state: 'missed', reason: 'ring_timeout', ended: true });
    await peer.sync();
    expect(peer.all('call.signal').some((event) => event.callId === call.id)).toBe(false);
  });
});
