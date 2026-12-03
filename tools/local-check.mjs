// Starts the real development server on a fresh scratch database, checks it from the outside,
// and stops it again, all within this one command. Nothing is left running afterwards.
//
//   node tools/local-check.mjs
//
// Output is saved in .tmp/verify/: server.log, general.pdf, general.csv.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, '.tmp', 'verify');
const API_PORT = 4312;
const PG_PORT = 54331;
const LIMIT_SECONDS = 240;
const base = `http://127.0.0.1:${API_PORT}`;

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Tries to open a TCP connection. Resolves to 'open', or to the reason it failed. */
function tryConnect(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(2000, () => done('timed out'));
    socket.once('connect', () => done('open'));
    socket.once('error', (err) => done(err.code ?? 'error'));
  });
}

const log = fs.createWriteStream(path.join(out, 'server.log'));
const server = spawn(process.execPath, ['tools/dev.mjs', '--api-only', '--no-watch', '--max-seconds', String(LIMIT_SECONDS)], {
  cwd: root,
  env: { ...process.env, DEV_DB_DIR: path.join(out, 'db'), DEV_PG_PORT: String(PG_PORT), PORT: String(API_PORT), LINK_PREVIEWS: 'false' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.pipe(log);
server.stderr.pipe(log);
let exited = false;
server.on('exit', () => {
  exited = true;
});

function stopServer() {
  return new Promise((resolve) => {
    if (exited) return resolve();
    server.once('exit', () => resolve());
    server.kill('SIGTERM'); // dev.mjs then stops the API and the database cleanly
  });
}
process.on('SIGINT', () => void stopServer().then(() => process.exit(130)));
process.on('SIGTERM', () => void stopServer().then(() => process.exit(143)));

try {
  // 1. wait until the server answers
  let ready = false;
  for (let i = 0; i < 200 && !exited && !ready; i++) {
    try {
      ready = (await fetch(`${base}/health`)).ok;
    } catch {
      await pause(300);
    }
  }
  check('the development server starts and answers', ready, exited ? 'the server process stopped early, see .tmp/verify/server.log' : '');
  if (!ready) throw new Error('server not ready');

  // 2. it must be reachable from this computer only
  check('reachable on this computer (127.0.0.1)', (await tryConnect('127.0.0.1', API_PORT)) === 'open');
  // The addresses themselves are not printed, so this output can be kept in a public report.
  const outside = Object.entries(os.networkInterfaces()).flatMap(([name, list]) =>
    (list ?? []).filter((a) => !a.internal).map((a) => ({ family: a.family, host: a.family === 'IPv6' && a.scopeid ? `${a.address}%${name}` : a.address })),
  );
  if (outside.length === 0) console.log('NOTE  this computer has no network address right now, so the outside check has nothing to try');
  for (const [i, a] of outside.entries()) {
    const result = await tryConnect(a.host, API_PORT);
    check(`NOT reachable on network address ${i + 1} of ${outside.length} of this computer (${a.family})`, result !== 'open', result);
  }
  const listeners = spawnSync('lsof', ['-nP', `-iTCP:${API_PORT}`, `-iTCP:${PG_PORT}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).stdout.trim();
  const sockets = listeners
    .split('\n')
    .slice(1)
    .map((line) => {
      const parts = line.trim().split(/\s+/);
      return `    ${(parts[0] ?? '').padEnd(10)}${parts[parts.length - 2] ?? ''}`;
    });
  console.log(`\nListening sockets (program, address):\n${sockets.join('\n') || '    (none found)'}\n`);
  const apiLines = listeners.split('\n').filter((l) => l.includes(`:${API_PORT} `));
  check('the API socket is bound to 127.0.0.1 only', apiLines.length > 0 && apiLines.every((l) => l.includes(`127.0.0.1:${API_PORT}`)), apiLines.map((l) => l.split(/\s+/).slice(-2).join(' ')).join(' | '));
  const pgLines = listeners.split('\n').filter((l) => l.includes(`:${PG_PORT} `));
  check('the database socket is bound to localhost only', pgLines.length > 0 && pgLines.every((l) => /(127\.0\.0\.1|\[::1\]):/.test(l)), pgLines.map((l) => l.split(/\s+/).slice(-2).join(' ')).join(' | '));

  // 3. the read-only smoke check, through the name "localhost" as a person would type it
  const smoke = spawnSync(process.execPath, ['tools/smoke.mjs', `http://localhost:${API_PORT}`, '--origin', 'http://localhost:5310'], { cwd: root, encoding: 'utf8' });
  console.log(smoke.stdout.trim().split('\n').map((l) => `    ${l}`).join('\n'));
  check('smoke check passes', smoke.status === 0);

  // 4. export #general as PDF and CSV, as the demo admin
  const config = await (await fetch(`${base}/api/config`)).json();
  const admin = config.demoLogins.find((d) => d.role === 'admin');
  const login = await (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: admin.email, password: admin.password }) })).json();
  const headers = { authorization: `Bearer ${login.token}` };
  const boot = await (await fetch(`${base}/api/bootstrap`, { headers })).json();
  const general = boot.channels.find((c) => c.name === 'general');
  for (const format of ['pdf', 'csv']) {
    const res = await fetch(`${base}/api/admin/channels/${general.id}/export?format=${format}&tz=Asia/Kolkata`, { headers });
    const data = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(path.join(out, `general.${format}`), data);
    const looksRight = format === 'pdf' ? data.subarray(0, 5).toString('latin1') === '%PDF-' : data.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
    check(`export #general as ${format.toUpperCase()}`, res.status === 200 && looksRight, `${data.length} bytes, ${res.headers.get('x-teamtalk-messages')} messages`);
  }
  await fetch(`${base}/api/auth/logout`, { method: 'POST', headers });
} catch (err) {
  if (String(err?.message) !== 'server not ready') check('the checks ran to the end', false, String(err?.message ?? err));
} finally {
  // 5. stop everything and prove it stopped
  await stopServer();
  await pause(300);
  const api = await tryConnect('127.0.0.1', API_PORT);
  const pg = await tryConnect('127.0.0.1', PG_PORT);
  check('the server and its database are stopped again', api !== 'open' && pg !== 'open', `API port: ${api}, database port: ${pg}`);
  log.end();
  // The scratch database (about 65 MB) is not needed once everything has stopped.
  if (api !== 'open' && pg !== 'open') fs.rmSync(path.join(out, 'db'), { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? 'All checks passed.' : `${failed} check(s) failed.`} Output is in .tmp/verify/`);
process.exit(failed === 0 ? 0 : 1);
