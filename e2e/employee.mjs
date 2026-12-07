// Employee-authentication browser acceptance. Real built frontend/API/Postgres, in-memory mail
// transport, loopback networking only. Does not contact Resend, Render, Neon or any real mailbox.
import './guard.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import EmbeddedPostgres from 'embedded-postgres';
import puppeteer from 'puppeteer-core';
import { root, CHROME, stamp, fill, click, clickLike, sees, until, inWorkspace, live, openConversation, send, messageCount, attach, uploadsDone, makePng } from './lib.mjs';
import { waitForAppConnectionsToClose } from './fixture-db.mjs';

const frontendMode = process.env.TEAMTALK_E2E_REACT_MODE === 'development' ? 'development' : 'production';
process.env.NODE_ENV = 'test';
const { loadConfig } = await import('../backend/src/config.ts');
const { start } = await import('../backend/src/app.ts');
const { db, closeDb } = await import('../backend/src/db.ts');
const { setVerificationTestSender } = await import('../backend/src/services/verification-mail.ts');
const originalUmask = process.umask(0o077);
const id = stamp();
const dir = path.join(root, '.tmp', `employee-e2e-${id}`);
const shots = path.join(root, 'reports', 'screenshots', 'employee', id);
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
fs.mkdirSync(shots, { recursive: true });
const WEB = 'http://127.0.0.1:5316';
const API = 'http://127.0.0.1:4316';
const password = () => `T1-${randomBytes(24).toString('base64url')}`;
const mailbox = [];
const checks = [];
const issues = [];
const pages = [];
const browsers = [];
let running;
let web;
let stopping;
const cleanup = {}, cleanupErrors = [];
let poolDrain = null;
let expectedHttp = false;
let current = 'setup';
let apiReady = false;
// The generated database password is only kept in the private runtime object, never a log/file.
const pgPassword = randomBytes(24).toString('hex');
// Construct the instance with the same value passed to node-postgres below.
const testPg = new EmbeddedPostgres({ databaseDir: path.join(dir, 'database'), port: 54346, user: 'teamtalk', password: pgPassword, persistent: true, onLog: () => undefined, onError: () => undefined });

async function capture(label) {
  for (const p of pages.filter((p) => !p.isClosed())) {
    // Input values are either password-masked or reserved fixture addresses. URLs/verification
    // fragments are not in page screenshots, and the app itself scrubs the fragment before paint.
    await p.screenshot({ path: path.join(shots, `${label}-${p.who}.png`), fullPage: false }).catch(() => undefined);
  }
}
async function check(name, value) {
  current = name;
  const ok = Boolean(value);
  checks.push({ name, pass: ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) { await capture(`FAIL-${checks.length}`); throw new Error('EMPLOYEE_BROWSER_CHECK_FAILED'); }
}
async function newPage(who) {
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, pipe: true, userDataDir: path.join(dir, `chrome-${who}`), args: ['--disable-background-networking', '--disable-extensions', '--no-first-run'] });
  browsers.push(browser);
  const p = (await browser.pages())[0] ?? await browser.newPage();
  p.who = who;
  pages.push(p);
  await p.setViewport({ width: 1440, height: 1000 });
  await p.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  p.on('pageerror', () => issues.push({ kind: 'pageerror', who }));
  p.on('console', (m) => {
    if (m.type() !== 'error') return;
    let fromApi = false;
    try { fromApi = new URL(m.location().url).origin === API; } catch { /* not an API resource */ }
    const expected = expectedHttp && who === 'mail-failure' && fromApi && /^Failed to load resource:/.test(m.text()) && /503/.test(m.text());
    if (!expected) issues.push({ kind: 'console', who });
  });
  await p.setRequestInterception(true);
  p.on('request', (request) => {
    const u = new URL(request.url());
    if (['data:', 'blob:', 'about:'].includes(u.protocol) || [WEB, API].includes(u.origin)) void request.continue();
    else { issues.push({ kind: 'external-request-blocked', who }); void request.abort(); }
  });
  await p.goto(WEB, { waitUntil: 'domcontentloaded' });
  await until(p, () => Boolean(document.querySelector('input[type="email"]')), 15000);
  await p.screenshot({ path: path.join(shots, `sign-in-${who}.png`) });
  return p;
}
const tokenFrom = (mail) => new URLSearchParams(new URL(mail.link).hash.slice(1)).get('token');
const latest = (email) => mailbox.filter((m) => m.to === email).at(-1);
const noSession = (p) => p.evaluate(() => !localStorage.getItem('teamtalk.token') && !document.querySelector('nav[aria-label="Conversations"]'));
async function register(p, name, email) {
  await click(p, 'Create an account');
  await fill(p, 'Your name', name);
  await fill(p, 'Company email', email);
  await check(`${p.who}: registration does not ask for a password before mailbox proof`, await p.$('input[type="password"]') === null);
  await click(p, 'Send verification email');
  await check(`${p.who}: registration stays signed out and asks for email verification`, await sees(p, 'Check your email') && await noSession(p));
  await p.screenshot({ path: path.join(shots, `check-email-${p.who}.png`) });
  const mail = latest(email);
  await check(`${p.who}: one in-memory email is addressed only to the intended fixture mailbox`, Boolean(mail) && mailbox.filter((m) => m.to === email).length === 1);
  return mail;
}
async function openVerification(p, mail) {
  await p.goto(mail.link, { waitUntil: 'domcontentloaded' });
  await check(`${p.who}: verification page appears without consuming the link or signing in`, await sees(p, 'Verify your company email') && await noSession(p));
  await check(`${p.who}: verification fragment is scrubbed and not persisted`, await p.evaluate((secret) => location.hash === '' && location.search === '' && !JSON.stringify(localStorage).includes(secret) && !JSON.stringify(sessionStorage).includes(secret) && !document.body.innerText.includes(secret), tokenFrom(mail)));
  const row = await db.one('select used_at from email_verifications where id=$1', [mail.requestId]);
  await check(`${p.who}: merely opening the email link leaves it unused`, row?.used_at === null);
  const dark = await p.evaluate(() => document.documentElement.classList.contains('dark'));
  await p.screenshot({ path: path.join(shots, `verify-email-${p.who}-${dark ? 'dark' : 'light'}.png`) });
}
async function verify(p, mail, chosen, mismatch = false) {
  await openVerification(p, mail);
  await fill(p, 'New password', chosen);
  await fill(p, 'Confirm password', mismatch ? password() : chosen);
  if (mismatch) {
    await click(p, 'Verify email and set password');
    await check(`${p.who}: password confirmation mismatch cannot activate an account`, await sees(p, 'Enter the same password again.') && await noSession(p));
    await fill(p, 'Confirm password', chosen);
  }
  await click(p, 'Verify email and set password');
  await check(`${p.who}: verified email still requires an explicit sign-in`, await sees(p, 'Email verified') && await noSession(p));
  await click(p, 'Sign in');
  await check(`${p.who}: explicit continue returns to sign-in`, await sees(p, 'Sign in to') && await noSession(p));
  await fill(p, 'Company email', mail.to);
  await fill(p, 'Password', chosen);
  await p.keyboard.press('Enter');
  await check(`${p.who}: verified email/password signs in and opens a live connection`, await inWorkspace(p) && await live(p));
}
async function role(p) {
  return p.evaluate(async (api) => {
    const r = await fetch(`${api}/api/auth/me`, { headers: { Authorization: `Bearer ${localStorage.getItem('teamtalk.token')}` } });
    const data = await r.json();
    return { status: r.status, role: data.user?.role };
  }, API);
}
async function audit(p, label) {
  const axePath = path.join(root, 'node_modules', 'axe-core', 'axe.min.js');
  await p.evaluate(fs.readFileSync(axePath, 'utf8'));
  const violations = await p.evaluate(async () => {
    const result = await window.axe.run(document, { resultTypes: ['violations'] });
    return result.violations.map((v) => ({ id: v.id, impact: v.impact, count: v.nodes.length }));
  });
  await check(`Accessibility: ${label} has no axe violations`, violations.length === 0);
}
async function stop() {
  stopping ??= (async () => {
    const stage = async (name, action) => {
      try { await action(); cleanup[name] = 'stopped'; }
      catch { cleanup[name] = 'failed'; cleanupErrors.push(name); }
    };
    await stage('browsers', async () => { for (const b of browsers) await b.close(); });
    await stage('api', async () => { if (running) await running.close(); else await closeDb(); });
    if (cleanup.api === 'failed') await closeDb().catch(() => undefined);
    await stage('databaseConnections', async () => { if (running) poolDrain = await waitForAppConnectionsToClose(testPg, 'employee_browser'); });
    await stage('web', async () => { if (web?.listening) await new Promise((resolve, reject) => { web.close((error) => error ? reject(error) : resolve()); web.closeAllConnections(); }); });
    await stage('postgres', () => testPg.stop());
    setVerificationTestSender(null);
  })();
  return stopping;
}
const watchdog = setTimeout(() => { console.log('FAIL bounded employee-browser test time limit'); void stop().then(() => process.exit(1)); }, 8 * 60_000);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void stop().then(() => process.exit(130)); });
let passed = false;
try {
  const dist = path.join(dir, 'web');
  const built = spawnSync(process.execPath, [path.join(root, 'frontend/node_modules/vite/bin/vite.js'), 'build', '--outDir', dist], { cwd: path.join(root, 'frontend'), env: { ...process.env, NODE_ENV: frontendMode, VITE_API_URL: API, VITE_WS_URL: `${API.replace('http:', 'ws:')}/ws` }, encoding: 'utf8' });
  if (built.status !== 0) fs.writeFileSync(path.join(dir, 'build-diagnostics.txt'), `${built.stdout ?? ''}\n${built.stderr ?? ''}`, { flag: 'wx', mode: 0o600 });
  await check(`${frontendMode === 'production' ? 'Production' : 'Development StrictMode'} frontend builds for the isolated employee API`, built.status === 0);
  await testPg.initialise();
  await testPg.start();
  await testPg.createDatabase('employee_browser');
  setVerificationTestSender(async (mail) => { mailbox.push({ ...mail }); });
  const config = loadConfig({ NODE_ENV: 'test', PORT: '4316', DATABASE_URL: `postgresql://teamtalk:${pgPassword}@127.0.0.1:54346/employee_browser`, JWT_SECRET: randomBytes(32).toString('hex'), CORS_ORIGIN: WEB, EMPLOYEE_AUTH: 'true', EMAIL_VERIFICATION_METHOD: 'link', ALLOWED_EMAIL_DOMAINS: 'company.test', INITIAL_ADMIN_EMAIL: 'owner@company.test', PUBLIC_APP_URL: WEB, EMAIL_PROVIDER: 'test', ALLOW_SIGNUP: 'true', DEMO_MODE: 'true', SEED_DEMO: 'true', FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false', WORKSPACE_NAME: 'Employee Test Workspace' });
  running = await start(config, () => undefined);
  apiReady = true;
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
  web = http.createServer((req, res) => {
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, WEB).pathname); } catch { res.writeHead(400).end(); return; }
    const file = path.resolve(dist, `.${pathname}`);
    if (!file.startsWith(`${dist}${path.sep}`) && file !== dist) { res.writeHead(403).end(); return; }
    const use = fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(dist, 'index.html');
    res.writeHead(200, { 'Content-Type': types[path.extname(use)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' }).end(fs.readFileSync(use));
  });
  await new Promise((resolve) => web.listen(5316, '127.0.0.1', resolve));
  const a = await newPage('employee');
  await check('Employee sign-in exposes no shared demo buttons', !await sees(a, 'Try the demo', 300) && await noSession(a));
  await audit(a, 'employee sign-in desktop light');
  await a.goto(`${WEB}/c/1`, { waitUntil: 'domcontentloaded' });
  await check('Direct conversation URL stays behind the sign-in gate', await sees(a, 'Sign in to') && await noSession(a));
  await click(a, 'Create an account');
  await fill(a, 'Your name', 'Outside Address');
  await fill(a, 'Company email', 'person@company.test.outside.test');
  await click(a, 'Send verification email');
  await check('A lookalike/suffix domain cannot register in the UI', await sees(a, 'Use your company email') && mailbox.length === 0);
  await click(a, 'Sign in');
  const employeeMail = await register(a, 'Mail Employee', 'employee@company.test');
  await audit(a, 'check-email desktop light');
  await a.setViewport({ width: 390, height: 844 });
  await check('Check-email screen has no horizontal overflow at phone width', await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await audit(a, 'check-email phone light');
  await a.setViewport({ width: 1440, height: 1000 });
  const employeePassword = password();
  await verify(a, employeeMail, employeePassword, true);
  await check('The first arbitrary employee is not the administrator', (await role(a)).role === 'member');
  const b = await newPage('owner');
  const ownerMail = await register(b, 'Mail Owner', 'owner@company.test');
  await openVerification(b, ownerMail);
  await audit(b, 'verification desktop light');
  await b.setViewport({ width: 390, height: 844 });
  await audit(b, 'verification phone light');
  await b.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
  // Force a new document so this separately measures the public page's actual dark first paint,
  // rather than relabelling a same-document fragment navigation as a theme switch.
  await b.goto('about:blank');
  await b.goto(ownerMail.link, { waitUntil: 'domcontentloaded' });
  await check('The dark verification audit actually uses the dark theme', await until(b, () => document.documentElement.classList.contains('dark')));
  await b.screenshot({ path: path.join(shots, 'verify-email-phone-dark.png') });
  await audit(b, 'verification phone dark');
  await check('Verification page fits phone width in dark mode', await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await b.setViewport({ width: 1440, height: 1000 });
  await verify(b, ownerMail, password());
  await check('Only the configured verified owner becomes initial administrator', (await role(b)).role === 'admin');
  await click(b, 'Admin panel');
  await click(b, 'Members');
  await check('Employee admin cannot bypass mailbox proof by adding a temporary-password account', await b.evaluate(() => ![...document.querySelectorAll('button')].some((x) => x.textContent.trim() === 'Add member')) && await sees(b, 'register'));
  await openConversation(a, 'general');
  await openConversation(b, 'general');
  const first = `Verified employee message ${id}`;
  const second = `Verified owner reply ${id}`;
  await send(a, first);
  await check('Verified employees communicate live without recipient refresh', await until(b, (text) => [...document.querySelectorAll('main [data-mid]')].some((x) => x.textContent.includes(text)), 8000, first));
  await send(b, second);
  await check('Verified owner reply reaches the employee once', await until(a, (text) => [...document.querySelectorAll('main [data-mid]')].filter((x) => x.textContent.includes(text)).length === 1, 8000, second));
  const image = path.join(dir, 'verified-upload.png');
  fs.writeFileSync(image, makePng(100, 80), { flag: 'wx' });
  await attach(a, [image]);
  await check('Verified employee can upload a file', await uploadsDone(a, 1));
  await send(a, `Verified attachment ${id}`);
  await check('The other verified employee sees the uploaded image', await until(b, () => [...document.querySelectorAll('main [data-mid] img')].some((img) => img.alt === 'verified-upload.png' && img.complete && img.naturalWidth > 0), 8000));
  await a.reload({ waitUntil: 'domcontentloaded' });
  await check('Verified session survives reload', await inWorkspace(a) && await live(a));
  await openConversation(a, 'general');
  await check('Employee messages remain once after a reload', await until(a, (texts) => texts.every((text) => [...document.querySelectorAll('main [data-mid]')].filter((node) => node.textContent.includes(text)).length === 1), 8000, [first, second, `Verified attachment ${id}`]) && await messageCount(a, second) === 1);
  await capture('verified-workspace');
  const recovery = await newPage('recovery');
  await recovery.goto(`${WEB}/verify-email#token=invalid`, { waitUntil: 'domcontentloaded' });
  await check('Invalid link shows recovery without exposing or persisting its fragment', await sees(recovery, 'Request a new verification link') && await recovery.evaluate(() => location.hash === '') && await noSession(recovery));
  await audit(recovery, 'invalid-link recovery');
  expectedHttp = true;
  const replay = await fetch(`${API}/api/auth/verification/complete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: tokenFrom(employeeMail), password: password() }) });
  await check('A used verification link cannot be replayed', replay.status === 400);
  expectedHttp = false;
  await clickLike(a, 'account menu');
  await click(a, 'Sign out');
  await check('Signing out removes chat access', await sees(a, 'Sign in to') && await noSession(a));
  await a.goto(`${WEB}/c/1`, { waitUntil: 'domcontentloaded' });
  await check('Chat remains gated after signed-out deep-link refresh', await sees(a, 'Sign in to') && await noSession(a));
  // A provider failure is an explicit error, not an auto-retried POST that is mistaken for a
  // successful cooldown/no-op response. Exercise the actual browser/API transport together.
  const failure = await newPage('mail-failure');
  let failedDeliveries = 0;
  setVerificationTestSender(async () => { failedDeliveries += 1; throw new Error('Simulated provider outage'); });
  await click(failure, 'Create an account');
  await fill(failure, 'Your name', 'Delivery Failure Fixture');
  await fill(failure, 'Company email', 'unavailable@company.test');
  expectedHttp = true;
  await click(failure, 'Send verification email');
  await check('Provider failure is shown honestly instead of claiming mail was sent', await sees(failure, 'The verification email could not be sent.') && !await sees(failure, 'Check your email', 300));
  await check('A failed verification send is not automatically replayed', failedDeliveries === 1);
  await check('Provider failure creates no account or chat session', await noSession(failure) && !(await db.one('select 1 from users where email=$1', ['unavailable@company.test'])));
  expectedHttp = false;
  setVerificationTestSender(async (mail) => { mailbox.push({ ...mail }); });
  await check('No unexpected browser errors or external requests', issues.length === 0);
  passed = true;
} catch (error) {
  if (!checks.some((c) => c.name === current && !c.pass)) {
    checks.push({ name: current, pass: false, diagnostic: error?.name ?? 'Error' });
    console.log(`FAIL ${current}: ${error?.name ?? 'Error'} (details withheld to avoid logging secrets)`);
    await capture('FAIL-unexpected');
  }
} finally {
  clearTimeout(watchdog);
  await stop();
  const cleaned = Object.values(cleanup).every((state) => state === 'stopped') && cleanupErrors.length === 0;
  checks.push({ name: 'Browsers, API connections, web server and private PostgreSQL shut down', pass: cleaned });
  passed &&= cleaned;
  const result = { runId: id, mode: 'employee-auth-local', frontendMode, passed: checks.filter((c) => c.pass).length, failed: checks.filter((c) => !c.pass).length, success: passed, apiStarted: apiReady, checks, issues, cleanup, cleanupErrors, poolDrain, realEmailsSent: 0, mailTransport: 'in-process test only', screenshots: `reports/screenshots/employee/${id}/`, appMode: 'employee', dataRetainedUnderIgnoredTmp: true };
  fs.writeFileSync(path.join(root, 'reports', `employee-browser-${id}.json`), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  console.log(`Employee browser result: ${result.passed} of ${checks.length}; frontend ${frontendMode}; real emails sent: 0; cleanup ${cleaned ? 'complete' : 'incomplete'}.`);
  process.umask(originalUmask);
}
process.exitCode = passed ? 0 : 1;
