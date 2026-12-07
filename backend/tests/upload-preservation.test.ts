// Real PostgreSQL in the existing throwaway global setup, never an environment/live database.
// Separate schemas in one new dedicated database; no reset, truncate, or fixture-row deletion.
// Only runCleanup may delete fixtures. Global teardown owns the cluster's existing lifecycle.
// Assertions expose booleans/counts/digests only; credentials, row contents and bytes stay in memory.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { start, type Running } from '../src/app.ts';
import { hashPassword } from '../src/auth/password.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { closeDb, db, getPool, initDb, tx } from '../src/db.ts';
import { runCleanup, stopCleanup } from '../src/services/cleanup.ts';
import { stopScheduler } from '../src/services/scheduler.ts';
import { makePng } from '../src/services/seed.ts';
import { DATABASE_URL, testPassword } from './helpers.ts';

const DATABASE_NAME = 'teamtalk_upload_preservation_test';
const CASES = [
  { label: 'omitted flag', schema: 'default_off', value: undefined, purge: false },
  { label: 'explicit false', schema: 'explicit_false', value: 'false', purge: false },
  { label: 'explicit true', schema: 'opt_in', value: 'true', purge: true },
] as const;
const CONTENT_TABLES = ['users', 'channels', 'channel_members', 'messages'] as const;
type Table = typeof CONTENT_TABLES[number] | 'files' | 'sessions' | 'link_previews';
type Snapshot = { count: number; digest: string };
type FileFixture = { id: number; data: Buffer; thumb: Buffer | null; rowDigest: string; purgeable: boolean };
type Fixture = { files: FileFixture[]; keptSessions: string[]; keptPreviews: string[] };
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const signingSecret = testPassword();
let databaseUrl: string;
let running: Running | undefined;

function configFor(url: string, value?: string, env: Config['env'] = 'test'): Config {
  // Deliberately no process.env spread: no provider, real database or inherited purge setting.
  return loadConfig({
    NODE_ENV: env, PORT: '0', LISTEN_HOST: '127.0.0.1', DATABASE_URL: url, JWT_SECRET: signingSecret,
    DEMO_MODE: 'true', SEED_DEMO: 'false', EMPLOYEE_AUTH: 'false', EMAIL_PROVIDER: 'disabled',
    LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false', RATE_LIMITS: 'false', FAST_PASSWORD_HASH: 'true',
    CALL_STUN_URLS: '', CALL_TURN_URLS: '',
    ...(value === undefined ? {} : { PURGE_UNUSED_UPLOADS: value }),
  });
}

// PostgreSQL errors can include whole rows/credentials in their detail. Retain only SQLSTATE.
async function databaseStep<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    const safeCode = typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'unavailable';
    throw new Error(`Isolated upload-preservation database operation failed (${safeCode}); details withheld`);
  }
}

async function snapshot(table: Table, keys?: readonly string[]): Promise<Snapshot> {
  // Identifiers are a closed test-owned set; optional session/preview keys are parameters.
  const key = table === 'link_previews' ? 'url_hash' : 'id';
  const rows = await databaseStep(() => db.many<{ row: string }>(
    `select to_jsonb(r)::text as row from ${table} r ${keys ? `where ${key}::text = any($1::text[])` : ''}
     order by to_jsonb(r)::text`, keys ? [keys] : []));
  return { count: rows.length, digest: sha256(JSON.stringify(rows.map((entry) => entry.row))) };
}

async function fileDeleteStatements(): Promise<number> {
  return (await databaseStep(() => db.one<{ statements: number }>('select statements from cleanup_delete_audit')))?.statements ?? -1;
}

async function seedFixtures(): Promise<Fixture> {
  return databaseStep(() => tx(async (t) => {
    const accounts: number[] = [];
    for (let i = 0; i < 4; i++) {
      const row = await t.one<{ id: number }>(`insert into users
        (email, handle, name, role, password_hash, is_active, is_demo, created_at)
        values ($1, $2, $3, $4, $5, $6, $7, now() - interval '7 days') returning id`,
      [`preservation-${i}@example.test`, `preservation-${i}`, `Preservation Fixture ${i}`,
        i === 0 ? 'admin' : 'member', await hashPassword(testPassword()), i !== 2, i === 3]);
      if (!row) throw new Error('Account fixture insert failed');
      accounts.push(row.id);
    }
    const channel = await t.one<{ id: number }>(`insert into channels (kind, name, visibility, created_by)
      values ('channel', 'preservation', 'private', $1) returning id`, [accounts[0]]);
    if (!channel) throw new Error('Channel fixture insert failed');
    for (const [i, userId] of accounts.entries()) {
      await t.query(`insert into channel_members (channel_id, user_id, notify, hidden)
        values ($1, $2, $3, $4)`, [channel.id, userId, i === 1 ? 'mentions' : 'default', i === 2]);
    }
    const messages: number[] = [];
    for (let i = 0; i < 2; i++) {
      const row = await t.one<{ id: number }>(`insert into messages (channel_id, user_id, body, created_at)
        values ($1, $2, $3, now() - interval '7 days') returning id`,
      [channel.id, accounts[i], `Preserve message ${i}: தமிழ் / हिंदी / 📎.`]);
      if (!row) throw new Error('Message fixture insert failed');
      messages.push(row.id);
    }

    // Wide clock margins: no sleeps, fake clocks, or dependence on the wall-clock date.
    // Old/recent unattached + old attached, each with image/thumbnail and document/null variants.
    const uploads = [
      { hours: 48, attached: false }, { hours: 365 * 24, attached: false },
      { hours: 23, attached: false }, { hours: 1, attached: false },
      { hours: 365 * 24, attached: true }, { hours: 48, attached: true },
    ];
    const files: FileFixture[] = [];
    for (const [i, upload] of uploads.entries()) {
      const image = i % 2 === 0;
      const data = image ? makePng(3, 2, (rect) => rect(0, 0, 3, 2, [40 + i, 60, 120]))
        : Buffer.from(`Original fixture bytes ${i}: தமிழ் / हिंदी / 📎.\n`);
      const thumb = image ? makePng(1, 1, (rect) => rect(0, 0, 1, 1, [40 + i, 60, 120])) : null;
      const row = await t.one<{ id: number; row: string }>(`insert into files
        (uploader_id, channel_id, message_id, name, ext, mime, kind, size, data, thumb, thumb_mime,
         sha256, width, height, content_text, created_at)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
          now() - $16 * interval '1 hour') returning id, to_jsonb(files)::text as row`,
      [accounts[i % accounts.length], channel.id, upload.attached ? messages[i % messages.length] : null,
        `fixture-${i}.${image ? 'png' : 'txt'}`, image ? 'png' : 'txt', image ? 'image/png' : 'text/plain',
        image ? 'image' : 'document', data.length, data, thumb, image ? 'image/png' : null,
        sha256(data), image ? 3 : null, image ? 2 : null, image ? null : data.toString('utf8'), upload.hours]);
      if (!row) throw new Error('Upload fixture insert failed');
      files.push({ id: row.id, data, thumb, rowDigest: sha256(row.row), purgeable: !upload.attached && upload.hours > 24 });
    }

    // Both old-expired and old-revoked sessions must still be cleaned up. The one-day grace,
    // recently revoked sessions and active sessions must remain byte-for-byte unchanged.
    const sessionAges = [
      { expires: -48, revoked: null }, { expires: 168, revoked: -48 },
      { expires: -1, revoked: null }, { expires: 168, revoked: -1 }, { expires: 168, revoked: null },
    ];
    const keptSessions: string[] = [];
    for (const [i, age] of sessionAges.entries()) {
      const id = randomUUID();
      await t.query(`insert into sessions (id, user_id, created_at, expires_at, revoked_at)
        values ($1, $2, now() - interval '7 days', now() + $3 * interval '1 hour',
          case when $4::int is null then null else now() + $4 * interval '1 hour' end)`,
      [id, accounts[i % accounts.length], age.expires, age.revoked]);
      if (i >= 2) keptSessions.push(id);
    }
    const keptPreviews: string[] = [];
    for (const days of [31, 29]) {
      const url = `https://preview-${days}.example.test/`;
      const hash = sha256(url);
      await t.query(`insert into link_previews (url_hash, url, status, data, fetched_at)
        values ($1, $2, 'ok', $3, now() - $4 * interval '1 day')`,
      [hash, url, JSON.stringify({ title: 'Fixture preview' }), days]);
      if (days < 30) keptPreviews.push(hash);
    }

    // A real statement-level trigger also detects a DELETE that matches zero rows. No query
    // mocking: the test observes the actual SQL, including after the app/pool are recreated.
    await t.query('create table cleanup_delete_audit (statements integer not null)');
    await t.query('insert into cleanup_delete_audit values (0)');
    await t.query(`create function audit_file_delete() returns trigger language plpgsql as $$
      begin update cleanup_delete_audit set statements = statements + 1; return null; end $$`);
    await t.query(`create trigger audit_file_delete before delete on files
      for each statement execute function audit_file_delete()`);
    return { files, keptSessions, keptPreviews };
  }));
}

async function expectFiles(expected: FileFixture[]): Promise<void> {
  const rows = await databaseStep(() => db.many<{
    id: number; data: Buffer; thumb: Buffer | null; sha256: string; size: number; row: string;
  }>('select id, data, thumb, sha256, size, to_jsonb(f)::text as row from files f order by id'));
  expect(rows.length).toBe(expected.length);
  for (const file of expected) {
    const row = rows.find((entry) => entry.id === file.id);
    expect(row !== undefined, 'Original file identity retained').toBe(true);
    if (!row) throw new Error('Expected fixture file is missing');
    expect(sha256(row.row), 'Every file column retained').toBe(file.rowDigest);
    expect(sha256(row.data), 'Original bytes retained').toBe(sha256(file.data));
    expect(row.sha256 === sha256(file.data), 'Stored checksum retained').toBe(true);
    expect(row.size).toBe(file.data.length);
    expect(file.thumb === null ? row.thumb === null : row.thumb !== null && sha256(row.thumb) === sha256(file.thumb),
      'Thumbnail bytes/null retained').toBe(true);
  }
}

async function startApp(url: string, value?: string): Promise<void> {
  running = await databaseStep(() => start(configFor(url, value), () => undefined));
  // Invoke the real housekeeping directly, deterministically, rather than waiting 20 seconds.
  stopCleanup();
  stopScheduler();
  expect(running.server.listening).toBe(true);
}

async function closeApp(): Promise<void> {
  const app = running;
  running = undefined;
  try { if (app) await databaseStep(app.close); }
  finally { await databaseStep(closeDb); }
}

describe('upload purge configuration', () => {
  it.each(['development', 'test', 'production'] as const)('defaults off and accepts explicit false in %s', (env) => {
    expect(configFor(DATABASE_URL, undefined, env).purgeUnusedUploads).toBe(false);
    expect(configFor(DATABASE_URL, 'false', env).purgeUnusedUploads).toBe(false);
  });

  it('fails closed for blank, false-like and unrecognised inputs', () => {
    for (const value of ['', '  ', '0', ' FALSE ', 'no', 'off', 'tru', 'true-ish', '2']) {
      expect(configFor(DATABASE_URL, value).purgeUnusedUploads).toBe(false);
    }
  });

  it('requires an explicit opt-in using the existing boolean flag convention', () => {
    for (const value of ['true', ' TRUE ', '1', 'yes', 'on']) {
      expect(configFor(DATABASE_URL, value).purgeUnusedUploads).toBe(true);
    }
  });
});

describe('local Postgres upload preservation', () => {
  beforeAll(async () => {
    // This URL is injected by global-setup.ts via helpers.ts, never read from the environment.
    const url = new URL(DATABASE_URL);
    expect(process.env.NODE_ENV === 'test' && url.protocol === 'postgresql:' && url.hostname === 'localhost'
      && url.port === '54310' && url.pathname === '/teamtalk_test' && url.username === 'teamtalk'
      && url.password.length > 0 && url.search === '' && url.hash === '').toBe(true);
    const control = new pg.Client({ connectionString: url.toString() });
    await databaseStep(async () => {
      await control.connect();
      try {
        const result = await control.query<{ database: string; directory: string }>(
          "select current_database() as database, current_setting('data_directory') as directory");
        const identity = result.rows[0];
        if (identity?.database !== 'teamtalk_test'
          || identity.directory !== fileURLToPath(new URL('../../.tmp/test-pg', import.meta.url))) {
          throw new Error('Refusing a database outside the throwaway global setup');
        }
        // A collision fails, never reuses or deletes an existing database.
        await control.query(`create database ${DATABASE_NAME}`);
      } finally { await control.end(); }
    });
    url.pathname = `/${DATABASE_NAME}`;
    databaseUrl = url.toString();
    initDb(databaseUrl);
    try {
      for (const scenario of CASES) await databaseStep(() => db.query(`create schema ${scenario.schema}`));
    } finally { await databaseStep(closeDb); }
  });
  afterEach(closeApp); // No database/schema drop; the existing global teardown owns disposal.

  it.each(CASES)('$label: preserves the required files and content through cleanup and app restart', async (scenario) => {
    const url = new URL(databaseUrl);
    url.searchParams.set('options', `-c search_path=${scenario.schema}`);
    await startApp(url.toString(), scenario.value);
    const identity = await databaseStep(() => db.one<{ database: string; schema: string }>(
      'select current_database() as database, current_schema() as schema'));
    expect(identity?.database === DATABASE_NAME && identity.schema === scenario.schema).toBe(true);

    const fixture = await seedFixtures();
    const before = await Promise.all(CONTENT_TABLES.map(async (table) => [table, await snapshot(table)] as const));
    expect(before.map(([, saved]) => saved.count)).toEqual([4, 3, 4, 2]);
    expect((await snapshot('sessions')).count).toBe(5);
    expect((await snapshot('link_previews')).count).toBe(2);
    expect(await fileDeleteStatements()).toBe(0);
    await expectFiles(fixture.files); // Prove committed, nonempty bytes/thumbs BEFORE cleanup.
    const keptSessions = await snapshot('sessions', fixture.keptSessions);
    const keptPreviews = await snapshot('link_previews', fixture.keptPreviews);
    expect(keptSessions.count).toBe(3);
    expect(keptPreviews.count).toBe(1);
    const expectedFiles = fixture.files.filter((file) => !scenario.purge || !file.purgeable);

    const cleaned = await databaseStep(runCleanup);
    expect(cleaned.sessions).toBe(2);
    expect(cleaned.previews).toBe(1);
    expect(await snapshot('sessions')).toEqual(keptSessions);
    expect(await snapshot('link_previews')).toEqual(keptPreviews);
    for (const [table, saved] of before) expect(await snapshot(table)).toEqual(saved);
    // On the pre-guard source, omitted/false produce 1 DELETE, 2 removals and only 4 survivors:
    // compatible with its original policy, but incompatible with the NEW preserve-all requirement.
    expect({ statements: await fileDeleteStatements(), removed: cleaned.files, retained: (await snapshot('files')).count })
      .toEqual({ statements: scenario.purge ? 1 : 0, removed: scenario.purge ? 2 : 0, retained: expectedFiles.length });
    await expectFiles(expectedFiles);

    const previousPool = getPool();
    const previousServer = running!.server;
    await closeApp();
    expect(previousServer.listening).toBe(false);
    await startApp(url.toString(), scenario.value); // Reload config and recreate app/context/DB pool.
    expect(getPool() !== previousPool).toBe(true);
    await expectFiles(expectedFiles);
    for (const [table, saved] of before) expect(await snapshot(table)).toEqual(saved);
    expect(await snapshot('sessions')).toEqual(keptSessions);
    expect(await snapshot('link_previews')).toEqual(keptPreviews);

    expect(await databaseStep(runCleanup)).toEqual({ files: 0, sessions: 0, previews: 0 });
    expect(await fileDeleteStatements()).toBe(scenario.purge ? 2 : 0);
    await expectFiles(expectedFiles);
    for (const [table, saved] of before) expect(await snapshot(table)).toEqual(saved);
    expect(await snapshot('sessions')).toEqual(keptSessions);
    expect(await snapshot('link_previews')).toEqual(keptPreviews);
  });
});
