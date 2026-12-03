import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { localCredentials } from './local-credentials.mjs';

const tmp = fileURLToPath(new URL('../.tmp/', import.meta.url));
fs.mkdirSync(tmp, { recursive: true });
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(tmp, 'credentials-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'database');
}

test('generates private credentials once and preserves them across restarts', (t) => {
  const dir = fixture(t);
  const first = localCredentials(dir);
  const next = localCredentials(dir);
  assert.equal(JSON.stringify(first) === JSON.stringify(next), true);
  assert.equal(first.databasePassword.length >= 32 && first.jwtSecret.length >= 32, true);
  assert.equal(fs.statSync(`${dir}.credentials.json`).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(dir), false); // initdb still gets an empty/new directory
});

test('separate local databases get distinct credentials', (t) => {
  const first = localCredentials(fixture(t));
  const next = localCredentials(fixture(t));
  assert.equal(first.databasePassword !== next.databasePassword && first.jwtSecret !== next.jwtSecret, true);
});

test('never overwrites an existing database without its credentials', (t) => {
  const dir = fixture(t);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'PG_VERSION'), '18');
  assert.throws(() => localCredentials(dir), /Supply its existing password/);
  assert.equal(fs.existsSync(`${dir}.credentials.json`), false);
  assert.equal(fs.readFileSync(path.join(dir, 'PG_VERSION'), 'utf8'), '18');
});

test('can adopt an existing database password supplied privately', (t) => {
  const dir = fixture(t);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'PG_VERSION'), '18');
  const password = randomBytes(24).toString('hex');
  assert.equal(localCredentials(dir, { DEV_DB_PASSWORD: password }).databasePassword === password, true);
  assert.equal(localCredentials(dir).databasePassword === password, true);
});

test('refuses a damaged credentials file instead of overwriting it', (t) => {
  const dir = fixture(t);
  const file = `${dir}.credentials.json`;
  fs.writeFileSync(file, '{broken');
  assert.throws(() => localCredentials(dir), /unreadable/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
});
