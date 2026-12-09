// Local-only roles, audit and real read/write browser journey. Never use this against live data.
// Fresh retained private PostgreSQL, real production UI/API/WS, no reset/provider/media requests.
import './guard.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { randomBytes, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import EmbeddedPostgres from 'embedded-postgres';
import puppeteer from 'puppeteer-core';
import { root, CHROME, stamp, istNow, fill, click, clickLike, choose, sees, until, inWorkspace, axeReport } from './lib.mjs';
import { waitForAppConnectionsToClose } from './fixture-db.mjs';

const originalUmask = process.umask(0o077);
process.env.NODE_ENV = 'test';
const { loadConfig } = await import('../backend/src/config.ts');
const { start } = await import('../backend/src/app.ts');
const { db, closeDb } = await import('../backend/src/db.ts');
const id = `${stamp()}-${randomBytes(4).toString('hex')}`;
const dir = path.join(root, '.tmp', `rbac-${id}`), dist = path.join(dir, 'web');
const shots = path.join(root, 'reports', 'screenshots', 'rbac', id);
const reportPath = path.join(root, 'reports', `rbac-browser-${id}.json`);
const WEB = 'http://127.0.0.1:5320', API = 'http://127.0.0.1:4320';
const password = () => `T1-${randomBytes(24).toString('base64url')}`;
const pgPassword = password();
const pg = new EmbeddedPostgres({ databaseDir: path.join(dir, 'database'), port: 54350, user: 'teamtalk', password: pgPassword,
  persistent: true, onLog: () => undefined, onError: () => { issues.push('postgres-error'); } });
const config = loadConfig({ NODE_ENV: 'test', PORT: '4320', LISTEN_HOST: '127.0.0.1',
  DATABASE_URL: `postgresql://teamtalk:${pgPassword}@127.0.0.1:54350/rbac_browser`, JWT_SECRET: password(),
  CORS_ORIGIN: WEB, PUBLIC_APP_URL: WEB, DEMO_MODE: 'false', SEED_DEMO: 'false', EMPLOYEE_AUTH: 'false', EMAIL_PROVIDER: 'disabled',
  ALLOW_SIGNUP: 'true', PURGE_UNUSED_UPLOADS: 'false', CALLS_ENABLED: 'false', CALL_STUN_URLS: '', CALL_TURN_URLS: '',
  FAST_PASSWORD_HASH: 'true', LOG_REQUESTS: 'false', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', WORKSPACE_NAME: 'Isolated Access Review' });
const checks = [], accessibility = [], issues = [], captures = [], actors = [], secrets = [];
const cleanup = {}, warnings = [];
let running, web, pgStarted = false, stopping, current = 'setup', expectedMember401 = false, expectedRestart = false;
const startedIst = istNow();
const originalConsole = { warn: console.warn, error: console.error };
console.warn = () => { warnings.push('server-warning'); };
console.error = () => { warnings.push('server-error'); };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function need(value, code) { if (!value) throw Object.assign(new Error(code), { safeCode: code }); }
async function step(name, action) {
  current = name;
  try { await action(); checks.push({ name, pass: true }); console.log(`PASS ${name}`); }
  catch (error) { checks.push({ name, pass: false, code: error?.safeCode ?? 'UNEXPECTED_CHECK_ERROR' }); throw error; }
}
async function wait(predicate, ms = 12000) {
  const end = performance.now() + ms;
  while (performance.now() < end) { if (await predicate()) return true; await sleep(50); }
  return false;
}
async function portFree(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', (e) => e.code === 'EADDRINUSE' ? resolve(false) : reject(new Error('PORT_CHECK_FAILED')));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}
async function request(route, token = null, method = 'GET', body) {
  const response = await fetch(API + route, { method, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  let data = null;
  if (response.status !== 204) data = await response.json();
  return { status: response.status, data };
}
async function register(name, email) {
  const chosen = password(); secrets.push(chosen);
  const response = await request('/api/auth/signup', null, 'POST', { name, email, password: chosen });
  need(response.status === 201, 'FIXTURE_REGISTRATION_FAILED');
  secrets.push(response.data.token);
  return { name, email, password: chosen, id: response.data.user.id, token: response.data.token };
}
async function actor(person, who) {
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, pipe: true, userDataDir: path.join(dir, `chrome-${who}`),
    args: ['--disable-background-networking', '--disable-extensions', '--no-first-run', '--mute-audio'] });
  const page = (await browser.pages())[0] ?? await browser.newPage(); page.who = who;
  const record = { ...person, who, page, browser, ready: 0, pageErrors: 0, consoleErrors: 0, external: 0 };
  actors.push(record);
  await page.setViewport({ width: 1440, height: 1000 });
  await page.emulateTimezone('Asia/Calcutta');
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  await browser.defaultBrowserContext().overridePermissions(WEB, []);
  await page.evaluateOnNewDocument(() => {
    window.__rbacMediaRequests = 0;
    if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = async () => {
      window.__rbacMediaRequests += 1;
      throw new DOMException('Media capture is outside this access-review test.', 'NotAllowedError');
    };
  });
  page.on('pageerror', () => { record.pageErrors += 1; });
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    let route = ''; try { const u = new URL(m.location().url); if (u.origin === API) route = u.pathname; } catch { /* no raw error retained */ }
    const expected = /^Failed to load resource:/.test(m.text()) && (expectedRestart || expectedMember401 && who === 'managed' && /401/.test(m.text()) && route.startsWith('/api/'));
    if (!expected) record.consoleErrors += 1;
  });
  await page.setRequestInterception(true);
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (['data:', 'blob:', 'about:'].includes(u.protocol) || [WEB, API].includes(u.origin)) void r.continue();
    else { record.external += 1; void r.abort('blockedbyclient'); }
  });
  const cdp = await page.createCDPSession(); await cdp.send('Network.enable');
  cdp.on('Network.webSocketFrameReceived', (event) => { try { if (JSON.parse(event.response.payloadData).t === 'ready') record.ready += 1; } catch { /* never retain frames */ } });
  await signIn(record);
  return record;
}
async function signIn(record) {
  const readyBefore = record.ready;
  await record.page.goto(WEB, { waitUntil: 'domcontentloaded' });
  need(await sees(record.page, 'Sign in to'), 'SIGNIN_FORM_MISSING');
  need(await record.page.$('select') === null, 'LOGIN_OFFERS_ROLE_PICKER');
  await fill(record.page, 'Email', record.email); await fill(record.page, 'Password', record.password); await click(record.page, 'Sign in');
  need(await inWorkspace(record.page) && await wait(() => record.ready > readyBefore), 'SIGNIN_OR_WS_FAILED');
  record.token = await record.page.evaluate(() => localStorage.getItem('teamtalk.token'));
  need(Boolean(record.token), 'SESSION_MISSING'); secrets.push(record.token);
}
async function capture(record, label) {
  let mask;
  try {
    mask = await record.page.addStyleTag({ content: 'input,textarea,code,pre,[contenteditable],[data-mid]{visibility:hidden!important}' });
    const filename = `${label}-${record.who}.png`;
    await record.page.screenshot({ path: path.join(shots, filename), fullPage: false });
    captures.push({ label, actor: record.who, filename, inputsCodeAndMessagesHidden: true });
  } catch { issues.push('screenshot-failed'); }
  finally { await mask?.evaluate(node => node.remove()).catch(() => undefined); }
}
async function audit(record, label) {
  await record.page.evaluate(async () => {
    await Promise.all(document.getAnimations().filter(a => a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().iterations)).map(a => a.finished.catch(() => undefined)));
  });
  const r = await axeReport(record.page);
  accessibility.push({ label, serious: r.serious.length, lesser: r.lesser.length, unresolved: r.undecided.length,
    rules: [...r.serious, ...r.lesser, ...r.undecided].map(s => /^[a-z-]+/.exec(s)?.[0] ?? 'unknown') });
  need(r.serious.length === 0 && r.lesser.length === 0 && r.undecided.length === 0, 'ACCESSIBILITY_AUDIT_FAILED');
  need(await record.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'PAGE_HORIZONTAL_OVERFLOW');
  await capture(record, label);
}
async function adminTab(record, label) {
  if (!await record.page.$('[role="tablist"][aria-label="Admin sections"]')) await click(record.page, 'Admin panel');
  await click(record.page, label);
}
const countAudit = async () => (await db.one('select count(*)::int as n from admin_account_audit')).n;
const row = async (person) => db.one('select role,is_active from users where id=$1', [person.id]);
async function stop() {
  stopping ??= (async () => {
    const run = async (key, task) => { try { await task(); cleanup[key] = true; } catch { cleanup[key] = false; } };
    await run('browsers', async () => { for (const a of actors) await a.browser.close(); });
    await run('api', async () => { if (running) await running.close(); else await closeDb(); });
    await run('poolConnections', async () => { if (pgStarted) await waitForAppConnectionsToClose(pg, 'rbac_browser'); });
    await run('web', async () => { if (web?.listening) await new Promise((resolve, reject) => { web.close(e => e ? reject(e) : resolve()); web.closeAllConnections(); }); });
    await run('postgres', () => pg.stop());
    await run('ports', async () => { for (const p of [4320, 5320, 54350]) need(await portFree(p), 'PORT_NOT_RELEASED'); });
  })();
  return stopping;
}
let success = false;
const watchdog = setTimeout(() => { process.exitCode = 1; void stop().finally(() => process.exit(1)); }, 8 * 60000);
try {
  await step('01 fresh local paths, free ports and production build', async () => {
    for (const port of [4320, 5320, 54350]) need(await portFree(port), 'TEST_PORT_BUSY');
    need(!fs.existsSync(dir), 'PRIVATE_DIRECTORY_EXISTS'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.mkdirSync(shots, { recursive: true, mode: 0o700 });
    const build = spawnSync(process.execPath, [path.join(root, 'frontend/node_modules/vite/bin/vite.js'), 'build', '--outDir', dist], { cwd: path.join(root, 'frontend'), encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production', VITE_API_URL: API, VITE_WS_URL: API.replace('http:', 'ws:') + '/ws' } });
    if (build.status !== 0) fs.writeFileSync(path.join(dir, 'build.log'), `${build.stdout ?? ''}\n${build.stderr ?? ''}`, { mode: 0o600, flag: 'wx' });
    need(build.status === 0, 'PRODUCTION_BUILD_FAILED');
  });
  await step('02 real isolated PostgreSQL/API; existing two roles; mail and media disabled', async () => {
    await pg.initialise(); await pg.start(); pgStarted = true; await pg.createDatabase('rbac_browser');
    running = await start(config, () => undefined);
    const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
    web = http.createServer((req, res) => {
      let pathname; try { pathname = decodeURIComponent(new URL(req.url, WEB).pathname); } catch { res.writeHead(400).end(); return; }
      const requested = path.resolve(dist, '.' + pathname);
      if (requested !== dist && !requested.startsWith(dist + path.sep)) { res.writeHead(403).end(); return; }
      const file = fs.existsSync(requested) && fs.statSync(requested).isFile() ? requested : path.join(dist, 'index.html');
      res.writeHead(200, { 'content-type': mime[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' }); fs.createReadStream(file).pipe(res);
    });
    await new Promise(resolve => web.listen(5320, '127.0.0.1', resolve));
    need(config.employeeAuth.enabled === false && config.employeeAuth.emailProvider === 'disabled' && !config.purgeUnusedUploads, 'UNSAFE_FIXTURE_CONFIG');
  });
  const admin = await register('Fixture Admin', 'admin@company.test');
  const member = await register('Fixture Member', 'member@company.test');
  let a, m, managed;
  await step('03 actual password sign-in and WS readiness with no login role selector', async () => { a = await actor(admin, 'admin'); m = await actor(member, 'member'); });
  await step('04 member cannot read administrative policy or audit or change roles', async () => {
    const before = await countAudit();
    need((await request('/api/admin/permissions', member.token)).status === 403, 'MEMBER_POLICY_READ_ALLOWED');
    need((await request('/api/admin/audit', member.token)).status === 403, 'MEMBER_AUDIT_READ_ALLOWED');
    need((await request(`/api/admin/users/${member.id}`, member.token, 'PATCH', { role: 'admin' })).status === 403, 'MEMBER_ROLE_WRITE_ALLOWED');
    need((await row(member)).role === 'member' && await countAudit() === before, 'DENIED_WRITE_CHANGED_DATA');
    await m.page.goto(WEB + '/admin', { waitUntil: 'domcontentloaded' });
    need(await inWorkspace(m.page) && await m.page.$('[role="tablist"][aria-label="Admin sections"]') === null, 'MEMBER_ADMIN_UI_VISIBLE');
  });
  await step('05 admin permission overview loads real policy and private boundaries', async () => {
    await adminTab(a, 'Permissions');
    const policy = await request('/api/admin/permissions', a.token);
    need(policy.status === 200 && policy.data.roles.join(',') === 'admin,member', 'ROLE_SET_CHANGED');
    const required = ['admin.access', 'accounts.create', 'accounts.manage', 'profile.self', 'content.read',
      'channels.create', 'channels.edit', 'channels.members', 'channels.archive', 'messages.post',
      'messages.edit', 'messages.delete', 'channels.export', 'meetings.manage', 'audit.read',
      'tasks.read', 'tasks.manage', 'tasks.progress', 'tasks.hierarchy'];
    const ids = policy.data.rules.map(rule => rule.id);
    need(required.every(key => ids.includes(key)) && new Set(ids).size === ids.length, 'POLICY_CONTRACT_INCOMPLETE');
    need(await sees(a.page, 'Roles and permissions') && await until(a.page, ids => {
      const shown = [...document.querySelectorAll('[data-permission-rule]')].map(node => node.dataset.permissionRule).sort();
      return JSON.stringify(shown) === JSON.stringify([...ids].sort());
    }, 10000, ids), 'POLICY_RULES_MISSING');
    await audit(a, 'permissions-desktop-light');
    const scopeDetails = await a.page.$('summary');
    need(Boolean(scopeDetails), 'PERMISSION_SCOPE_DISCLOSURE_MISSING');
    await scopeDetails.click();
    need(await a.page.$('details[open]') !== null, 'PERMISSION_SCOPE_DID_NOT_OPEN');
    await audit(a, 'permissions-scope-expanded-light');
    await scopeDetails.click();
  });
  await step('06 empty history is honest, not fabricated or backfilled', async () => {
    await adminTab(a, 'Audit history');
    need(await sees(a.page, 'No account changes recorded yet') && await countAudit() === 0, 'UNEXPECTED_AUDIT_HISTORY');
  });
  await step('07 admin creates a Member through the actual form and database transaction', async () => {
    await adminTab(a, 'Members'); await click(a.page, 'Add member');
    await fill(a.page, 'Name', 'Managed Fixture'); await fill(a.page, 'Email', 'managed@company.test'); await fill(a.page, 'Job title', 'Role review fixture');
    await choose(a.page, 'Role', 'Member'); await click(a.page, 'Create account');
    need(await sees(a.page, 'Account created'), 'ADMIN_CREATE_FAILED');
    const temporary = await a.page.$eval('[role="dialog"] code', node => node.textContent.trim()); secrets.push(temporary);
    need(temporary.length > 8, 'TEMPORARY_PASSWORD_MISSING');
    await click(a.page, 'Done');
    const stored = await db.one('select id,role from users where email=$1', ['managed@company.test']);
    need(stored?.role === 'member' && await countAudit() === 1, 'CREATE_OR_AUDIT_NOT_DURABLE');
    managed = await actor({ id: stored.id, name: 'Managed Fixture', email: 'managed@company.test', password: temporary }, 'managed');
  });
  await step('08 creation history is server-derived and excludes credential/email fields', async () => {
    await adminTab(a, 'Audit history');
    need(await sees(a.page, 'Account created') && await sees(a.page, 'Managed Fixture'), 'CREATE_HISTORY_NOT_SHOWN');
    const response = await request('/api/admin/audit', a.token);
    const text = JSON.stringify(response.data);
    need(response.status === 200 && secrets.every(value => !text.includes(value)) && !text.includes('managed@company.test'), 'AUDIT_SECRET_FIELD_PRESENT');
    need(response.data.events[0].actorId === admin.id && response.data.events[0].targetId === managed.id, 'AUDIT_ACTOR_OR_TARGET_WRONG');
  });
  await step('09 allowed role write persists and reaches the affected browser live', async () => {
    await adminTab(a, 'Members'); await choose(a.page, 'Role of Managed Fixture', 'Admin');
    need(await wait(async () => (await row(managed)).role === 'admin'), 'ROLE_NOT_PERSISTED');
    need(await sees(managed.page, 'Admin panel'), 'PROMOTION_NOT_LIVE');
    need((await request('/api/admin/audit', managed.token)).status === 200, 'PROMOTED_READ_DENIED');
  });
  await step('10 role history shows exact before/after and filter reads the real API', async () => {
    await adminTab(a, 'Audit history'); await choose(a.page, 'Audit action', 'Role changed');
    need(await sees(a.page, 'Role: Member → Admin'), 'ROLE_DELTA_MISSING');
    need(await until(a.page, () => document.querySelectorAll('[data-audit-id]').length === 1), 'FILTER_NOT_APPLIED');
  });
  await step('11 demotion removes Admin access and leaves an accurate history', async () => {
    await click(managed.page, 'Admin panel');
    await adminTab(a, 'Members'); await choose(a.page, 'Role of Managed Fixture', 'Member');
    need(await wait(async () => (await row(managed)).role === 'member'), 'DEMOTION_NOT_PERSISTED');
    need(await until(managed.page, () => !document.querySelector('[role="tablist"][aria-label="Admin sections"]')), 'DEMOTED_ADMIN_UI_REMAINS');
    need((await request('/api/admin/audit', managed.token)).status === 403, 'DEMOTED_AUDIT_READ_ALLOWED');
    need(await countAudit() === 3, 'ROLE_HISTORY_COUNT_WRONG');
  });
  await step('12 unchanged account PATCH adds no fabricated success event', async () => {
    const before = await countAudit();
    need((await request(`/api/admin/users/${managed.id}`, a.token, 'PATCH', { role: 'member' })).status === 200, 'NOOP_REJECTED');
    need(await countAudit() === before, 'NOOP_AUDITED_AS_CHANGE');
  });
  await step('13 deactivation persists, revokes access, and is visible in the UI', async () => {
    expectedMember401 = true;
    await click(a.page, 'Deactivate Managed Fixture'); await click(a.page, 'Deactivate');
    need(await wait(async () => !(await row(managed)).is_active), 'DEACTIVATION_NOT_PERSISTED');
    need(await sees(managed.page, 'Sign in to'), 'DEACTIVATED_SESSION_STILL_OPEN');
    need((await request('/api/bootstrap', managed.token)).status === 401, 'DEACTIVATED_API_ALLOWED');
    expectedMember401 = false;
  });
  await step('14 reactivation is explicit and allows the existing password again', async () => {
    await click(a.page, 'Reactivate Managed Fixture');
    need(await wait(async () => (await row(managed)).is_active), 'REACTIVATION_NOT_PERSISTED');
    await signIn(managed); need(await inWorkspace(managed.page), 'REACTIVATED_SIGNIN_FAILED');
  });
  await step('15 reset records no password and invalidates the previous session', async () => {
    expectedMember401 = true;
    await click(a.page, 'Reset the password of Managed Fixture'); await click(a.page, 'Reset password');
    need(await sees(a.page, 'Password reset'), 'RESET_CONFIRMATION_MISSING');
    const next = await a.page.$eval('[role="dialog"] code', node => node.textContent.trim()); secrets.push(next);
    const oldToken = managed.token;
    await click(a.page, 'Done');
    need(await sees(managed.page, 'Sign in to') && (await request('/api/bootstrap', oldToken)).status === 401, 'RESET_SESSION_NOT_REVOKED');
    managed.password = next; await signIn(managed); expectedMember401 = false;
    const events = await request('/api/admin/audit?action=account.password_reset', a.token);
    need(events.status === 200 && events.data.events.length === 1 && secrets.every(value => !JSON.stringify(events.data).includes(value)), 'RESET_AUDIT_INVALID');
  });
  await step('16 private channel inventory is minimal and does not grant history access', async () => {
    const created = await request('/api/channels', member.token, 'POST', { name: 'review-private', visibility: 'private', description: 'Private fixture description', memberIds: [managed.id] });
    need(created.status === 201, 'PRIVATE_FIXTURE_FAILED');
    const privateId = created.data.channel.id;
    const inventory = await request('/api/admin/channels', a.token);
    const restricted = inventory.data.channels.find(c => c.id === privateId);
    need(restricted?.canRead === false && Object.keys(restricted).sort().join(',') === 'archivedAt,canRead,id,isDefault,kind,name,visibility', 'PRIVATE_METADATA_EXPOSED');
    need((await request(`/api/channels/${privateId}/messages`, a.token)).status === 404, 'OUTSIDER_ADMIN_HISTORY_ALLOWED');
    need((await request(`/api/admin/channels/${privateId}/export?format=csv`, a.token)).status === 403, 'OUTSIDER_ADMIN_EXPORT_ALLOWED');
    await adminTab(a, 'Channels'); need(await sees(a.page, 'review-private') && await sees(a.page, 'Unavailable'), 'RESTRICTED_UI_NOT_CLEAR');
  });
  await step('17 multiple real role writes produce bounded, unique cursor pages', async () => {
    for (let i = 0; i < 28; i++) {
      const changed = await request(`/api/admin/users/${managed.id}`, a.token, 'PATCH', { role: i % 2 === 0 ? 'admin' : 'member' });
      need(changed.status === 200, 'LOCAL_PAGING_FIXTURE_WRITE_FAILED');
    }
    await adminTab(a, 'Audit history');
    need(await until(a.page, () => document.querySelectorAll('[data-audit-id]').length === 25), 'FIRST_PAGE_NOT_BOUNDED');
    await click(a.page, 'Load earlier events');
    const total = await countAudit();
    need(await until(a.page, (n) => { const ids = [...document.querySelectorAll('[data-audit-id]')].map(e => e.dataset.auditId); return ids.length === n && new Set(ids).size === n; }, 10000, total), 'AUDIT_PAGES_NOT_UNIQUE');
  });
  await step('18 browser reload re-reads persisted history without duplicates', async () => {
    const count = await countAudit();
    await a.page.reload({ waitUntil: 'domcontentloaded' }); need(await inWorkspace(a.page), 'RELOAD_AUTH_FAILED');
    await adminTab(a, 'Audit history'); await click(a.page, 'Load earlier events');
    need(await until(a.page, n => document.querySelectorAll('[data-audit-id]').length === n, 10000, count), 'HISTORY_NOT_PERSISTED_AFTER_RELOAD');
  });
  await step('19 API restart preserves accounts/history and reconnects real browsers', async () => {
    const before = await db.many('select * from admin_account_audit order by id');
    const fingerprint = createHash('sha256').update(JSON.stringify(before)).digest('hex');
    const ready = a.ready; expectedRestart = true;
    await running.close(); await waitForAppConnectionsToClose(pg, 'rbac_browser');
    running = await start(config, () => undefined);
    need(await wait(() => a.ready > ready, 40000), 'RESTART_WS_NOT_READY');
    const after = await db.many('select * from admin_account_audit order by id');
    need(createHash('sha256').update(JSON.stringify(after)).digest('hex') === fingerprint, 'RESTART_CHANGED_AUDIT_ROWS');
    need((await row(managed)).role === 'member' && (await row(managed)).is_active, 'RESTART_CHANGED_ACCOUNT');
    expectedRestart = false;
    await click(a.page, 'Refresh history'); need(await until(a.page, () => document.querySelectorAll('[data-audit-id]').length === 25), 'REFRESH_AFTER_RESTART_FAILED');
  });
  for (const theme of ['light', 'dark']) {
    await a.page.setViewport({ width: 1440, height: 1000 });
    await clickLike(a.page, 'account menu'); await click(a.page, theme === 'dark' ? 'Dark' : 'Light');
    need(await until(a.page, dark => document.documentElement.classList.contains('dark') === dark, 5000, theme === 'dark'), 'THEME_NOT_APPLIED');
    for (const width of [1440, 390]) {
      await a.page.setViewport({ width, height: width === 390 ? 844 : 1000 });
      for (const tab of ['Permissions', 'Audit history']) {
        await step(`${tab} accessibility at ${width}px ${theme}`, async () => {
          await adminTab(a, tab);
          need(await sees(a.page, tab === 'Permissions' ? 'Roles and permissions' : 'recorded events shown'), 'ADMIN_VIEW_NOT_READY');
          await audit(a, `${tab === 'Permissions' ? 'permissions' : 'audit'}-${width}-${theme}`);
        });
      }
    }
  }
  await step('20 no unexpected browser/network errors or secret fields in history', async () => {
    need(actors.every(a => a.pageErrors === 0 && a.consoleErrors === 0 && a.external === 0), 'BROWSER_ERRORS');
    need((await Promise.all(actors.map(actor => actor.page.evaluate(() => window.__rbacMediaRequests)))).every(count => count === 0), 'UNEXPECTED_MEDIA_REQUEST');
    const data = await request('/api/admin/audit?limit=100', a.token);
    need(secrets.every(value => !JSON.stringify(data.data).includes(value)), 'SECRET_IN_HISTORY');
    need(issues.length === 0 && warnings.length === 0, 'SERVER_OR_CAPTURE_WARNINGS');
  });
  success = true;
} catch (error) {
  console.log(`FAIL ${current}: ${error?.safeCode ?? 'UNEXPECTED_CHECK_ERROR'}`);
  if (!checks.some(check => !check.pass)) checks.push({ name: current, pass: false, code: 'UNEXPECTED_CHECK_ERROR' });
  for (const actor of actors) if (!actor.page.isClosed()) await capture(actor, 'failure');
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog); await stop();
  const clean = Object.values(cleanup).every(Boolean) && warnings.length === 0;
  checks.push({ name: '21 fixture browsers, API, database connections, web and PostgreSQL close cleanly', pass: clean });
  success &&= clean;
  const result = { runId: id, startedIst, finishedIst: istNow(), frontendMode: 'production', success,
    passed: checks.filter(c => c.pass).length, failed: checks.filter(c => !c.pass).length, checks, accessibility, captures,
    actors: actors.map(({who,ready,pageErrors,consoleErrors,external}) => ({who,ready,pageErrors,consoleErrors,external})), issues, warnings, cleanup,
    realEmailsSent: 0, liveRequests: 0, mediaRequested: false, screenshots: `reports/screenshots/rbac/${id}/`,
    limitations: ['Isolated local PostgreSQL and synthetic accounts, not a production write/security probe.', 'No broad security certification, remote TLS handshake, distributed-cache or physical-device test.', 'Admin-only history is not tamper-proof; demo reset and database-owner access have the documented limits.'] };
  fs.writeFileSync(reportPath, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(`Roles/audit browser result: ${result.passed} of ${checks.length}; ${success ? 'passed' : 'failed'}; real emails 0; live requests 0.`);
  console.warn = originalConsole.warn; console.error = originalConsole.error; process.umask(originalUmask);
  if (!success) process.exitCode = 1;
}
