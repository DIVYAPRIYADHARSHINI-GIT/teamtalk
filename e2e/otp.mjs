// Focused, offline OTP browser proof. Run only in an exclusive test window:
// node e2e/otp.mjs — real built frontend/API/Postgres, captured test mail, no provider requests.
import './guard.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import EmbeddedPostgres from 'embedded-postgres';
import puppeteer from 'puppeteer-core';
import { root, CHROME, stamp, fill, click, sees, inWorkspace } from './lib.mjs';
import { waitForAppConnectionsToClose } from './fixture-db.mjs';

const frontendMode = process.env.TEAMTALK_E2E_REACT_MODE === 'development' ? 'development' : 'production';
process.env.NODE_ENV = 'test';
const { loadConfig } = await import('../backend/src/config.ts');
const { start } = await import('../backend/src/app.ts');
const { db, tx, getPool, closeDb } = await import('../backend/src/db.ts');
const { createUser } = await import('../backend/src/services/users.ts');
const { hashPassword } = await import('../backend/src/auth/password.ts');
const { setVerificationTestSender } = await import('../backend/src/services/verification-mail.ts');
const originalUmask = process.umask(0o077);
const id = stamp();
const dir = path.join(root, '.tmp', `otp-e2e-${id}`);
const dist = path.join(dir, 'web');
const shots = path.join(root, 'reports', 'screenshots', 'otp', id);
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
fs.mkdirSync(shots, { recursive: true });
const WEB = 'http://127.0.0.1:5318';
const API = 'http://127.0.0.1:4318';
const pgPassword = randomBytes(24).toString('hex');
const pg = new EmbeddedPostgres({ databaseDir: path.join(dir, 'database'), port: 54348, user: 'teamtalk', password: pgPassword, persistent: true, onLog: () => undefined, onError: () => undefined });
const password = () => `T1-${randomBytes(24).toString('base64url')}`;
const mailbox = [], requests = [], errors = [], secrets = [], checks = [];
const capture = async (mail) => { mailbox.push({ ...mail }); secrets.push(mail.code); };
const latest = (email) => mailbox.filter((mail) => mail.to === email).at(-1);
// Count actual operations, not their CORS preflights, when checking one-use request replay.
const count = (route) => requests.filter((request) => request.path === route && request.method !== 'OPTIONS').length;
let running, web, browser, page, current = 'setup', stopping;
let mockConfig = null, completionConflict = false, allowCompletionConflict = false, legacyRecovery = false, publicConfig;
const cleanup = {}, cleanupErrors = [], serverWarnings = [];
let cleanupPhase = 'runtime';
let poolDrain = null;
const originalWarn = console.warn;
console.warn = (...args) => {
  const kind = String(args[0]).startsWith('[db] idle connection closed:') ? 'db-idle-connection-closed' : 'other-server-warning';
  serverWarnings.push({ phase: cleanupPhase, kind });
  originalWarn(`[server] ${kind} during ${cleanupPhase}`);
};
function check(label, value) {
  current = label;
  checks.push({ label, pass: Boolean(value) });
  console.log(`${value ? 'PASS' : 'FAIL'} ${label}`);
  if (!value) throw new Error('OTP_BROWSER_CHECK_FAILED');
}
const noChat = () => page.evaluate(() => !document.querySelector('nav[aria-label="Conversations"], button[aria-label="Open the list of conversations"]'));
const noSession = async () => await noChat() && await page.evaluate(() => !localStorage.getItem('teamtalk.token'));
const noResidue = () => page.evaluate((values) => location.hash === '' && location.search === '' && values.every((value) => value && !JSON.stringify(localStorage).includes(value) && !JSON.stringify(sessionStorage).includes(value) && !document.body.innerText.includes(value)), secrets);
const noAccount = async (email) => !await db.one('select 1 from users where email=$1', [email]);
async function enterCode(mail) {
  await fill(page, 'Company email', mail.to);
  await fill(page, 'Verification code', mail.code);
  const response = page.waitForResponse((r) => r.url() === `${API}/api/auth/verification/otp/check` && r.status() === 200);
  await click(page, 'Verify code');
  const body = await (await response).json();
  secrets.push(body.proof);
  check('Accepted code shows password fields but never an authenticated workspace', await sees(page, 'Choose your password') && await noChat());
}
async function stop() {
  if (stopping) return stopping;
  stopping = (async () => {
    const stage = async (name, action) => {
      cleanupPhase = name;
      try { await action(); cleanup[name] = 'stopped'; }
      catch (error) {
        cleanup[name] = 'failed';
        cleanupErrors.push({ stage: name, name: /^[A-Za-z]+$/.test(error?.name) ? error.name : 'Error', code: /^[A-Z0-9_]+$/.test(error?.code) ? error.code : null });
        process.exitCode = 1;
      }
    };
    await stage('browser', () => browser?.close());
    await stage('api', async () => {
      if (running) await running.close(); else await closeDb();
      let poolClosed = false;
      try { getPool(); } catch { poolClosed = true; }
      if (!poolClosed) throw new Error('DATABASE_POOL_NOT_CLOSED');
    });
    if (cleanup.api === 'failed') await closeDb().catch(() => undefined);
    await stage('databaseConnections', async () => { if (running) poolDrain = await waitForAppConnectionsToClose(pg, 'otp_browser'); });
    await stage('web', async () => { if (web?.listening) await new Promise((resolve, reject) => { web.close((error) => error ? reject(error) : resolve()); web.closeAllConnections(); }); });
    await stage('postgres', () => pg.stop());
    setVerificationTestSender(null);
  })();
  return stopping;
}
const watchdog = setTimeout(() => { console.log('FAIL bounded OTP-browser time limit'); void stop().then(() => process.exit(1)); }, 240_000);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void stop().then(() => process.exit(130)); });
try {
  const built = spawnSync(process.execPath, [path.join(root, 'frontend/node_modules/vite/bin/vite.js'), 'build', '--outDir', dist], { cwd: path.join(root, 'frontend'), env: { ...process.env, NODE_ENV: frontendMode, VITE_API_URL: API, VITE_WS_URL: `${API.replace('http:', 'ws:')}/ws` }, encoding: 'utf8' });
  if (built.status !== 0) fs.writeFileSync(path.join(dir, 'build-diagnostics.txt'), `${built.stdout ?? ''}\n${built.stderr ?? ''}`, { flag: 'wx', mode: 0o600 });
  check(`${frontendMode === 'production' ? 'Production' : 'Development StrictMode'} frontend builds for isolated OTP verification`, built.status === 0);
  await pg.initialise(); await pg.start(); await pg.createDatabase('otp_browser');
  setVerificationTestSender(capture);
  running = await start(loadConfig({ NODE_ENV: 'test', PORT: '4318', LISTEN_HOST: '127.0.0.1', DATABASE_URL: `postgresql://teamtalk:${pgPassword}@127.0.0.1:54348/otp_browser`, JWT_SECRET: password(), EMPLOYEE_AUTH: 'true', ALLOWED_EMAIL_DOMAINS: 'company.test', INITIAL_ADMIN_EMAIL: 'owner@company.test', PUBLIC_APP_URL: WEB, CORS_ORIGIN: WEB, EMAIL_PROVIDER: 'test', ALLOW_SIGNUP: 'true', DEMO_MODE: 'false', SEED_DEMO: 'false', FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false' }), () => undefined);
  publicConfig = await (await fetch(`${API}/api/config`)).json();
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
  web = http.createServer((req, res) => {
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, WEB).pathname); } catch { res.writeHead(400).end(); return; }
    const file = path.resolve(dist, `.${pathname}`);
    if (!file.startsWith(`${dist}${path.sep}`) && file !== dist) { res.writeHead(403).end(); return; }
    const use = fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(dist, 'index.html');
    res.setHeader('Content-Type', types[path.extname(use)] ?? 'application/octet-stream');
    fs.createReadStream(use).pipe(res);
  });
  await new Promise((resolve, reject) => { web.once('error', reject); web.listen(5318, '127.0.0.1', resolve); });
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, pipe: true, userDataDir: path.join(dir, 'chrome'), args: ['--disable-background-networking', '--disable-extensions', '--no-first-run'] });
  page = (await browser.pages())[0] ?? await browser.newPage(); page.who = 'otp';
  await page.setViewport({ width: 390, height: 844 });
  page.on('pageerror', () => errors.push('pageerror'));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const resourceError = /^Failed to load resource:/.test(message.text());
    const intentional = resourceError && (
      ['/api/auth/verification/otp/check', '/api/auth/verification/resend'].some((route) => message.location().url === `${API}${route}`) && /400|503/.test(message.text())
      || allowCompletionConflict && message.location().url === `${API}/api/auth/verification/complete` && /409/.test(message.text())
      || mockConfig === 'fail' && message.location().url === `${API}/api/config` && /500/.test(message.text())
      || legacyRecovery && message.location().url === `${API}/api/auth/login` && /403/.test(message.text()));
    if (!intentional) errors.push('console');
  });
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin === API) requests.push({ path: url.pathname, method: request.method(), authorized: Boolean(request.headers().authorization) });
    if (url.href === `${API}/api/config` && request.method() === 'GET' && mockConfig) {
      const failed = mockConfig === 'fail';
      const body = structuredClone(publicConfig);
      if (!failed) delete body.workspace.employeeAuth.verificationMethod;
      void request.respond({ status: failed ? 500 : 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': WEB }, body: JSON.stringify(failed ? { error: { code: 'test', message: 'Test settings failure' } } : body) });
      return;
    }
    if (url.href === `${API}/api/auth/verification/complete` && request.method() === 'POST' && completionConflict) {
      completionConflict = false;
      void request.respond({ status: 409, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': WEB }, body: JSON.stringify({ error: { code: 'conflict', message: 'Test allocation conflict' } }) });
      return;
    }
    if (['data:', 'blob:', 'about:'].includes(url.protocol) || [WEB, API].includes(url.origin)) void request.continue();
    else { errors.push('external-request-blocked'); void request.abort(); }
  });
  await page.goto(WEB, { waitUntil: 'domcontentloaded' });
  check('Company sign-in configuration loads', await sees(page, 'New employees register'));
  await click(page, 'Create an account');
  await fill(page, 'Your name', 'OTP Browser Employee'); await fill(page, 'Company email', 'browser@company.test');
  check('Registration collects no password', await page.$('input[type="password"]') === null);
  await click(page, 'Send verification code');
  check('Signup shows a check-email panel without a session', await sees(page, 'Check your email') && await noSession());
  const mail = latest('browser@company.test');
  check('Only the test mailbox receives a six-digit code, with no secret link', mail?.method === 'otp' && /^[0-9]{6}$/.test(mail.code) && mail.link === '');
  check('Code is a text field with numeric keyboard and one-time-code autofill', await page.evaluate(() => { const input = document.querySelector('input[autocomplete="one-time-code"]'); return input?.type === 'text' && input.inputMode === 'numeric' && input.maxLength === 6; }));
  check('Manual resend starts disabled for sixty seconds', await page.evaluate(() => [...document.querySelectorAll('button')].some((button) => /^Resend in \d+s$/.test(button.textContent.trim()) && button.disabled)));
  await page.screenshot({ path: path.join(shots, 'code-step-mobile.png') }); // Code field is still empty.
  await fill(page, 'Verification code', ((Number(mail.code) + 1) % 1_000_000).toString().padStart(6, '0'));
  await click(page, 'Verify code');
  check('Wrong code gives a generic error, no password form and no activation', await sees(page, 'This code is invalid, expired, or unavailable.') && await page.$('input[type="password"]') === null && await noAccount(mail.to));
  await enterCode(mail);
  check('Code proof creates no account or session and leaves no URL/storage residue', await noAccount(mail.to) && await noSession() && await noResidue());
  const chosen = password();
  secrets.push(chosen);
  await fill(page, 'New password', 'தமிழ்மொழி1'); await fill(page, 'Confirm password', 'தமிழ்மொழி1');
  await click(page, 'Verify email and set password');
  check('Password policy matches the server before making a completion request', await sees(page, 'English letter (A–Z)') && count('/api/auth/verification/complete') === 0 && await noAccount(mail.to));
  await fill(page, 'New password', chosen); await fill(page, 'Confirm password', password());
  await click(page, 'Show New password');
  check('New-password Eye toggle works', await page.$('button[aria-label="Hide New password"][aria-pressed="true"]') !== null);
  await click(page, 'Hide New password'); await click(page, 'Show Confirm password'); await click(page, 'Hide Confirm password');
  await click(page, 'Verify email and set password');
  check('Mismatch is local and cannot activate an account', await sees(page, 'Enter the same password again.') && count('/api/auth/verification/complete') === 0 && await noAccount(mail.to));
  await page.setViewport({ width: 1280, height: 900 });
  await page.screenshot({ path: path.join(shots, 'password-step-desktop.png') }); // Both passwords masked, code removed.
  await fill(page, 'Confirm password', chosen);
  allowCompletionConflict = true; completionConflict = true;
  await click(page, 'Verify email and set password');
  check('A recoverable completion conflict keeps the in-memory proof for a manual retry', await sees(page, 'Another account update happened at the same time.') && await page.$('input[type="password"]') !== null && await noAccount(mail.to) && count('/api/auth/verification/complete') === 1);
  allowCompletionConflict = false;
  await click(page, 'Verify email and set password');
  check('Password completion still requires explicit sign-in', await sees(page, 'Email verified') && await noSession() && await noResidue());
  check('Verification controls were anonymous', requests.filter((request) => request.path.includes('/verification/') || request.path === '/api/auth/signup').every((request) => !request.authorized));
  await click(page, 'Sign in'); await fill(page, 'Company email', mail.to); await fill(page, 'Password', chosen); await click(page, 'Sign in');
  check('Only explicit password sign-in opens the workspace', await inWorkspace(page));

  // An old saved session must not bootstrap while another mailbox is verified on the public route.
  const bootCount = count('/api/bootstrap');
  await page.goto(`${WEB}/verify-email`, { waitUntil: 'domcontentloaded' });
  check('Public page accepts OTP without a fragment and does not restore the old workspace', await sees(page, 'Verify code') && await noChat() && count('/api/bootstrap') === bootCount);
  const secondEmail = 'second@company.test';
  const response = await fetch(`${API}/api/auth/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: secondEmail, name: 'Second OTP Employee' }) });
  check('Second mailbox request is accepted without authentication', response.status === 202);
  await enterCode(latest(secondEmail));
  await fill(page, 'Company email', 'changed@company.test');
  check('Changing email discards code proof and password fields', await sees(page, 'Verify code') && await page.$('input[type="password"]') === null && await noResidue());
  await fill(page, 'Company email', secondEmail);
  await db.query("update email_verifications set created_at=created_at-interval '90 seconds' where email=$1", [secondEmail]);
  setVerificationTestSender(async (failed) => { await capture(failed); throw new Error('Fixture delivery failure'); });
  const beforeResend = count('/api/auth/verification/resend');
  await click(page, 'Resend verification code');
  check('Mail failure stays an honest error, not a sent-code success', await sees(page, 'The verification email could not be sent.') && !await page.evaluate(() => document.body.innerText.includes('will arrive shortly')));
  await new Promise((resolve) => setTimeout(resolve, 1800));
  check('Failed send was not automatically replayed into cooldown success', count('/api/auth/verification/resend') === beforeResend + 1 && await noAccount(secondEmail));
  await click(page, 'Back to sign in');
  check('Explicit continue clears the old saved session', await sees(page, 'Sign in to') && await noSession() && await noResidue());
  // Seed only a reserved, unverified legacy fixture; no real person/account/provider is involved.
  setVerificationTestSender(capture);
  const legacyEmail = 'legacy@company.test', legacyPassword = password();
  const legacyHash = await hashPassword(legacyPassword);
  await tx((t) => createUser(t, { name: 'Legacy OTP Fixture', email: legacyEmail, password: '', passwordHash: legacyHash, role: 'member' }));
  legacyRecovery = true;
  const mailBeforeRecovery = mailbox.length;
  mockConfig = 'fail';
  await page.goto(WEB, { waitUntil: 'domcontentloaded' });
  check('A settings failure is visible rather than silently selecting link mode', await sees(page, 'The server could not be reached.'));
  await fill(page, 'Email', legacyEmail); await fill(page, 'Password', legacyPassword);
  const failedRefresh = page.waitForResponse((response) => response.url() === `${API}/api/config` && response.status() === 500);
  await click(page, 'Sign in'); await failedRefresh;
  check('Unverified login with unknown settings offers no guessed link or password-completion form', await sees(page, 'Check your email') && await page.$('input[type="password"], input[autocomplete="one-time-code"]') === null && !await page.evaluate(() => document.body.innerText.includes('Open the link in your company inbox')) && await noSession());
  mockConfig = null; await click(page, 'Try again');
  check('Retrying settings selects numeric OTP without sending unsolicited mail', await sees(page, 'Verify code') && mailbox.length === mailBeforeRecovery && await noSession());
  await click(page, 'Back to sign in');
  mockConfig = 'stale-link';
  await page.goto(WEB, { waitUntil: 'domcontentloaded' });
  await sees(page, 'New employees register');
  await click(page, 'Create an account');
  check('The stale-settings fixture really selected the legacy link method first', await sees(page, 'Send verification email'));
  await click(page, 'Sign in');
  mockConfig = null;
  await fill(page, 'Company email', legacyEmail); await fill(page, 'Password', legacyPassword); await click(page, 'Sign in');
  check('Unverified login refreshes stale link settings and selects the real OTP method', await sees(page, 'Verify code') && mailbox.length === mailBeforeRecovery && await noSession());
  mockConfig = 'stale-link';
  await page.goto(`${WEB}/verify-email#token=invalid`, { waitUntil: 'domcontentloaded' });
  check('Explicit legacy settings still expose the compatibility recovery form', await sees(page, 'Request a new verification link'));
  mockConfig = null;
  await fill(page, 'Company email', legacyEmail); await click(page, 'Resend verification email');
  check('An OTP resend response corrects a stale legacy recovery form', await sees(page, 'Verify code') && latest(legacyEmail)?.method === 'otp' && await noSession() && await noResidue());
  await click(page, 'Back to sign in');
  check('No unexpected browser errors or third-party requests', errors.length === 0);
  console.log(`PASS ${checks.length} focused OTP browser checks; captured test mail only`);
} catch {
  console.log(`FAIL OTP browser check at: ${current}`); process.exitCode = 1;
  if (page && !page.isClosed()) {
    let mask;
    try {
      mask = await page.addStyleTag({ content: 'input, textarea { visibility:hidden !important; }' });
      await page.screenshot({ path: path.join(shots, 'failure-inputs-hidden.png') });
    } catch { /* never take an unmasked fallback */ }
    finally { await mask?.evaluate((node) => node.remove()).catch(() => undefined); }
  }
} finally {
  clearTimeout(watchdog); await stop();
  const cleaned = Object.values(cleanup).every((state) => state === 'stopped') && cleanupErrors.length === 0 && serverWarnings.length === 0;
  checks.push({ label: 'Browsers, API connections, web and private PostgreSQL shut down without server warnings', pass: cleaned });
  if (!cleaned) process.exitCode = 1;
  const result = { runId: id, frontendMode, passed: checks.filter((c) => c.pass).length, failed: checks.filter((c) => !c.pass).length, success: process.exitCode !== 1, checks, errors, cleanup, cleanupErrors, poolDrain, serverWarnings, realEmailsSent: 0, mailTransport: 'in-process test only', screenshots: `reports/screenshots/otp/${id}/` };
  fs.writeFileSync(path.join(root, 'reports', `otp-browser-${id}.json`), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  console.log(`OTP browser result: ${result.passed} of ${checks.length}; frontend ${frontendMode}; real emails sent: 0.`);
  console.warn = originalWarn; process.umask(originalUmask);
}
