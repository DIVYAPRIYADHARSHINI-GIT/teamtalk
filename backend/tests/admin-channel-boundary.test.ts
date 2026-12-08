// Source-derived regressions, not a reproduced-baseline report. Parent runs these serially.
// Real app + a NEW database in global-setup's disposable local PG; no provider/env URL or reset.
// Synchronization gates delay real work; they never fabricate authorization or database results.
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AdminChannelDto, AdminChannelResponse, AdminChannelsResponse, Role } from '../src/api.ts';
import { start, type Running } from '../src/app.ts';
import { hashPassword } from '../src/auth/password.ts';
import { authenticate, createSession } from '../src/auth/tokens.ts';
import { loadConfig, type Config } from '../src/config.ts';
import * as database from '../src/db.ts';
import * as channelService from '../src/services/channels.ts';
import { stopScheduler } from '../src/services/scheduler.ts';
import { DATABASE_URL, makeApi, Socket, testPassword, type Api, type Reply } from './helpers.ts';

const { db } = database;
const DATABASE_NAME = 'teamtalk_admin_channel_boundary_test';
const READ_PATHS = ['/api/admin/permissions', '/api/admin/audit', '/api/admin/channels'] as const;
const LOSS_CASES = ['demoted', 'deactivated', 'revoked', 'expired', 'unverified'] as const;
const ACCOUNT_GATE = 727_408;
type Person = { id: number; token: string; sessionId: string };
type Conversation = { id: number; messageId: number; fileId: number; marker: string };
type NamedChannel = Conversation & { name: string; description: string; topic: string };
let running: Running | undefined;
let api: Api;
let config: Config;
let admin: Person;
let joinedAdmin: Person;
let owner: Person;
let peer: Person;
let outsider: Person;
let sequence = 0;
const sockets: Socket[] = [];

function status(reply: Reply, expected: number): void { expect(reply.status).toBe(expected); }
function errorOnly(reply: Reply, expected: number): void {
  status(reply, expected);
  expect(Object.keys(reply.body)).toEqual(['error']);
  expect(typeof reply.body.error.code).toBe('string');
}
async function safeDatabaseStep<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    throw new Error(`Isolated admin-channel database operation failed (${typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'unavailable'}); details withheld`);
  }
}
async function person(role: Role = 'member'): Promise<Person> {
  const n = ++sequence;
  const passwordHash = await hashPassword(testPassword());
  // Already-verified synthetic accounts only. No signup/OTP/email operation is used.
  const row = await safeDatabaseStep(() => db.one<{ id: number }>(
    `insert into users (email, handle, name, role, password_hash, email_verified_at)
     values ($1, $2, $3, $4, $5, now()) returning id`,
    [`admin-boundary-${n}@company.test`, `adminboundary${n}`, `Boundary Person ${n}`, role, passwordHash],
  ));
  if (!row) throw new Error('Missing synthetic admin-channel account');
  const session = await createSession(row.id, 'isolated admin-channel fixture');
  const auth = await authenticate(session.token);
  if (!auth) throw new Error('Synthetic admin-channel account did not authenticate');
  return { id: row.id, token: session.token, sessionId: auth.sessionId };
}
async function share(channelId: number): Promise<Conversation> {
  const marker = `managementcanary${++sequence}`;
  const form = new FormData();
  form.append('file', new Blob([marker], { type: 'text/plain' }), `${marker}.txt`);
  const uploaded = await api.post(`/api/channels/${channelId}/files`, owner.token, form);
  status(uploaded, 201);
  const fileId: number = uploaded.body.file.id;
  const sent = await api.post(`/api/channels/${channelId}/messages`, owner.token, { body: marker, fileIds: [fileId] });
  status(sent, 201);
  const messageId: number = sent.body.message.id;
  status(await api.post(`/api/channels/${channelId}/messages`, owner.token, { body: `Reply ${marker}`, threadRootId: messageId }), 201);
  return { id: channelId, fileId, messageId, marker };
}
async function channel(visibility: 'public' | 'private' = 'private', members: Person[] = [peer]): Promise<NamedChannel> {
  const n = ++sequence;
  const name = `admin-boundary-${n}`;
  const description = `Synthetic description ${n}`;
  const topic = `Synthetic topic ${n}`;
  const created = await api.post('/api/channels', owner.token, { name, visibility, description, memberIds: members.map((p) => p.id) });
  status(created, 201);
  const id: number = created.body.channel.id;
  status(await api.patch(`/api/channels/${id}`, owner.token, { topic }), 200);
  return { ...await share(id), name, description, topic };
}
async function inventory(who = admin): Promise<AdminChannelDto[]> {
  const reply = await api.get('/api/admin/channels', who.token);
  status(reply, 200);
  expect(reply.headers.get('cache-control')).toBe('no-store');
  return (reply.body as AdminChannelsResponse).channels;
}
function restricted(value: AdminChannelDto | undefined, c: NamedChannel, archived: boolean): void {
  expect(value).toEqual({
    id: c.id, kind: 'channel', name: c.name, visibility: 'private', isDefault: false,
    archivedAt: archived ? expect.any(String) : null, canRead: false,
  }); // Exact shape also rejects fake zero/null counts and every extra metadata key.
  if (archived) expect(Number.isFinite(Date.parse(value!.archivedAt!))).toBe(true);
}
async function readable(value: AdminChannelDto | undefined, c: NamedChannel, who: Person, memberCount: number): Promise<void> {
  const detail = await api.get(`/api/channels/${c.id}`, who.token);
  status(detail, 200);
  expect(value).toEqual({ ...detail.body.channel, canRead: true, messageCount: 2, fileCount: 1 });
  expect(value).toMatchObject({ description: c.description, topic: c.topic, createdBy: owner.id, memberCount });
  if (!value?.canRead) throw new Error('Expected a readable management response');
  expect(Number.isFinite(Date.parse(value.createdAt))).toBe(true);
  expect(Number.isFinite(Date.parse(value.lastMessageAt!))).toBe(true);
}
async function noPrivateContent(c: Conversation, who: Person, named: boolean): Promise<void> {
  for (const path of [
    `/api/channels/${c.id}`, `/api/channels/${c.id}/members`, `/api/channels/${c.id}/messages`,
    `/api/channels/${c.id}/files`, `/api/channels/${c.id}/pins`, `/api/messages/${c.messageId}`,
    `/api/messages/${c.messageId}/thread`, `/api/files/${c.fileId}`,
  ]) errorOnly(await api.get(path, who.token), 404);
  for (const type of ['messages', 'files']) {
    const result = await api.get(`/api/search?q=${c.marker}&type=${type}`, who.token);
    status(result, 200);
    expect(result.body.total).toBe(0);
    expect(result.body[type]).toEqual([]);
    errorOnly(await api.get(`/api/search?q=${c.marker}&type=${type}&channelId=${c.id}`, who.token), 404);
  }
  for (const format of ['csv', 'pdf']) errorOnly(await api.get(`/api/admin/channels/${c.id}/export?format=${format}`, who.token), named ? 403 : 404);
  errorOnly(await api.post(`/api/channels/${c.id}/join`, who.token), 404);
  errorOnly(await api.post(`/api/channels/${c.id}/members`, who.token, { userIds: [peer.id] }), 404);
  errorOnly(await api.post(`/api/channels/${c.id}/messages`, who.token, { body: 'Denied synthetic post' }), 404);
  errorOnly(await api.patch(`/api/messages/${c.messageId}`, who.token, { body: 'Denied synthetic edit' }), 404);
  errorOnly(await api.del(`/api/messages/${c.messageId}`, who.token), 404);
  const bootstrap = await api.get('/api/bootstrap', who.token);
  status(bootstrap, 200);
  expect(bootstrap.body.channels.some((item: { id: number }) => item.id === c.id)).toBe(false);
  expect(bootstrap.body.memberships.some((item: { channelId: number }) => item.channelId === c.id)).toBe(false);
  errorOnly(await api.get(`/api/files/${c.fileId}?token=${encodeURIComponent(bootstrap.body.fileToken.token)}`), 404);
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
      timer = setTimeout(() => reject(new Error('Admin-read synchronization point was not reached')), 5000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
function pauseNextTransaction() {
  const entered = signal(); const released = signal();
  const original = database.tx;
  const spy = vi.spyOn(database, 'tx').mockImplementationOnce(async (fn) => {
    entered.resolve();
    await released.promise;
    return original(fn);
  });
  return { entered: entered.promise, release: released.resolve, restore: () => spy.mockRestore() };
}
async function during(gate: ReturnType<typeof pauseNextTransaction>, request: Promise<Reply>, change: () => Promise<void>): Promise<Reply> {
  try { await within(gate.entered); await change(); }
  finally {
    gate.release();
    try { await request; } finally { gate.restore(); }
  }
  return request;
}
async function waitForAccountGate(): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const row = await db.one<{ blocked: boolean }>(`select exists (
      select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()
        and wait_event_type = 'Lock' and query like '%pg_advisory_xact_lock_shared%'
        and cardinality(pg_blocking_pids(pid)) > 0) as blocked`);
    if (row?.blocked) return;
    if (Date.now() >= deadline) throw new Error('Admin read did not wait at the real account gate');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeAll(async () => {
  const url = new URL(DATABASE_URL); // Injected by global setup, never read from an environment file.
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
      await control.query(`create database ${DATABASE_NAME}`); // Fail on collision; no reuse/drop/truncate.
    } finally { await control.end(); }
  });
  url.pathname = `/${DATABASE_NAME}`;
  config = loadConfig({
    NODE_ENV: 'test', PORT: '0', LISTEN_HOST: '127.0.0.1', DATABASE_URL: url.toString(), JWT_SECRET: testPassword(),
    DEMO_MODE: 'false', SEED_DEMO: 'false', ALLOW_SIGNUP: 'false', EMPLOYEE_AUTH: 'true',
    ALLOWED_EMAIL_DOMAINS: 'company.test', INITIAL_ADMIN_EMAIL: 'owner@company.test',
    PUBLIC_APP_URL: 'http://127.0.0.1', EMAIL_PROVIDER: 'test',
    FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false',
    CALLS_ENABLED: 'false', CALL_STUN_URLS: '', CALL_TURN_URLS: '',
    // OTP and no-purge defaults are deliberately not overridden. No email/call is initiated.
  });
  running = await start(config, () => undefined);
  stopScheduler();
  api = makeApi(`http://127.0.0.1:${running.port}`);
  admin = await person('admin'); joinedAdmin = await person('admin'); owner = await person(); peer = await person(); outsider = await person();
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const socket of sockets) socket.close();
  await Promise.all(sockets.map((socket) => socket.waitClosed()));
  sockets.length = 0;
});
afterAll(async () => { await running?.close(); }); // Global setup alone owns cluster cleanup.

describe('admin channel response boundary', () => {
  it('uses only a fresh local fixture database with OTP/no-purge defaults intact', async () => {
    expect((await db.one<{ name: string }>('select current_database() as name'))?.name).toBe(DATABASE_NAME);
    expect(config.host).toBe('127.0.0.1');
    expect(config.purgeUnusedUploads).toBe(false);
    expect(config.employeeAuth.verificationMethod).toBe('otp');
    expect((await db.one<{ n: number }>('select count(*) as n from email_verifications'))?.n).toBe(0);
  });

  it('returns exactly the management allowlist for an unjoined private named channel', async () => {
    const c = await channel();
    const items = await inventory();
    restricted(items.find((item) => item.id === c.id), c, false);
    expect(items.every((item) => item.kind === 'channel')).toBe(true);
    const stored = await db.one<{ description: string; topic: string }>('select description, topic from channels where id = $1', [c.id]);
    expect(stored).toEqual({ description: c.description, topic: c.topic });
    expect((await db.one<{ n: number }>("select count(*) as n from messages where channel_id = $1 and kind <> 'system'", [c.id]))?.n).toBe(2);
    expect((await db.one<{ n: number }>('select count(*) as n from files where channel_id = $1 and message_id is not null', [c.id]))?.n).toBe(1);
  });

  it.each(['public', 'private'] as const)('retains full real metadata/counts on readable %s list and admin archive responses', async (visibility) => {
    const who = visibility === 'private' ? joinedAdmin : admin;
    const c = await channel(visibility, visibility === 'private' ? [peer, joinedAdmin] : [peer]);
    const members = visibility === 'private' ? 3 : 2;
    await readable((await inventory(who)).find((item) => item.id === c.id), c, who, members);
    for (const action of ['archive', 'unarchive']) {
      const reply = await api.post(`/api/admin/channels/${c.id}/${action}`, who.token);
      status(reply, 200);
      const value = (reply.body as AdminChannelResponse).channel;
      expect(Boolean(value.archivedAt)).toBe(action === 'archive');
      await readable(value, c, who, members);
      status(await api.get(`/api/channels/${c.id}/messages`, who.token), 200);
      const file = await api.get(`/api/files/${c.fileId}`, who.token);
      status(file, 200);
      expect((file.body as Buffer).toString('utf8')).toBe(c.marker);
      const csv = await api.get(`/api/admin/channels/${c.id}/export?format=csv`, who.token);
      status(csv, 200);
      expect((csv.body as Buffer).toString('utf8')).toContain(c.marker);
    }
  });

  it('redacts archive, restore and their idempotent repeats without adding membership or private live events', async () => {
    const c = await channel();
    const socket = await Socket.open(running!.port, admin.token); sockets.push(socket);
    let archiveStamp: string | null = null;
    for (const action of ['archive', 'archive', 'unarchive', 'unarchive']) {
      const reply = await api.post(`/api/admin/channels/${c.id}/${action}`, admin.token);
      status(reply, 200);
      expect(Object.keys(reply.body)).toEqual(['channel']);
      const value = (reply.body as AdminChannelResponse).channel;
      restricted(value, c, action === 'archive');
      const row = await db.one<{ archived_at: Date | null }>('select archived_at from channels where id = $1', [c.id]);
      expect(value.archivedAt).toBe(row?.archived_at?.toISOString() ?? null);
      if (action === 'archive') {
        if (archiveStamp) expect(value.archivedAt).toBe(archiveStamp);
        archiveStamp = value.archivedAt;
      }
      restricted((await inventory()).find((item) => item.id === c.id), c, action === 'archive');
    }
    expect((await db.one<{ n: number }>('select count(*) as n from channel_members where channel_id = $1 and user_id = $2', [c.id, admin.id]))?.n).toBe(0);
    expect((await db.one<{ n: number }>("select count(*) as n from messages where channel_id = $1 and system->>'type' in ('archive', 'unarchive')", [c.id]))?.n).toBe(2);
    await socket.sync();
    expect(socket.all('channel.updated').some((event) => event.channel.id === c.id)).toBe(false);
    expect(socket.all('channel.joined').some((event) => event.channel.id === c.id)).toBe(false);
    expect(socket.all('message.created').some((event) => event.message.channelId === c.id)).toBe(false);
  });

  it('does not turn private archive/restore management into history/search/file/export/write access', async () => {
    const c = await channel();
    for (const action of ['archive', 'unarchive']) {
      status(await api.post(`/api/admin/channels/${c.id}/${action}`, admin.token), 200);
      await noPrivateContent(c, admin, true);
    }
    expect((await db.one<{ body: string }>('select body from messages where id = $1', [c.messageId]))?.body).toBe(c.marker);
    expect((await db.one<{ n: number }>('select count(*) as n from channel_members where channel_id = $1', [c.id]))?.n).toBe(2);
  });

  it('shows real private metadata after an invitation and removes it again after membership revocation', async () => {
    const c = await channel();
    restricted((await inventory()).find((item) => item.id === c.id), c, false);
    status(await api.post(`/api/channels/${c.id}/members`, owner.token, { userIds: [admin.id] }), 200);
    await readable((await inventory()).find((item) => item.id === c.id), c, admin, 3);
    status(await api.get(`/api/admin/channels/${c.id}/export?format=csv`, admin.token), 200);
    status(await api.get(`/api/files/${c.fileId}`, admin.token), 200);
    status(await api.del(`/api/channels/${c.id}/members/${admin.id}`, owner.token), 204);
    restricted((await inventory()).find((item) => item.id === c.id), c, false);
    await noPrivateContent(c, admin, true);
  });

  it('rebuilds the archive response if membership is removed after the service commit but before serialization', async () => {
    const c = await channel('private', [peer, joinedAdmin]);
    const original = channelService.setArchived;
    vi.spyOn(channelService, 'setArchived').mockImplementationOnce(async (...args) => {
      const dto = await original(...args);
      status(await api.del(`/api/channels/${c.id}/members/${joinedAdmin.id}`, owner.token), 204);
      return dto; // A deliberately stale FULL DTO; the admin route must not serialize it.
    });
    const reply = await api.post(`/api/admin/channels/${c.id}/archive`, joinedAdmin.token);
    status(reply, 200);
    restricted((reply.body as AdminChannelResponse).channel, c, true);
    await noPrivateContent(c, joinedAdmin, true);
  });

  it('preserves the old regular-channel archive contract for the member creator', async () => {
    const c = await channel();
    for (const action of ['archive', 'unarchive']) {
      const reply = await api.post(`/api/channels/${c.id}/${action}`, owner.token);
      status(reply, 200);
      const detail = await api.get(`/api/channels/${c.id}`, owner.token);
      status(detail, 200);
      expect(reply.body).toEqual({ channel: detail.body.channel });
      expect(reply.body.channel).toMatchObject({ description: c.description, topic: c.topic, memberCount: 2, createdBy: owner.id });
      expect(Boolean(reply.body.channel.archivedAt)).toBe(action === 'archive');
      for (const key of ['canRead', 'messageCount', 'fileCount']) expect(Object.hasOwn(reply.body.channel, key)).toBe(false);
      errorOnly(await api.post(`/api/channels/${c.id}/${action}`, admin.token), 404); // No regular-route exception.
    }
  });

  it('rejects members and anonymous users before inventory, archive, restore or export and keeps default protection', async () => {
    const c = await channel();
    const before = await db.one('select archived_at, archived_by, last_message_at from channels where id = $1', [c.id]);
    for (const token of [owner.token, outsider.token, undefined]) {
      const code = token ? 403 : 401;
      for (const path of READ_PATHS) errorOnly(await api.get(path, token), code);
      for (const action of ['archive', 'unarchive']) errorOnly(await api.post(`/api/admin/channels/${c.id}/${action}`, token), code);
      for (const format of ['csv', 'pdf']) errorOnly(await api.get(`/api/admin/channels/${c.id}/export?format=${format}`, token), code);
    }
    expect(await db.one('select archived_at, archived_by, last_message_at from channels where id = $1', [c.id])).toEqual(before);
    const general = (await db.one<{ id: number }>("select id from channels where name = 'general'"))!.id;
    for (const action of ['archive', 'unarchive']) errorOnly(await api.post(`/api/admin/channels/${general}/${action}`, admin.token), 403);
  });

  it.each(['dm', 'group'] as const)('does not extend the named-channel exception to another person’s %s', async (kind) => {
    const third = await person();
    const created = await api.post('/api/dms', owner.token, { userIds: kind === 'dm' ? [peer.id] : [peer.id, third.id] });
    status(created, 200);
    const c = await share(created.body.channel.id);
    expect((await inventory()).some((item) => item.id === c.id)).toBe(false);
    for (const action of ['archive', 'unarchive']) errorOnly(await api.post(`/api/admin/channels/${c.id}/${action}`, admin.token), 400);
    await noPrivateContent(c, admin, false);
    status(await api.get(`/api/messages/${c.messageId}`, owner.token), 200);
  });

  it('does not inventory, archive or export even an admin’s own readable DM', async () => {
    const created = await api.post('/api/dms', owner.token, { userIds: [admin.id] });
    status(created, 200);
    const c = await share(created.body.channel.id);
    status(await api.get(`/api/channels/${c.id}/messages`, admin.token), 200);
    expect((await inventory()).some((item) => item.id === c.id)).toBe(false);
    for (const action of ['archive', 'unarchive']) errorOnly(await api.post(`/api/admin/channels/${c.id}/${action}`, admin.token), 400);
    for (const format of ['csv', 'pdf']) errorOnly(await api.get(`/api/admin/channels/${c.id}/export?format=${format}`, admin.token), 404);
  });
});

describe('bounded admin-read admission', () => {
  it('returns the unchanged Permissions/Audit contracts for a current eligible admin without auditing reads', async () => {
    status(await api.patch(`/api/admin/users/${peer.id}`, admin.token, { title: 'Synthetic audited profile' }), 200);
    const before = await db.many('select * from admin_account_audit order by id');
    const permissions = await api.get('/api/admin/permissions', admin.token);
    status(permissions, 200);
    expect(Object.keys(permissions.body).sort()).toEqual(['notice', 'roles', 'rules']);
    expect(permissions.body.roles).toEqual(['admin', 'member']);
    const audit = await api.get('/api/admin/audit?limit=1', admin.token);
    status(audit, 200);
    expect(Object.keys(audit.body).sort()).toEqual(['events', 'nextCursor']);
    expect(audit.body.events).toHaveLength(1);
    expect(audit.body.events[0]).toMatchObject({ action: 'account.profile_changed', actorId: admin.id, targetId: peer.id, changes: { fields: ['title'] } });
    expect(await db.many('select * from admin_account_audit order by id')).toEqual(before);
  });

  it.each(READ_PATHS.flatMap((path) => LOSS_CASES.map((loss) => ({ path, loss }))))('$path revalidates a $loss actor after middleware and before the read', async ({ path, loss }) => {
    const actor = await person('admin');
    status(await api.get(path, actor.token), 200);
    const gate = pauseNextTransaction();
    const request = api.get(path, actor.token);
    let auditBefore: unknown[] = [];
    const reply = await during(gate, request, async () => {
      if (loss === 'demoted') status(await api.patch(`/api/admin/users/${actor.id}`, admin.token, { role: 'member' }), 200);
      if (loss === 'deactivated') status(await api.patch(`/api/admin/users/${actor.id}`, admin.token, { isActive: false }), 200);
      if (loss === 'revoked') status(await api.post('/api/auth/logout', actor.token), 204);
      // Test-only eligibility/expiry changes, deliberately leaving middleware's already captured actor stale.
      if (loss === 'unverified') await db.query('update users set email_verified_at = null where id = $1', [actor.id]);
      if (loss === 'expired') await db.query("update sessions set expires_at = now() - interval '1 minute' where id = $1", [actor.sessionId]);
      auditBefore = await db.many('select * from admin_account_audit order by id');
    });
    errorOnly(reply, loss === 'demoted' ? 403 : 401);
    expect(await db.many('select * from admin_account_audit order by id')).toEqual(auditBefore);
    status(await api.get(path, admin.token), 200);
  });

  it.each(['demoted', 'revoked', 'removed'] as const)('rechecks export admission after the admin is %s, before any download headers', async (loss) => {
    const actor = await person('admin');
    const c = await channel('private', [peer, actor]);
    const gate = pauseNextTransaction();
    const reply = await during(gate, api.get(`/api/admin/channels/${c.id}/export?format=csv`, actor.token), async () => {
      if (loss === 'demoted') status(await api.patch(`/api/admin/users/${actor.id}`, admin.token, { role: 'member' }), 200);
      if (loss === 'revoked') status(await api.post('/api/auth/logout', actor.token), 204);
      if (loss === 'removed') status(await api.del(`/api/channels/${c.id}/members/${actor.id}`, owner.token), 204);
    });
    errorOnly(reply, loss === 'revoked' ? 401 : 403);
    expect(reply.headers.get('content-disposition')).toBeNull();
    // No claim about cancelling a stream that was already admitted.
  });

  it.each(READ_PATHS)('%s waits at the actual exclusive account gate and sees a demotion committed while waiting', async (path) => {
    const actor = await person('admin');
    status(await api.get(path, actor.token), 200);
    const holder = await database.getPool().connect();
    let released = false;
    let request: Promise<Reply> | undefined;
    try {
      await holder.query('begin');
      await holder.query('select pg_advisory_xact_lock($1)', [ACCOUNT_GATE]);
      request = api.get(path, actor.token);
      await waitForAccountGate();
      await holder.query("update users set role = 'member' where id = $1", [actor.id]);
      await holder.query('commit'); released = true;
      errorOnly(await request, 403);
    } finally {
      try { if (!released) await holder.query('rollback'); } finally { holder.release(); }
      if (request) await request;
    }
  });
});
