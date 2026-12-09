// Actual SQL migration regressions, not an employee-authentication mode transition on current schema.
// One new database in global-setup.ts's throwaway PG; separate schemas keep cases independent.
// No app startup, seed/reset, environment database URL, row deletion, or truncation is used here.
// Passwords, session IDs, link tokens, hashes and bytes stay in memory; row assertions use booleans.
// The original 001 preservation, 005 failure/rollback and pre-005 link checks remain below.
// Current upgrades extend through 007 while preserving the original 005/006 rollback boundaries.
// Historical five/six-migration results did not cover 007; task-migration.test.ts covers pre-007 too.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../src/auth/password.ts';
import { closeDb, db, initDb, tx, type Db } from '../src/db.ts';
import { migrate } from '../src/migrate.ts';
import { DATABASE_URL, testPassword } from './helpers.ts';

const DATABASE_NAME = 'teamtalk_migration_preservation_test';
const MIGRATIONS = [
  '001_init.sql',
  '002_employee_email_verification.sql',
  '003_user_availability.sql',
  '004_calls_and_meetings.sql',
  '005_email_otp.sql',
  '006_admin_account_audit.sql',
  '007_task_management.sql',
];
const LEGACY_TABLES = [
  'users', 'sessions', 'channels', 'channel_members', 'messages', 'files',
  'reactions', 'saved_messages', 'message_acks', 'polls', 'poll_options', 'poll_votes',
  'notifications', 'scheduled_messages', 'link_previews',
];
const NEW_SINCE_005 = ['admin_account_audit', 'task_hierarchy', 'work_tasks', 'task_evaluations', 'task_access_history'];
const NEW_SEQUENCES = ['admin_account_audit_id_seq', 'work_tasks_id_seq', 'task_evaluations_id_seq', 'task_access_history_id_seq'];
const ADDED_TABLES = ['email_verifications', 'employee_auth_bootstrap', 'employee_auth_policy', 'meetings', 'calls', ...NEW_SINCE_005];
const FIXTURE_COUNTS = { users: 4, sessions: 4, channels: 3, channel_members: 8, messages: 5, files: 3 };
const LEDGER_AT = '2023-12-01T00:00:00.000Z';
const CREATED_AT = '2024-01-15T08:00:00.000Z';
const MESSAGE_AT = '2024-01-15T09:00:00.000Z';
const LATER_AT = '2024-01-15T10:00:00.000Z';
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
let databaseUrl: string;

type Snapshot = Record<string, unknown[]>;
type Fixture = {
  passwords: { id: number; password: string; hash: string }[];
  files: { id: number; data: Buffer; thumb: Buffer | null; hash: string }[];
};
type LedgerRow = { version: string; applied_at: Date };

// A PG constraint error can contain the entire offending row, including a password/token hash.
// Preserve only the SQLSTATE in unexpected database failures, never message/detail/cause/parameters.
async function databaseStep<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    const safeCode = typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'unavailable';
    throw new Error(`Isolated migration database operation failed (${safeCode}); database details withheld`);
  }
}

async function useSchema(name: 'pre002_upgrade' | 'pre002_rollback' | 'pre005_links' | 'pre006_upgrade' | 'pre006_rollback' | 'pre002_006_rollback'): Promise<void> {
  // Names are a closed, test-owned set. A collision fails; no existing schema/database is reused.
  await databaseStep(() => db.query(`create schema ${name}`));
  await closeDb();
  const url = new URL(databaseUrl);
  url.searchParams.set('options', `-c search_path=${name}`);
  initDb(url.toString());
  const identity = await databaseStep(() => db.one<{ database: string; schema: string }>(
    'select current_database() as database, current_schema() as schema'));
  expect(identity?.database === DATABASE_NAME && identity.schema === name).toBe(true);
}

async function bootstrapThrough(count: 1 | 4 | 5): Promise<void> {
  // This is historical setup only: execute the checked-out SQL, NOT a hand-built approximation
  // or a current app boot. The ledger definition is equivalent to src/migrate.ts's ledger.
  await databaseStep(() => tx(async (t) => {
    await t.query('create table if not exists schema_migrations (version text primary key, applied_at timestamptz not null default now())');
    for (const version of MIGRATIONS.slice(0, count)) {
      await t.query(readFileSync(new URL(`../migrations/${version}`, import.meta.url), 'utf8'));
      await t.query('insert into schema_migrations (version, applied_at) values ($1, $2)', [version, LEDGER_AT]);
    }
  }));
}

async function insertId(t: Db, table: 'users' | 'channels' | 'messages' | 'files', values: Record<string, unknown>): Promise<number> {
  // Column names come only from the literal fixture objects below; all values are parameters.
  const columns = Object.keys(values);
  const row = await t.one<{ id: number }>(
    `insert into ${table} (${columns.join(', ')}) values (${columns.map((_, i) => `$${i + 1}`).join(', ')}) returning id`,
    Object.values(values));
  if (!row) throw new Error('Historical fixture insert returned no identity');
  return row.id;
}

async function seedHistoricalRows(): Promise<Fixture> {
  const passwords: Fixture['passwords'] = [];
  const files: Fixture['files'] = [];
  await databaseStep(() => tx(async (t) => {
    const people = [
      { email: 'historic-admin@company.test', handle: 'historic-admin', name: 'Historical Admin', role: 'admin', active: true, demo: false },
      { email: 'historic-member@company.test', handle: 'historic-member', name: 'தமிழ் Hindi हिंदी', role: 'member', active: true, demo: false },
      { email: 'historic-inactive@outside.test', handle: 'historic-inactive', name: 'Inactive Member', role: 'member', active: false, demo: false },
      { email: 'historic-demo@company.test', handle: 'historic-demo', name: 'Historical Demo', role: 'admin', active: true, demo: true },
    ];
    for (const [i, person] of people.entries()) {
      const password = testPassword();
      const hash = await hashPassword(password); // Real scrypt, not a placeholder hash.
      const id = await insertId(t, 'users', {
        email: person.email, handle: person.handle, name: person.name, title: `Historical title ${i + 1}`,
        role: person.role, password_hash: hash, avatar_color: i + 2, is_active: person.active, is_demo: person.demo,
        notify_mode: i % 2 ? 'mentions' : 'all', dnd_enabled: i === 1, dnd_start: 1290, dnd_end: 510,
        last_seen_at: i === 2 ? null : MESSAGE_AT, created_at: CREATED_AT,
      });
      passwords.push({ id, password, hash });
      await t.query(`insert into sessions (id, user_id, created_at, last_used_at, expires_at, revoked_at, user_agent)
        values ($1, $2, $3, $4, $5, $6, $7)`, [randomUUID(), id, CREATED_AT, MESSAGE_AT,
        i === 1 ? '2024-01-16T08:00:00.000Z' : '2100-01-15T08:00:00.000Z',
        i === 2 ? LATER_AT : null, `Historical test client ${i + 1}`]);
    }
    const [admin, member, inactive, demo] = passwords.map((person) => person.id);
    const general = await insertId(t, 'channels', {
      kind: 'channel', name: 'historic-general', visibility: 'public', is_default: true, is_announcement: true,
      description: 'Original public announcements', topic: 'Preserve this topic', created_by: admin,
      created_at: CREATED_AT, last_message_at: LATER_AT,
    });
    const privateChannel = await insertId(t, 'channels', {
      kind: 'channel', name: 'historic-private', visibility: 'private', description: 'Archived private history',
      topic: 'Do not reopen', created_by: member, created_at: CREATED_AT,
      archived_at: LATER_AT, archived_by: admin, last_message_at: LATER_AT,
    });
    const dm = await insertId(t, 'channels', {
      kind: 'dm', visibility: 'private', dm_key: [admin, member].sort((a, b) => a - b).join(','),
      created_by: member, created_at: CREATED_AT, last_message_at: MESSAGE_AT,
    });
    const root = await insertId(t, 'messages', {
      channel_id: general, user_id: admin, body: "Pre-002 history: தமிழ் / हिंदी / 📎.\nKeep 'quotes' and \\slashes.",
      mentions: JSON.stringify([member]), mention_scope: 'channel',
      previews: JSON.stringify([{ url: 'https://example.test/history', title: 'Historical preview' }]),
      client_id: 'historical-root', created_at: MESSAGE_AT, reply_count: 1, last_reply_at: LATER_AT,
      pinned_at: LATER_AT, pinned_by: admin,
    });
    const reply = await insertId(t, 'messages', {
      channel_id: general, user_id: member, thread_root_id: root, body: 'The original threaded reply.',
      client_id: 'historical-reply', created_at: LATER_AT,
    });
    await insertId(t, 'messages', {
      channel_id: general, user_id: inactive, kind: 'system', system: JSON.stringify({ type: 'join' }),
      created_at: CREATED_AT,
    });
    const privateMessage = await insertId(t, 'messages', {
      channel_id: privateChannel, user_id: member, body: 'Edited private discussion with its attachment.',
      previews_hidden: true, created_at: MESSAGE_AT, edited_at: LATER_AT, client_id: 'historical-private',
    });
    const directMessage = await insertId(t, 'messages', {
      channel_id: dm, user_id: admin, body: 'Historical one-to-one conversation.',
      created_at: MESSAGE_AT, client_id: 'historical-dm',
    });
    const memberships = [
      [general, admin, 'all', false, root], [general, member, 'mentions', false, reply],
      [general, inactive, 'muted', true, 0], [general, demo, 'default', false, root],
      [privateChannel, member, 'mentions', false, privateMessage], [privateChannel, inactive, 'muted', true, 0],
      [dm, admin, 'default', false, directMessage], [dm, member, 'all', true, 0],
    ];
    for (const membership of memberships) {
      await t.query(`insert into channel_members (channel_id, user_id, notify, hidden, last_read_id, joined_at)
        values ($1, $2, $3, $4, $5, $6)`, [...membership, CREATED_AT]);
    }
    const text = Buffer.from('Historical attachment bytes.\nதமிழ் / हिंदी / 📎\n', 'utf8');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/f5kAAAAASUVORK5CYII=', 'base64');
    const binary = Buffer.from(Array.from({ length: 256 }, (_, i) => i)); // Includes NUL and every high byte.
    const uploads = [
      { channel: general, message: root, user: admin, name: 'historic-notes.txt', ext: 'txt', mime: 'text/plain',
        kind: 'document', data: text, thumb: null, content: text.toString('utf8') },
      { channel: privateChannel, message: privateMessage, user: member, name: 'historic-pixel.png', ext: 'png', mime: 'image/png',
        kind: 'image', data: png, thumb: Buffer.from(png), content: null },
      { channel: dm, message: null, user: member, name: 'historic-unattached.bin', ext: 'bin', mime: 'application/octet-stream',
        kind: 'document', data: binary, thumb: null, content: null },
    ];
    for (const upload of uploads) {
      const hash = sha256(upload.data);
      const id = await insertId(t, 'files', {
        uploader_id: upload.user, channel_id: upload.channel, message_id: upload.message, name: upload.name,
        ext: upload.ext, mime: upload.mime, kind: upload.kind, size: upload.data.length,
        width: upload.kind === 'image' ? 1 : null, height: upload.kind === 'image' ? 1 : null,
        sha256: hash, data: upload.data, thumb: upload.thumb, thumb_mime: upload.thumb ? 'image/png' : null,
        content_text: upload.content, created_at: MESSAGE_AT,
      });
      files.push({ id, data: upload.data, thumb: upload.thumb, hash });
    }
  }));
  return { passwords, files };
}

async function tableNames(): Promise<string[]> {
  return (await db.many<{ table_name: string }>(`select table_name from information_schema.tables
    where table_schema = current_schema() and table_type = 'BASE TABLE' order by table_name`)).map((row) => row.table_name);
}

async function snapshot(tables: readonly string[], legacyUsers = false): Promise<Snapshot> {
  const result: Snapshot = {};
  for (const table of tables) {
    // JSONB retains all old columns, timestamp precision, generated search vectors and bytea values.
    const projection = legacyUsers && table === 'users'
      ? "to_jsonb(r) - array['email_verified_at', 'availability']" : 'to_jsonb(r)';
    result[table] = (await db.many<{ row: unknown }>(
      `select ${projection} as row from "${table}" r order by (${projection})::text`)).map((entry) => entry.row);
  }
  return result;
}

async function catalog() {
  const columns = await db.many(`select table_name, column_name, ordinal_position, data_type, is_nullable,
    column_default, is_identity, identity_generation, is_generated, generation_expression
    from information_schema.columns where table_schema = current_schema() order by table_name, ordinal_position`);
  const constraints = await db.many(`select c.conrelid::regclass::text as relation, c.conname, c.contype,
    pg_get_constraintdef(c.oid) as definition from pg_constraint c join pg_namespace n on n.oid = c.connamespace
    where n.nspname = current_schema() order by relation, c.conname`);
  const indexes = await db.many(`select tablename, indexname, indexdef from pg_indexes
    where schemaname = current_schema() order by tablename, indexname`);
  const sequences = await db.many(`select sequencename, start_value::text, increment_by::text, last_value::text,
    cycle, cache_size::text from pg_sequences where schemaname = current_schema() order by sequencename`);
  return { columns, constraints, indexes, sequences };
}

const ledger = () => db.many<LedgerRow>('select version, applied_at from schema_migrations order by version');

async function expectPre002(): Promise<void> {
  expect(await tableNames()).toEqual([...LEGACY_TABLES, 'schema_migrations'].sort());
  expect(await ledger()).toEqual([{ version: MIGRATIONS[0], applied_at: new Date(LEDGER_AT) }]);
  const additions = await db.many(`select column_name from information_schema.columns where table_schema = current_schema()
    and table_name = 'users' and column_name in ('email_verified_at', 'availability')`);
  expect(additions.length).toBe(0);
}

async function expectPreserved(before: Snapshot, fixture: Fixture): Promise<void> {
  const after = await snapshot(LEGACY_TABLES, true);
  for (const table of LEGACY_TABLES) {
    expect(isDeepStrictEqual(after[table], before[table]), `${table}: every historical column/row preserved`).toBe(true);
    expect(after[table].length).toBe(FIXTURE_COUNTS[table as keyof typeof FIXTURE_COUNTS] ?? 0);
  }
  const accounts = await db.many<{ id: number; password_hash: string }>('select id, password_hash from users');
  for (const person of fixture.passwords) {
    const stored = accounts.find((row) => row.id === person.id);
    expect(stored?.password_hash === person.hash, 'Original password hash preserved').toBe(true);
    expect(await verifyPassword(person.password, stored?.password_hash ?? ''), 'Original password still verifies').toBe(true);
  }
  const uploads = await db.many<{ id: number; data: Buffer; thumb: Buffer | null; sha256: string; size: number }>(
    'select id, data, thumb, sha256, size from files');
  for (const file of fixture.files) {
    const stored = uploads.find((row) => row.id === file.id);
    expect(Buffer.isBuffer(stored?.data) && stored.data.equals(file.data), 'Original bytea preserved exactly').toBe(true);
    expect(file.thumb === null ? stored?.thumb === null : Buffer.isBuffer(stored?.thumb) && stored.thumb.equals(file.thumb),
      'Original thumbnail/null preserved exactly').toBe(true);
    expect(stored?.sha256 === file.hash && sha256(stored.data) === file.hash, 'Real SHA-256 still matches bytes').toBe(true);
    expect(stored?.size).toBe(file.data.length);
  }
}

async function expectAdditions(): Promise<void> {
  expect(await tableNames()).toEqual([...LEGACY_TABLES, ...ADDED_TABLES, 'schema_migrations'].sort());
  const users = await db.many<{ email_verified_at: Date | null; availability: string }>('select email_verified_at, availability from users');
  expect(users.length).toBe(FIXTURE_COUNTS.users);
  expect(users.every((user) => user.email_verified_at === null), 'No old account silently verified, including admins/demo accounts').toBe(true);
  expect(users.every((user) => user.availability === 'available'), 'Every old account defaults to available').toBe(true);
  const availability = await db.one(`select is_nullable, column_default from information_schema.columns
    where table_schema = current_schema() and table_name = 'users' and column_name = 'availability'`);
  expect(availability).toEqual({ is_nullable: 'NO', column_default: "'available'::text" });
  for (const table of ADDED_TABLES) {
    expect((await db.one<{ n: number }>(`select count(*)::int as n from ${table}`))?.n).toBe(0);
  }
}

async function expectLedgerAdvanced(previous: LedgerRow[], applied: string[]): Promise<void> {
  const after = await ledger();
  expect(after.map((row) => row.version)).toEqual(MIGRATIONS);
  expect(after.filter((row) => !applied.includes(row.version))).toEqual(previous);
  // now() is transaction-stable: every new ledger entry belongs to the same successful batch.
  expect(new Set(after.filter((row) => applied.includes(row.version)).map((row) => row.applied_at.getTime())).size).toBe(1);
}

async function expectNoop(): Promise<void> {
  const tables = await tableNames();
  const before = await snapshot(tables);
  const schemaBefore = await catalog();
  expect(await databaseStep(migrate)).toEqual({ applied: [], total: MIGRATIONS.length });
  expect(await tableNames()).toEqual(tables);
  const after = await snapshot(tables);
  for (const table of tables) expect(isDeepStrictEqual(after[table], before[table]), `${table}: no-op retains every value`).toBe(true);
  expect(isDeepStrictEqual(await catalog(), schemaBefore), 'No-op leaves schema and identity sequences unchanged').toBe(true);
}

// Ordinary tests run serially with the existing backend config; none request concurrent execution.
describe('populated historical schema migration preservation', () => {
  beforeAll(async () => {
    // DATABASE_URL comes only from inject(databasePassword) in the existing test helper, never env.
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
        // Verify the actual cluster directory before CREATE DATABASE, not just a familiar port/name.
        if (identity?.database !== 'teamtalk_test'
          || identity.directory !== fileURLToPath(new URL('../../.tmp/test-pg', import.meta.url))) {
          throw new Error('Refusing a database outside the throwaway global setup');
        }
        await control.query(`create database ${DATABASE_NAME}`);
      } finally { await control.end(); }
    });
    url.pathname = `/${DATABASE_NAME}`;
    databaseUrl = url.toString();
    initDb(databaseUrl);
  });
  // Release connections only. Existing global teardown owns the throwaway cluster's lifecycle.
  afterAll(() => closeDb());

  it('applies only 002–007 to populated 001, retaining the original preservation checks', async () => {
    await useSchema('pre002_upgrade');
    await bootstrapThrough(1);
    const fixture = await seedHistoricalRows();
    await expectPre002();
    const before = await snapshot(LEGACY_TABLES, true);
    await expectPreserved(before, fixture); // Prove committed, nonempty, valid fixtures BEFORE migrating.
    const previousLedger = await ledger();
    const sequencesBefore = (await catalog()).sequences;

    expect(await databaseStep(migrate)).toEqual({ applied: MIGRATIONS.slice(1), total: MIGRATIONS.length });

    await expectLedgerAdvanced(previousLedger, MIGRATIONS.slice(1));
    await expectPreserved(before, fixture);
    await expectAdditions();
    const sequencesAfter = (await catalog()).sequences;
    expect(sequencesAfter.filter((row) => !NEW_SEQUENCES.includes(row.sequencename))).toEqual(sequencesBefore);
    for (const sequence of NEW_SEQUENCES) {
      expect(sequencesAfter.filter((row) => row.sequencename === sequence))
        .toEqual([expect.objectContaining({ last_value: null, start_value: '1' })]); // No fabricated task or audit records.
    }
    await expectNoop();
  });

  it('rolls back the entire pending batch on a 005 ledger failure, preserves 001, and retries cleanly', async () => {
    await useSchema('pre002_rollback');
    await bootstrapThrough(1);
    const fixture = await seedHistoricalRows();
    await expectPre002();
    const before = await snapshot(LEGACY_TABLES, true);
    await expectPreserved(before, fixture);
    const previousLedger = await ledger();
    // Retain the original failure AFTER 005 SQL but BEFORE 006; this is not a 006 rollback test.
    // No runner/SQL/transaction is mocked. Separate cases below fail after 006 has executed.
    await db.query(`alter table schema_migrations add constraint migration_preservation_block_005
      check (version <> '005_email_otp.sql')`);
    const schemaBefore = await catalog();
    let rejectedAt005Ledger = false;
    try { await migrate(); }
    catch (error) {
      const failure = error as { code?: string; constraint?: string } | null;
      rejectedAt005Ledger = failure?.code === '23514' && failure.constraint === 'migration_preservation_block_005';
    }
    expect(rejectedAt005Ledger, '005 ledger guard must reject the real migration transaction').toBe(true);
    await expectPre002();
    await expectPreserved(before, fixture);
    expect(isDeepStrictEqual(await catalog(), schemaBefore), 'All pending DDL/indexes/constraints and ledger writes rolled back').toBe(true);

    // Remove only the test-owned CHECK (not any row, table, schema, or database), then recover.
    await db.query('alter table schema_migrations drop constraint migration_preservation_block_005');
    expect(await databaseStep(migrate)).toEqual({ applied: MIGRATIONS.slice(1), total: MIGRATIONS.length });
    await expectLedgerAdvanced(previousLedger, MIGRATIONS.slice(1));
    await expectPreserved(before, fixture);
    await expectAdditions();
    await expectNoop();
  });

  it('applies 005–007 to genuine pre-005 link challenges without converting or rewriting their legacy fields', async () => {
    await useSchema('pre005_links');
    // Pre-002 has no verification table. This separate historical checkpoint genuinely stores
    // link rows BEFORE 005, rather than pretending a post-005 insert proves backfill preservation.
    await bootstrapThrough(4);
    const otpColumns = await db.many(`select column_name from information_schema.columns where table_schema = current_schema()
      and table_name = 'email_verifications' and (column_name = 'verification_method' or column_name like 'otp_%')`);
    expect(otpColumns.length).toBe(0);
    const challenges = [];
    for (let i = 0; i < 3; i++) {
      const token = randomBytes(32).toString('base64url');
      const challenge = { id: randomUUID(), token, hash: sha256(token) };
      challenges.push(challenge);
      await databaseStep(() => db.query(`insert into email_verifications
        (id, email, name, token_hash, created_at, expires_at, sent_at, used_at) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [challenge.id, `historical-link-${i}@company.test`, `Historical Link ${i}`, challenge.hash,
        CREATED_AT, '2024-01-15T08:30:00.000Z', i === 0 ? null : '2024-01-15T08:01:00.000Z',
        i === 2 ? '2024-01-15T08:02:00.000Z' : null]));
    }
    const legacyColumns = 'id, email, name, token_hash, created_at, expires_at, sent_at, used_at';
    const before = await db.many(`select ${legacyColumns} from email_verifications order by id`);
    expect(before.length).toBe(3);
    const previousLedger = await ledger();
    expect(previousLedger.map((row) => row.version)).toEqual(MIGRATIONS.slice(0, 4));

    expect(await databaseStep(migrate)).toEqual({ applied: MIGRATIONS.slice(4), total: MIGRATIONS.length });

    await expectLedgerAdvanced(previousLedger, MIGRATIONS.slice(4));
    expect(isDeepStrictEqual(await db.many(`select ${legacyColumns} from email_verifications order by id`), before),
      'All original link IDs, hashes, delivery/consumption timestamps and content survive').toBe(true);
    const after = await db.many<{
      id: string; token_hash: string; verification_method: string; otp_attempts: number;
      otp_hash: string | null; otp_expires_at: Date | null; otp_verified_at: Date | null;
      otp_proof_hash: string | null; otp_proof_expires_at: Date | null;
    }>('select * from email_verifications');
    expect(after.length).toBe(3);
    for (const challenge of challenges) {
      const row = after.find((entry) => entry.id === challenge.id);
      expect(row?.token_hash === challenge.hash && row.token_hash === sha256(challenge.token)).toBe(true);
      expect(row?.verification_method === 'link' && row.otp_attempts === 0, 'Existing challenges remain links with zero OTP attempts').toBe(true);
      expect(row?.otp_hash === null && row.otp_expires_at === null && row.otp_verified_at === null
        && row.otp_proof_hash === null && row.otp_proof_expires_at === null, 'No fabricated OTP/proof/verification state').toBe(true);
    }
    expect((await db.one<{ n: number }>('select count(*)::int as n from admin_account_audit'))?.n).toBe(0);
    await expectNoop();
  });

  it('applies only 006–007 to populated 001–005 without changing existing tables, rows, bytes or ledger timestamps', async () => {
    await useSchema('pre006_upgrade');
    await bootstrapThrough(5);
    const fixture = await seedHistoricalRows();
    const tables = await tableNames();
    expect(tables).not.toContain('admin_account_audit');
    const before = await snapshot(tables);
    const legacyBefore = await snapshot(LEGACY_TABLES, true);
    await expectPreserved(legacyBefore, fixture);
    const previousLedger = await ledger();
    expect(previousLedger.map((row) => row.version)).toEqual(MIGRATIONS.slice(0, 5));
    const schemaBefore = await catalog();

    expect(await databaseStep(migrate)).toEqual({ applied: MIGRATIONS.slice(5), total: MIGRATIONS.length });

    await expectLedgerAdvanced(previousLedger, MIGRATIONS.slice(5));
    await expectPreserved(legacyBefore, fixture);
    const after = await snapshot(tables);
    for (const table of tables.filter((name) => name !== 'schema_migrations')) {
      expect(isDeepStrictEqual(before[table], after[table]), `${table}: later migrations did not rewrite existing data`).toBe(true);
    }
    const schemaAfter = await catalog();
    expect(schemaAfter.columns.filter((row) => !NEW_SINCE_005.includes(row.table_name))).toEqual(schemaBefore.columns);
    expect(schemaAfter.constraints.filter((row) => !NEW_SINCE_005.includes(row.relation))).toEqual(schemaBefore.constraints);
    expect(schemaAfter.indexes.filter((row) => !NEW_SINCE_005.includes(row.tablename))).toEqual(schemaBefore.indexes);
    expect(schemaAfter.sequences.filter((row) => !NEW_SEQUENCES.includes(row.sequencename))).toEqual(schemaBefore.sequences);
    await expectAdditions(); // In particular, the new audit is empty, not a fabricated account history.
    await expectNoop();
  });

  it.each([1, 5] as const)('rolls back a real 006 ledger failure from checkpoint %i, preserving the entire checkpoint', async (checkpoint) => {
    await useSchema(checkpoint === 1 ? 'pre002_006_rollback' : 'pre006_rollback');
    await bootstrapThrough(checkpoint);
    const fixture = await seedHistoricalRows();
    const tables = await tableNames();
    const before = await snapshot(tables);
    const legacyBefore = await snapshot(LEGACY_TABLES, true);
    await expectPreserved(legacyBefore, fixture);
    const previousLedger = await ledger();
    await db.query(`alter table schema_migrations add constraint migration_preservation_block_006
      check (version <> '006_admin_account_audit.sql')`);
    const schemaBefore = await catalog();
    let rejectedAt006Ledger = false;
    try { await migrate(); }
    catch (error) {
      const failure = error as { code?: string; constraint?: string } | null;
      rejectedAt006Ledger = failure?.code === '23514' && failure.constraint === 'migration_preservation_block_006';
    }
    expect(rejectedAt006Ledger, '006 SQL executed before the final ledger insert failed').toBe(true);
    expect(await tableNames()).toEqual(tables);
    expect(isDeepStrictEqual(await snapshot(tables), before), 'Every existing row and original ledger timestamp survives').toBe(true);
    expect(isDeepStrictEqual(await catalog(), schemaBefore), 'All pending DDL including the audit table/sequence/indexes rolled back').toBe(true);
    await expectPreserved(legacyBefore, fixture);

    await db.query('alter table schema_migrations drop constraint migration_preservation_block_006');
    expect(await databaseStep(migrate)).toEqual({ applied: MIGRATIONS.slice(checkpoint), total: MIGRATIONS.length });
    await expectLedgerAdvanced(previousLedger, MIGRATIONS.slice(checkpoint));
    await expectPreserved(legacyBefore, fixture);
    await expectAdditions();
    await expectNoop();
  });
});
