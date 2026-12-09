// LOCAL synthetic task-policy journey. Test execution never grants live access or deploys.
// Parent must run this SERIALly after its frontend/backend edits: node e2e/tasks.mjs
// Authoring verification is node --check only; no browser/build/suite result is implied.
// Only fresh synthetic accounts, a new private cluster, and the fixed loopback targets below.
// No shared stack/reset/live helper, role picker, stored credentials, HAR, trace, or media.
// Explicit, bounded browser fault injection below tests client invalidation, NOT server authority.
import './guard.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';

const ROOT = '/Users/softage/Designer Projects/starter/teamtalk';
const API = 'http://127.0.0.1:4321';
const WEB = 'http://127.0.0.1:5321';
const WS = 'ws://127.0.0.1:4321/ws';
const PORTS = [4321, 5321, 54351];
const DATABASE = 'tasks_browser';
const STEP_MS = 3 * 60_000;
const RUN_MS = 8 * 60_000;
const runId = randomBytes(12).toString('hex');
const dir = path.join(ROOT, '.tmp', `tasks-${runId}`);
const dist = path.join(dir, 'web');
const shots = path.join(ROOT, 'reports', 'screenshots', 'tasks', runId);
const reportPath = path.join(ROOT, 'reports', `tasks-browser-${runId}.json`);
const MAIN_TITLE = 'Synthetic delivery task';
const REVISED_TITLE = 'Synthetic delivery task revised';
const EMOJI_TITLE = '🧪'.repeat(150), EMOJI_DESCRIPTION = '🧪'.repeat(4000);
const LATE_TITLE = 'Synthetic fault injection: obsolete detail must never render';
const LATE_DESCRIPTION = 'Synthetic delayed response body, not current server task data.';
const FAULT_HOLD_MS = 15_000;
const REVIEW = 'Synthetic manual review: acceptance evidence checked.';
const FUTURE_TITLE = 'Test fixture: post-revocation audience';
const HR_CHECKBOX = 'HR: read all tasks and manual reviews';
const MODULE_TABLES = ['task_hierarchy', 'work_tasks', 'task_evaluations', 'task_access_history'];
const CORE_TABLES = ['channels', 'channel_members', 'messages', 'files', 'reactions', 'saved_messages',
  'message_acks', 'polls', 'poll_options', 'poll_votes', 'notifications', 'scheduled_messages', 'link_previews', 'calls', 'meetings'];
const ACTOR_KEYS = ['admin', 'employee', 'manager', 'lead', 'higher', 'hr', 'outsider'];
const FIXTURE_NAMES = { admin: 'Fixture Admin', employee: 'Fixture Employee', manager: 'Fixture Primary Manager',
  lead: 'Fixture Team Lead', higher: 'Fixture Higher Manager', hr: 'Fixture HR', outsider: 'Fixture Outsider',
  other: 'Fixture Other Employee', inactive: 'Fixture Inactive Account' };

const originalUmask = process.umask(0o077);
const originalEnv = { NODE_ENV: process.env.NODE_ENV, TMPDIR: process.env.TMPDIR };
const originalConsole = Object.fromEntries(['log', 'warn', 'error', 'info', 'debug'].map(k => [k, console[k]]));
const say = originalConsole.log.bind(console);
const istNow = () => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'medium', hour12: false }).format(new Date()) + ' IST';
const startedIst = istNow();
const started = performance.now();
const checks = [], plan = [], accessibility = [], captures = [], evidence = {}, negativeBatches = [], actors = [];
const people = {}, secrets = new Set(), cleanup = {}, httpStatuses = {};
const faultRecords = [], activeMaskedFaults = new Set();
const counters = { rootErrors: 0, rootWarnings: 0, asyncErrors: 0, guardBlocked: 0, postgresErrors: 0,
  buildGuardBlocked: 0, webErrors: 0, captureErrors: 0, faultErrors: 0 };
const controller = new AbortController();
let ui, puppeteer, EmbeddedPostgres, start, db, closeDb, loadConfig, waitForAppConnectionsToClose;
let pg, config, running, web, browser, building, buildDone, apiOpening, pgOpening, pgInitialising, browserOpening;
let pgStarted = false, databaseCreated = false, portsReserved = false, stopping = false, stopPromise;
let current = null, watchdog, intentionalInactive = false;
let mainTask, futureTask, baselineAccounts, baselineCore, deactivatedModule;
let buildResult = 'not_run';

// Raw exceptions/logs/requests are never report data. Unknown failures have ONE fixed safe code.
class Failure extends Error { constructor(code) { super(code); this.safeCode = code; } }
const need = (condition, code) => { if (!condition) throw new Failure(code); };
const codeOf = error => error instanceof Failure ? error.safeCode : 'UNEXPECTED_CHECK_ERROR';
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function cancel(code) { if (!controller.signal.aborted) controller.abort(new Failure(code)); }
function alive() { if (controller.signal.aborted) throw controller.signal.reason; if (stopping) throw new Failure('RUN_STOPPING'); }
console.error = () => { counters.rootErrors += 1; };
console.warn = () => { counters.rootWarnings += 1; };
console.log = (...args) => { if (args.some(x => typeof x === 'string' && x.includes('[guard] blocked'))) counters.guardBlocked += 1; };
console.info = console.debug = () => undefined;
const onAsyncError = () => { counters.asyncErrors += 1; cancel('UNEXPECTED_ASYNC_ERROR'); };
const onInterrupt = () => cancel('RUN_INTERRUPTED');
process.on('unhandledRejection', onAsyncError);
process.on('uncaughtException', onAsyncError);
process.on('SIGINT', onInterrupt);
process.on('SIGTERM', onInterrupt);

// The deadline aborts every fetch and fences the next action after an awaited UI/DB operation.
// It never calls process.exit ahead of the finally/report or starts another mutation after teardown.
async function gate(action) {
  alive();
  let listener;
  const aborted = new Promise((_, reject) => {
    listener = () => reject(controller.signal.reason);
    controller.signal.addEventListener('abort', listener, { once: true });
  });
  try { const result = await Promise.race([Promise.resolve().then(action), aborted]); alive(); return result; }
  finally { controller.signal.removeEventListener('abort', listener); }
}
async function bounded(action, ms, code) {
  let timer;
  try { return await Promise.race([Promise.resolve().then(action), new Promise((_, reject) => { timer = setTimeout(() => reject(new Failure(code)), ms); })]); }
  finally { clearTimeout(timer); }
}
async function wait(predicate, ms = 12_000) {
  const end = performance.now() + ms;
  while (performance.now() < end) { if (await gate(predicate)) return true; await gate(() => pause(60)); }
  return false;
}
const click = (record, label) => gate(() => ui.click(record.page, label));
const choose = (record, label, option) => gate(() => ui.choose(record.page, label, option));
const fill = (record, label, value) => gate(() => ui.fill(record.page, label, value));
const sees = (record, text, ms = 12_000) => gate(() => ui.sees(record.page, text, ms));
const has = (record, label) => gate(() => ui.has(record.page, label));
const until = (record, fn, ...args) => gate(() => ui.until(record.page, fn, 12_000, ...args));
const rows = (sql, params = []) => gate(() => db.many(sql, params));
const row = (sql, params = []) => gate(() => db.one(sql, params));
function add(id, name, action) {
  const check = { id, name, pass: null, status: 'not_run' };
  checks.push(check); plan.push({ check, action });
}
async function runStep(entry) {
  current = entry.check;
  current.status = 'running';
  const time = performance.now();
  const timer = setTimeout(() => cancel('STEP_WATCHDOG_3_MINUTES'), STEP_MS);
  try { await gate(entry.action); current.pass = true; current.status = 'passed'; say(`PASS tasks/${current.id}`); }
  catch (error) { current.pass = false; current.status = 'failed'; current.code = codeOf(error); throw error; }
  finally { clearTimeout(timer); current.elapsedMs = Math.round(performance.now() - time); }
}
async function portFree(port) {
  return bounded(() => new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', error => error.code === 'EADDRINUSE' ? resolve(false) : reject(new Failure('PORT_CHECK_FAILED')));
    server.listen(port, '127.0.0.1', () => server.close(error => error ? reject(new Failure('PORT_CHECK_FAILED')) : resolve(true)));
  }), 3000, 'PORT_CHECK_TIMEOUT');
}
function safeDirectory(folder, fresh = false) {
  need(fs.realpathSync(ROOT) === ROOT, 'UNSAFE_OUTPUT_ROOT');
  need(folder.startsWith(ROOT + path.sep), 'UNSAFE_OUTPUT_PATH');
  const pieces = path.relative(ROOT, folder).split(path.sep);
  let at = ROOT;
  for (const piece of pieces) {
    at = path.join(at, piece);
    if (fs.existsSync(at)) {
      need(!(fresh && at === folder), 'PRIVATE_DIRECTORY_ALREADY_EXISTS');
      const stat = fs.lstatSync(at);
      need(stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(at) === at, 'UNSAFE_OUTPUT_DIRECTORY');
    } else fs.mkdirSync(at, { mode: 0o700 });
  }
}
const credential = () => { const value = `T1-${randomBytes(24).toString('base64url')}`; secrets.add(value); return value; };
function localUrl(route) {
  need(typeof route === 'string' && route.startsWith('/api/') && !route.includes('..') && !route.includes('\\'), 'UNSAFE_API_ROUTE');
  const url = new URL(route, API);
  need(url.origin === API && !url.username && !url.password && !url.hash, 'UNSAFE_API_TARGET');
  return url;
}
async function request(route, person, method = 'GET', body) {
  const url = localUrl(route);
  return gate(async () => {
    const response = await fetch(url, { method, redirect: 'error', cache: 'no-store',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
      headers: { ...(person?.token ? { authorization: `Bearer ${person.token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    httpStatuses[response.status] = (httpStatuses[response.status] ?? 0) + 1;
    let data = null;
    if (response.status !== 204) { try { data = await response.json(); } catch { throw new Failure('LOCAL_RESPONSE_NOT_JSON'); } }
    return { status: response.status, data };
  });
}
async function expect(route, person, status = 200, method = 'GET', body) {
  const answer = await request(route, person, method, body);
  need(answer.status === status, 'UNEXPECTED_API_STATUS');
  if (status >= 400) need(answer.data && equal(Object.keys(answer.data), ['error']), 'DENIAL_EXPOSED_RECORD');
  return answer.data;
}
const queryString = query => new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, String(v)])).toString();
const tasks = (person, query) => expect(`/api/tasks?${queryString(query)}`, person);
const context = person => expect('/api/tasks/context', person);
const getTask = async person => (await expect(`/api/tasks/${mainTask.id}`, person)).task;
async function hierarchy(person) {
  const directory = await expect('/api/tasks/admin/people', people.admin);
  const found = directory.employees.find(item => item.employee.id === person.id);
  need(Boolean(found), 'DIRECTORY_PERSON_MISSING');
  return found;
}
const hierarchyBody = saved => ({ expectedRevision: saved.revision, teamLeadId: saved.teamLead?.id ?? null,
  managerId: saved.manager?.id ?? null, higherManagerId: saved.higherManager?.id ?? null, hrAccess: saved.hrAccess });
const total = async table => { need([...MODULE_TABLES, ...CORE_TABLES, 'users', 'admin_account_audit'].includes(table), 'UNSAFE_TABLE'); return (await row(`select count(*)::int as n from ${table}`)).n; };

// SQL computes opaque row digests; report snapshots contain only table counts and fingerprints.
// Presence last_seen_at and authentication/session bookkeeping are deliberately not business data.
async function fingerprint(tables) {
  const result = [];
  for (const table of tables) {
    need([...MODULE_TABLES, ...CORE_TABLES, 'users', 'admin_account_audit'].includes(table), 'UNSAFE_TABLE');
    const expression = table === 'users' ? "to_jsonb(t) - 'last_seen_at'" : 'to_jsonb(t)';
    const values = await rows(`select md5((${expression})::text) as h from ${table} t order by h`);
    result.push({ table, rows: values.length, sha256: digest(values.map(value => value.h)) });
  }
  return result;
}
const moduleFingerprint = () => fingerprint(MODULE_TABLES);
const businessFingerprint = () => fingerprint([...MODULE_TABLES, 'admin_account_audit', 'users', ...CORE_TABLES]);
async function preserveCore() {
  need(equal(await fingerprint(['users']), baselineAccounts), 'CORE_ACCOUNT_CHANGED');
  need(equal(await fingerprint(CORE_TABLES), baselineCore), 'UNRELATED_CORE_DATA_CHANGED');
}

// Additional real authenticated sockets provide ping/pong ordering barriers, not fake events.
// They retain only counters. Browser CDP independently observes actual UI socket invalidations.
async function watch(record) {
  const observer = { socket: new WebSocket(WS), ready: false, closed: false, closing: false, pong: 0 };
  record.observer = observer;
  observer.socket.addEventListener('open', () => {
    if (stopping || controller.signal.aborted) { observer.closing = true; observer.socket.close(); return; }
    observer.socket.send(JSON.stringify({ t: 'auth', token: record.token }));
  });
  observer.socket.addEventListener('message', event => {
    try {
      const message = JSON.parse(String(event.data));
      if (message.t === 'ready') { observer.ready = message.userId === record.id; if (!observer.ready) record.socketErrors += 1; }
      if (message.t === 'pong') observer.pong += 1;
      if (message.t === 'tasks.changed') { record.wireChanges += 1; if (Object.keys(message).join(',') !== 't') record.payloadErrors += 1; }
    } catch { record.socketErrors += 1; }
  });
  observer.socket.addEventListener('close', () => { observer.closed = true; });
  observer.socket.addEventListener('error', () => { if (!stopping && !observer.closing && !(intentionalInactive && record.key === 'employee')) record.socketErrors += 1; });
  need(await wait(() => observer.ready && !observer.closed), 'OBSERVER_AUTH_FAILED');
}
async function closeObserver(record) {
  const observer = record.observer;
  if (!observer || observer.closed) return;
  observer.closing = true;
  const done = new Promise(resolve => observer.socket.addEventListener('close', resolve, { once: true }));
  observer.socket.close();
  await bounded(() => done, 5000, 'OBSERVER_CLOSE_TIMEOUT');
}
async function syncObservers() {
  for (const record of actors) {
    const observer = record.observer;
    if (intentionalInactive && record.key === 'employee' && observer?.closed) continue;
    need(observer?.ready && !observer.closed, 'OBSERVER_NOT_CONNECTED');
    const before = observer.pong;
    observer.socket.send(JSON.stringify({ t: 'ping' }));
    need(await wait(() => observer.pong > before, 5000), 'OBSERVER_BARRIER_TIMEOUT');
  }
}
const wireCounts = () => actors.map(record => record.wireChanges);
async function noChange(label, action) {
  await syncObservers();
  const before = await businessFingerprint();
  const signals = wireCounts();
  await action();
  await syncObservers();
  const after = await businessFingerprint();
  need(equal(before, after), 'DENIED_OR_NOOP_CHANGED_BUSINESS_DATA');
  need(equal(signals, wireCounts()), 'DENIED_OR_NOOP_SENT_TASK_EVENT');
  negativeBatches.push({ label, unchanged: true, noTaskInvalidation: true, before: digest(before), after: digest(after) });
}
// FAULT INJECTION, not a server denial: only one exact task request in one actor's page is
// answered with 404. The subsequent context GET is held BEFORE dispatch, then continued to the
// real API. No context/authority payload is fabricated. Deadlines/finally/teardown release holds.
// Request objects, headers, tokens and response bodies never enter the serializable ledger.
function faultError(fault) { fault.entry.errors += 1; counters.faultErrors += 1; }
function faultOperation(fault, action) {
  return bounded(action, 3000, 'FAULT_INTERCEPTION_TIMEOUT').catch(() => {
    faultError(fault); cancel('SYNTHETIC_INTERCEPTION_FAILED');
  });
}
function masked404(record, method) {
  need(!record.maskedFault && ['GET', 'PATCH'].includes(method), 'FAULT_ALREADY_ARMED_OR_BAD_METHOD');
  const entry = { id: method === 'GET' ? 'masked-task-read-404' : 'masked-task-write-404', kind: 'masked-404',
    evidenceClass: 'FAULT_INJECTION_NOT_SERVER_AUTHORITY', actor: record.key, endpoint: 'main-task', method,
    targetRequests: 0, responsesSent: 0, http404: 0, console404: 0, contextRequests: 0, contextReleases: 0,
    contextResponses: 0, clearedWhileContextPending: false, recoveredFromRealContext: false, timedOut: false, errors: 0, closed: false };
  const fault = { entry, record, taskPath: `/api/tasks/${mainTask.id}`, taskRequest: null, contextRequest: null };
  record.maskedFault = fault; activeMaskedFaults.add(fault); faultRecords.push(entry);
  fault.timer = setTimeout(() => {
    entry.timedOut = true; faultError(fault);
    void releaseMaskedContext(fault); cancel('SYNTHETIC_FAULT_DEADLINE');
  }, FAULT_HOLD_MS);
  return fault;
}
function interceptMasked404(record, req, url) {
  const fault = record.maskedFault;
  if (!fault || url.origin !== API || url.search) return false;
  const entry = fault.entry;
  if (url.pathname === fault.taskPath && req.method() !== 'OPTIONS') {
    // A retry or another concurrent request to this record is NOT covered by the one-shot fault.
    entry.targetRequests += 1;
    if (entry.targetRequests !== 1 || req.method() !== entry.method) { faultError(fault); return false; }
    fault.taskRequest = req; entry.responsesSent += 1;
    fault.reply = faultOperation(fault, () => req.respond({ status: 404, contentType: 'application/json',
      headers: { 'access-control-allow-origin': WEB, 'cache-control': 'no-store', 'x-teamtalk-synthetic-fault': entry.id },
      body: JSON.stringify({ error: { code: 'not_found', message: 'Synthetic fault injection: that task is unavailable.' } }) }));
    return true;
  }
  if (entry.responsesSent === 1 && url.pathname === '/api/tasks/context' && req.method() === 'GET') {
    entry.contextRequests += 1;
    if (entry.contextRequests !== 1) { faultError(fault); return false; }
    fault.contextRequest = req;
    return true;
  }
  return false;
}
function releaseMaskedContext(fault) {
  if (fault.contextRequest && !fault.contextWork) {
    fault.entry.contextReleases += 1;
    fault.contextWork = faultOperation(fault, () => fault.contextRequest.continue());
  }
  return fault.contextWork ?? Promise.resolve();
}
async function disposeMasked404(fault) {
  clearTimeout(fault.timer);
  await releaseMaskedContext(fault);
  if (fault.reply) await fault.reply;
  if (fault.record.maskedFault === fault) fault.record.maskedFault = null;
  activeMaskedFaults.delete(fault); fault.entry.closed = true;
}
function synthetic404Console(record, url, text) {
  const fault = record.maskedFault;
  // Budget ONE exact Chromium resource diagnostic for the already-intercepted request. An
  // identical extra diagnostic, JS console.error, different URL/status or genuine HTTP error fails.
  if (!fault?.taskRequest || fault.entry.responsesSent !== 1 || fault.entry.console404 !== 0 ||
    url.href !== `${API}${fault.taskPath}` || !/^Failed to load resource: the server responded with a status of 404(?: \(Not Found\))?$/.test(text)) return false;
  fault.entry.console404 += 1; record.syntheticConsole404 += 1; return true;
}
function isExpected401(record, url, status) {
  return intentionalInactive && record.key === 'employee' && status === 401 && url.origin === API &&
    (/^\/api\/tasks(?:\/(?:context|performance|[1-9][0-9]*))?$/.test(url.pathname) || ['/api/bootstrap', '/api/auth/me'].includes(url.pathname));
}
async function navigate(record, action) {
  record.navigating = true;
  try { return await gate(action); } finally { record.navigating = false; }
}
async function signIn(record) {
  const before = record.ready;
  await navigate(record, () => record.page.goto(WEB, { waitUntil: 'domcontentloaded' }));
  need(await sees(record, 'Sign in to'), 'SIGNIN_FORM_MISSING');
  need(await gate(() => record.page.$('select')) === null, 'LOGIN_HAS_ROLE_PICKER');
  await fill(record, 'Email', record.email); await fill(record, 'Password', record.password); await click(record, 'Sign in');
  need(await gate(() => ui.inWorkspace(record.page)) && await wait(() => record.ready > before), 'SIGNIN_OR_BROWSER_WS_FAILED');
  record.token = await gate(() => record.page.evaluate(() => localStorage.getItem('teamtalk.token')));
  need(typeof record.token === 'string' && record.token.length > 20, 'SESSION_NOT_PERSISTED'); secrets.add(record.token);
  const identity = await expect('/api/auth/me', record);
  need(identity.user.id === record.id && identity.user.role === (record.key === 'admin' ? 'admin' : 'member'), 'WRONG_REAL_ACCOUNT_ROLE');
  record.verifiedIdentity = true;
}
async function actor(key) {
  const isolated = await gate(() => browser.createBrowserContext());
  const record = { ...people[key], key, isolated, page: null, ready: 0, changed: 0, updated: 0, created: 0, wireChanges: 0,
    navigations: 0, navigating: false, pageErrors: 0, consoleErrors: 0, httpErrors: 0, networkErrors: 0, external: 0,
    socketErrors: 0, payloadErrors: 0, mediaRequests: 0, expected401: 0, cancelledReads: 0, networkFailures: [],
    syntheticHttp404: 0, syntheticConsole404: 0, maskedFault: null, lateDetail: null, lateDisposal: null,
    pending: new Set(), lastTaskActivity: performance.now(), lastList: null, themeColors: {} };
  actors.push(record);
  const page = record.page = await gate(() => isolated.newPage()); page.who = key;
  await gate(() => page.setViewport({ width: 1440, height: 1000 }));
  await gate(() => page.emulateTimezone('Asia/Calcutta'));
  await gate(() => page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]));
  await gate(() => isolated.overridePermissions(WEB, []));
  await gate(() => page.exposeFunction('__tasksDeniedMedia', () => { record.mediaRequests += 1; }));
  await gate(() => page.evaluateOnNewDocument(() => {
    const denied = () => { void window.__tasksDeniedMedia(); return Promise.reject(new DOMException('Media is outside this local task test.', 'NotAllowedError')); };
    if (navigator.mediaDevices) {
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: denied });
      Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { configurable: true, value: denied });
    }
    for (const name of ['getUserMedia', 'webkitGetUserMedia']) {
      Object.defineProperty(navigator, name, { configurable: true, value: (_constraints, _success, failure) => {
        void window.__tasksDeniedMedia(); failure?.(new DOMException('Media is outside this local task test.', 'NotAllowedError'));
      } });
    }
  }));
  page.on('pageerror', () => { record.pageErrors += 1; });
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) record.navigations += 1; });
  page.on('console', message => {
    if (message.type() !== 'error') return;
    let url; try { url = new URL(message.location().url); } catch { /* no raw location retained */ }
    const text = message.text(); // examined in memory only, never saved or printed
    if (url && isExpected401(record, url, 401) && /^Failed to load resource: the server responded with a status of 401\b/.test(text)) { record.expected401 += 1; return; }
    if (url && message.args().length === 0 && synthetic404Console(record, url, text)) return;
    // No blanket restart exception: transport/JS/server console errors still fail this run.
    record.consoleErrors += 1;
  });
  await gate(() => page.setRequestInterception(true));
  page.on('request', req => {
    let url; try { url = new URL(req.url()); } catch { record.networkErrors += 1; void req.abort().catch(() => undefined); return; }
    const allowed = [WEB, API].includes(url.origin) || ['data:', 'blob:', 'about:'].includes(url.protocol);
    if (!allowed) { record.external += 1; void req.abort('blockedbyclient').catch(() => undefined); return; }
    if (url.origin === API && url.pathname.startsWith('/api/tasks')) {
      record.pending.add(req); record.lastTaskActivity = performance.now();
      if (req.method() === 'GET' && url.pathname === '/api/tasks') record.lastList = Object.fromEntries(url.searchParams);
    }
    if (interceptMasked404(record, req, url)) return;
    void req.continue().catch(() => { if (!stopping) record.networkErrors += 1; });
  });
  page.on('requestfinished', req => { if (record.pending.delete(req)) record.lastTaskActivity = performance.now(); });
  page.on('response', response => {
    const fault = record.maskedFault;
    if (fault?.contextRequest === response.request()) {
      fault.entry.contextResponses += 1;
      if (response.status() !== 200) faultError(fault);
    }
    if (response.status() < 400) return;
    let url; try { url = new URL(response.url()); } catch { record.httpErrors += 1; return; }
    if (isExpected401(record, url, response.status())) return;
    if (fault?.taskRequest === response.request() && response.status() === 404 && fault.entry.http404 === 0 &&
      response.headers()['x-teamtalk-synthetic-fault'] === fault.entry.id) {
      fault.entry.http404 += 1; record.syntheticHttp404 += 1; return;
    }
    record.httpErrors += 1;
  });
  page.on('requestfailed', req => {
    record.pending.delete(req);
    let url; try { url = new URL(req.url()); } catch { record.networkErrors += 1; return; }
    const error = req.failure()?.errorText;
    // A cancelled read can abort its CORS preflight before the GET is sent. Classify ONLY the
    // GET/GET-preflight lifecycle; cancelled mutation requests remain failures.
    const readRequest = req.method() === 'GET' || req.method() === 'OPTIONS' && req.headers()['access-control-request-method'] === 'GET';
    if (error === 'net::ERR_ABORTED' && readRequest && (url.origin === API && url.pathname.startsWith('/api/tasks') || record.navigating)) { record.cancelledReads += 1; return; }
    if (!stopping) {
      record.networkErrors += 1;
      const method = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(req.method()) ? req.method() : 'OTHER';
      const endpoint = url.origin !== API ? 'non-api' : /^\/api\/tasks\/admin\/people\/\d+\/hierarchy$/.test(url.pathname) ? 'task-hierarchy'
        : /^\/api\/tasks\/\d+\/progress$/.test(url.pathname) ? 'task-progress'
          : /^\/api\/tasks\/\d+\/evaluation$/.test(url.pathname) ? 'task-evaluation'
            : /^\/api\/tasks(?:\/\d+)?\/?$/.test(url.pathname) ? 'task-record'
              : url.pathname.startsWith('/api/tasks') ? 'task-read' : /^\/api\/admin\/users\/\d+$/.test(url.pathname) ? 'account-status' : 'other-api';
      record.networkFailures.push({ method, endpoint, code: ['net::ERR_ABORTED', 'net::ERR_FAILED', 'net::ERR_CONNECTION_RESET', 'net::ERR_CONNECTION_CLOSED'].includes(error) ? error : 'other-network-error' });
    }
  });
  const cdp = await gate(() => page.createCDPSession());
  await gate(() => cdp.send('Network.enable'));
  cdp.on('Network.webSocketCreated', event => { if (event.url !== WS) record.external += 1; });
  cdp.on('Network.webSocketFrameReceived', event => {
    try {
      const message = JSON.parse(event.response.payloadData);
      if (message.t === 'ready') { record.ready += 1; if (message.userId !== record.id) record.socketErrors += 1; }
      if (message.t === 'user.updated') record.updated += 1;
      if (message.t === 'user.created') record.created += 1;
      if (message.t === 'tasks.changed') { record.changed += 1; if (Object.keys(message).join(',') !== 't') record.payloadErrors += 1; }
      if (['ready', 'user.updated', 'user.created', 'tasks.changed'].includes(message.t)) record.lastTaskActivity = performance.now();
    } catch { record.payloadErrors += 1; }
  });
  await signIn(record); await watch(record);
  people[key] = record;
  return record;
}
async function quiet(records = actors) {
  need(await wait(() => records.every(record => record.pending.size === 0 && performance.now() - record.lastTaskActivity >= 300)), 'TASK_READS_DID_NOT_SETTLE');
}
async function closeDetails(record) {
  if (await has(record, 'Close task')) await click(record, 'Close task');
}
async function navTasks(record) {
  await closeDetails(record);
  if (!await has(record, 'Task Management')) await click(record, 'Open the list of conversations');
  await click(record, 'Task Management');
  need(await until(record, () => location.pathname === '/tasks' && document.querySelector('main h1')?.textContent.trim() === 'Task management'), 'TASK_NAVIGATION_FAILED');
  need(await until(record, () => !!document.querySelector('[role="tablist"][aria-label="Task management sections"]')), 'TASK_CONTEXT_NOT_READY');
  await quiet([record]);
}
async function tab(record, label) {
  await closeDetails(record); await click(record, label);
  need(await until(record, text => [...document.querySelectorAll('[role="tablist"][aria-label="Task management sections"] [role="tab"]')].some(node => node.textContent.trim() === text && node.getAttribute('aria-selected') === 'true'), label), 'TASK_TAB_NOT_SELECTED');
  await quiet([record]);
}
async function list(record, label) {
  await tab(record, label); await click(record, 'Task list');
  need(await sees(record, 'Summary covers all matches, not just this page.'), 'TASK_LIST_NOT_READY');
  await quiet([record]);
}
async function resetFilters(record, query = '') {
  await choose(record, 'Status filter', 'All statuses');
  if (await gate(() => ui.hasField(record.page, 'Employee filter'))) await choose(record, 'Employee filter', 'All employees in this scope');
  await fill(record, 'Search tasks', query); await click(record, 'Search tasks'); await quiet([record]);
}
async function openTask(record, label, title = REVISED_TITLE) {
  await list(record, label); await resetFilters(record, title);
  await click(record, `Open task: ${title}`);
  need(await sees(record, title) && await has(record, 'Close task'), 'TASK_DETAILS_NOT_OPEN');
  await quiet([record]);
}
const detailTitle = (record, title) => until(record, expected =>
  document.querySelector('[role="region"][aria-label="Task details content"] h3')?.textContent.trim() === expected, title);

// Select by the stable tablist label and tab text. IDs are inspected only as live ARIA references,
// never baked into selectors: shared Tabs may generate them or receive an idPrefix/panelId.
function tabState(label) {
  const lists = [...document.querySelectorAll('[role="tablist"]')].filter(node => node.getAttribute('aria-label') === label);
  if (lists.length !== 1) return null;
  const tabs = [...lists[0].querySelectorAll('[role="tab"]')];
  const selected = tabs.filter(node => node.getAttribute('aria-selected') === 'true');
  const stops = tabs.filter(node => node.tabIndex === 0);
  const current = selected[0], control = current?.getAttribute('aria-controls');
  const panel = control && document.getElementById(control);
  const uniqueId = id => id && [...document.querySelectorAll('[id]')].filter(node => node.id === id).length === 1;
  return { labels: tabs.map(node => node.textContent.trim()), selected: tabs.indexOf(current), focused: tabs.indexOf(document.activeElement),
    oneSelectedStop: selected.length === 1 && stops.length === 1 && stops[0] === current && tabs.every(node => node === current || node.tabIndex === -1),
    linkedPanel: Boolean(uniqueId(current?.id) && uniqueId(control) && panel?.isConnected && panel.getAttribute('role') === 'tabpanel' &&
      panel.getAttribute('aria-labelledby') === current.id && panel.getBoundingClientRect().width > 0 && panel.getBoundingClientRect().height > 0 &&
      getComputedStyle(panel).visibility !== 'hidden' && !panel.closest('[hidden],[aria-hidden="true"]')) };
}
async function keyboardTabs(record, label, labels) {
  const state = () => gate(() => record.page.evaluate(tabState, label));
  const assertSelected = async index => {
    need(await wait(async () => {
      const value = await state();
      return value && equal(value.labels, labels) && value.oneSelectedStop && value.linkedPanel && value.selected === index && value.focused === index;
    }), 'TAB_ROVING_FOCUS_OR_PANEL_LINK_WRONG');
  };
  need(await gate(() => record.page.evaluate((listLabel, first) => {
    const list = [...document.querySelectorAll('[role="tablist"]')].find(node => node.getAttribute('aria-label') === listLabel);
    const selected = [...(list?.querySelectorAll('[role="tab"]') ?? [])].find(node => node.textContent.trim() === first);
    selected?.focus(); return Boolean(selected && document.activeElement === selected);
  }, label, labels[0])), 'KEYBOARD_START_TAB_MISSING');
  await assertSelected(0);
  const shiftTab = async () => {
    await gate(() => record.page.keyboard.down('Shift'));
    try { await gate(() => record.page.keyboard.press('Tab')); }
    finally { await gate(() => record.page.keyboard.up('Shift')); }
  };
  // A genuine Tab entry/exit must skip every unselected tab, not merely look correct in the DOM.
  await shiftTab(); need((await state())?.focused === -1, 'SHIFT_TAB_DID_NOT_LEAVE_STRIP');
  await gate(() => record.page.keyboard.press('Tab')); await assertSelected(0);
  const moves = [];
  for (const [key, index] of [['ArrowLeft', labels.length - 1], ['ArrowRight', 0], ['ArrowRight', 1], ['ArrowLeft', 0], ['End', labels.length - 1], ['Home', 0]]) {
    await gate(() => record.page.keyboard.press(key));
    need(await wait(async () => (await state())?.focused === index), 'TAB_ARROW_OR_HOME_END_DID_NOT_MOVE_FOCUS');
    const manual = (await state()).selected !== index;
    // Both valid activation models are accepted; manual activation MUST use a real Enter key.
    if (manual) await gate(() => record.page.keyboard.press('Enter'));
    await quiet([record]); await assertSelected(index);
    moves.push({ key, selected: labels[index], activation: manual ? 'manual-Enter' : 'automatic' });
  }
  await gate(() => record.page.keyboard.press('Tab')); need((await state())?.focused === -1, 'TAB_DID_NOT_SKIP_UNSELECTED_TABS');
  await shiftTab(); await assertSelected(0);
  (evidence.keyboardTabs ??= []).push({ actor: record.key, tablist: label, moves, oneSelectedTabStop: true, tabEntryAndExit: true, liveReciprocalPanelLinks: true });
}

async function masked404ClearsSnapshot(method) {
  const record = people.manager;
  await openTask(record, 'Team tasks');
  need(await detailTitle(record, REVISED_TITLE), 'FAULT_BASELINE_DETAIL_NOT_POPULATED');
  const original = await getTask(record);
  if (method === 'GET') await closeDetails(record);
  else { await click(record, 'Edit task details'); await choose(record, 'Priority', 'High'); }
  await quiet([record]);
  need(await until(record, title => document.querySelector('main')?.textContent.includes(title) &&
    !!document.querySelector('dl[aria-label="Summary of matching tasks"]'), REVISED_TITLE), 'FAULT_BASELINE_PARENT_NOT_POPULATED');
  const fault = masked404(record, method);
  try {
    await noChange(`fault-injection-${method === 'GET' ? 'read' : 'write'}-404-not-server-authority`, async () => {
      await click(record, method === 'GET' ? `Open task: ${REVISED_TITLE}` : 'Save task details');
      need(await wait(() => fault.entry.http404 === 1 && fault.entry.console404 === 1 && fault.entry.contextRequests === 1), 'MASKED_404_DID_NOT_REVALIDATE_CONTEXT');
      need(fault.entry.contextReleases === 0 && fault.entry.contextResponses === 0, 'FAULT_CONTEXT_NOT_HELD');
      need(await until(record, forbidden => {
        const main = document.querySelector('main');
        const fields = [...(main?.querySelectorAll('input,textarea,select') ?? [])].map(node => node.value).join('\n');
        return Boolean(main && !document.querySelector('[role="dialog"]') &&
          !main.querySelector('[role="tablist"][aria-label="Task management sections"]') &&
          !main.querySelector('dl[aria-label="Summary of matching tasks"],ul[aria-label="Employee task counts and manual ratings"]') &&
          !forbidden.some(text => main.textContent.includes(text) || fields.includes(text)));
      }, [REVISED_TITLE, original.description, people.employee.name]), 'MASKED_404_LEFT_OLD_DETAIL_OR_PARENT_SNAPSHOT');
      fault.entry.clearedWhileContextPending = true;
      await gate(() => releaseMaskedContext(fault));
      await quiet([record]);
      need(fault.entry.contextResponses === 1 && await has(record, 'Team tasks') && await sees(record, REVISED_TITLE), 'REAL_CONTEXT_RECOVERY_FAILED');
      need(equal(await getTask(record), original), 'SYNTHETIC_404_CHANGED_REAL_TASK');
      fault.entry.recoveredFromRealContext = true;
    });
  } finally { await disposeMasked404(fault); }
  await openTask(record, 'Team tasks');
  need(await detailTitle(record, REVISED_TITLE), 'FRESH_DETAIL_AFTER_SYNTHETIC_404_MISSING');
}

// FAULT INJECTION: one genuine successful detail response is buffered in page memory, marked
// with synthetic stale text, and returned late to its ORIGINAL fetch caller. This deliberately
// outlives native abort so client ownership/abort guards are exercised, not just Chrome cancelling
// a held request. It is NOT transport-latency or server-revocation proof. No other fetch is changed.
async function armLateDetail(record) {
  need(!record.lateDetail, 'LATE_DETAIL_ALREADY_ARMED');
  const entry = { id: 'late-detail-across-refresh', kind: 'delayed-detail-body', evidenceClass: 'FAULT_INJECTION_NOT_SERVER_AUTHORITY',
    actor: record.key, endpoint: 'main-task', method: 'GET', heldBeforeRealChange: false, crossedRealInvalidation: false,
    staleAbsenceVerified: false, closed: false };
  record.lateDetail = entry; record.lateDisposal = null; faultRecords.push(entry);
  await gate(() => record.page.evaluate(({ target, taskId, title, description, maxMs }) => {
    if (window.__tasksLateDetailProbe) throw new Error('LATE_DETAIL_ALREADY_ARMED');
    const nativeFetch = window.fetch;
    const state = { matched: 0, ready: 0, released: 0, delivered: 0, abortedAtRelease: false, staleRendered: false, timedOut: false, errors: 0 };
    let releaseHold, signal, timer;
    const hold = new Promise(resolve => { releaseHold = resolve; });
    const containsMarker = text => typeof text === 'string' && (text.includes(title) || text.includes(description));
    const scan = () => {
      if (containsMarker(document.body.textContent) || [...document.querySelectorAll('input,textarea')].some(node => containsMarker(node.value))) state.staleRendered = true;
    };
    const observer = new MutationObserver(changes => {
      scan();
      // Include removed/short-lived nodes and previous character data, not only the final DOM.
      if (changes.some(change => containsMarker(change.oldValue) || containsMarker(change.target.textContent) ||
        [...change.addedNodes].some(node => containsMarker(node.textContent)))) state.staleRendered = true;
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, characterDataOldValue: true, attributes: true });
    const snapshot = () => { scan(); return { ...state, fetchRestored: window.fetch === nativeFetch }; };
    const release = () => {
      if (state.released) return;
      state.released = 1; state.abortedAtRelease = signal?.aborted === true; releaseHold();
    };
    const interceptedFetch = async function(input, options) {
      const url = input instanceof Request ? input.url : String(input);
      const method = options?.method ?? (input instanceof Request ? input.method : 'GET');
      if (state.matched || url !== target || method.toUpperCase() !== 'GET') return nativeFetch.call(window, input, options);
      state.matched = 1; signal = options?.signal ?? (input instanceof Request ? input.signal : undefined);
      window.fetch = nativeFetch; // One shot: new context/detail reads use the untouched fetch.
      try {
        const response = await nativeFetch.call(window, input, options);
        if (response.status !== 200) { state.errors += 1; return response; } // never hide a real HTTP error
        const data = await response.json();
        if (data?.task?.id !== taskId) throw new Error('LATE_DETAIL_WRONG_RECORD');
        const body = JSON.stringify({ ...data, task: { ...data.task, title, description } });
        state.ready = 1;
        await hold;
        state.delivered = 1;
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
      } catch (error) { state.errors += 1; throw error; }
    };
    window.fetch = interceptedFetch;
    timer = setTimeout(() => { state.timedOut = true; release(); }, maxMs);
    window.__tasksLateDetailProbe = { snapshot, release, dispose: () => {
      clearTimeout(timer); if (window.fetch === interceptedFetch) window.fetch = nativeFetch;
      release(); observer.disconnect(); const result = snapshot(); delete window.__tasksLateDetailProbe; return result;
    } };
  }, { target: `${API}/api/tasks/${mainTask.id}`, taskId: mainTask.id, title: LATE_TITLE, description: LATE_DESCRIPTION, maxMs: FAULT_HOLD_MS }));
  return entry;
}
async function disposeLateDetail(record) {
  if (record.lateDisposal) return record.lateDisposal;
  if (!record.lateDetail) return;
  const entry = record.lateDetail;
  // A watchdog can overlap a journey finally with stop(); dispose the page probe exactly once.
  record.lateDisposal = (async () => {
    try {
      const state = await bounded(() => record.page.evaluate(() => window.__tasksLateDetailProbe?.dispose() ?? null), 3000, 'LATE_DETAIL_CLEANUP_TIMEOUT');
      need(Boolean(state), 'LATE_DETAIL_PROBE_MISSING');
      Object.assign(entry, state, { closed: true });
      if (state.errors || state.timedOut || state.staleRendered || !state.fetchRestored) counters.faultErrors += 1;
    } finally { record.lateDetail = null; }
  })();
  return record.lateDisposal;
}
async function releaseLateDetail(record) {
  const entry = record.lateDetail;
  need(Boolean(entry?.heldBeforeRealChange), 'LATE_DETAIL_WAS_NOT_HELD');
  await gate(() => record.page.evaluate(() => window.__tasksLateDetailProbe.release()));
  need(await until(record, () => window.__tasksLateDetailProbe?.snapshot().delivered === 1), 'LATE_DETAIL_NOT_DELIVERED');
  await quiet([record]);
  // The observer also catches transient insertion; this bounded dwell lets the old promise drain.
  need(await gate(() => ui.staysWithout(record.page, LATE_TITLE, 750)), 'LATE_DETAIL_RENDERED_AFTER_REFRESH');
  const state = await gate(() => record.page.evaluate(() => window.__tasksLateDetailProbe.snapshot()));
  need(state.matched === 1 && state.ready === 1 && state.released === 1 && state.delivered === 1 && state.abortedAtRelease &&
    !state.staleRendered && !state.timedOut && state.errors === 0 && state.fetchRestored, 'LATE_DETAIL_OWNERSHIP_OR_DEADLINE_FAILED');
  need(await sees(record, REVISED_TITLE), 'LATE_DETAIL_DISPLACED_CURRENT_TASK');
  entry.staleAbsenceVerified = true;
}

async function selectedAdmin(person) {
  const admin = people.admin;
  await tab(admin, 'Reporting administration');
  await choose(admin, 'Existing employee', person.name);
  need(await until(admin, name => document.querySelector('section[aria-label="Selected employee account"]')?.textContent.includes(name), person.name), 'ADMIN_EMPLOYEE_NOT_SELECTED');
}
async function selectionPreserved(person) {
  const admin = people.admin;
  await quiet([admin]);
  // Intentionally do NOT reselect here: the parent owns preservation across access refresh.
  need(await until(admin, id => [...document.querySelectorAll('label')].some(label => label.querySelector('span')?.textContent.trim() === 'Existing employee' && label.querySelector('select')?.value === String(id)), person.id), 'ADMIN_SELECTION_LOST_ON_REFRESH');
  need(await until(admin, name => document.querySelector('section[aria-label="Selected employee account"]')?.textContent.includes(name), person.name), 'ADMIN_SAVED_EMPLOYEE_MISSING');
}
async function saveReporting(person, changes) {
  const before = await hierarchy(person);
  for (const [field, label] of [['teamLeadId', 'Team Lead'], ['managerId', 'Manager'], ['higherManagerId', 'Higher Manager']]) {
    if (field in changes) await choose(people.admin, label, changes[field] === null ? 'Unassigned' : Object.values(people).find(p => p.id === changes[field]).name);
  }
  if ('hrAccess' in changes) {
    const checked = await gate(() => ui.isTicked(people.admin.page, HR_CHECKBOX));
    if (checked !== changes.hrAccess) await gate(() => ui.tick(people.admin.page, HR_CHECKBOX));
  }
  await click(people.admin, 'Save reporting and HR access');
  need(await wait(async () => (await hierarchy(person)).revision === before.revision + 1), 'HIERARCHY_NOT_SAVED');
  const saved = await hierarchy(person);
  const expected = { ...hierarchyBody(before), ...changes, expectedRevision: before.revision + 1 };
  need(equal(hierarchyBody(saved), expected), 'HIERARCHY_SAVED_WRONG_VALUES');
  await syncObservers(); await quiet(); await selectionPreserved(person);
  return saved;
}
async function checkHierarchyUi(record, expectedNames) {
  need(await until(record, names => {
    const cards = [...document.querySelectorAll('dl[aria-label="Explicit reporting assignments"] > div')];
    return cards.length === 3 && cards.every((card, i) => card.querySelector('dd')?.textContent.includes(names[i]));
  }, expectedNames), 'HIERARCHY_CARDS_INCORRECT');
}
async function uiListMatches(record, query) {
  await quiet([record]);
  const data = await tasks(record, query);
  const ids = await rows(`select w.id,w.status,w.due_at,e.rating from work_tasks w left join task_evaluations e on e.task_id=w.id where w.assignee_id = any($1::bigint[])
    and ($2::text is null or w.status=$2) and ($3::bigint is null or w.assignee_id=$3)
    and ($4::text is null or strpos(lower(w.title || chr(10) || w.description),lower($4))>0) order by w.id desc`,
  [query.scope === 'mine' ? [record.id] : query.scope === 'team' ? [people.employee.id] : Object.values(people).map(p => p.id), query.status || null, query.assigneeId || null, query.q || null]);
  const pageIds = ids.filter(item => !query.before || item.id < query.before).slice(0, query.limit ?? 25).map(item => item.id);
  need(data.total === ids.length && data.summary.total === ids.length && equal(data.tasks.map(task => task.id), pageIds), 'API_PAGE_OR_SCOPE_DIFFERS_FROM_DB');
  const ratings = ids.filter(item => item.rating !== null).map(item => item.rating);
  const expectedSummary = { total: ids.length, todo: ids.filter(item => item.status === 'todo').length,
    inProgress: ids.filter(item => item.status === 'in_progress').length, blocked: ids.filter(item => item.status === 'blocked').length,
    done: ids.filter(item => item.status === 'done').length, overdue: ids.filter(item => item.status !== 'done' && item.due_at && item.due_at.getTime() < Date.now()).length,
    reviewed: ratings.length, averageRating: ratings.length ? ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length : null };
  need(Object.entries(expectedSummary).every(([key, value]) => data.summary[key] === value), 'FILTERED_SUMMARY_DIFFERS_FROM_DB');
  need(await until(record, expected => {
    const ids = [...document.querySelectorAll('main article[aria-labelledby^="task-title-"]')].map(card => Number(card.getAttribute('aria-labelledby').replace('task-title-', '')));
    return JSON.stringify(ids) === JSON.stringify(expected);
  }, pageIds), 'UI_PAGE_DIFFERS_FROM_API');
  const displayed = `${data.total} matching ${data.total === 1 ? 'task' : 'tasks'} · ${pageIds.length} on this page.`;
  need(await sees(record, displayed), 'UI_PAGE_COUNTS_INCORRECT');
  const expectedQuery = Object.fromEntries(new URLSearchParams(queryString({ ...query, limit: query.limit ?? 25 })));
  need(record.lastList && equal(Object.keys(record.lastList).sort(), Object.keys(expectedQuery).sort()) &&
    Object.entries(expectedQuery).every(([key, value]) => record.lastList[key] === value), 'BROWSER_DID_NOT_REQUEST_FILTERED_API');
  need(await until(record, summary => {
    const values = Object.fromEntries([...document.querySelectorAll('dl[aria-label="Summary of matching tasks"] > div')].map(node => [node.querySelector('dt')?.textContent.trim(), node.querySelector('dd')?.textContent.trim()]));
    const rating = summary.averageRating === null ? 'Not reviewed' : `${summary.averageRating.toFixed(1)} / 5`;
    return values.Tasks === String(summary.total) && values['Manual reviews'] === String(summary.reviewed) && values.Done === String(summary.done) &&
      values['In progress'] === String(summary.inProgress) && values.Blocked === String(summary.blocked) && values.Overdue === String(summary.overdue) &&
      document.querySelector('dl[aria-label="Summary of matching tasks"]')?.textContent.includes(`Average: ${rating}`);
  }, data.summary), 'UI_SUMMARY_DIFFERS_FROM_API');
  return data;
}
async function performanceMatches(record, scope, label) {
  await tab(record, label); await click(record, 'Performance & reviews');
  need(await sees(record, 'No automatic productivity score or employee ranking is calculated.'), 'MANUAL_PERFORMANCE_DISCLOSURE_MISSING');
  const data = await expect(`/api/tasks/performance?scope=${scope}&limit=25`, record);
  const expectedIds = scope === 'mine' ? [record.id] : scope === 'team' ? [people.employee.id] : Object.values(people).map(p => p.id);
  need(data.total === expectedIds.length && data.employees.length === expectedIds.length && new Set(data.employees.map(item => item.employee.id)).size === expectedIds.length, 'PERFORMANCE_SCOPE_COUNT_WRONG');
  need(await until(record, count => document.querySelectorAll('ul[aria-label="Employee task counts and manual ratings"] > li').length === count, expectedIds.length), 'PERFORMANCE_UI_COUNT_WRONG');
  for (const item of data.employees) {
    const truth = await row(`select count(w.id)::int as total, count(w.id) filter(where w.status='done')::int as done,
      count(e.id)::int as reviewed, avg(e.rating)::float8 as rating from work_tasks w left join task_evaluations e on e.task_id=w.id where w.assignee_id=$1`, [item.employee.id]);
    need(expectedIds.includes(item.employee.id) && item.total === truth.total && item.done === truth.done && item.reviewed === truth.reviewed && item.averageRating === truth.rating, 'PERFORMANCE_DIFFERS_FROM_DATABASE');
    need(await until(record, expected => {
      const node = [...document.querySelectorAll('ul[aria-label="Employee task counts and manual ratings"] > li')].find(node => node.querySelector('p.font-semibold')?.textContent === expected.name);
      if (!node) return false;
      const total = [...node.querySelectorAll('dl > div')].find(value => value.querySelector('dt')?.textContent === 'Tasks')?.querySelector('dd')?.textContent;
      return total === String(expected.total) && node.textContent.includes(expected.rating) && node.textContent.includes(`${expected.reviewed} manually reviewed`);
    }, { name: item.employee.name, total: truth.total, reviewed: truth.reviewed, rating: truth.rating === null ? 'Not reviewed' : `${truth.rating.toFixed(1)} / 5` }), 'PERFORMANCE_UI_DIFFERS_FROM_DATABASE');
  }
  await quiet([record]); return data;
}
async function theme(record, mode, width) {
  await closeDetails(record);
  await gate(() => record.page.setViewport({ width: 1440, height: 1000 }));
  // The sidebar is replaced at the responsive breakpoint; do not capture a stale menu handle.
  need(await until(record, () => innerWidth === 1440 && Boolean(document.querySelector('nav[aria-label="Conversations"]')) && !document.querySelector('[aria-label="List of conversations"]')), 'DESKTOP_BREAKPOINT_NOT_READY');
  await gate(() => record.page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); }));
  await gate(() => ui.clickLike(record.page, 'account menu'));
  await click(record, mode === 'dark' ? 'Dark' : 'Light');
  need(await until(record, dark => document.documentElement.classList.contains('dark') === dark && getComputedStyle(document.documentElement).colorScheme === (dark ? 'dark' : 'light'), mode === 'dark'), 'ACTUAL_THEME_NOT_APPLIED');
  await gate(() => record.page.keyboard.press('Escape'));
  const color = await gate(() => record.page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()));
  need(Boolean(color), 'THEME_COLOR_MISSING'); record.themeColors[mode] = color;
  if (mode === 'dark') need(record.themeColors.light && color !== record.themeColors.light, 'DARK_THEME_DID_NOT_CHANGE_COLORS');
  await gate(() => record.page.setViewport({ width, height: width === 390 ? 844 : 1000 }));
  need(await until(record, wanted => innerWidth === wanted && (wanted < 768
    ? !document.querySelector('nav[aria-label="Conversations"]') && Boolean(document.querySelector('button[aria-label="Open the list of conversations"]'))
    : Boolean(document.querySelector('nav[aria-label="Conversations"]'))), width), 'CAPTURE_BREAKPOINT_NOT_READY');
  await gate(() => record.page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); }));
}
function safeAxe(report) {
  // Keep the full helper report (all default rules, all severities and unresolved results),
  // redacting selector attribute values, fixture identities and secrets rather than waiving rules.
  const scrub = value => {
    let result = String(value);
    for (const secret of secrets) result = result.split(secret).join('[redacted]');
    for (const person of Object.values(people)) result = result.split(person.name).join('[fixture]').split(person.email).join('[fixture-email]');
    return result.replace(/\[[^\]\n]*=[^\]\n]*\]/g, '[attribute-redacted]').replace(/(?:https?|wss?):\/\/[^\s)]+/g, '[url-redacted]');
  };
  return { serious: report.serious.map(scrub), lesser: report.lesser.map(scrub), undecided: report.undecided.map(scrub),
    settled: report.settled, dimmed: report.dimmed, hidden: report.hidden };
}
async function audit(record, view, width, mode) {
  const label = `${view}-${width}-${mode}`;
  need(record.verifiedIdentity && new URL(record.page.url()).origin === WEB, 'UNSAFE_CAPTURE_CONTEXT');
  need(await until(record, expected => innerWidth === expected.width && document.documentElement.classList.contains('dark') === (expected.mode === 'dark') && getComputedStyle(document.documentElement).colorScheme === expected.mode, { width, mode }), 'AUDIT_THEME_OR_WIDTH_WRONG');
  await gate(() => record.page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(document.getAnimations().filter(animation => animation.playState === 'running' && Number.isFinite(animation.effect?.getComputedTiming().iterations)).map(animation => animation.finished.catch(() => undefined)));
  }));
  let keyboardScrollVerified = false;
  if (view === 'task-details' && width === 390) {
    const close = await gate(() => record.page.$('[role="dialog"] button[aria-label="Close"]'));
    need(Boolean(close), 'TASK_DETAILS_CLOSE_MISSING');
    await gate(() => close.focus());
    await gate(() => record.page.keyboard.press('Tab'));
    need(await gate(() => record.page.evaluate(() => document.activeElement?.getAttribute('aria-label') === 'Task details content')), 'SCROLL_BODY_NOT_KEYBOARD_REACHABLE');
    need(await gate(() => record.page.evaluate(() => { const node = document.activeElement; return node.scrollHeight > node.clientHeight; })), 'PHONE_DETAIL_OVERFLOW_FIXTURE_MISSING');
    await gate(() => record.page.keyboard.press('PageDown'));
    need(await until(record, () => document.querySelector('[aria-label="Task details content"]')?.scrollTop > 0), 'KEYBOARD_DID_NOT_SCROLL_DETAILS');
    await gate(() => record.page.keyboard.press('Home'));
    need(await until(record, () => document.querySelector('[aria-label="Task details content"]')?.scrollTop === 0), 'KEYBOARD_DID_NOT_RETURN_TO_TOP');
    keyboardScrollVerified = true;
  }
  const raw = await gate(() => ui.axeReport(record.page));
  accessibility.push({ label, view, width, theme: mode, themeVerified: true, keyboardScrollVerified, fullAxeReport: safeAxe(raw), violationsWaived: 0 });
  const overflow = await gate(() => ui.sideways(record.page));
  let mask;
  try {
    // Install and verify masking BEFORE any screenshot, including a failing accessibility audit.
    mask = await gate(() => record.page.addStyleTag({ content: 'input,textarea,select,code,pre,[contenteditable],[data-mid]{visibility:hidden!important}' }));
    need(await gate(() => record.page.evaluate(() => [...document.querySelectorAll('input,textarea,select,code,pre,[contenteditable],[data-mid]')].every(node => getComputedStyle(node).visibility === 'hidden'))), 'CAPTURE_MASK_NOT_APPLIED');
    const filename = `${label}.png`;
    await gate(() => record.page.screenshot({ path: path.join(shots, filename), fullPage: false }));
    need((fs.statSync(path.join(shots, filename)).mode & 0o077) === 0, 'CAPTURE_PERMISSIONS_NOT_PRIVATE');
    captures.push({ label, actor: record.key, filename, inputsCodeAndMessagesHidden: true });
  } catch (error) { counters.captureErrors += 1; throw error; }
  finally { if (mask) await mask.evaluate(node => node.remove()).catch(() => undefined); }
  need(raw.serious.length === 0 && raw.lesser.length === 0 && raw.undecided.length === 0, 'ACCESSIBILITY_AUDIT_FAILED');
  need(overflow.length === 0, 'TASK_VIEW_HORIZONTAL_OVERFLOW');
}

async function buildProduction() {
  buildResult = 'running';
  let output = '', overflow = false;
  const saveOutput = chunk => {
    const text = chunk.toString();
    if (text.includes('[guard] blocked')) counters.buildGuardBlocked += 1;
    if (output.length < 2_000_000) output += text; else overflow = true;
  };
  // No inherited NODE_OPTIONS, VITE target, provider, proxy, or database environment.
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: path.join(dir, 'tmp'), NODE_ENV: 'production',
    VITE_API_URL: API, VITE_WS_URL: WS, NO_COLOR: '1' };
  building = spawn(process.execPath, ['--import', path.join(ROOT, 'e2e/guard.mjs'), path.join(ROOT, 'frontend/node_modules/vite/bin/vite.js'), 'build', '--outDir', dist],
    { cwd: path.join(ROOT, 'frontend'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  building.stdout.on('data', saveOutput); building.stderr.on('data', saveOutput);
  buildDone = new Promise(resolve => { building.once('error', () => resolve(-1)); building.once('close', code => resolve(code)); });
  const abortBuild = () => { building?.kill('SIGTERM'); };
  controller.signal.addEventListener('abort', abortBuild, { once: true });
  let status;
  try { status = await gate(() => buildDone); }
  finally {
    controller.signal.removeEventListener('abort', abortBuild);
    buildResult = status === 0 ? 'passed' : 'failed';
    if (status !== 0) {
      building?.kill('SIGTERM');
      fs.writeFileSync(path.join(dir, 'build-diagnostics.log'), output + (overflow ? '\n[diagnostics truncated]\n' : ''), { flag: 'wx', mode: 0o600 });
    }
  }
  need(status === 0 && counters.buildGuardBlocked === 0 && !output.includes('[guard] blocked'), 'PRODUCTION_BUILD_FAILED');
  const index = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
  need(index.includes('Content-Security-Policy') && index.includes(`connect-src 'self' ${API} ${WS}`), 'PRODUCTION_LOCAL_CSP_MISSING');
}
async function startApi() {
  alive();
  apiOpening = start(config, () => undefined).then(value => { running = value; return value; });
  await gate(() => apiOpening);
  need(running.port === 4321, 'WRONG_API_PORT');
}
async function startWeb() {
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' };
  web = http.createServer((req, res) => {
    let pathname;
    try { const url = new URL(req.url ?? '/', WEB); if (url.origin !== WEB) { res.writeHead(403).end(); return; } pathname = decodeURIComponent(url.pathname); }
    catch { res.writeHead(400).end(); return; }
    const requested = path.resolve(dist, '.' + pathname);
    if (requested !== dist && !requested.startsWith(dist + path.sep)) { res.writeHead(403).end(); return; }
    const file = fs.existsSync(requested) && fs.statSync(requested).isFile() ? requested : path.join(dist, 'index.html');
    res.writeHead(200, { 'content-type': mime[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store',
      'permissions-policy': 'camera=(), microphone=(), display-capture=()', 'x-dns-prefetch-control': 'off' });
    const stream = fs.createReadStream(file);
    stream.once('error', () => { counters.webErrors += 1; res.destroy(); }); stream.pipe(res);
  });
  web.on('error', () => { counters.webErrors += 1; });
  await gate(() => new Promise((resolve, reject) => { web.once('error', () => reject(new Failure('WEB_START_FAILED'))); web.listen(5321, '127.0.0.1', resolve); }));
}
function runtimeClean() {
  return Object.values(counters).every(value => value === 0) && actors.every(record =>
    ['pageErrors', 'consoleErrors', 'httpErrors', 'networkErrors', 'external', 'socketErrors', 'payloadErrors', 'mediaRequests'].every(key => record[key] === 0));
}
async function stop() {
  stopPromise ??= (async () => {
    stopping = true;
    const stage = async (name, action, ms = 25_000) => {
      try { await bounded(action, ms, 'TEARDOWN_STAGE_TIMEOUT'); cleanup[name] = { pass: true }; }
      catch (error) { cleanup[name] = { pass: false, code: codeOf(error) }; }
    };
    // This order is deliberate: clients cannot reconnect while pools/servers are being drained.
    await stage('browsers', async () => {
      if (building && building.exitCode === null && building.signalCode === null) {
        building.kill('SIGTERM');
        try { await bounded(() => buildDone, 3000, 'BUILD_STOP_TIMEOUT'); } catch { building.kill('SIGKILL'); await bounded(() => buildDone, 3000, 'BUILD_STOP_TIMEOUT'); }
      }
      // Track a launch in flight so a watchdog cannot orphan a late-created Chrome process.
      if (browserOpening) await browserOpening.catch(() => undefined);
      const faultHolds = await Promise.allSettled([...activeMaskedFaults].map(fault => disposeMasked404(fault)));
      const lateBodies = await Promise.allSettled(actors.map(record => disposeLateDetail(record)));
      const observers = await Promise.allSettled(actors.map(record => closeObserver(record)));
      let failed = [...faultHolds, ...lateBodies, ...observers].some(result => result.status === 'rejected');
      if (browser) {
        try { await bounded(() => browser.close(), 12_000, 'BROWSER_STOP_TIMEOUT'); }
        catch { failed = true; const child = browser.process(); if (child && child.exitCode === null) { child.kill('SIGKILL'); await bounded(() => new Promise(resolve => child.once('exit', resolve)), 3000, 'BROWSER_PROCESS_STOP_TIMEOUT'); } }
      }
      need(!failed, 'BROWSER_TEARDOWN_FAILED');
    }, 35_000);
    await stage('api', async () => {
      if (apiOpening) await apiOpening.catch(() => undefined);
      if (running) { await running.close(); running = null; }
      else if (closeDb) await closeDb();
    });
    await stage('poolConnections', async () => {
      if (pgStarted && databaseCreated) cleanup.poolDrain = await waitForAppConnectionsToClose(pg, DATABASE);
    });
    await stage('web', async () => {
      if (web?.listening) await new Promise((resolve, reject) => { web.close(error => error ? reject(new Failure('WEB_STOP_FAILED')) : resolve()); web.closeAllConnections(); });
    });
    await stage('postgres', async () => {
      if (pgInitialising) await pgInitialising.catch(() => undefined);
      if (pgOpening) await pgOpening.catch(() => undefined);
      // The package waits for an exit event; do not wait for that event twice after an early crash.
      if (pg?.process && (pg.process.exitCode !== null || pg.process.signalCode !== null)) pg.process = undefined;
      if (pg) await pg.stop();
    });
    await stage('ports', async () => {
      if (!portsReserved) { cleanup.portChecks = { checked: false, reason: 'PREFLIGHT_DID_NOT_RESERVE_PORTS' }; return; }
      const free = [];
      for (const port of PORTS) free.push(await portFree(port));
      cleanup.portChecks = { checked: true, ports: PORTS, free };
      need(free.every(Boolean), 'OWNED_PORT_NOT_RELEASED');
    });
  })();
  return stopPromise;
}

add('preflight', 'Fixed local targets, fresh owner-only paths and no shared port reuse', async () => {
  need(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..') === ROOT && fs.realpathSync(ROOT) === ROOT, 'WRONG_CHECKOUT');
  need(process.argv.length === 2, 'THIS_HARNESS_ACCEPTS_NO_TARGET_ARGUMENTS');
  need(typeof WebSocket === 'function' && typeof AbortSignal.any === 'function', 'NODE_CAPABILITY_MISSING');
  for (const port of PORTS) need(await portFree(port), 'DEDICATED_PORT_BUSY');
  portsReserved = true;
  safeDirectory(dir, true); safeDirectory(path.join(dir, 'tmp')); safeDirectory(shots, true);
  need((fs.statSync(dir).mode & 0o077) === 0 && fs.statSync(dir).uid === process.getuid(), 'PRIVATE_DIRECTORY_NOT_OWNER_ONLY');
  process.env.NODE_ENV = 'test'; process.env.TMPDIR = path.join(dir, 'tmp');
});
add('approved-tools', 'Load only installed approved browser/database helpers', async () => {
  ui = await gate(() => import('./lib.mjs'));
  ({ waitForAppConnectionsToClose } = await gate(() => import('./fixture-db.mjs')));
  ({ default: puppeteer } = await gate(() => import('puppeteer-core')));
  ({ default: EmbeddedPostgres } = await gate(() => import('embedded-postgres')));
  need(ui.root === ROOT && fs.existsSync(ui.CHROME) && fs.existsSync(path.join(ROOT, 'node_modules/axe-core/axe.min.js')), 'APPROVED_LOCAL_TOOL_MISSING');
  ({ loadConfig } = await gate(() => import('../backend/src/config.ts')));
  ({ start } = await gate(() => import('../backend/src/app.ts')));
  ({ db, closeDb } = await gate(() => import('../backend/src/db.ts')));
});
add('production-build', 'Actual production Vite build with child NODE_ENV=production and local CSP', buildProduction);
add('real-stack', 'Real app and new loopback PostgreSQL; mail, seeding, purge and calling disabled', async () => {
  const pgPassword = credential();
  pg = new EmbeddedPostgres({ databaseDir: path.join(dir, 'database'), port: 54351, user: 'teamtalk', password: pgPassword, persistent: true,
    // TCP only: the long owner-only macOS project path can exceed AF_UNIX's pathname limit.
    postgresFlags: ['-c', 'listen_addresses=127.0.0.1', '-c', 'unix_socket_directories=', '-c', 'log_statement=none', '-c', 'log_min_error_statement=panic'],
    onLog: line => { if (typeof line === 'string' && /\b(?:ERROR|FATAL|PANIC):/.test(line)) counters.postgresErrors += 1; },
    onError: () => { counters.postgresErrors += 1; } });
  pgInitialising = pg.initialise(); await gate(() => pgInitialising);
  pgOpening = pg.start().then(() => { pgStarted = true; }); await gate(() => pgOpening);
  const control = pg.getPgClient('postgres', '127.0.0.1');
  try { await gate(() => control.connect()); await gate(() => control.query('create database tasks_browser')); databaseCreated = true; }
  finally { await control.end(); }
  config = loadConfig({ NODE_ENV: 'test', PORT: '4321', LISTEN_HOST: '127.0.0.1', DATABASE_URL: `postgresql://teamtalk:${pgPassword}@127.0.0.1:54351/${DATABASE}`,
    JWT_SECRET: credential(), CORS_ORIGIN: WEB, PUBLIC_APP_URL: WEB, WORKSPACE_NAME: 'Isolated Task Policy Review',
    DEMO_MODE: 'false', SEED_DEMO: 'false', ALLOW_SIGNUP: 'true', EMPLOYEE_AUTH: 'false', EMAIL_PROVIDER: 'disabled',
    PURGE_UNUSED_UPLOADS: 'false', CALLS_ENABLED: 'false', CALL_STUN_URLS: '', CALL_TURN_URLS: '', CALL_TURN_SHARED_SECRET: '',
    FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LOG_REQUESTS: 'false', LINK_PREVIEWS: 'false' });
  need(!config.employeeAuth.enabled && config.employeeAuth.emailProvider === 'disabled' && !config.seedDemo && !config.demoMode && !config.purgeUnusedUploads &&
    !config.calling.enabled && !config.calling.stunUrls.length && !config.calling.turnUrls.length && !config.calling.turnSharedSecret, 'UNSAFE_FIXTURE_CONFIG');
  await startApi(); await startWeb();
  const owned = await row("select current_database() as name, current_setting('data_directory') as directory, current_setting('listen_addresses') as listen");
  need(owned.name === DATABASE && owned.directory === path.join(dir, 'database') && owned.listen === '127.0.0.1', 'DATABASE_NOT_OWNED_LOOPBACK_FIXTURE');
  need(await total('users') === 0 && await total('work_tasks') === 0 && await total('task_hierarchy') === 0, 'FRESH_DATABASE_NOT_EMPTY');
});
add('fixtures', 'Nine private synthetic accounts; first signup Admin, all others Member', async () => {
  for (const [key, name] of Object.entries(FIXTURE_NAMES)) {
    const email = `${key}@tasks.company.test`, password = credential(); secrets.add(email);
    const data = await expect('/api/auth/signup', null, 201, 'POST', { name, email, password });
    need(data.user.role === (key === 'admin' ? 'admin' : 'member') && data.user.isActive && !data.user.isDemo, 'SIGNUP_ROLE_OR_STATUS_WRONG');
    need(typeof data.token === 'string', 'SIGNUP_TOKEN_MISSING'); secrets.add(data.token);
    people[key] = { key, name, email, password, id: data.user.id, token: data.token };
  }
  // Explicit setup-only status exception on a NEW fixture. Never modify pre-existing accounts.
  await expect(`/api/admin/users/${people.inactive.id}`, people.admin, 200, 'PATCH', { isActive: false });
  baselineAccounts = await fingerprint(['users']); baselineCore = await fingerprint(CORE_TABLES);
  evidence.baseline = { accounts: baselineAccounts, unrelatedCore: baselineCore };
  need(await total('users') === 9 && await total('admin_account_audit') === 1 && await total('task_access_history') === 0, 'FIXTURE_COUNTS_WRONG');
});
add('isolated-signin', 'Seven incognito contexts with genuine sign-ins and independent localStorage', async () => {
  browserOpening = puppeteer.launch({ executablePath: ui.CHROME, headless: true, pipe: true, timeout: 15_000, userDataDir: path.join(dir, 'chrome'),
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: path.join(dir, 'tmp') },
    args: ['--no-proxy-server', '--disable-background-networking', '--disable-extensions', '--disable-sync', '--disable-component-update', '--no-first-run', '--no-default-browser-check', '--mute-audio',
      '--disable-features=MediaRouter', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] }).then(value => { browser = value; return value; });
  await gate(() => browserOpening);
  for (const key of ACTOR_KEYS) await actor(key);
  need(new Set(actors.map(a => a.isolated)).size === 7 && new Set(actors.map(a => a.token)).size === 7, 'BROWSER_SESSIONS_NOT_ISOLATED');
  await preserveCore();
});
add('empty-navigation', 'Task Management navigation, honest empty tasks and unassigned hierarchy', async () => {
  for (const record of actors) {
    await navTasks(record); await list(record, 'Tasks assigned to you');
    need(await sees(record, 'No tasks have been assigned in this scope.'), 'EMPTY_TASKS_NOT_HONEST');
    const data = await uiListMatches(record, { scope: 'mine', limit: 25 });
    need(data.total === 0 && data.summary.averageRating === null && data.summary.reviewed === 0, 'EMPTY_SUMMARY_FABRICATED');
  }
  await tab(people.employee, 'My hierarchy'); await checkHierarchyUi(people.employee, ['Unassigned', 'Unassigned', 'Unassigned']);
  need(await sees(people.employee, 'No HR module access assigned'), 'EMPTY_HR_ACCESS_FABRICATED');
  await tab(people.admin, 'Reporting administration');
  need(await sees(people.admin, 'No module access changes recorded.'), 'ACCESS_HISTORY_BACKFILLED');
  await click(people.admin, 'Task access policy & boundaries');
  need(await sees(people.admin, 'Workspace roles remain Admin and Member. Reporting links and HR access are controlled by Admin.'), 'TASK_POLICY_NOTICE_MISSING');
  await click(people.admin, 'Task access policy & boundaries');
});
add('reporting-form', 'Admin selects Employee and assigns three actual people through the form', async () => {
  await selectedAdmin(people.employee);
  await saveReporting(people.employee, { teamLeadId: people.lead.id, managerId: people.manager.id, higherManagerId: people.higher.id });
  need(await total('task_access_history') === 1, 'REPORTING_CHANGE_AUDIT_WRONG'); await preserveCore();
});
add('hr-form', 'Admin grants only the separate local HR read capability through its checkbox', async () => {
  await selectedAdmin(people.hr); await saveReporting(people.hr, { hrAccess: true });
  need(await has(people.hr, 'HR overall view') && await total('task_access_history') === 2, 'HR_ACCESS_NOT_LIVE_OR_AUDITED');
  await preserveCore();
});
add('hierarchy-and-authority', 'Employee sees all three supervisors; global roles and explicit scopes remain distinct', async () => {
  await tab(people.employee, 'My hierarchy'); await checkHierarchyUi(people.employee, [people.lead.name, people.manager.name, people.higher.name]);
  const expected = { admin: ['mine', 'all'], employee: ['mine'], manager: ['mine', 'team'], lead: ['mine', 'team'], higher: ['mine', 'team'], hr: ['mine', 'all'], outsider: ['mine'] };
  for (const record of actors) {
    const data = await context(record);
    need(equal(data.access.scopes, expected[record.key]) && data.access.isAdmin === (record.key === 'admin') && data.access.isHr === (record.key === 'hr'), 'INCORRECT_TASK_AUTHORITY');
    need(data.access.canAssign === ['admin', 'manager'].includes(record.key), 'ASSIGNMENT_AUTHORITY_INFERRED');
    if (record.key === 'manager') need(equal(data.assignable.map(p => p.id), [people.employee.id]), 'MANAGER_ASSIGNABLE_SCOPE_WRONG');
    if (record.key !== 'admin') need(!await has(record, 'Reporting administration'), 'NONADMIN_REPORTING_CONTROL_VISIBLE');
  }
  await preserveCore();
});
add('keyboard-task-sections', 'Section tabs: real Tab/arrows/Home/End, wrapping, roving selection and reciprocal live panel links', async () => {
  await tab(people.admin, 'Tasks assigned to you');
  await keyboardTabs(people.admin, 'Task management sections', ['Tasks assigned to you', 'All tasks', 'My hierarchy', 'Reporting administration']);
});
add('keyboard-task-information', 'Information tabs: real Tab/arrows/Home/End, wrapping, roving selection and reciprocal live panel links', async () => {
  await list(people.manager, 'Team tasks');
  await keyboardTabs(people.manager, 'Task information', ['Task list', 'Performance & reviews']);
});
add('hierarchy-rejections', 'Self, cyclic and stale hierarchy writes reject without audit or WS invalidation', async () => {
  const employee = await hierarchy(people.employee), manager = await hierarchy(people.manager);
  await noChange('self-cycle-stale-hierarchy', async () => {
    await expect(`/api/tasks/admin/people/${people.employee.id}/hierarchy`, people.admin, 400, 'PUT', { ...hierarchyBody(employee), managerId: people.employee.id });
    await expect(`/api/tasks/admin/people/${people.manager.id}/hierarchy`, people.admin, 400, 'PUT', { ...hierarchyBody(manager), managerId: people.employee.id });
    await expect(`/api/tasks/admin/people/${people.employee.id}/hierarchy`, people.admin, 409, 'PUT', { ...hierarchyBody(employee), expectedRevision: employee.revision - 1, managerId: null });
    await expect(`/api/tasks/admin/people/${people.employee.id}/hierarchy`, people.manager, 403, 'PUT', hierarchyBody(employee));
  });
});
add('manager-create-form', 'Primary Manager creates a real assignment; Employee receives it live', async () => {
  await list(people.employee, 'Tasks assigned to you'); await resetFilters(people.employee);
  await list(people.manager, 'Team tasks');
  await list(people.hr, 'HR overall view');
  const before = { changes: people.employee.changed, navigation: people.employee.navigations };
  await click(people.manager, 'Create task');
  await choose(people.manager, 'Assign to employee', people.employee.name);
  await fill(people.manager, 'Task title', MAIN_TITLE);
  await fill(people.manager, 'Description', 'Synthetic work item created through the real Manager form.');
  await choose(people.manager, 'Priority', 'High'); await click(people.manager, 'Create task');
  need(await wait(async () => await total('work_tasks') === 1), 'FORM_TASK_NOT_PERSISTED');
  mainTask = (await tasks(people.employee, { scope: 'mine' })).tasks[0];
  need(mainTask.title === MAIN_TITLE && mainTask.assignee.id === people.employee.id && mainTask.assignedBy.id === people.manager.id && mainTask.status === 'todo' && mainTask.progress === 0, 'FORM_TASK_VALUES_WRONG');
  need(await sees(people.employee, MAIN_TITLE) && people.employee.changed > before.changes && people.employee.navigations === before.navigation, 'EMPLOYEE_ASSIGNMENT_NOT_LIVE');
  await syncObservers(); await quiet();
});
add('monitor-permissions', 'Team Lead, Higher Manager and HR monitor only; Manager cannot set owner progress', async () => {
  for (const key of ['lead', 'higher', 'hr']) {
    const record = people[key]; await openTask(record, key === 'hr' ? 'HR overall view' : 'Team tasks', MAIN_TITLE);
    need(await sees(record, 'Read-only view.') && !await has(record, 'Edit task details') && !await has(record, 'Save progress') && !await has(record, 'Submit final review'), 'MONITOR_WRITE_UI_VISIBLE');
    const task = await getTask(record);
    need(Object.values(task.permissions).every(value => value === false), 'MONITOR_WRITE_PERMISSION_EXPOSED');
    await closeDetails(record); need(!await has(record, 'Create task'), 'MONITOR_CREATE_UI_VISIBLE');
  }
  await openTask(people.manager, 'Team tasks', MAIN_TITLE);
  need(await has(people.manager, 'Edit task details') && !await has(people.manager, 'Save progress'), 'MANAGER_OWNER_PROGRESS_UI_VISIBLE');
  await noChange('read-only-role-writes', async () => {
    for (const key of ['lead', 'higher', 'hr']) {
      const person = people[key];
      await expect('/api/tasks', person, 403, 'POST', { assigneeId: people.employee.id, title: 'Rejected synthetic assignment' });
      await expect(`/api/tasks/${mainTask.id}`, person, 403, 'PATCH', { expectedRevision: mainTask.revision, title: 'Rejected metadata' });
      await expect(`/api/tasks/${mainTask.id}/progress`, person, 403, 'PUT', { expectedRevision: mainTask.revision, status: 'in_progress', progress: 20 });
      await expect(`/api/tasks/${mainTask.id}/evaluation`, person, 403, 'POST', { expectedRevision: mainTask.revision, rating: 5, comment: 'Rejected synthetic review' });
    }
    for (const person of [people.manager, people.admin]) await expect(`/api/tasks/${mainTask.id}/progress`, person, 403, 'PUT', { expectedRevision: mainTask.revision, status: 'in_progress', progress: 20 });
    await expect(`/api/tasks/${mainTask.id}`, people.employee, 403, 'PATCH', { expectedRevision: mainTask.revision, title: 'Rejected owner metadata' });
  });
});
add('outsider-denials', 'Outsider cannot read tasks/reviews/scopes or mutate any business rows', async () => {
  await list(people.outsider, 'Tasks assigned to you');
  need(!await has(people.outsider, 'Team tasks') && !await has(people.outsider, 'HR overall view') && !await has(people.outsider, 'Create task'), 'OUTSIDER_PRIVILEGED_UI_VISIBLE');
  await noChange('outsider-read-write-scope', async () => {
    for (const route of [`/api/tasks/${mainTask.id}`, '/api/tasks?scope=team', '/api/tasks?scope=all', '/api/tasks/performance?scope=team', '/api/tasks/performance?scope=all', '/api/tasks/admin/people', '/api/tasks/admin/history']) {
      await expect(route, people.outsider, route === `/api/tasks/${mainTask.id}` ? 404 : 403);
    }
    await expect(`/api/tasks/${mainTask.id}/evaluation`, people.outsider, 404, 'POST', { expectedRevision: mainTask.revision, rating: 5, comment: 'Rejected outsider review' });
    await expect(`/api/tasks/${mainTask.id}/progress`, people.outsider, 404, 'PUT', { expectedRevision: mainTask.revision, status: 'in_progress', progress: 90 });
    await expect(`/api/tasks/${mainTask.id}`, people.outsider, 404, 'PATCH', { expectedRevision: mainTask.revision, title: 'Rejected outsider edit' });
    await expect('/api/tasks', people.outsider, 403, 'POST', { assigneeId: people.employee.id, title: 'Rejected outsider task' });
  });
});
add('owner-progress-live', 'Only Employee saves progress, visible live to Manager and HR without reload', async () => {
  await openTask(people.hr, 'HR overall view', MAIN_TITLE); await openTask(people.employee, 'Tasks assigned to you', MAIN_TITLE);
  const before = [people.manager, people.hr].map(record => ({ changed: record.changed, navigations: record.navigations }));
  await choose(people.employee, 'Task status', 'In progress'); await fill(people.employee, 'Progress (%)', '37'); await click(people.employee, 'Save progress');
  need(await wait(async () => (await getTask(people.employee)).progress === 37), 'OWNER_PROGRESS_NOT_SAVED');
  for (const [i, record] of [people.manager, people.hr].entries()) {
    need(await until(record, () => !!document.querySelector('[role="dialog"] [role="progressbar"][aria-valuenow="37"]')), 'PROGRESS_NOT_VISIBLE_LIVE');
    need(record.changed > before[i].changed && record.navigations === before[i].navigations, 'PROGRESS_REQUIRED_RELOAD');
  }
  mainTask = await getTask(people.employee);
  need(mainTask.status === 'in_progress' && mainTask.evaluation === null && (await tasks(people.hr, { scope: 'all' })).summary.averageRating === null, 'PROGRESS_FABRICATED_RATING');
  await syncObservers(); await quiet();
});
add('metadata-and-conflict', 'Manager edits metadata through UI; stale expectedRevision returns 409 without overwrite', async () => {
  const old = await getTask(people.manager);
  // Hold an old Employee detail read across this EXISTING genuine Manager UI write and WS
  // invalidation. No extra business write/access grant is needed for the late-response probe.
  await closeDetails(people.employee); await quiet([people.employee]);
  const late = await armLateDetail(people.employee);
  const before = { changed: people.employee.changed, navigations: people.employee.navigations };
  try {
    await click(people.employee, `Open task: ${MAIN_TITLE}`);
    need(await until(people.employee, () => window.__tasksLateDetailProbe?.snapshot().ready === 1), 'LATE_DETAIL_NOT_CAPTURED_BEFORE_REFRESH');
    late.heldBeforeRealChange = true;
    await click(people.manager, 'Edit task details'); await fill(people.manager, 'Task title', REVISED_TITLE);
    await choose(people.manager, 'Priority', 'Normal'); await click(people.manager, 'Save task details');
    need(await wait(async () => (await getTask(people.manager)).title === REVISED_TITLE), 'METADATA_FORM_NOT_SAVED');
    need(await sees(people.employee, REVISED_TITLE), 'METADATA_NOT_LIVE');
    mainTask = await getTask(people.manager);
    need(mainTask.revision === old.revision + 1 && mainTask.progress === 37 && mainTask.assignee.id === old.assignee.id, 'METADATA_CHANGED_OWNER_PROGRESS');
    await quiet();
    await noChange('stale-metadata-409', async () => {
      await expect(`/api/tasks/${mainTask.id}`, people.manager, 409, 'PATCH', { expectedRevision: old.revision, title: 'Rejected stale overwrite' });
    });
    need(people.employee.changed > before.changed && people.employee.navigations === before.navigations, 'LATE_DETAIL_DID_NOT_CROSS_REAL_INVALIDATION');
    late.crossedRealInvalidation = true;
    await releaseLateDetail(people.employee);
  } finally { await disposeLateDetail(people.employee); }
});
add('unicode-metadata-roundtrip', 'API-valid 150/4000-emoji metadata survives priority-only UI editing, native input and restoration', async () => {
  const record = people.manager, original = await getTask(record);
  const metadata = { title: original.title, description: original.description, priority: original.priority, dueAt: original.dueAt };
  const content = ({ revision, updatedAt, ...value }) => value; // These two write bookkeeping fields must advance, not be restored.
  const inspectFields = async () => {
    for (const [label, expected, rawLimit] of [['Task title', EMOJI_TITLE, 600], ['Description', EMOJI_DESCRIPTION, 16000]]) {
      const field = await gate(() => ui.field(record.page, label));
      try {
        const value = await gate(() => field.evaluate(node => ({ text: node.value, maxLength: node.maxLength, valid: node.validity.valid,
          invalid: node.getAttribute('aria-invalid'), hint: node.closest('label')?.textContent ?? '' })));
        need(value.text === expected && value.maxLength === rawLimit && value.valid && value.invalid !== 'true', 'UNICODE_FIELD_TRUNCATED_OR_INVALID');
        if (label === 'Description') need(value.hint.replace(/,/g, '').includes('4000 / 4000 characters'), 'DESCRIPTION_COUNTER_USES_UTF16_NOT_CODE_POINTS');
      } finally { await field.dispose(); }
    }
  };
  const editEmoji = async () => {
    // Do not put a 300-UTF16-unit title into the independently bounded 200-unit search API.
    await list(record, 'Team tasks'); await resetFilters(record);
    await click(record, `Open task: ${EMOJI_TITLE}`);
    need(await detailTitle(record, EMOJI_TITLE), 'UNICODE_DETAIL_TITLE_TRUNCATED');
    await click(record, 'Edit task details'); await inspectFields();
  };
  const savedAt = async revision => {
    need(await wait(async () => (await getTask(record)).revision === revision), 'UNICODE_UI_SAVE_BLOCKED_OR_NOT_PERSISTED');
    await syncObservers(); await quiet(); return getTask(record);
  };
  let restored = false;
  try {
    need(original.evaluation === null && original.title === REVISED_TITLE && original.priority === 'normal', 'UNICODE_FIXTURE_NOT_PRE_REVIEW');
    const seeded = (await expect(`/api/tasks/${mainTask.id}`, record, 200, 'PATCH', { expectedRevision: original.revision,
      title: EMOJI_TITLE, description: EMOJI_DESCRIPTION })).task;
    const stored = await row('select title,description,char_length(title)::int as title_points,char_length(description)::int as description_points from work_tasks where id=$1', [mainTask.id]);
    need(seeded.title === EMOJI_TITLE && seeded.description === EMOJI_DESCRIPTION && stored.title === EMOJI_TITLE && stored.description === EMOJI_DESCRIPTION &&
      stored.title_points === 150 && stored.description_points === 4000 && EMOJI_TITLE.length === 300 && EMOJI_DESCRIPTION.length === 8000, 'UNICODE_API_DB_FIXTURE_NOT_VALID');
    await syncObservers(); await quiet(); await editEmoji();
    // Deliberately do NOT touch title/description before this save: only Priority changes.
    await choose(record, 'Priority', 'High'); await click(record, 'Save task details');
    const priorityOnly = await savedAt(seeded.revision + 1);
    need(equal(content(priorityOnly), content({ ...seeded, priority: 'high' })), 'PRIORITY_ONLY_UI_EDIT_CHANGED_UNICODE_OR_OTHER_FIELDS');
    await editEmoji();
    for (const [label, value] of [['Task title', EMOJI_TITLE], ['Description', EMOJI_DESCRIPTION]]) {
      const field = await gate(() => ui.field(record.page, label));
      try {
        await gate(() => field.focus()); await gate(() => field.evaluate(node => node.select()));
        await gate(() => record.page.keyboard.press('Backspace'));
        // Native browser text insertion (paste/IME path), not assignment to a DOM value or React state.
        await gate(() => record.page.keyboard.sendCharacter(value));
      } finally { await field.dispose(); }
    }
    await inspectFields(); await choose(record, 'Priority', 'Normal'); await click(record, 'Save task details');
    const reentered = await savedAt(priorityOnly.revision + 1);
    need(equal(content(reentered), content(seeded)), 'NATIVE_UNICODE_INPUT_DID_NOT_ROUND_TRIP');
    await editEmoji(); await fill(record, 'Task title', metadata.title); await fill(record, 'Description', metadata.description);
    await click(record, 'Save task details');
    mainTask = await savedAt(reentered.revision + 1);
    need(equal(content(mainTask), content(original)), 'UNICODE_ORIGINAL_METADATA_NOT_RESTORED');
    restored = true;
    need(await total('work_tasks') === 1 && await total('task_evaluations') === 0 && await total('task_access_history') === 2, 'UNICODE_TEST_CHANGED_FIXTURE_TOTALS');
    await preserveCore();
    evidence.unicodeMetadata = { genuineApiAndDatabase: true, titleCodePoints: 150, titleUtf16Units: 300,
      descriptionCodePoints: 4000, descriptionUtf16Units: 8000, rawTitleBudget: 600, rawDescriptionBudget: 16000,
      priorityOnlyUiSave: true, nativeInputRoundTrip: true, originalMetadataRestoredThroughUi: true, extraTasksOrReviewsOrAccessEvents: 0 };
  } finally {
    // Failure restoration does not waive/recover a failed assertion. Never mutate after a watchdog.
    if (!restored && !controller.signal.aborted && !stopping) {
      const latest = await getTask(record);
      mainTask = (await expect(`/api/tasks/${mainTask.id}`, record, 200, 'PATCH', { ...metadata, expectedRevision: latest.revision })).task;
      await syncObservers(); await quiet();
    }
  }
});
add('masked-task-read-404', 'FAULT INJECTION: one read 404 clears detail/parent and revalidates context; not server authority proof', () => masked404ClearsSnapshot('GET'));
add('masked-task-write-404', 'FAULT INJECTION: one write 404 clears detail/parent and revalidates context; not server authority proof', () => masked404ClearsSnapshot('PATCH'));
add('pagination-fixtures', 'Twenty-five explicitly labelled Admin API fixtures for a distinct second employee', async () => {
  for (const record of actors) await closeDetails(record);
  // No user is typing while these unrelated writes intentionally refresh views/clear filters.
  for (let index = 1; index <= 25; index += 1) {
    await expect('/api/tasks', people.admin, 201, 'POST', { assigneeId: people.other.id,
      title: `Test fixture: scope-only ${String(index).padStart(2, '0')}`, description: 'Synthetic pagination fixture created via the Admin API, not a production policy grant.', priority: 'low' });
  }
  await syncObservers(); await quiet();
  need(await total('work_tasks') === 26 && (await tasks(people.manager, { scope: 'team' })).total === 1 && (await tasks(people.hr, { scope: 'all' })).total === 26, 'TEAM_AND_ALL_SCOPES_NOT_DISTINCT');
  await preserveCore();
});
add('real-pagination', 'UI next/previous pages match real API cursors, unique IDs and PostgreSQL totals', async () => {
  await list(people.hr, 'HR overall view'); await resetFilters(people.hr);
  const first = await uiListMatches(people.hr, { scope: 'all', limit: 25 });
  need(first.tasks.length === 25 && first.total === 26 && first.nextCursor !== null, 'FIRST_PAGE_NOT_BOUNDED');
  await click(people.hr, 'Next tasks');
  const second = await uiListMatches(people.hr, { scope: 'all', before: first.nextCursor, limit: 25 });
  const ids = [...first.tasks, ...second.tasks].map(task => task.id);
  need(second.tasks.length === 1 && second.nextCursor === null && new Set(ids).size === 26, 'PAGINATION_DUPLICATE_OR_MISSING');
  await click(people.hr, 'Previous'); await uiListMatches(people.hr, { scope: 'all', limit: 25 });
  await list(people.manager, 'Team tasks'); await resetFilters(people.manager); await uiListMatches(people.manager, { scope: 'team', limit: 25 });
});
add('real-filters', 'Status, employee and search filters use real scoped API/database counts', async () => {
  await choose(people.hr, 'Status filter', 'In progress'); await uiListMatches(people.hr, { scope: 'all', status: 'in_progress', limit: 25 });
  await choose(people.hr, 'Employee filter', people.other.name);
  const empty = await uiListMatches(people.hr, { scope: 'all', status: 'in_progress', assigneeId: people.other.id, limit: 25 });
  need(empty.total === 0 && await sees(people.hr, 'Try a different search or filter.'), 'FILTERED_EMPTY_STATE_WRONG');
  await choose(people.hr, 'Status filter', 'All statuses');
  await uiListMatches(people.hr, { scope: 'all', assigneeId: people.other.id, limit: 25 });
  await fill(people.hr, 'Search tasks', 'scope-only 01'); await click(people.hr, 'Search tasks');
  const searched = await uiListMatches(people.hr, { scope: 'all', assigneeId: people.other.id, q: 'scope-only 01', limit: 25 });
  need(searched.total === 1, 'SEARCH_RESULT_COUNT_WRONG');
  // Performance is explicitly whole-scope, not the preceding task-list filters.
  const perf = await performanceMatches(people.hr, 'all', 'HR overall view');
  need(perf.employees.every(item => item.averageRating === null && item.reviewed === 0) && perf.employees.reduce((n, item) => n + item.total, 0) === 26, 'UNREVIEWED_PERFORMANCE_FABRICATED');
});
add('completion-form', 'Employee marks Done at 100%; completion alone produces no rating', async () => {
  await openTask(people.manager, 'Team tasks'); await openTask(people.employee, 'Tasks assigned to you');
  await choose(people.employee, 'Task status', 'Done');
  need(await gate(() => ui.fieldValue(people.employee.page, 'Progress (%)')) === '100', 'DONE_FORM_NOT_100_PERCENT');
  await click(people.employee, 'Save progress');
  need(await wait(async () => (await getTask(people.employee)).status === 'done'), 'COMPLETION_NOT_SAVED');
  mainTask = await getTask(people.employee);
  need(mainTask.progress === 100 && mainTask.completedAt !== null && mainTask.evaluation === null, 'COMPLETION_STATE_WRONG');
  need(await sees(people.manager, 'Final manual review') && await has(people.manager, 'Submit final review') && !await has(people.employee, 'Submit final review'), 'REVIEW_AUTHORITY_UI_WRONG');
  need((await tasks(people.hr, { scope: 'all' })).summary.averageRating === null, 'COMPLETION_AUTO_RATED');
  await syncObservers(); await quiet();
});
add('final-manual-review', 'Manager submits one manual rating/comment; Employee and HR see the review live', async () => {
  await openTask(people.hr, 'HR overall view');
  const before = [people.employee, people.hr].map(record => ({ changed: record.changed, navigations: record.navigations }));
  await choose(people.manager, 'Manual rating (1–5)', '4 / 5'); await fill(people.manager, 'Review comment', REVIEW);
  await click(people.manager, 'Submit final review');
  need(await sees(people.manager, 'Submit final review?'), 'REVIEW_CONFIRMATION_MISSING');
  await click(people.manager, 'Submit final review');
  need(await wait(async () => await total('task_evaluations') === 1), 'REVIEW_NOT_PERSISTED');
  mainTask = await getTask(people.employee);
  need(mainTask.evaluation?.rating === 4 && mainTask.evaluation?.comment === REVIEW && mainTask.evaluation?.reviewer.id === people.manager.id, 'MANUAL_REVIEW_VALUES_WRONG');
  for (const [i, record] of [people.employee, people.hr].entries()) {
    need(await sees(record, 'Final manual review · 4 / 5') && await sees(record, REVIEW) && await sees(record, 'Reviewed task: progress, metadata and the final review are locked.'), 'REVIEW_NOT_VISIBLE_LIVE');
    need(record.changed > before[i].changed && record.navigations === before[i].navigations, 'REVIEW_REQUIRED_RELOAD');
  }
  await syncObservers(); await quiet();
});
add('review-locks', 'Reviewed metadata/progress and duplicate review are locked; monitors still cannot evaluate', async () => {
  for (const record of [people.employee, people.manager, people.hr]) {
    need(!await has(record, 'Save progress') && !await has(record, 'Edit task details') && !await has(record, 'Submit final review'), 'REVIEWED_WRITE_CONTROL_REMAINS');
    need(Object.values((await getTask(record)).permissions).every(value => value === false), 'REVIEWED_PERMISSION_REMAINS');
  }
  await noChange('final-review-locks', async () => {
    await expect(`/api/tasks/${mainTask.id}/evaluation`, people.manager, 409, 'POST', { expectedRevision: mainTask.revision, rating: 1, comment: 'Rejected second review' });
    await expect(`/api/tasks/${mainTask.id}/progress`, people.employee, 409, 'PUT', { expectedRevision: mainTask.revision, status: 'in_progress', progress: 50 });
    await expect(`/api/tasks/${mainTask.id}`, people.manager, 409, 'PATCH', { expectedRevision: mainTask.revision, title: 'Rejected reviewed metadata' });
    for (const person of [people.hr, people.lead, people.higher, people.employee]) await expect(`/api/tasks/${mainTask.id}/evaluation`, person, 403, 'POST', { expectedRevision: mainTask.revision, rating: 2, comment: 'Rejected unauthorized review' });
    await expect(`/api/tasks/${mainTask.id}`, people.outsider, 404);
  });
});
add('manual-performance', 'Performance UI/API and bounded employee pages use actual manual ratings, not automatic ranks', async () => {
  for (const [key, scope, label] of [['employee', 'mine', 'Tasks assigned to you'], ['manager', 'team', 'Team tasks'], ['hr', 'all', 'HR overall view']]) await performanceMatches(people[key], scope, label);
  const all = await tasks(people.hr, { scope: 'all' });
  need(all.summary.reviewed === 1 && all.summary.averageRating === 4 && all.summary.total === 26, 'SUMMARY_MANUAL_AVERAGE_WRONG');
  const ids = []; let before;
  do {
    const page = await expect(`/api/tasks/performance?${queryString({ scope: 'all', before, limit: 3 })}`, people.hr);
    need(page.total === 9 && page.employees.length <= 3, 'PERFORMANCE_PAGE_NOT_BOUNDED');
    ids.push(...page.employees.map(item => item.employee.id));
    need(page.nextCursor === null || page.nextCursor < (before ?? Infinity), 'PERFORMANCE_CURSOR_DID_NOT_ADVANCE'); before = page.nextCursor;
  } while (before !== null);
  need(ids.length === 9 && new Set(ids).size === 9, 'PERFORMANCE_PAGE_DUPLICATES');
});

// Twenty independently reported, unwaived audits/captures. Viewport emulation is NOT a device test.
for (const mode of ['light', 'dark']) for (const width of [1440, 390]) for (const view of ['task-list', 'task-details', 'hierarchy', 'administration', 'hr-performance']) {
  add(`axe-${view}-${width}-${mode}`, `${view}: ${width}px ${mode}, actual theme, full axeReport and masked capture`, async () => {
    const record = view === 'administration' ? people.admin : view === 'hr-performance' ? people.hr : people.employee;
    await theme(record, mode, width);
    if (view === 'task-list') { await list(record, 'Tasks assigned to you'); await resetFilters(record); await uiListMatches(record, { scope: 'mine', limit: 25 }); }
    if (view === 'task-details') await openTask(record, 'Tasks assigned to you');
    if (view === 'hierarchy') { await tab(record, 'My hierarchy'); await checkHierarchyUi(record, [people.lead.name, people.manager.name, people.higher.name]); }
    if (view === 'administration') await selectedAdmin(people.employee);
    if (view === 'hr-performance') await performanceMatches(record, 'all', 'HR overall view');
    await audit(record, view, width, mode);
  });
}
add('deactivate-fixture', 'Admin deactivates only fresh Employee; assignments/tasks persist and sessions are revoked', async () => {
  for (const record of actors) { await closeDetails(record); await gate(() => record.page.setViewport({ width: 1440, height: 1000 })); }
  await selectedAdmin(people.employee); deactivatedModule = await moduleFingerprint();
  intentionalInactive = true;
  await click(people.admin, 'Deactivate account');
  need(await sees(people.admin, `Deactivate ${people.employee.name}?`), 'STATUS_CONFIRMATION_MISSING');
  await click(people.admin, 'Deactivate account');
  need(await wait(async () => (await row('select is_active from users where id=$1', [people.employee.id])).is_active === false), 'DEACTIVATION_NOT_PERSISTED');
  need(await sees(people.employee, 'Sign in to'), 'DEACTIVATED_BROWSER_NOT_SIGNED_OUT');
  need(await wait(() => people.employee.observer.closed), 'DEACTIVATED_OBSERVER_NOT_CLOSED');
  await expect('/api/tasks/context', people.employee, 401);
  await expect('/api/auth/login', null, 403, 'POST', { email: people.employee.email, password: people.employee.password });
  need(equal(await moduleFingerprint(), deactivatedModule), 'DEACTIVATION_CHANGED_TASK_ASSIGNMENTS');
  await selectionPreserved(people.employee);
  need(await until(people.admin, () => [...document.querySelectorAll('section[aria-label="Selected employee account"] span')].some(node => node.textContent.trim() === 'Inactive')), 'INACTIVE_ACCOUNT_UI_MISSING');
  need(await sees(people.admin, 'Active means this account is enabled, not that the person is online.'), 'ACCOUNT_STATUS_CONFUSED_WITH_PRESENCE');
  need(await gate(() => people.employee.page.evaluate(() => localStorage.getItem('teamtalk.token') === null)), 'DEACTIVATED_LOCAL_SESSION_REMAINS');
  // Even an unchanged hierarchy save cannot silently reactivate the disabled owner.
  await noChange('inactive-owner-no-auto-reactivation', async () => {
    await expect(`/api/tasks/admin/people/${people.employee.id}/hierarchy`, people.admin, 200, 'PUT', hierarchyBody(await hierarchy(people.employee)));
    await expect('/api/tasks', people.admin, 400, 'POST', { assigneeId: people.employee.id, title: 'Rejected inactive assignment' });
  });
  need((await row('select is_active from users where id=$1', [people.employee.id])).is_active === false, 'HIERARCHY_AUTO_REACTIVATED_OWNER');
});
add('reactivate-fixture', 'Explicit Admin reactivation restores sign-in but not the revoked old session', async () => {
  await click(people.admin, 'Activate account');
  need(await wait(async () => (await row('select is_active from users where id=$1', [people.employee.id])).is_active), 'REACTIVATION_NOT_PERSISTED');
  await selectionPreserved(people.employee);
  need(equal(await moduleFingerprint(), deactivatedModule), 'REACTIVATION_CHANGED_TASK_ASSIGNMENTS');
  await expect('/api/tasks/context', people.employee, 401);
  await closeObserver(people.employee); await signIn(people.employee); await watch(people.employee); await navTasks(people.employee);
  await quiet(); intentionalInactive = false;
  await preserveCore();
});
add('inactive-and-offline', 'Inactive fixture stays inactive after reporting changes; active offline account stays Active', async () => {
  const bootstrap = await expect('/api/bootstrap', people.admin);
  need(!bootstrap.online.includes(people.other.id) && (await row('select is_active from users where id=$1', [people.other.id])).is_active, 'OFFLINE_FIXTURE_NOT_DISTINCT_FROM_STATUS');
  await selectedAdmin(people.other);
  need(await until(people.admin, () => [...document.querySelectorAll('section[aria-label="Selected employee account"] span')].some(node => node.textContent.trim() === 'Active')), 'ACTIVE_OFFLINE_ACCOUNT_MISLABELLED');
  await selectedAdmin(people.inactive);
  need(await sees(people.admin, 'Saving reporting or HR access will not reactivate the account.'), 'INACTIVE_REPORTING_NOTICE_MISSING');
  await saveReporting(people.inactive, { managerId: people.admin.id });
  need((await row('select is_active from users where id=$1', [people.inactive.id])).is_active === false, 'REPORTING_AUTO_REACTIVATED_INACTIVE_FIXTURE');
  await noChange('inactive-fixture-assignment-denied', async () => {
    await expect('/api/tasks', people.admin, 400, 'POST', { assigneeId: people.inactive.id, title: 'Rejected inactive test task' });
  });
  await preserveCore();
});
add('revoke-hr', 'HR revocation clears the populated performance view and denies future all/read scope', async () => {
  await performanceMatches(people.hr, 'all', 'HR overall view');
  await selectedAdmin(people.hr); await saveReporting(people.hr, { hrAccess: false });
  // Navigation retains the performance subview, but the scope falls back to the permitted own
  // view. Its ONE current self row is legitimate; an arbitrary remaining list is not a leak test.
  await quiet([people.hr]);
  need(await until(people.hr, ownName => {
    const shown = [...document.querySelectorAll('ul[aria-label="Employee task counts and manual ratings"] > li')].map(node => node.querySelector('p.font-semibold')?.textContent);
    const tabs = [...document.querySelectorAll('[role="tab"]')];
    return !tabs.some(node => node.textContent === 'HR overall view')
      && tabs.some(node => node.textContent === 'Tasks assigned to you' && node.getAttribute('aria-selected') === 'true')
      && shown.length === 1 && shown[0] === ownName;
  }, people.hr.name), 'REVOKED_HR_OLD_UI_REMAINS');
  const ownPerformance = await expect('/api/tasks/performance?scope=mine', people.hr);
  need(ownPerformance.employees.length === 1 && ownPerformance.employees[0].employee.id === people.hr.id, 'REVOKED_HR_OWN_SCOPE_INVALID');
  need(await until(people.hr, forbidden => !forbidden.some(text => document.querySelector('main')?.textContent.includes(text)), [REVISED_TITLE, REVIEW, people.other.name]), 'REVOKED_HR_DATA_REMAINS');
  await noChange('revoked-hr-denials', async () => {
    for (const route of ['/api/tasks?scope=all', '/api/tasks/performance?scope=all']) await expect(route, people.hr, 403);
    await expect(`/api/tasks/${mainTask.id}`, people.hr, 404);
    await expect(`/api/tasks/${mainTask.id}/evaluation`, people.hr, 404, 'POST', { expectedRevision: mainTask.revision, rating: 3, comment: 'Rejected revoked review' });
  });
});
add('revoke-hierarchy', 'Removing all explicit links clears populated team views and future Manager/Lead/Higher access', async () => {
  // Start from populated team lists; no user is drafting while access invalidations arrive.
  for (const key of ['manager', 'lead', 'higher']) { await list(people[key], 'Team tasks'); await resetFilters(people[key]); need(await sees(people[key], REVISED_TITLE), 'TEAM_VIEW_NOT_POPULATED'); }
  await selectedAdmin(people.employee); await saveReporting(people.employee, { teamLeadId: null, managerId: null, higherManagerId: null });
  for (const key of ['manager', 'lead', 'higher']) {
    const person = people[key];
    need(await until(person, title => !document.querySelector('main')?.textContent.includes(title) && ![...document.querySelectorAll('[role="tab"]')].some(node => node.textContent === 'Team tasks'), REVISED_TITLE), 'REVOKED_TEAM_UI_REMAINS');
    const data = await context(person); need(equal(data.access.scopes, ['mine']) && !data.access.canAssign, 'REVOKED_TEAM_AUTHORITY_REMAINS');
  }
  await noChange('revoked-hierarchy-denials', async () => {
    for (const key of ['manager', 'lead', 'higher']) {
      const person = people[key];
      await expect('/api/tasks?scope=team', person, 403); await expect('/api/tasks/performance?scope=team', person, 403);
      await expect(`/api/tasks/${mainTask.id}`, person, 404);
      await expect('/api/tasks', person, 403, 'POST', { assigneeId: people.employee.id, title: 'Rejected revoked assignment' });
      await expect(`/api/tasks/${mainTask.id}/evaluation`, person, 404, 'POST', { expectedRevision: mainTask.revision, rating: 3, comment: 'Rejected revoked review' });
    }
  });
});
add('future-audience', 'New task after revocation reaches only current authorized browsers and sockets', async () => {
  await list(people.employee, 'Tasks assigned to you'); await resetFilters(people.employee);
  await syncObservers(); const before = Object.fromEntries(actors.map(record => [record.key, record.wireChanges]));
  futureTask = (await expect('/api/tasks', people.admin, 201, 'POST', { assigneeId: people.employee.id, title: FUTURE_TITLE, description: 'Synthetic API fixture for post-revocation event audience.' })).task;
  await syncObservers(); await quiet();
  for (const record of actors) need(record.wireChanges === before[record.key] + (['admin', 'employee'].includes(record.key) ? 1 : 0), 'POST_REVOCATION_WS_AUDIENCE_LEAK');
  need(await sees(people.employee, FUTURE_TITLE), 'FUTURE_OWNER_TASK_NOT_LIVE');
  await noChange('future-record-read-denied', async () => {
    for (const key of ['manager', 'lead', 'higher', 'hr', 'outsider']) await expect(`/api/tasks/${futureTask.id}`, people[key], 404);
  });
});
add('access-audit', 'Five exact module-access events and only three intended fixture account-status events', async () => {
  await tab(people.admin, 'Reporting administration');
  need(await until(people.admin, () => document.querySelectorAll('ol[aria-label="Task-module access history"] > li').length === 5), 'MODULE_HISTORY_UI_COUNT_WRONG');
  const events = []; let before;
  do {
    const page = await expect(`/api/tasks/admin/history?${queryString({ before, limit: 2 })}`, people.admin);
    need(page.events.length <= 2 && (page.nextCursor === null || page.nextCursor < (before ?? Infinity)), 'ACCESS_HISTORY_PAGE_INVALID');
    events.push(...page.events); before = page.nextCursor;
  } while (before !== null);
  need(events.length === 5 && new Set(events.map(event => event.id)).size === 5 && await total('task_access_history') === 5, 'MODULE_AUDIT_COUNT_WRONG');
  need(events.filter(event => event.action === 'hierarchy.changed').length === 3 && events.filter(event => event.action === 'hr.granted').length === 1 && events.filter(event => event.action === 'hr.revoked').length === 1, 'MODULE_AUDIT_ACTIONS_WRONG');
  const keys = ['id', 'createdAt', 'actorId', 'actorName', 'employeeId', 'employeeName', 'action'].sort();
  need(events.every(event => equal(Object.keys(event).sort(), keys) && event.actorId === people.admin.id), 'MODULE_AUDIT_UNEXPECTED_FIELDS_OR_ACTOR');
  const serialized = JSON.stringify(events); need([...secrets].every(secret => !serialized.includes(secret)), 'AUDIT_EXPOSED_SECRET');
  const accountEvents = await rows('select action,actor_id,target_id,role_from,role_to from admin_account_audit order by id');
  need(equal(accountEvents.map(event => [event.action, event.target_id]), [['account.deactivated', people.inactive.id], ['account.deactivated', people.employee.id], ['account.activated', people.employee.id]]) &&
    accountEvents.every(event => event.actor_id === people.admin.id && event.role_from === null && event.role_to === null), 'UNINTENDED_CORE_ACCOUNT_ACTION');
});
add('reload-persistence', 'Real browser reloads re-read durable tasks/reviews/access without changing business fingerprints', async () => {
  const before = await businessFingerprint();
  for (const record of actors) {
    const ready = record.ready;
    await navigate(record, () => record.page.reload({ waitUntil: 'domcontentloaded' }));
    need(await gate(() => ui.inWorkspace(record.page)) && await wait(() => record.ready > ready), 'RELOAD_SESSION_OR_WS_FAILED');
    await navTasks(record);
  }
  await list(people.employee, 'Tasks assigned to you'); await resetFilters(people.employee);
  const data = await uiListMatches(people.employee, { scope: 'mine', limit: 25 });
  need(data.total === 2 && data.summary.reviewed === 1 && data.summary.averageRating === 4, 'RELOAD_TASK_OR_REVIEW_LOST');
  need(!await has(people.hr, 'HR overall view') && !await has(people.manager, 'Team tasks'), 'RELOAD_RESTORED_REVOKED_ACCESS');
  const after = await businessFingerprint(); need(equal(before, after), 'RELOAD_CHANGED_DURABLE_STATE');
  evidence.reload = { before, after, unchanged: true };
});
add('api-restart-persistence', 'Actual API close/pool drain/restart preserves state and reconnects real browsers', async () => {
  const before = await businessFingerprint(), ready = actors.map(record => record.ready);
  for (const record of actors) await closeObserver(record);
  await gate(() => running.close()); running = null;
  evidence.restartDrain = await gate(() => waitForAppConnectionsToClose(pg, DATABASE));
  need(await portFree(4321), 'API_RESTART_DID_NOT_RELEASE_PORT');
  await startApi();
  for (const record of actors) await watch(record);
  need(await wait(() => actors.every((record, i) => record.ready > ready[i]), 40_000), 'BROWSER_WS_DID_NOT_RECONNECT');
  await quiet();
  const after = await businessFingerprint(); need(equal(before, after), 'API_RESTART_CHANGED_DURABLE_STATE');
  evidence.restart = { before, after, unchanged: true };
  need((await getTask(people.employee)).evaluation?.rating === 4 && (await hierarchy(people.hr)).hrAccess === false && (await hierarchy(people.employee)).manager === null, 'RESTART_DID_NOT_PRESERVE_REVIEW_OR_REVOCATION');
  await list(people.employee, 'Tasks assigned to you'); await resetFilters(people.employee); await uiListMatches(people.employee, { scope: 'mine', limit: 25 });
  await list(people.admin, 'All tasks'); await resetFilters(people.admin); const all = await uiListMatches(people.admin, { scope: 'all', limit: 25 });
  need(all.total === 27 && !await has(people.hr, 'HR overall view'), 'RESTART_SCOPE_OR_TOTAL_WRONG');
});
add('final-integrity', 'Original global roles/inactive fixture and unrelated core message/file data remain unchanged', async () => {
  await preserveCore();
  const roles = await rows('select role,count(*)::int as n from users group by role order by role');
  need(equal(roles, [{ role: 'admin', n: 1 }, { role: 'member', n: 8 }]), 'GLOBAL_ROLE_SET_CHANGED');
  need((await row('select count(*)::int as n from users where not is_active')).n === 1 && !(await row('select is_active from users where id=$1', [people.inactive.id])).is_active, 'INACTIVE_FIXTURE_CHANGED');
  need(await total('work_tasks') === 27 && await total('task_evaluations') === 1 && await total('task_access_history') === 5 && await total('admin_account_audit') === 3, 'FINAL_BUSINESS_COUNTS_WRONG');
  evidence.final = { accounts: await fingerprint(['users']), unrelatedCore: await fingerprint(CORE_TABLES), module: await moduleFingerprint(),
    counts: { accounts: 9, browserActors: 7, tasks: 27, manualReviews: 1, moduleAccessEvents: 5, intentionalAccountStatusEvents: 3 } };
});
add('fault-injection-ledger', 'Exactly two synthetic 404s/context holds and one delayed body; all bounded, disposed and explicitly non-authority evidence', async () => {
  need(faultRecords.length === 3 && equal(faultRecords.map(item => item.id).sort(),
    ['late-detail-across-refresh', 'masked-task-read-404', 'masked-task-write-404']), 'SYNTHETIC_FAULT_LEDGER_COUNT_WRONG');
  for (const entry of faultRecords) {
    need(entry.closed && entry.errors === 0 && !entry.timedOut && entry.evidenceClass === 'FAULT_INJECTION_NOT_SERVER_AUTHORITY', 'SYNTHETIC_FAULT_NOT_CLEANLY_DISPOSED');
    if (entry.kind === 'masked-404') need(entry.actor === 'manager' && entry.targetRequests === 1 && entry.responsesSent === 1 &&
      entry.http404 === 1 && entry.console404 === 1 && entry.contextRequests === 1 && entry.contextReleases === 1 && entry.contextResponses === 1 &&
      entry.clearedWhileContextPending && entry.recoveredFromRealContext, 'SYNTHETIC_404_EXPECTATION_MISMATCH');
    else need(entry.actor === 'employee' && entry.kind === 'delayed-detail-body' && entry.matched === 1 && entry.ready === 1 && entry.released === 1 &&
      entry.delivered === 1 && entry.abortedAtRelease && entry.fetchRestored && !entry.staleRendered && entry.heldBeforeRealChange &&
      entry.crossedRealInvalidation && entry.staleAbsenceVerified, 'SYNTHETIC_LATE_BODY_EXPECTATION_MISMATCH');
  }
  need(activeMaskedFaults.size === 0 && actors.every(record => !record.maskedFault && !record.lateDetail &&
    record.syntheticHttp404 === (record.key === 'manager' ? 2 : 0) && record.syntheticConsole404 === (record.key === 'manager' ? 2 : 0)), 'SYNTHETIC_COUNTER_OR_LIFECYCLE_MISMATCH');
  for (const record of actors) need(await gate(() => record.page.evaluate(() => !window.__tasksLateDetailProbe)), 'SYNTHETIC_BROWSER_PROBE_REMAINS');
});
add('runtime-policy', 'No unexpected browser/root errors, blocked external requests, media attempts or audit waivers', async () => {
  need(accessibility.length === 20 && captures.length === 20, 'VISUAL_MATRIX_INCOMPLETE');
  need(runtimeClean(), 'UNEXPECTED_RUNTIME_OR_PRIVACY_ERROR');
  need(actors.every(record => record.ready >= 3 && record.changed > 0 || record.key === 'outsider' && record.ready >= 3), 'BROWSER_EVENT_COVERAGE_INCOMPLETE');
  for (const record of actors) need(await gate(() => record.page.evaluate(() => !!navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function')), 'MEDIA_DENIAL_INSTRUMENTATION_MISSING');
});

// These two checks always run, even when setup/import/build/a journey check fails.
const cleanupCheck = { id: 'ordered-teardown', name: 'Browsers -> API -> physical pool drain -> web -> PG; all owned ports released', pass: null, status: 'not_run' };
const finalRuntimeCheck = { id: 'runtime-through-teardown', name: 'Privacy-safe runtime counters remain clean through teardown', pass: null, status: 'not_run' };
checks.push(cleanupCheck, finalRuntimeCheck);
let completed = false;
try {
  watchdog = setTimeout(() => cancel('RUN_WATCHDOG_8_MINUTES'), RUN_MS);
  for (const entry of plan) await runStep(entry);
  completed = true;
} catch (error) {
  if (!current || current.pass !== false) {
    checks.push({ id: 'harness-failure', name: 'Harness setup or lifecycle failure', pass: false, status: 'failed', code: codeOf(error) });
  }
  say(`FAIL tasks/${current?.id ?? 'setup'}: ${codeOf(error)}`);
  process.exitCode = 1;
  // Deliberately no automatic failure photograph: a failed identity/mask must never leak a frame.
} finally {
  clearTimeout(watchdog);
  await stop();
  const cleaned = ['browsers', 'api', 'poolConnections', 'web', 'postgres', 'ports'].every(key => cleanup[key]?.pass === true);
  Object.assign(cleanupCheck, { pass: cleaned, status: cleaned ? 'passed' : 'failed', ...(!cleaned ? { code: 'ORDERED_TEARDOWN_FAILED' } : {}) });
  const cleanRuntime = runtimeClean();
  Object.assign(finalRuntimeCheck, { pass: cleanRuntime, status: cleanRuntime ? 'passed' : 'failed', ...(!cleanRuntime ? { code: 'UNEXPECTED_RUNTIME_OR_PRIVACY_ERROR' } : {}) });
  const success = completed && cleaned && cleanRuntime && checks.every(check => check.pass === true);
  let result = { runId, policy: 'LOCAL_SYNTHETIC_FIXTURE_NO_LIVE_GRANTS_OR_DEPLOYMENT_ACTIONS', startedIst, finishedIst: istNow(), elapsedMs: Math.round(performance.now() - started),
    success, realEmailsSent: 0, passed: checks.filter(check => check.pass === true).length, failed: checks.filter(check => check.pass === false).length,
    notRun: checks.filter(check => check.pass === null).length, planned: checks.length, checks,
    execution: { frontendMode: 'production', frontendBuild: buildResult, backendMode: 'test', api: API, web: WEB, pgPort: 54351,
      limitsMs: { stepAndBuild: STEP_MS, journey: RUN_MS, browserTeardown: 35_000, otherTeardownStages: 25_000, syntheticHold: FAULT_HOLD_MS }, noExternalTargetsAccepted: true },
    fixturePolicy: { newDatabaseOnly: true, noSharedReset: true, signupRoles: 'first Admin, remaining Member', syntheticAccountsPlanned: 9,
      browserContextsPlanned: 7, apiPaginationFixtureTasks: 25, fixturePasswordsAndTokensRetainedInMemoryOnly: true,
      preservedBusinessSnapshotsExcludeOnlyPresenceTimestampAndAuthenticationBookkeeping: true },
    accessibility, captures, negativeBatches, evidence, httpStatuses, counters, cleanup,
    faultInjection: { evidenceClass: 'FAULT_INJECTION_NOT_SERVER_AUTHORITY', expected: { http404: 2, consoleResource404: 2, heldContextRequests: 2, delayedBodies: 1 },
      maxHoldMs: FAULT_HOLD_MS, records: faultRecords, bodiesHeadersRequestsAndSecretsRecorded: false },
    actors: actors.map(record => Object.fromEntries(['key', 'ready', 'changed', 'updated', 'created', 'wireChanges', 'pageErrors', 'consoleErrors', 'httpErrors', 'networkErrors', 'networkFailures', 'external',
      'socketErrors', 'payloadErrors', 'mediaRequests', 'expected401', 'cancelledReads', 'syntheticHttp404', 'syntheticConsole404'].map(key => [key, record[key]]))),
    safety: { mailProvider: 'disabled', employeeAuth: false, purgeUnusedUploads: false, seedDemo: false, callsEnabled: false, stunTurnConfigured: false,
      mediaAttempts: actors.reduce((n, record) => n + record.mediaRequests, 0), externalRequestsBlocked: actors.reduce((n, record) => n + record.external, 0), guardBlocks: counters.guardBlocked + counters.buildGuardBlocked,
      traceOrHarRecorded: false, automaticFailureCapture: false, violationsWaived: 0 },
    screenshots: `reports/screenshots/tasks/${runId}/`, privateRuntimeDirectory: `.tmp/tasks-${runId}/`,
    limitations: ['LOCAL synthetic tests only; test execution is not a live grant or deployment action.',
      'Synthetic accounts and an isolated real PostgreSQL/API, not live data, physical cameras/microphones or physical-device validation.',
      'Chrome 1440/390 viewport emulation only; not cross-browser, distributed, TLS, load or security certification.',
      '25 API-labelled pagination fixtures plus one form-created task and one post-revocation fixture; no load test.',
      'Unicode metadata is temporarily API-seeded on the existing task, then priority-only saved, natively re-entered and restored through the UI before review; revision/update timestamps advance normally.',
      'Two exact one-shot browser HTTP 404s are FAULT INJECTION, not genuine server authority/revocation proof. Only their two exact resource-console diagnostics are expected; all other runtime policies remain enforced.',
      'Each fault holds the following context GET before dispatch, then resumes the real API; it does not fabricate a context or permission grant.',
      'One buffered successful detail body is synthetically marked and delayed across a genuine UI metadata write/WS refresh. This tests late-result rejection, not real transport latency or a delayed response across actual revocation.',
      'Revocation starts from populated team lists and HR performance; no unsaved draft is typed across unrelated fixture writes.',
      'Reviewed tasks have one manual rating; this journey does not invent productivity scores or infer reporting links.',
      'Private cluster/build artifacts are retained without plaintext fixture credentials; do not reuse this run directory.',
      'A report is attempted in finally on every run including import/build/timeouts; an unwritable report filesystem or external SIGKILL cannot be recovered by JavaScript.'] };
  try {
    let serialized = JSON.stringify(result, null, 2) + '\n';
    if ([...secrets].some(secret => serialized.includes(secret))) {
      result = { runId, success: false, passed: 0, failed: 1, checks: [{ id: 'report-privacy', pass: false, code: 'REPORT_PRIVACY_FILTER_FAILED' }], cleanup };
      serialized = JSON.stringify(result, null, 2) + '\n'; process.exitCode = 1;
    }
    safeDirectory(path.join(ROOT, 'reports'));
    fs.writeFileSync(reportPath, serialized, { flag: 'wx', mode: 0o600 });
    say(`Tasks LOCAL browser result: ${result.passed} passed, ${result.failed} failed, ${result.notRun ?? 0} not run. ${reportPath}`);
  } catch { say('FAIL tasks/report: SAFE_REPORT_WRITE_FAILED'); process.exitCode = 1; }
  if (!success) process.exitCode = 1;
  for (const key of Object.keys(originalConsole)) console[key] = originalConsole[key];
  for (const [key, value] of Object.entries(originalEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  process.umask(originalUmask);
  process.removeListener('unhandledRejection', onAsyncError); process.removeListener('uncaughtException', onAsyncError);
  process.removeListener('SIGINT', onInterrupt); process.removeListener('SIGTERM', onInterrupt);
}
