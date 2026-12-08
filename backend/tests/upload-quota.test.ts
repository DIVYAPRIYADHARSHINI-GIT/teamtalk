// LOCAL REGRESSIONS — parent executes serially; not run by this task.
// Source-derived pre-fix scenarios, NOT claimed reproduced failures.
// Real throwaway PG + real file route handlers, invoked in process: no HTTP listener, fetch or live URL.
// Multipart/rate-limit/auth middleware is not under test; synthetic parts and real fixture sessions
// enter the final handler. Upload inspection, authorization, SQL, transactions and locks are real.
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Request, RequestHandler, Response } from 'express';
import pg from 'pg';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FileResponse, FilesPage } from '../src/api.ts';
import { FAST, hashPassword, setPasswordParams } from '../src/auth/password.ts';
import { authenticate, createSession, forgetAllSessions, initTokens } from '../src/auth/tokens.ts';
import { loadConfig } from '../src/config.ts';
import { setCtx } from '../src/context.ts';
import * as database from '../src/db.ts';
import type { Db } from '../src/db.ts';
import { HttpError } from '../src/http.ts';
import { migrate } from '../src/migrate.ts';
import { fileRoutes } from '../src/routes/files.ts';
import { makePng } from '../src/services/seed.ts';
import { formatBytes } from '../src/services/text.ts';
import type { AuthUser } from '../src/types.ts';
import { Hub } from '../src/ws/hub.ts';
import { DATABASE_URL, testPassword } from './helpers.ts';

const { db } = database;
const DATABASE_NAME = 'teamtalk_upload_quota_test';
const QUOTA_LOCK = 727_409; // Positive bigint singleton reserved by routes/files.ts.
const PENDING_MESSAGE = 'You have many uploads that are not sent yet. Send or remove them before uploading more.';
const CONTENT_TABLES = ['users', 'channels', 'channel_members', 'messages', 'admin_account_audit'] as const;
const IMAGE = makePng(2, 2, (rect) => rect(0, 0, 2, 2, [40, 80, 120]));
const THUMB = makePng(1, 1, (rect) => rect(0, 0, 1, 1, [40, 80, 120]));
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
let databaseUrl: string;
let contextHub: Hub | undefined;

type Account = { user: AuthUser; token: string };
type Reply = { status: number; body: unknown; headers: Map<string, string> };
type Routes = { upload: RequestHandler; list: RequestHandler; download: RequestHandler; thumbnail: RequestHandler };
type Fixture = {
  a: Account; b: Account; outsiderAdmin: Account; routes: Routes;
  channelA: number; channelB: number; privateChannel: number; publicMessage: number;
  privateFile: number; pendingFile: number; storageLimit: number; maxFile: number;
};
type FileSnapshot = { ids: number[]; digest: string };

// Never expose driver detail (which can contain credentials/full rows) on fixture failure.
function safeFailure(error: unknown): Error {
  const code = (error as { code?: unknown } | null)?.code;
  return new Error(`Isolated upload-quota operation failed (${typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'unavailable'}); details withheld`);
}
async function step<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (error) { throw safeFailure(error); }
}

// Inspect registered final handlers rather than export test-only production functions or listen on a port.
function routes(): Routes {
  type Layer = { route?: { path: string; stack: { method: string; handle: RequestHandler }[] } };
  const stack = fileRoutes().stack as Layer[];
  const handler = (method: string, path: string) => {
    const route = stack.find((layer) => layer.route?.path === path && layer.route.stack.some((entry) => entry.method === method))?.route;
    const result = route?.stack.filter((entry) => entry.method === method).at(-1)?.handle;
    if (!result) throw new Error('Expected file handler was not registered');
    return result;
  };
  return { upload: handler('post', '/channels/:id/files'), list: handler('get', '/channels/:id/files'),
    download: handler('get', '/files/:id'), thumbnail: handler('get', '/files/:id/thumb') };
}

function invoke(handler: RequestHandler, account: Account, id: number, files?: Record<string, Express.Multer.File[]>): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let status = 200;
    const headers = new Map<string, string>();
    const req = { user: account.user, params: { id: String(id) }, query: {}, files,
      get: (key: string) => key.toLowerCase() === 'authorization' ? `Bearer ${account.token}` : undefined } as unknown as Request;
    const res = {
      status(value: number) { status = value; return res; },
      json(body: unknown) { resolve({ status, body, headers }); return res; },
      setHeader(key: string, value: string | number) { headers.set(key.toLowerCase(), String(value)); return res; },
      end(body?: unknown) { resolve({ status, body, headers }); return res; },
    } as unknown as Response;
    const next = (error?: unknown) => {
      if (error instanceof HttpError) resolve({ status: error.status, body: { error: { code: error.code, message: error.message } }, headers });
      else reject(safeFailure(error));
    };
    try { Promise.resolve(handler(req, res, next)).catch(next); } catch (error) { next(error); }
  });
}
function upload(f: Fixture, account: Account, channelId: number, data: Buffer, name = 'upload.txt', thumb?: Buffer): Promise<Reply> {
  const part = (buffer: Buffer, originalname: string) => ({ buffer, originalname, size: buffer.length } as Express.Multer.File);
  return invoke(f.routes.upload, account, channelId, { file: [part(data, name)], ...(thumb ? { thumb: [part(thumb, 'preview.png')] } : {}) });
}
const errorBody = (reply: Reply) => (reply.body as { error: { code: string; message: string } }).error;
function uploadedId(reply: Reply): number {
  expect(reply.status).toBe(201);
  const id = (reply.body as FileResponse).file.id;
  expect(Number.isSafeInteger(id) && id > 0).toBe(true);
  return id;
}

async function account(role: AuthUser['role'], n: number, passwordHash: string): Promise<Account> {
  const row = await step(() => db.one<{ id: number }>(`insert into users (email, handle, name, role, password_hash)
    values ($1, $2, $3, $4, $5) returning id`,
  [`quota-${n}@example.test`, `quota-${n}`, `Quota Fixture ${n}`, role, passwordHash]));
  if (!row) throw new Error('Missing fixture account');
  const session = await step(() => createSession(row.id, 'isolated-upload-quota'));
  const user = await step(() => authenticate(session.token));
  if (!user) throw new Error('Fixture session is unavailable');
  return { user, token: session.token };
}
async function channel(name: string, visibility: 'public' | 'private', owner: Account, members: Account[]): Promise<number> {
  const row = await step(() => db.one<{ id: number }>(`insert into channels (kind, name, visibility, created_by)
    values ('channel', $1, $2, $3) returning id`, [name, visibility, owner.user.id]));
  if (!row) throw new Error('Missing fixture channel');
  for (const member of members) await step(() => db.query('insert into channel_members (channel_id, user_id) values ($1, $2)', [row.id, member.user.id]));
  return row.id;
}
async function message(channelId: number, owner: Account): Promise<number> {
  const row = await step(() => db.one<{ id: number }>('insert into messages (channel_id, user_id, body) values ($1, $2, $3) returning id',
    [channelId, owner.user.id, 'Keep this attached-message fixture.']));
  if (!row) throw new Error('Missing fixture message');
  return row.id;
}
async function storeFile(owner: Account, channelId: number, messageId: number | null, data: Buffer, thumb?: Buffer): Promise<number> {
  const row = await step(() => db.one<{ id: number }>(`insert into files
    (uploader_id, channel_id, message_id, name, ext, mime, kind, size, data, thumb, thumb_mime, sha256, width, height, created_at)
    values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now() - interval '7 days') returning id`,
  [owner.user.id, channelId, messageId, thumb ? 'retained.png' : 'retained.txt', thumb ? 'png' : 'txt',
    thumb ? 'image/png' : 'text/plain', thumb ? 'image' : 'document', data.length, data, thumb ?? null,
    thumb ? 'image/png' : null, sha256(data), thumb ? 2 : null, thumb ? 2 : null]));
  if (!row) throw new Error('Missing fixture file');
  return row.id;
}

async function boot(schema: string, serializable = false): Promise<Fixture> {
  if (!/^[a-z_]+$/.test(schema)) throw new Error('Invalid test-owned schema identifier');
  database.initDb(databaseUrl);
  try { await step(() => db.query(`create schema ${schema}`)); } finally { await step(database.closeDb); }
  const url = new URL(databaseUrl);
  url.searchParams.set('options', `-c search_path=${schema}${serializable ? ' -c default_transaction_isolation=serializable' : ''}`);
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: url.toString(), JWT_SECRET: testPassword(),
    PORT: '0', LISTEN_HOST: '127.0.0.1', DEMO_MODE: 'false', SEED_DEMO: 'false',
    EMPLOYEE_AUTH: 'false', EMAIL_PROVIDER: 'disabled', PURGE_UNUSED_UPLOADS: 'false',
    RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false', FAST_PASSWORD_HASH: 'true',
    CALLS_ENABLED: 'false', CALL_STUN_URLS: '', CALL_TURN_URLS: '', MAX_FILE_MB: '1', STORAGE_LIMIT_MB: '1',
  });
  database.initDb(config.databaseUrl);
  await step(migrate); // All current migrations, including 006; no seed/reset/server/maintenance.
  setPasswordParams(FAST);
  initTokens(config.jwtSecret, config.sessionDays);
  contextHub = new Hub([]); // No attach(), no listener and no clients.
  setCtx({ config, hub: contextHub, startedAt: new Date() });
  expect(config.purgeUnusedUploads).toBe(false);
  const identity = await step(() => db.one<{ database: string; schema: string; isolation: string }>(
    "select current_database() as database, current_schema() as schema, current_setting('default_transaction_isolation') as isolation"));
  expect(identity?.database === DATABASE_NAME && identity.schema === schema).toBe(true);
  expect(identity?.isolation).toBe(serializable ? 'serializable' : 'read committed');
  // One genuine random password hash per schema, held only in memory. No password login is needed here.
  const passwordHash = await hashPassword(testPassword());
  const a = await account('member', 1, passwordHash);
  const b = await account('member', 2, passwordHash);
  const outsiderAdmin = await account('admin', 3, passwordHash);
  const channelA = await channel('quota-a', 'public', a, [a, b]);
  const channelB = await channel('quota-b', 'public', a, [a, b]);
  const privateChannel = await channel('quota-private', 'private', a, [a]);
  const publicMessage = await message(channelA, a);
  await storeFile(a, channelA, publicMessage, Buffer.from('Retain attached text: தமிழ் / हिंदी / 📎.'));
  const privateMessage = await message(privateChannel, a);
  const privateFile = await storeFile(a, privateChannel, privateMessage, IMAGE, THUMB);
  const pendingFile = await storeFile(a, privateChannel, null, IMAGE, THUMB);
  // Any attempted file DELETE (even one matching zero rows) fails. Quota enforcement must not purge.
  await step(() => db.query(`create function forbid_quota_file_delete() returns trigger language plpgsql as $$
    begin raise exception 'File deletion is forbidden in quota fixtures'; end $$`));
  await step(() => db.query('create trigger forbid_quota_file_delete before delete on files for each statement execute function forbid_quota_file_delete()'));
  return { a, b, outsiderAdmin, routes: routes(), channelA, channelB, privateChannel, publicMessage, privateFile, pendingFile,
    storageLimit: config.storageLimitBytes, maxFile: config.maxFileBytes };
}

async function filesSnapshot(ids?: number[]): Promise<FileSnapshot> {
  // JSONB includes every column, original bytea and thumbnail bytea. Only digests enter assertions.
  const rows = await step(() => db.many<{ id: number; row: string }>(
    `select id, to_jsonb(f)::text as row from files f ${ids ? 'where id = any($1::bigint[])' : ''} order by id`, ids ? [ids] : []));
  return { ids: rows.map((row) => row.id), digest: sha256(JSON.stringify(rows.map((row) => row.row))) };
}
async function contentSnapshot(): Promise<string[]> {
  const digests: string[] = [];
  for (const table of CONTENT_TABLES) {
    const rows = await step(() => db.many<{ row: string }>(`select to_jsonb(r)::text as row from ${table} r order by to_jsonb(r)::text`));
    digests.push(sha256(JSON.stringify(rows)));
  }
  return digests;
}
async function usedBytes(): Promise<number> {
  return (await step(() => db.one<{ bytes: number }>('select coalesce(sum(size), 0)::bigint as bytes from files')))?.bytes ?? -1;
}
async function pendingCount(owner: Account): Promise<number> {
  return (await step(() => db.one<{ n: number }>('select count(*) as n from files where uploader_id = $1 and message_id is null', [owner.user.id])))?.n ?? -1;
}
async function expectStored(id: number, data: Buffer, thumb?: Buffer): Promise<void> {
  const row = await step(() => db.one<{ data: Buffer; thumb: Buffer | null; sha256: string; size: number; message_id: number | null }>(
    'select data, thumb, sha256, size, message_id from files where id = $1', [id]));
  expect(row !== undefined).toBe(true);
  expect(row?.data.equals(data)).toBe(true);
  expect(thumb ? row?.thumb?.equals(thumb) : row?.thumb === null).toBe(true);
  expect(row?.sha256 === sha256(data)).toBe(true);
  expect(row?.size).toBe(data.length);
  expect(row?.message_id).toBe(null);
}

async function waitForQuotaWaiters(count: number): Promise<void> {
  // This is a lock-state condition, not a sleep/arrival-order assumption. Deadline only bounds failure.
  const deadline = performance.now() + 5000;
  for (;;) {
    const row = await step(() => db.one<{ n: number }>(`select count(*)::int as n from pg_locks l
      join pg_stat_activity a on a.pid = l.pid where a.datname = $1 and l.locktype = 'advisory'
      and l.classid = 0 and l.objid = $2 and l.objsubid = 1 and not l.granted`, [DATABASE_NAME, QUOTA_LOCK]));
    if (row?.n === count) return;
    if (performance.now() > deadline) throw new Error(`Expected ${count} real quota-lock waiters were not observed`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
async function whileQuotaBlocked(actions: (() => Promise<Reply>)[], duringWait: () => Promise<void>): Promise<Reply[]> {
  const blocker = await step(() => database.getPool().connect());
  const requests: Promise<Reply>[] = [];
  let settled: Promise<PromiseSettledResult<Reply>[]> | undefined;
  try {
    await step(() => blocker.query('begin'));
    await step(() => blocker.query('select pg_advisory_xact_lock($1)', [QUOTA_LOCK]));
    for (const action of actions) requests.push(action());
    settled = Promise.allSettled(requests); // attach rejection handlers even on a failed synchronization assertion
    await waitForQuotaWaiters(actions.length);
    await duringWait();
  } finally {
    let broken = false;
    try { await step(() => blocker.query('rollback')); }
    catch (error) { broken = true; throw error; }
    finally {
      blocker.release(broken);
      if (settled) await settled;
    }
  }
  return Promise.all(requests);
}

beforeAll(async () => {
  // Only the injected throwaway global setup is allowed. No process.env/secret-file reads.
  const url = new URL(DATABASE_URL);
  if (url.protocol !== 'postgresql:' || url.hostname !== 'localhost' || url.port !== '54310'
    || url.pathname !== '/teamtalk_test' || url.username !== 'teamtalk' || !url.password || url.search || url.hash) {
    throw new Error('Refusing a database outside the throwaway global setup');
  }
  const control = new pg.Client({ connectionString: url.toString(), ssl: false });
  await step(async () => {
    await control.connect();
    try {
      const result = await control.query<{ database: string; directory: string }>(
        "select current_database() as database, current_setting('data_directory') as directory");
      if (result.rows[0]?.database !== 'teamtalk_test'
        || result.rows[0].directory !== fileURLToPath(new URL('../../.tmp/test-pg', import.meta.url))) {
        throw new Error('Refusing a database outside the throwaway global setup');
      }
      // Collision fails rather than reusing, dropping or resetting any existing database.
      await control.query(`create database ${DATABASE_NAME}`);
    } finally { await control.end(); }
  });
  url.pathname = `/${DATABASE_NAME}`;
  databaseUrl = url.toString();
});
afterEach(async () => {
  vi.restoreAllMocks();
  forgetAllSessions();
  contextHub?.close();
  contextHub = undefined;
  setCtx(null);
  await step(database.closeDb);
  // No rows, schemas or databases are removed; the existing global teardown owns the throwaway PG.
});

describe('transactional upload quotas with real PostgreSQL locks', () => {
  it.each([false, true])('global bytes: two users/two channels leave exactly one slot (serializable default: %s)', async (serializable) => {
    const f = await boot(serializable ? 'global_serializable' : 'global_read_committed', serializable);
    const payload = Buffer.from('one-slot');
    const fill = f.storageLimit - payload.length - await usedBytes();
    expect(fill > 0).toBe(true);
    await storeFile(f.a, f.channelA, f.publicMessage, Buffer.alloc(fill, 0x61)); // real bytes, not a fake size column
    const before = await filesSnapshot();
    const content = await contentSnapshot();
    const replies = await whileQuotaBlocked([
      () => upload(f, f.a, f.channelA, payload), () => upload(f, f.b, f.channelB, payload),
    ], async () => {
      expect(await filesSnapshot()).toEqual(before);
      expect(await usedBytes()).toBe(f.storageLimit - payload.length);
    });
    expect(replies.map((reply) => reply.status).sort((a, b) => a - b)).toEqual([201, 507]);
    const denied = replies.find((reply) => reply.status === 507)!;
    expect(errorBody(denied)).toEqual({ code: 'storage_full',
      message: `The workspace has reached its ${formatBytes(f.storageLimit)} storage limit. Ask an admin to free some space.` });
    expect((await filesSnapshot()).ids.length).toBe(before.ids.length + 1);
    expect(await filesSnapshot(before.ids)).toEqual(before);
    expect(await contentSnapshot()).toEqual(content);
    expect(await usedBytes()).toBe(f.storageLimit);
    await expectStored(uploadedId(replies.find((reply) => reply.status === 201)!), payload);
  });

  it.each([false, true])('pending cap: same user/two channels admits only upload 20 (serializable default: %s)', async (serializable) => {
    const f = await boot(serializable ? 'pending_serializable' : 'pending_read_committed', serializable);
    // The retained private pending image already counts as one; pending spans all of the user's channels.
    for (let n = 1; n < 19; n++) await storeFile(f.a, n % 2 ? f.channelA : f.channelB, null, Buffer.from(`pending-${n}`));
    expect(await pendingCount(f.a)).toBe(19);
    const before = await filesSnapshot();
    const content = await contentSnapshot();
    const replies = await whileQuotaBlocked([
      () => upload(f, f.a, f.channelA, Buffer.from('slot-a')), () => upload(f, f.a, f.channelB, Buffer.from('slot-b')),
    ], async () => { expect(await filesSnapshot()).toEqual(before); });
    expect(replies.map((reply) => reply.status).sort((a, b) => a - b)).toEqual([201, 400]);
    expect(errorBody(replies.find((reply) => reply.status === 400)!)).toEqual({ code: 'bad_request', message: PENDING_MESSAGE });
    expect(await pendingCount(f.a)).toBe(20);
    expect((await filesSnapshot()).ids.length).toBe(before.ids.length + 1);
    expect(await filesSnapshot(before.ids)).toEqual(before);
    expect(await contentSnapshot()).toEqual(content);
    // A different user is not denied by someone else's pending count.
    expect((await upload(f, f.b, f.channelA, Buffer.from('other-user'))).status).toBe(201);
    expect(await pendingCount(f.b)).toBe(1);
    expect(await pendingCount(f.a)).toBe(20);
    expect(await filesSnapshot(before.ids)).toEqual(before);
  });

  it('ordinary document/image uploads preserve old rows and restrict pending originals/thumbnails to their uploader', async () => {
    const f = await boot('ordinary');
    const before = await filesSnapshot();
    const content = await contentSnapshot();
    const text = Buffer.from('Ordinary upload: தமிழ் / हिंदी / 📎.\n');
    const documentId = uploadedId(await upload(f, f.a, f.channelA, text));
    const imageId = uploadedId(await upload(f, f.b, f.channelB, IMAGE, 'image.png', THUMB));
    await expectStored(documentId, text);
    await expectStored(imageId, IMAGE, THUMB);
    const document = await invoke(f.routes.download, f.a, documentId);
    const image = await invoke(f.routes.download, f.b, imageId);
    const thumbnail = await invoke(f.routes.thumbnail, f.b, imageId);
    expect([document.status, image.status, thumbnail.status]).toEqual([200, 200, 200]);
    expect(Buffer.isBuffer(document.body) && document.body.equals(text)).toBe(true);
    expect(Buffer.isBuffer(image.body) && image.body.equals(IMAGE)).toBe(true);
    expect(Buffer.isBuffer(thumbnail.body) && thumbnail.body.equals(THUMB)).toBe(true);
    expect(image.headers.get('x-content-type-options')).toBe('nosniff');
    for (const other of [f.a, f.outsiderAdmin]) {
      expect((await invoke(f.routes.download, other, imageId)).status).toBe(404);
      expect((await invoke(f.routes.thumbnail, other, imageId)).status).toBe(404);
    }
    expect((await invoke(f.routes.download, f.b, documentId)).status).toBe(404);
    const listed = await invoke(f.routes.list, f.a, f.channelA);
    expect(listed.status).toBe(200);
    expect((listed.body as FilesPage).files.some((file) => file.id === documentId)).toBe(false);
    expect(await filesSnapshot(before.ids)).toEqual(before);
    expect(await contentSnapshot()).toEqual(content);
    expect((await filesSnapshot()).ids.length).toBe(before.ids.length + 2);
  });

  it('denies both an outsider member and outsider admin on private upload/list/download without changing rows', async () => {
    const f = await boot('private_denied');
    const before = await filesSnapshot();
    const content = await contentSnapshot();
    for (const outsider of [f.b, f.outsiderAdmin]) {
      expect((await upload(f, outsider, f.privateChannel, Buffer.from('must-not-persist'))).status).toBe(404);
      expect((await invoke(f.routes.list, outsider, f.privateChannel)).status).toBe(404);
      for (const id of [f.privateFile, f.pendingFile]) {
        expect((await invoke(f.routes.download, outsider, id)).status).toBe(404);
        expect((await invoke(f.routes.thumbnail, outsider, id)).status).toBe(404);
      }
    }
    expect(await filesSnapshot()).toEqual(before);
    expect(await contentSnapshot()).toEqual(content);
    expect((await invoke(f.routes.download, f.a, f.privateFile)).status).toBe(200);
  });

  it('keeps the per-file cap and type errors without creating or replacing any rows', async () => {
    const f = await boot('invalid_file');
    const before = await filesSnapshot();
    const content = await contentSnapshot();
    const tooBig = await upload(f, f.a, f.channelA, Buffer.alloc(f.maxFile + 1, 0x61));
    expect(tooBig.status).toBe(413);
    expect(errorBody(tooBig).code).toBe('too_large');
    expect((await upload(f, f.a, f.channelA, Buffer.from('not an image'), 'broken.png')).status).toBe(415);
    expect(await filesSnapshot()).toEqual(before);
    expect(await contentSnapshot()).toEqual(content);
  });

  it.each(['archive', 'membership'] as const)('rechecks %s after waiting for quota rather than using preflight access', async (change) => {
    const f = await boot(`recheck_${change}`);
    const before = await filesSnapshot();
    const replies = await whileQuotaBlocked([() => upload(f, f.a, f.privateChannel, Buffer.from('must-not-persist'))], async () => {
      if (change === 'archive') {
        await step(() => db.query('update channels set archived_at = now(), archived_by = $2 where id = $1', [f.privateChannel, f.a.user.id]));
      } else {
        // Intentional ACL fixture mutation only: no file/content deletion. Commit before releasing quota.
        await step(() => db.query('delete from channel_members where channel_id = $1 and user_id = $2', [f.privateChannel, f.a.user.id]));
      }
      expect(await filesSnapshot()).toEqual(before);
    });
    expect(replies[0]?.status).toBe(change === 'archive' ? 403 : 404);
    expect(await filesSnapshot()).toEqual(before);
  });

  it('rolls back an inserted file on transaction failure, releases locks and permits an explicit later retry', async () => {
    const f = await boot('rollback');
    const before = await filesSnapshot();
    const content = await contentSnapshot();
    const originalTx = database.tx;
    let inserted = false;
    const spy = vi.spyOn(database, 'tx').mockImplementation((fn) => originalTx((t) => fn({
      ...t,
      one: async (sql, params) => {
        const row = await t.one(sql, params);
        if (/^\s*insert into files\b/i.test(sql)) {
          inserted = row !== undefined;
          throw new HttpError(503, 'unavailable', 'Synthetic failure before commit.');
        }
        return row;
      },
    } as Db)));
    try {
      const reply = await upload(f, f.a, f.channelA, Buffer.from('rollback-fixture'));
      expect(inserted).toBe(true);
      expect(reply.status).toBe(503);
      expect(await filesSnapshot()).toEqual(before);
      expect(await contentSnapshot()).toEqual(content);
    } finally { spy.mockRestore(); }
    const id = uploadedId(await upload(f, f.a, f.channelA, Buffer.from('explicit-retry')));
    await expectStored(id, Buffer.from('explicit-retry'));
    expect(await filesSnapshot(before.ids)).toEqual(before);
    expect((await filesSnapshot()).ids.length).toBe(before.ids.length + 1);
  });
});
