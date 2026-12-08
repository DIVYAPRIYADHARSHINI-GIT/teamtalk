// PostgreSQL access: one small pool, typed helpers and transactions.
import { isIP } from 'node:net';
import pg from 'pg';
import type { Pool as PgPool, PoolConfig, QueryResult, QueryResultRow } from 'pg';

const { Pool, types } = pg;

// bigint (ids and counts) -> JavaScript number. Safe here: ids stay far below 2^53.
types.setTypeParser(20, (v: string) => Number(v));
// bigint[] (for example array_agg of ids) -> number[]. The type id 1016 is missing from pg's typings.
const INT8_ARRAY = 1016 as Parameters<typeof types.setTypeParser>[0];
const parseInt8Array = types.getTypeParser(INT8_ARRAY) as (v: string) => string[];
types.setTypeParser(INT8_ARRAY, (v: string) => parseInt8Array(v).map(Number));

export type Row = QueryResultRow;

/** The query helpers, backed either by the pool (`db`) or by one transaction (`tx`). */
export type Db = {
  query<T extends Row = Row>(text: string, params?: unknown[]): Promise<QueryResult<T>>;
  many<T extends Row = Row>(text: string, params?: unknown[]): Promise<T[]>;
  one<T extends Row = Row>(text: string, params?: unknown[]): Promise<T | undefined>;
};

let pool: PgPool | null = null;

/** Pure configuration boundary: no connection, DNS, certificate-file or environment reads. */
export function databasePoolOptions(databaseUrl: string): PoolConfig {
  const invalidUrl = () => new Error('DATABASE_URL must name one TCP PostgreSQL host in its URL authority.');
  let url: URL;
  try {
    url = new URL(databaseUrl);
    // pg decodes these fields later. Reject malformed escapes here without exposing URL.input.
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    decodeURI(url.pathname);
  } catch {
    throw invalidUrl();
  }
  const host = url.hostname.replace(/^\[(.+)\]$/, '$1').toLowerCase();
  // No empty/environment-selected hosts, encoded socket paths, host lists or parser-dependent forms.
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hash || /[\s\\]/.test(databaseUrl)
    || !(isIP(host) || /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.?$/.test(host))) {
    throw invalidUrl();
  }

  // pg-connection-string copies query keys before reading the authority: host/port win over it.
  // Reject redirects rather than classify the authority and let the driver use another destination.
  for (const key of [...url.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (['host', 'hostaddr', 'port', 'service', 'servicefile', 'connectionstring'].includes(lower)) {
      throw new Error('DATABASE_URL cannot override its destination in query parameters.');
    }
    // pg merges parsed URL options AFTER explicit Pool options. In particular ssl=0/no-verify,
    // sslmode and libpq compatibility can disable verification; cert paths also trigger file reads.
    if (lower.startsWith('ssl') || lower === 'uselibpqcompat' || lower === 'channel_binding') url.searchParams.delete(key);
  }
  // Keep the endpoint explicit instead of allowing pg's missing-port environment fallback.
  if (!url.port) url.port = '5432';
  const local = ['localhost', '127.0.0.1', '::1'].includes(host);
  return {
    connectionString: url.toString(),
    ssl: local ? false : { rejectUnauthorized: true },
    sslnegotiation: 'postgres',
    max: 10,
    idleTimeoutMillis: 30_000, // release idle connections so a serverless database can go to sleep
    connectionTimeoutMillis: 20_000, // a sleeping Neon database needs a moment to wake
    query_timeout: 25_000,
    keepAlive: true,
    application_name: 'teamtalk',
  };
}

/** Builds the pool. Only explicit loopback destinations use plaintext; all others verify TLS. */
export function initDb(databaseUrl: string): PgPool {
  pool = new Pool(databasePoolOptions(databaseUrl));
  // An idle connection can be dropped by the server (for example when Neon suspends). Never crash on that.
  // Do not log arbitrary driver error text, which may include credentials or a connection string.
  pool.on('error', () => console.warn('[db] idle connection closed'));
  return pool;
}

export function getPool(): PgPool {
  if (!pool) throw new Error('Database is not initialised');
  return pool;
}

export async function closeDb(): Promise<void> {
  const p = pool;
  pool = null;
  if (p) await p.end();
}

const TRANSIENT_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', '57P01', '57P02', '57P03', '08000', '08001', '08003', '08004', '08006']);

export function isTransientDbError(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  if (e?.code && TRANSIENT_CODES.has(e.code)) return true;
  return /Connection terminated|timeout exceeded when trying to connect|connection timeout|Client has encountered a connection error|Query read timeout/i.test(e?.message ?? '');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs one statement. Read-only statements are retried once if the connection dropped
 * (a database waking from sleep); writes are never retried automatically.
 */
export async function query<T extends Row = Row>(text: string, params: unknown[] = []): Promise<QueryResult<T>> {
  const p = getPool();
  try {
    return await p.query<T>(text, params);
  } catch (err) {
    if (/^\s*select\b/i.test(text) && isTransientDbError(err)) {
      await sleep(200);
      return await p.query<T>(text, params);
    }
    throw err;
  }
}

export async function many<T extends Row = Row>(text: string, params: unknown[] = []): Promise<T[]> {
  return (await query<T>(text, params)).rows;
}

export async function one<T extends Row = Row>(text: string, params: unknown[] = []): Promise<T | undefined> {
  return (await query<T>(text, params)).rows[0];
}

/** Pool-backed helpers. Pass a transaction instead to run inside it. */
export const db: Db = { query, many, one };

/**
 * Runs `fn` in a transaction on one connection; commits on success and rolls back on any error.
 * Statements inside a transaction must be awaited one at a time (one connection, no parallel queries).
 */
export async function tx<R>(fn: (t: Db) => Promise<R>): Promise<R> {
  const client = await getPool().connect();
  const t: Db = {
    query: (text, params = []) => client.query(text, params) as never,
    many: async (text, params = []) => (await client.query(text, params)).rows as never,
    one: async (text, params = []) => (await client.query(text, params)).rows[0] as never,
  };
  let broken = false;
  try {
    await client.query('begin');
    const result = await fn(t);
    await client.query('commit');
    return result;
  } catch (err) {
    try {
      await client.query('rollback');
    } catch {
      broken = true; // the connection itself is gone; do not put it back in the pool
    }
    throw err;
  } finally {
    client.release(broken);
  }
}

/** Waits for the database to answer, retrying while it wakes up. Returns the server version text. */
export async function waitForDb(attempts = 6): Promise<string> {
  let last: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      const row = await one<{ v: string }>('select version() as v');
      return row?.v ?? 'PostgreSQL';
    } catch (err) {
      last = err;
      const e = err as { code?: string };
      console.warn(`[db] connection attempt ${i} of ${attempts} failed (${e.code ?? 'error'}: ${safeDbMessage(err)})`);
      if (i < attempts) await sleep(Math.min(1000 * 2 ** (i - 1), 8000));
    }
  }
  throw last;
}

/** Error text that is safe to log: never includes the connection string or password. */
export function safeDbMessage(err: unknown): string {
  const msg = String((err as { message?: string })?.message ?? err);
  return msg.replace(/postgres(ql)?:\/\/[^\s"']+/gi, 'postgres://***').slice(0, 300);
}

/** Postgres unique-violation helper. */
export function isUniqueViolation(err: unknown, constraint?: string): boolean {
  const e = err as { code?: string; constraint?: string };
  return e?.code === '23505' && (!constraint || e.constraint === constraint);
}
