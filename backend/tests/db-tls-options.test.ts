// Pure configuration regressions: installed pg-connection-string parser + fake Pool only.
// No Client, connect(), DNS, HTTP, certificate-file reads, environment values or test-PG helper.
// The pre-fix risks are SOURCE-DERIVED; this task did not execute a baseline or these tests.
import type { PoolConfig } from 'pg';
import { parse as parsePg } from 'pg-connection-string';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeDb, databasePoolOptions, getPool, initDb } from '../src/db.ts';

const boundary = vi.hoisted(() => ({
  options: [] as PoolConfig[],
  error: undefined as ((error: Error) => void) | undefined,
  ended: 0,
}));
vi.mock('pg', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pg')>();
  class FakePool {
    constructor(options: PoolConfig) { boundary.options.push(options); }
    on(event: string, listener: (error: Error) => void) {
      if (event === 'error') boundary.error = listener;
      return this;
    }
    async end() { boundary.ended += 1; }
    connect(): never { throw new Error('Network forbidden in TLS configuration tests'); }
    query(): never { throw new Error('Network forbidden in TLS configuration tests'); }
  }
  // db.ts still uses the installed type parsers; only the Pool boundary is replaced.
  return { default: { Pool: FakePool, types: actual.default.types } };
});

const fixtureUrl = (host: string, query = '') =>
  `postgresql://fixture-user:fixture-only@${host}/fixture_db${query ? `?${query}` : ''}`;
const isTlsKey = (key: string) => /^ssl/i.test(key) || ['uselibpqcompat', 'channel_binding'].includes(key.toLowerCase());

function effectiveOptions(options: PoolConfig) {
  if (!options.connectionString) throw new Error('Expected an explicit connection string');
  const url = new URL(options.connectionString);
  // Assert BEFORE parsing: a regression must never cause the parser to read even a synthetic CA path.
  expect([...url.searchParams.keys()].some(isTlsKey), 'No URL SSL overrides reach pg').toBe(false);
  const parsed = parsePg(options.connectionString);
  // This is the installed pg ConnectionParameters precedence, with no Client construction.
  return { ...options, ...parsed };
}

afterEach(async () => {
  await closeDb();
  boundary.options.length = 0;
  boundary.error = undefined;
  boundary.ended = 0;
  vi.restoreAllMocks();
});

describe('installed pg parser precedence (no connections)', () => {
  it('uses query host/port ahead of the authority and parses ssl=0 as false', () => {
    const parsed = parsePg(fixtureUrl('db.example.invalid:5432', 'host=localhost&port=54310&ssl=0'));
    expect({ host: parsed.host, port: parsed.port, ssl: parsed.ssl })
      .toEqual({ host: 'localhost', port: '54310', ssl: false });
  });

  it('takes the last duplicate query key and honors sslmode=disable', () => {
    const parsed = parsePg(fixtureUrl('localhost', 'host=localhost&host=db.example.invalid&sslmode=disable'));
    expect({ host: parsed.host, ssl: parsed.ssl }).toEqual({ host: 'db.example.invalid', ssl: false });
  });
});

describe('databasePoolOptions TLS policy', () => {
  it.each([
    { label: 'ordinary remote', query: '' },
    { label: 'sslmode disable', query: 'sslmode=disable' },
    { label: 'sslmode no-verify', query: 'sslmode=no-verify' },
    { label: 'ssl zero', query: 'ssl=0' },
    { label: 'ssl false', query: 'ssl=false' },
    { label: 'ssl no-verify', query: 'ssl=no-verify' },
    { label: 'duplicate SSL options', query: 'ssl=1&ssl=0&sslmode=verify-full&sslmode=disable' },
    { label: 'libpq compatibility', query: 'uselibpqcompat=true&sslmode=require' },
    { label: 'direct SSL negotiation', query: 'sslnegotiation=direct&ssl=0' },
    { label: 'certificate paths', query: 'sslrootcert=must-not-read-ca.pem&sslcert=must-not-read-cert.pem&sslkey=must-not-read-key.pem' },
    { label: 'binding and SSL aliases', query: 'channel_binding=require&SSL=0&SSLMode=disable&ssl_min_protocol_version=TLSv1' },
    { label: 'encoded query keys', query: '%73sl=0&%73slmode=disable' },
  ])('keeps verified TLS after the actual parser: $label', ({ query }) => {
    const options = databasePoolOptions(fixtureUrl('db.example.invalid', query));
    const effective = effectiveOptions(options);
    expect({ host: effective.host, port: effective.port, ssl: effective.ssl, negotiation: effective.sslnegotiation })
      .toEqual({ host: 'db.example.invalid', port: '5432', ssl: { rejectUnauthorized: true }, negotiation: 'postgres' });
  });

  it.each(['localhost', '127.0.0.1', '[::1]', 'LOCALHOST'])('keeps the intended explicit loopback plaintext: %s', (host) => {
    const effective = effectiveOptions(databasePoolOptions(fixtureUrl(`${host}:54310`, 'ssl=0&sslmode=disable&sslnegotiation=direct')));
    expect(effective.ssl).toBe(false);
    expect(effective.port).toBe('54310');
    expect(effective.sslnegotiation).toBe('postgres');
    expect(effective.host?.replace(/^\[(.+)\]$/, '$1').toLowerCase()).toBe(host.replace(/^\[(.+)\]$/, '$1').toLowerCase());
  });

  it.each(['localhost.example.invalid', 'localhost.', '10.0.0.1', '198.51.100.8', '[2001:db8::1]'])
    ('does not extend the plaintext exception to %s', (host) => {
      const effective = effectiveOptions(databasePoolOptions(fixtureUrl(host, 'sslmode=disable&ssl=0')));
      expect(effective.ssl).toEqual({ rejectUnauthorized: true });
    });

  it('preserves the explicit endpoint, encoded credentials and non-TLS options', () => {
    const input = new URL('postgres://fixture-user:fixture%40only%3Avalue@db.example.invalid:6543/fixture_db');
    input.searchParams.set('options', '-c search_path=isolated_fixture');
    input.searchParams.set('application_name', 'isolated-tls-fixture');
    input.searchParams.set('ssl', '0');
    const options = databasePoolOptions(input.toString());
    const effective = effectiveOptions(options);
    expect({ host: effective.host, port: effective.port, database: effective.database,
      options: effective.options, application: effective.application_name })
      .toEqual({ host: 'db.example.invalid', port: '6543', database: 'fixture_db',
        options: '-c search_path=isolated_fixture', application: 'isolated-tls-fixture' });
    // Credential assertions expose only booleans, never values or connection strings.
    expect(effective.user === 'fixture-user').toBe(true);
    expect(effective.password === 'fixture@only:value').toBe(true);
    expect({ max: options.max, idle: options.idleTimeoutMillis, connection: options.connectionTimeoutMillis,
      query: options.query_timeout, keepAlive: options.keepAlive })
      .toEqual({ max: 10, idle: 30_000, connection: 20_000, query: 25_000, keepAlive: true });
  });

  it.each([
    { label: 'loopback authority redirected remote', host: 'localhost', query: 'host=db.example.invalid' },
    { label: 'remote authority redirected loopback', host: 'db.example.invalid', query: 'host=127.0.0.1' },
    { label: 'same-host override is still ambiguous', host: 'localhost', query: 'host=localhost' },
    { label: 'empty host override', host: 'localhost', query: 'host=' },
    { label: 'duplicate host overrides', host: 'localhost', query: 'host=localhost&host=db.example.invalid' },
    { label: 'encoded host key', host: 'localhost', query: '%68ost=db.example.invalid' },
    { label: 'host-address override', host: 'localhost', query: 'hostaddr=198.51.100.8' },
    { label: 'port override', host: 'localhost', query: 'port=6543' },
    { label: 'service override', host: 'localhost', query: 'service=other' },
    { label: 'service-file override', host: 'localhost', query: 'servicefile=other' },
    { label: 'nested connection string', host: 'localhost', query: 'connectionString=other' },
    { label: 'case-variant destination key', host: 'localhost', query: 'HOST=db.example.invalid' },
  ])('rejects destination ambiguity before constructing a Pool: $label', ({ host, query }) => {
    let error: unknown;
    try { initDb(fixtureUrl(host, query)); } catch (caught) { error = caught; }
    expect(error instanceof Error).toBe(true);
    expect((error as Error).message).toBe('DATABASE_URL cannot override its destination in query parameters.');
    expect(boundary.options.length).toBe(0);
  });

  it.each([
    { label: 'not a URL', input: 'fixture-only-invalid-url' },
    { label: 'wrong scheme', input: 'https://fixture-user:fixture-only@localhost/fixture_db' },
    { label: 'missing authority', input: 'postgresql:///fixture_db' },
    { label: 'encoded loopback host', input: fixtureUrl('%6cocalhost') },
    { label: 'encoded socket host', input: fixtureUrl('%2Ftmp') },
    { label: 'multiple hosts', input: fixtureUrl('localhost,db.example.invalid') },
    { label: 'fragment', input: `${fixtureUrl('localhost')}#other` },
    { label: 'unescaped whitespace', input: ` ${fixtureUrl('localhost')}` },
    { label: 'malformed credential escape', input: 'postgresql://fixture-user:fixture%zz@localhost/fixture_db' },
    { label: 'malformed database escape', input: `${fixtureUrl('localhost')}%zz` },
  ])('rejects unsupported URLs without retaining input or credential text: $label', ({ input }) => {
    let error: unknown;
    try { initDb(input); } catch (caught) { error = caught; }
    expect(error instanceof Error).toBe(true);
    expect((error as Error).message).toBe('DATABASE_URL must name one TCP PostgreSQL host in its URL authority.');
    expect(Object.hasOwn(error as object, 'input')).toBe(false);
    expect(boundary.options.length).toBe(0);
  });
});

describe('initDb fake Pool boundary', () => {
  it('passes sanitized verified options to Pool and closes the same instance', async () => {
    const pool = initDb(fixtureUrl('db.example.invalid', 'ssl=0&sslmode=disable'));
    expect(pool === getPool()).toBe(true);
    expect(boundary.options.length).toBe(1);
    const effective = effectiveOptions(boundary.options[0]!);
    expect(effective.ssl).toEqual({ rejectUnauthorized: true });
    expect(typeof boundary.error).toBe('function');
    await closeDb();
    expect(boundary.ended).toBe(1);
    expect(() => getPool()).toThrow('Database is not initialised');
  });

  it('does not log arbitrary idle-error text containing credentials', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    initDb(fixtureUrl('db.example.invalid'));
    boundary.error?.(new Error(`password=fixture-only ${fixtureUrl('db.example.invalid')}`));
    // Even a regression's assertion failure must not print the captured URL/error argument.
    expect(warn.mock.calls.length).toBe(1);
    expect(warn.mock.calls[0]?.length).toBe(1);
    expect(warn.mock.calls[0]?.[0] === '[db] idle connection closed').toBe(true);
  });
});
