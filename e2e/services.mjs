// Runs the database and the API for the browser tests as one unit that can never be left behind.
// It stops everything when the test run asks it to, when the test run dies (its input closes),
// or after a time limit. Started by e2e/lib.mjs; not meant to be run by hand.
//
// Commands on standard input, one per line:
//   api start {"NAME":"value"}   start the API, optionally with extra settings
//   api stop
//   quit
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const options = JSON.parse(process.argv[2] ?? '{}');
const say = (line) => process.stdout.write(`[services] ${line}\n`);
// Keep these in this supervisor so restarting only the API preserves its signing key.
const databasePassword = randomBytes(24).toString('hex');
const jwtSecret = randomBytes(32).toString('hex');

const pg = new EmbeddedPostgres({
  databaseDir: options.dbDir,
  port: options.pgPort,
  user: 'teamtalk',
  password: databasePassword,
  persistent: false,
  onLog: () => undefined,
  onError: () => undefined,
});

let api = null;
let closing = false;

function startApi(extra) {
  if (api || closing) return;
  // The guard is loaded first: this API process cannot reach any computer but this one.
  const guard = pathToFileURL(path.join(root, 'e2e', 'guard.mjs')).href;
  const child = spawn(process.execPath, ['--import', guard, 'src/server.ts'], {
    cwd: path.join(root, 'backend'),
    stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      ...process.env,
      NODE_ENV: 'development', // listens on 127.0.0.1 only
      PORT: String(options.apiPort),
      DATABASE_URL: `postgresql://teamtalk:${databasePassword}@localhost:${options.pgPort}/teamtalk`,
      JWT_SECRET: jwtSecret,
      CORS_ORIGINS: options.webOrigin,
      DEMO_MODE: 'true',
      // Off by default: the demo data contains two links to public websites, and with previews on the
      // server would fetch them when the demo data is loaded or reset. The link-preview test turns
      // previews on later, when the only link around points at the test website on this computer.
      LINK_PREVIEWS: 'false',
      FAST_PASSWORD_HASH: 'true',
      ...extra,
    },
  });
  api = child;
  child.on('exit', (code, signal) => {
    if (api === child) api = null;
    say(`API STOPPED (${signal ?? code})`);
  });
  say(`API STARTING ${JSON.stringify(extra)}`);
}

function stopApi() {
  return new Promise((resolve) => {
    const child = api;
    if (!child) return resolve();
    const force = setTimeout(() => child.kill('SIGKILL'), 8000);
    child.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

async function shutdown(code) {
  if (closing) return;
  closing = true;
  await stopApi();
  try {
    await pg.stop();
  } catch {
    // already stopped
  }
  say('ALL STOPPED');
  process.exit(code);
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));
setTimeout(() => {
  say(`time limit of ${options.maxSeconds} s reached`);
  void shutdown(2);
}, options.maxSeconds * 1000);

try {
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('teamtalk');
  say('DB READY');
} catch (err) {
  say(`DB FAILED ${err?.message ?? err}`);
  await shutdown(1);
}

const input = readline.createInterface({ input: process.stdin });
input.on('line', (line) => {
  const command = line.trim();
  if (command.startsWith('api start')) {
    let extra = {};
    try {
      extra = JSON.parse(command.slice('api start'.length).trim() || '{}');
    } catch {
      // no extra settings
    }
    startApi(extra);
  } else if (command === 'api stop') void stopApi();
  else if (command === 'quit') void shutdown(0);
});
// The test run ended or died: nothing must stay behind.
input.on('close', () => void shutdown(0));
