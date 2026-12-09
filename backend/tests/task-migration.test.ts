// AUTHORED, NOT EXECUTED by the task-module worker. Parent runs this serially.
// Genuine pre-007 database -> real migrate() rollback/upgrade -> real app/pool restart.
// Uses ONLY a newly-created database in the existing throwaway global setup. No live/env URL,
// reset, deletion, helper/setup edits, provider calls or altered legacy migrations.
// Raw snapshots/credentials/bytes stay in memory; assertions never print them on failure.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { start, type Running } from '../src/app.ts';
import { FAST, hashPassword, setPasswordParams, verifyPassword } from '../src/auth/password.ts';
import { loadConfig } from '../src/config.ts';
import { closeDb, db, initDb, tx } from '../src/db.ts';
import { migrate } from '../src/migrate.ts';
import { stopCallMaintenance } from '../src/services/calls.ts';
import { runCleanup, stopCleanup } from '../src/services/cleanup.ts';
import { stopScheduler } from '../src/services/scheduler.ts';
import { DATABASE_URL, makeApi, testPassword } from './helpers.ts';

const DATABASE_NAME = 'teamtalk_task_migration_test';
const PRIOR = ['001_init.sql', '002_employee_email_verification.sql', '003_user_availability.sql', '004_calls_and_meetings.sql', '005_email_otp.sql', '006_admin_account_audit.sql'];
const CURRENT = '007_task_management.sql';
const CORE = ['users', 'sessions', 'channels', 'channel_members', 'messages', 'files', 'reactions', 'saved_messages', 'message_acks',
  'polls', 'poll_options', 'poll_votes', 'notifications', 'scheduled_messages', 'link_previews', 'email_verifications',
  'employee_auth_bootstrap', 'employee_auth_policy', 'meetings', 'calls', 'admin_account_audit'];
const MODULE = ['task_hierarchy', 'work_tasks', 'task_evaluations', 'task_access_history'];
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const LEDGER_AT = '2024-01-01T00:00:00.000Z';
let databaseUrl: string;
let running: Running | undefined;
let coreBefore: unknown[];
let columnsBefore: unknown[];
let ledgerBefore: unknown[];
type Account = { id: number; email: string; password: string; hash: string; sessionId: string };
const accounts: Account[] = [];
const uploads: { id: number; data: Buffer; thumb: Buffer | null }[] = [];
async function step<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    throw new Error(`Isolated task migration failed (${typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'unavailable'}); database details withheld`);
  }
}
async function snapshot(tables: string[]): Promise<unknown[]> {
  const result: unknown[] = [];
  // Caller supplies only the closed CORE/MODULE table lists above.
  for (const table of tables) result.push(await db.many(`select to_jsonb(r) as row from ${table} r order by to_jsonb(r)::text`));
  return result;
}
const columns = () => db.many(`select table_name, column_name, data_type, is_nullable, column_default, generation_expression
  from information_schema.columns where table_schema = 'public' and table_name = any($1::text[]) order by table_name, ordinal_position`, [CORE]);
const ledger = () => db.many('select version, applied_at from schema_migrations order by version');
async function expectBytes(): Promise<void> {
  for (const file of uploads) {
    const row = await db.one<{ id: number; data: Buffer; thumb: Buffer | null; sha256: string; size: number }>('select id, data, thumb, sha256, size from files where id = $1', [file.id]);
    expect(row !== undefined).toBe(true);
    expect(row!.id === file.id && row!.data.equals(file.data) && row!.size === file.data.length && row!.sha256 === sha(file.data)).toBe(true);
    expect(file.thumb === null ? row!.thumb === null : row!.thumb?.equals(file.thumb) === true).toBe(true);
  }
  for (const account of accounts) {
    const row = await db.one<{ password_hash: string }>('select password_hash from users where id = $1', [account.id]);
    expect(row?.password_hash === account.hash).toBe(true);
    expect(await verifyPassword(account.password, row!.password_hash)).toBe(true);
  }
}

beforeAll(async () => {
  const url = new URL(DATABASE_URL);
  expect(process.env.NODE_ENV === 'test' && url.protocol === 'postgresql:' && url.hostname === 'localhost' && url.port === '54310'
    && url.pathname === '/teamtalk_test' && url.username === 'teamtalk' && url.password.length > 0 && !url.search && !url.hash).toBe(true);
  const control = new pg.Client({ connectionString: url.toString() });
  await step(async () => {
    await control.connect();
    try {
      const row = (await control.query<{ database: string; directory: string }>("select current_database() as database, current_setting('data_directory') as directory")).rows[0];
      if (row?.database !== 'teamtalk_test' || row.directory !== fileURLToPath(new URL('../../.tmp/test-pg', import.meta.url))) throw new Error('Not the throwaway database');
      await control.query(`create database ${DATABASE_NAME}`); // A collision fails; nothing is reused or dropped.
    } finally { await control.end(); }
  });
  url.pathname = `/${DATABASE_NAME}`; databaseUrl = url.toString(); initDb(databaseUrl); setPasswordParams(FAST);
  await step(() => tx(async (t) => {
    await t.query('create table schema_migrations (version text primary key, applied_at timestamptz not null default now())');
    for (const version of PRIOR) {
      await t.query(readFileSync(new URL(`../migrations/${version}`, import.meta.url), 'utf8'));
      await t.query('insert into schema_migrations (version, applied_at) values ($1, $2)', [version, LEDGER_AT]);
    }
  }));
  await step(() => tx(async (t) => {
    for (let i = 0; i < 4; i++) {
      const email = `task-legacy-${i}@company.test`; const password = testPassword(); const hash = await hashPassword(password);
      const row = (await t.one<{ id: number }>(`insert into users (email, handle, name, title, role, password_hash, is_active, is_demo, email_verified_at, availability, created_at)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'available', $10) returning id`,
      [email, `task-legacy-${i}`, `Legacy தமிழ் 📋 ${i}`, i === 1 ? 'HR Manager CEO (no grant)' : 'Historical title', i === 0 ? 'admin' : 'member', hash, i !== 2, i === 3,
        i === 0 ? LEDGER_AT : null, LEDGER_AT]))!;
      const sessionId = randomUUID();
      await t.query("insert into sessions (id, user_id, expires_at, user_agent) values ($1, $2, '9999-01-01T00:00:00Z', 'Historical fixture session')", [sessionId, row.id]);
      accounts.push({ id: row.id, email, password, hash, sessionId });
    }
    const [admin, employee] = accounts;
    const channel = (await t.one<{ id: number }>(`insert into channels (kind, name, visibility, description, topic, created_by)
      values ('channel', 'task-legacy-private', 'private', 'Retain private content', 'Original topic', $1) returning id`, [admin!.id]))!;
    const dm = (await t.one<{ id: number }>(`insert into channels (kind, visibility, dm_key, created_by) values ('dm', 'private', $1, $2) returning id`,
      [[admin!.id, employee!.id].sort((a, b) => a - b).join(','), admin!.id]))!;
    for (const account of [admin!, employee!]) for (const id of [channel.id, dm.id]) await t.query('insert into channel_members (channel_id, user_id) values ($1, $2)', [id, account.id]);
    const message = (await t.one<{ id: number }>(`insert into messages (channel_id, user_id, body, client_id, mentions)
      values ($1, $2, $3, 'task-legacy-message', $4) returning id`, [channel.id, employee!.id, "Stored தமிழ் / हिंदी / 📎, 'quotes' and \\slashes.", JSON.stringify([admin!.id])]))!;
    await t.query('insert into reactions (message_id, user_id, emoji) values ($1, $2, $3)', [message.id, admin!.id, '📋']);
    await t.query('insert into saved_messages (user_id, message_id) values ($1, $2)', [admin!.id, message.id]);
    await t.query('insert into message_acks (message_id, user_id) values ($1, $2)', [message.id, employee!.id]);
    await t.query("insert into notifications (user_id, kind, message_id, channel_id, actor_id) values ($1, 'mention', $2, $3, $4)", [admin!.id, message.id, channel.id, employee!.id]);
    const poll = (await t.one<{ id: number }>("insert into messages (channel_id, user_id, kind, body) values ($1, $2, 'poll', '') returning id", [channel.id, admin!.id]))!;
    await t.query("insert into polls (message_id, question) values ($1, 'Keep this poll?')", [poll.id]);
    const option = (await t.one<{ id: number }>("insert into poll_options (message_id, position, text) values ($1, 0, 'Yes') returning id", [poll.id]))!;
    await t.query('insert into poll_votes (option_id, user_id, message_id) values ($1, $2, $3)', [option.id, employee!.id, poll.id]);
    await t.query("insert into scheduled_messages (user_id, channel_id, body, send_at) values ($1, $2, 'Future unchanged schedule', '9999-01-01T00:00:00Z')", [admin!.id, channel.id]);
    await t.query("insert into link_previews (url_hash, url, status, data) values ($1, 'https://example.test/legacy', 'ok', $2)", [sha('legacy preview'), JSON.stringify({ title: 'Stored preview' })]);
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j14cAAAAASUVORK5CYII=', 'base64');
    for (const [i, data] of [Buffer.from('Original attachment bytes தமிழ் / हिंदी / 📋'), image].entries()) {
      const thumb = i === 1 ? image : null;
      const file = (await t.one<{ id: number }>(`insert into files (uploader_id, channel_id, message_id, name, ext, mime, kind, size, sha256, data, thumb, thumb_mime, width, height, created_at)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13, now() - interval '365 days') returning id`,
        [employee!.id, channel.id, i === 0 ? message.id : null, i === 0 ? 'historical.txt' : 'unattached.png', i === 0 ? 'txt' : 'png', i === 0 ? 'text/plain' : 'image/png',
          i === 0 ? 'document' : 'image', data.length, sha(data), data, thumb, i === 0 ? null : 'image/png', i === 0 ? null : 1]))!;
      uploads.push({ id: file.id, data, thumb });
    }
    const meetingId = randomUUID();
    await t.query(`insert into meetings (id, channel_id, organizer_id, participant_id, title, kind, starts_at, ends_at, time_zone, status)
      values ($1, $2, $3, $4, 'Original invitation', 'voice', '2024-01-01T01:00:00Z', '2024-01-01T02:00:00Z', 'Asia/Kolkata', 'cancelled')`, [meetingId, dm.id, admin!.id, employee!.id]);
    await t.query(`insert into calls (id, channel_id, caller_id, callee_id, caller_client_id, caller_session_id, meeting_id, kind, state, ended_at, expires_at, reason)
      values ($1, $2, $3, $4, 'legacyclient', $5, $6, 'voice', 'ended', now(), now(), 'Historical completed call')`, [randomUUID(), dm.id, admin!.id, employee!.id, admin!.sessionId, meetingId]);
    await t.query("insert into admin_account_audit (action, actor_id, actor_name, target_id, target_name) values ('account.created', $1, 'Historical admin', $2, 'Historical employee')", [admin!.id, employee!.id]);
    await t.query(`insert into email_verifications (id, email, name, token_hash, expires_at, verification_method, sent_at, used_at)
      values ($1, $2, 'Historical employee', $3, now() + interval '30 minutes', 'link', now(), now())`, [randomUUID(), employee!.email, sha(testPassword())]);
    // A real statement trigger detects even a zero-row DELETE. No cleanup SQL is mocked.
    await t.query('create table task_test_file_delete_count (n integer not null)'); await t.query('insert into task_test_file_delete_count values (0)');
    await t.query(`create function task_test_audit_file_delete() returns trigger language plpgsql as $$
      begin update task_test_file_delete_count set n = n + 1; return null; end $$`);
    await t.query('create trigger task_test_audit_file_delete before delete on files for each statement execute function task_test_audit_file_delete()');
  }));
  coreBefore = await snapshot(CORE); columnsBefore = await columns(); ledgerBefore = await ledger();
});
afterAll(async () => { if (running) await running.close(); else await closeDb(); });

describe('007 additive migration, preserved identities/bytes and restart', () => {
  it('rolls back all four new tables when ledger insertion fails after executing 007 SQL', async () => {
    await db.query(`alter table schema_migrations add constraint task_test_ledger_failure check (version <> '${CURRENT}') not valid`);
    let code: string | undefined;
    try { await migrate(); } catch (error) { code = (error as { code?: string }).code; }
    finally { await db.query('alter table schema_migrations drop constraint task_test_ledger_failure'); }
    expect(code).toBe('23514');
    const tables = await db.many<{ tablename: string }>("select tablename from pg_tables where schemaname = 'public' and tablename = any($1::text[])", [MODULE]);
    expect(tables).toEqual([]);
    expect(isDeepStrictEqual(coreBefore, await snapshot(CORE))).toBe(true);
    expect(isDeepStrictEqual(columnsBefore, await columns())).toBe(true);
    expect(isDeepStrictEqual(ledgerBefore, await ledger())).toBe(true);
    await expectBytes();
  });

  it('applies once without row/column changes, backfill, role grants, account activation or OTP/mail changes', async () => {
    expect(await step(migrate)).toEqual({ applied: [CURRENT], total: 7 });
    expect(isDeepStrictEqual(coreBefore, await snapshot(CORE))).toBe(true);
    expect(isDeepStrictEqual(columnsBefore, await columns())).toBe(true);
    expect(isDeepStrictEqual(ledgerBefore, (await ledger()).slice(0, PRIOR.length))).toBe(true);
    for (const table of MODULE) expect((await db.one<{ n: number }>(`select count(*) as n from ${table}`))?.n).toBe(0);
    await expectBytes();
    expect(await step(migrate)).toEqual({ applied: [], total: 7 });
    expect(isDeepStrictEqual(coreBefore, await snapshot(CORE))).toBe(true);
  });

  it('preserves original accounts/files/core data during task use and across a full app/pool restart; purge stays OFF', async () => {
    await closeDb();
    const config = loadConfig({ NODE_ENV: 'test', PORT: '0', LISTEN_HOST: '127.0.0.1', DATABASE_URL: databaseUrl, JWT_SECRET: testPassword(),
      DEMO_MODE: 'false', SEED_DEMO: 'false', EMPLOYEE_AUTH: 'false', EMAIL_PROVIDER: 'disabled', PURGE_UNUSED_UPLOADS: 'false',
      FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false', CALL_STUN_URLS: '', CALL_TURN_URLS: '' });
    const boot = async () => {
      running = await start(config, () => undefined); stopScheduler(); stopCleanup(); await stopCallMaintenance();
      return makeApi(`http://127.0.0.1:${running.port}`);
    };
    let api = await boot(); const [admin, employee] = accounts;
    const login = async (account: Account) => {
      const reply = await api.post('/api/auth/login', null, { email: account.email, password: account.password });
      expect(reply.status).toBe(200); expect(reply.body.user.id === account.id).toBe(true); return reply.body.token as string;
    };
    const adminToken = await login(admin!); const employeeToken = await login(employee!);
    const baseline = await snapshot(CORE);
    const before = await api.get('/api/tasks/context', employeeToken);
    expect(before.status).toBe(200); expect(before.body.access).toEqual({ isAdmin: false, isHr: false, scopes: ['mine'], canAssign: false });
    expect(before.body.hierarchy.revision).toBe(0);
    const hierarchy = await api.put(`/api/tasks/admin/people/${employee!.id}/hierarchy`, adminToken,
      { expectedRevision: 0, teamLeadId: admin!.id, managerId: admin!.id, higherManagerId: admin!.id, hrAccess: false }); expect(hierarchy.status).toBe(200);
    const created = await api.post('/api/tasks', adminToken, { assigneeId: employee!.id, title: 'Persist this task', description: 'Stored task text தமிழ்' }); expect(created.status).toBe(201);
    const done = await api.put(`/api/tasks/${created.body.task.id}/progress`, employeeToken, { expectedRevision: 1, status: 'done', progress: 100 }); expect(done.status).toBe(200);
    const evaluated = await api.post(`/api/tasks/${created.body.task.id}/evaluation`, adminToken, { expectedRevision: done.body.task.revision, rating: 4, comment: 'Persist the final manual review' }); expect(evaluated.status).toBe(200);
    const task = await api.get(`/api/tasks/${created.body.task.id}`, employeeToken); expect(task.status).toBe(200);
    const stored = await snapshot(MODULE);
    expect(isDeepStrictEqual(baseline, await snapshot(CORE))).toBe(true);
    expect(await runCleanup()).toEqual({ files: 0, sessions: 0, previews: 0 });
    expect((await db.one<{ n: number }>('select n from task_test_file_delete_count'))?.n).toBe(0);
    for (const upload of uploads) {
      const download = await api.get(`/api/files/${upload.id}`, employeeToken); expect(download.status).toBe(200);
      expect(Buffer.isBuffer(download.body) && download.body.equals(upload.data)).toBe(true);
      if (upload.thumb) { const thumb = await api.get(`/api/files/${upload.id}/thumb`, employeeToken); expect(thumb.status).toBe(200); expect(Buffer.isBuffer(thumb.body) && thumb.body.equals(upload.thumb)).toBe(true); }
    }
    await running!.close(); running = undefined;
    api = await boot();
    expect((await api.get(`/api/tasks/${created.body.task.id}`, employeeToken)).body).toEqual(task.body);
    expect((await api.get('/api/tasks/context', employeeToken)).body.hierarchy).toEqual(hierarchy.body.hierarchy);
    expect(isDeepStrictEqual(stored, await snapshot(MODULE))).toBe(true);
    expect(isDeepStrictEqual(baseline, await snapshot(CORE))).toBe(true);
    expect(await runCleanup()).toEqual({ files: 0, sessions: 0, previews: 0 });
    expect((await db.one<{ n: number }>('select n from task_test_file_delete_count'))?.n).toBe(0);
    await expectBytes();
    const roster = await api.get('/api/tasks/admin/people', adminToken); expect(roster.status).toBe(200);
    expect(roster.body.employees.every((row: { hrAccess: boolean }) => row.hrAccess === false)).toBe(true);
    expect((await db.one<{ is_active: boolean }>('select is_active from users where id = $1', [accounts[2]!.id]))?.is_active).toBe(false);
    expect(config.purgeUnusedUploads === false && config.employeeAuth.enabled === false && config.employeeAuth.emailProvider === 'disabled').toBe(true);
  });
});
