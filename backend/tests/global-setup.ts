// Starts a throwaway PostgreSQL for the test run and removes it afterwards.
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import type { TestProject } from 'vitest/node';

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.tmp/test-pg');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const password = randomBytes(24).toString('hex');
  project.provide('databasePassword', password);
  const pg = new EmbeddedPostgres({ databaseDir: dir, port: 54310, user: 'teamtalk', password, persistent: false, onLog: () => undefined, onError: () => undefined });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('teamtalk_test');
  await pg.createDatabase('teamtalk_test2');
  await pg.createDatabase('teamtalk_employee_test');
  await pg.createDatabase('teamtalk_presence_test');
  await pg.createDatabase('teamtalk_calls_test');
  await pg.createDatabase('teamtalk_otp_test');
  return async () => {
    await pg.stop();
  };
}
