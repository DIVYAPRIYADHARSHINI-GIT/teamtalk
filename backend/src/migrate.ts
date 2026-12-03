// Applies the SQL files in backend/migrations once each, in name order.
// Everything runs in one transaction behind a transaction-level advisory lock, so two servers starting
// at the same time cannot both apply a migration, and a failed migration leaves nothing half-done.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tx } from './db.ts';

const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
const LOCK_KEY = 727_401;

export async function migrate(): Promise<{ applied: string[]; total: number }> {
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d+_.+\.sql$/.test(f))
    .sort();
  if (files.length === 0) throw new Error(`No migration files found in ${MIGRATIONS_DIR}`);

  return tx(async (t) => {
    await t.query('select pg_advisory_xact_lock($1)', [LOCK_KEY]);
    await t.query('create table if not exists schema_migrations (version text primary key, applied_at timestamptz not null default now())');
    const done = new Set((await t.many<{ version: string }>('select version from schema_migrations')).map((r) => r.version));
    const applied: string[] = [];
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = fs.readFileSync(MIGRATIONS_DIR + file, 'utf8');
      await t.query(sql);
      await t.query('insert into schema_migrations (version) values ($1)', [file]);
      applied.push(file);
    }
    return { applied, total: files.length };
  });
}
