// Parent-run, LOCAL acceptance journey: node e2e/workspace-sections.mjs
// Authoring verification is node --check ONLY. Do not infer a browser/build result from this file.
// 83 planned checks: 46 journey/lifecycle checks + 34 strict axe/layout/capture cases + 3 finally checks.
// Real production frontend, API, PostgreSQL and browser WS; FOUR fresh synthetic accounts.
// One real API invite -> UI Decline proves history invalidation WITHOUT Start/Accept/capture/RTC.
// 31 explicitly synthetic TERMINAL call-metadata fixtures exercise pagination/duration, NOT media.
// e2e/collaboration.mjs remains the separate native-media evidence; this journey does not rerun it.
// Never use shared startStack/openBrowser/signIn/checker/live helpers: some reset global .tmp/e2e
// or retain raw diagnostics. Only installed, side-effect-free UI helpers are used below.
import './guard.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = 'http://127.0.0.1:4322';
const WEB = 'http://127.0.0.1:5322';
const WS = 'ws://127.0.0.1:4322/ws';
const PORTS = [4322, 5322, 54352];
const DATABASE = 'workspace_sections_browser';
const META = 'https://www.meta.ai/'; // DOM inspection ONLY; never fetch or activate this destination.
const STEP_MS = 120_000, RUN_MS = 10 * 60_000;
const EXPECTED_CHECKS = 83, EXPECTED_VISUAL_CASES = 34;
const runId = randomBytes(12).toString('hex');
const dir = path.join(ROOT, '.tmp', `workspace-sections-${runId}`);
const dist = path.join(dir, 'web'), databaseDir = path.join(dir, 'database');
const shots = path.join(ROOT, 'reports', 'screenshots', 'workspace-sections', runId);
const reportPath = path.join(ROOT, 'reports', `workspace-sections-browser-${runId}.json`);
const ACTORS = { admin: 'Fixture Section Admin', member: 'Fixture Section Member', peer: 'Fixture Section Peer', outsider: 'Fixture Section Outsider' };
const QUERY = 'workspaceprobe';
const CHAT_MESSAGE = 'Synthetic workspaceprobe conversation message for the sections journey.';
const PUBLIC_MESSAGE = 'Synthetic workspaceprobe public attachment message.';
const PRIVATE_MESSAGE = 'Synthetic workspaceprobe private attachment message.';
const ANNOUNCEMENT = 'Synthetic lasting announcement. This is a channel message, not a disappearing status.';
const HISTORY_KEYS = ['id', 'channelId', 'callerId', 'calleeId', 'kind', 'state', 'createdAt', 'answeredAt', 'startedAt', 'endedAt', 'reason'];
const BUSINESS_TABLES = ['users', 'channels', 'channel_members', 'messages', 'files', 'reactions', 'saved_messages', 'message_acks',
  'polls', 'poll_options', 'poll_votes', 'notifications', 'scheduled_messages', 'link_previews', 'calls', 'meetings',
  'admin_account_audit', 'task_hierarchy', 'work_tasks', 'task_evaluations', 'task_access_history'];
const VIEWS = ['updates', 'calls', 'communities', 'media-empty', 'media-results', 'starred', 'meta-ai', 'more'];
const originalUmask = process.umask(0o077);
const originalEnv = { NODE_ENV: process.env.NODE_ENV, TMPDIR: process.env.TMPDIR };
const originalConsole = Object.fromEntries(['log', 'warn', 'error', 'info', 'debug'].map(key => [key, console[key]]));
const originalEmitWarning = process.emitWarning;
const say = text => originalConsole.log.call(console, text); // Fixed labels/codes, never exceptions.
const istNow = () => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'medium', hour12: false }).format(new Date()) + ' IST';
const startedIst = istNow(), started = performance.now();
const checks = [], plan = [], actors = [], accessibility = [], captures = [], readOnlyEvidence = [];
const people = {}, channels = {}, files = {}, evidence = {}, cleanup = {}, httpStatuses = {};
const secrets = new Set(), children = new Set(), ownedPorts = new Set(), fixtureIds = new Set();
const counters = { rootErrors: 0, rootWarnings: 0, nodeWarnings: 0, asyncErrors: 0, guardBlocked: 0, childGuardBlocked: 0,
  postgresErrors: 0, postgresWarnings: 0, webErrors: 0, captureErrors: 0, unexpectedBrowserExit: 0, prohibitedHarnessWrites: 0 };
const buildDiagnostics = { stdoutChunks: 0, stderrChunks: 0, warningLines: 0, rawTextRetained: false };
const controller = new AbortController();
let ui, puppeteer, EmbeddedPostgres, binaries, loadConfig, start, db, tx, closeDb, waitForAppConnectionsToClose;
let stopScheduler, stopCleanup, stopCallMaintenance;
let pg, pgOpening, databaseCreated = false, config, running, apiOpening, web, browser, browserOpening;
let stopping = false, stopPromise, current, watchdog, frontendBuild = 'not_run', preflightPassed = false;
let chatMessageId, publicMessageId, privateMessageId, realCallId, realCallClient, firstHistoryCursor, firstHistoryBoundary;
let historyFixtureCount = 0, realLifecycleCompleted = false, accountRevoked = false, historyReadsOnly = false;
let historyWriteAttempts = 0, axeSource, privateFilesFingerprint;

class Failure extends Error { constructor(code) { super(code); this.safeCode = code; } }
const need = (condition, code) => { if (!condition) throw new Failure(code); };
const codeOf = error => {
  if (error instanceof Failure) return error.safeCode;
  // Classify tool races in memory only; never publish a raw exception/selector/URL or waive it.
  const message = String(error?.message ?? '');
  if (/detached from document|not attached to the DOM/i.test(message)) return 'DETACHED_BROWSER_TARGET';
  if (/not clickable|not an Element|not visible/i.test(message)) return 'BROWSER_TARGET_NOT_INTERACTABLE';
  if (/Execution context was destroyed/i.test(message)) return 'BROWSER_CONTEXT_CHANGED';
  if (error?.name === 'TimeoutError') return 'BROWSER_ACTION_TIMEOUT';
  return 'UNEXPECTED_CHECK_ERROR';
};
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hash = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const credential = () => { const value = `T1-${randomBytes(24).toString('base64url')}`; secrets.add(value); return value; };
function cancel(code) { if (!controller.signal.aborted) controller.abort(new Failure(code)); }
function alive() { if (controller.signal.aborted) throw controller.signal.reason; if (stopping) throw new Failure('RUN_STOPPING'); }
console.error = () => { counters.rootErrors += 1; };
console.warn = () => { counters.rootWarnings += 1; };
console.log = (...args) => { if (args.some(value => typeof value === 'string' && value.includes('[guard] blocked'))) counters.guardBlocked += 1; };
console.info = console.debug = () => undefined;
// A dependency warning is counted (and fails the runtime check), not printed with raw details.
process.emitWarning = () => { counters.nodeWarnings += 1; };
const onAsyncError = () => { counters.asyncErrors += 1; cancel('UNEXPECTED_ASYNC_ERROR'); };
const onInterrupt = () => cancel('RUN_INTERRUPTED');
process.on('unhandledRejection', onAsyncError); process.on('uncaughtException', onAsyncError);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, onInterrupt);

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
  do { if (await gate(predicate)) return true; await gate(() => pause(70)); } while (performance.now() < end);
  return false;
}
const click = (a, label) => gate(() => ui.click(a.page, label));
const fill = (a, label, value) => gate(() => ui.fill(a.page, label, value));
const choose = (a, label, option) => gate(() => ui.choose(a.page, label, option));
const sees = (a, text) => gate(() => ui.sees(a.page, text));
const has = (a, label) => gate(() => ui.has(a.page, label));
const until = (a, fn, ...args) => gate(() => ui.until(a.page, fn, 12_000, ...args));
const evaluate = (a, fn, ...args) => gate(() => a.page.evaluate(fn, ...args));
const rows = (sql, params = []) => gate(() => db.many(sql, params));
const row = (sql, params = []) => gate(() => db.one(sql, params));
const query = input => new URLSearchParams(Object.entries(input).filter(([, value]) => value !== undefined && value !== null).map(([key, value]) => [key, String(value)])).toString();
function add(id, name, action) { const check = { id, name, pass: null, status: 'not_run' }; checks.push(check); plan.push({ check, action }); }
async function runStep(entry) {
  current = entry.check; current.status = 'running'; const startTime = performance.now();
  const timer = setTimeout(() => cancel('STEP_WATCHDOG_2_MINUTES'), STEP_MS);
  try { await gate(entry.action); current.pass = true; current.status = 'passed'; say(`PASS workspace-sections/${current.id}`); }
  catch (error) { current.pass = false; current.status = 'failed'; current.code = codeOf(error); throw error; }
  finally { clearTimeout(timer); current.elapsedMs = Math.round(performance.now() - startTime); }
}
async function portFree(port) {
  return bounded(() => new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', error => error.code === 'EADDRINUSE' ? resolve(false) : reject(new Failure('PORT_PROBE_FAILED')));
    probe.listen({ port, host: '127.0.0.1', exclusive: true }, () => probe.close(error => error ? reject(new Failure('PORT_PROBE_FAILED')) : resolve(true)));
  }), 2500, 'PORT_PROBE_TIMEOUT');
}
function safeDirectory(folder, fresh = false) {
  need(fs.realpathSync(ROOT) === ROOT && folder.startsWith(ROOT + path.sep), 'UNSAFE_OUTPUT_ROOT');
  let at = ROOT;
  for (const piece of path.relative(ROOT, folder).split(path.sep)) {
    at = path.join(at, piece);
    if (fs.existsSync(at)) {
      need(!(fresh && at === folder), 'PRIVATE_DIRECTORY_ALREADY_EXISTS');
      const stat = fs.lstatSync(at);
      need(stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(at) === at, 'UNSAFE_OUTPUT_DIRECTORY');
    } else fs.mkdirSync(at, { mode: 0o700 });
  }
}
function localUrl(route) {
  need(typeof route === 'string' && route.startsWith('/api/') && !route.includes('..') && !route.includes('\\'), 'UNSAFE_API_ROUTE');
  const url = new URL(route, API);
  need(url.origin === API && !url.username && !url.password && !url.hash, 'UNSAFE_API_TARGET');
  return url;
}
async function request(route, person, method = 'GET', body, binary = false) {
  const url = localUrl(route);
  if (historyReadsOnly && method !== 'GET') { historyWriteAttempts += 1; throw new Failure('WRITE_DURING_HISTORY_READ'); }
  if (method !== 'GET' && url.pathname.startsWith('/api/calls') && !(url.pathname === '/api/calls' && method === 'POST' && current?.id === 'calls-live-invite-decline')) {
    counters.prohibitedHarnessWrites += 1; throw new Failure('PROHIBITED_CALL_CONTROL');
  }
  return gate(async () => {
    const response = await fetch(url, { method, redirect: 'error', cache: 'no-store',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
      headers: { ...(person?.token ? { authorization: `Bearer ${person.token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    httpStatuses[response.status] = (httpStatuses[response.status] ?? 0) + 1;
    let data = null;
    if (binary && response.status === 200) {
      need(Number(response.headers.get('content-length')) <= 128 * 1024, 'UNEXPECTED_FILE_SIZE');
      data = Buffer.from(await response.arrayBuffer()); need(data.length <= 128 * 1024, 'UNEXPECTED_FILE_SIZE');
    } else if (response.status !== 204) {
      try { data = await response.json(); } catch { throw new Failure('LOCAL_RESPONSE_NOT_JSON'); }
    }
    // Bodies/headers remain local variables. Only status COUNTS are reportable.
    return { status: response.status, data };
  });
}
async function expect(route, person, status = 200, method = 'GET', body) {
  const answer = await request(route, person, method, body);
  need(answer.status === status, 'UNEXPECTED_API_STATUS');
  if (status >= 400) {
    need(answer.data && equal(Object.keys(answer.data), ['error']), 'DENIAL_EXPOSED_RECORD');
    if (status === 401 || status === 404) need(equal(Object.keys(answer.data.error).sort(), ['code', 'message']), 'DENIAL_EXPOSED_EXTRA_FIELDS');
    const forbidden = [channels.private?.name, channels.updatesPrivate?.name, files.privateImage?.name, PRIVATE_MESSAGE, ...secrets].filter(Boolean);
    need(!forbidden.some(value => JSON.stringify(answer.data).includes(value)), 'DENIAL_EXPOSED_PRIVATE_TEXT');
  }
  return answer.data;
}
async function fingerprint(tables = BUSINESS_TABLES) {
  const result = [];
  for (const table of tables) {
    need(BUSINESS_TABLES.includes(table), 'UNSAFE_TABLE');
    const expression = table === 'users' ? "to_jsonb(t) - 'last_seen_at'" : 'to_jsonb(t)';
    // Call xmin/ctid additionally catch a no-op rewrite or expiry attempt even if display data matches.
    const mvcc = table === 'calls' ? " || t.xmin::text || t.ctid::text" : '';
    const values = await rows(`select md5((${expression})::text${mvcc}) as h from ${table} t order by h`);
    result.push({ table, rows: values.length, sha256: hash(values.map(value => value.h)) });
  }
  return result;
}
async function quiet(records = actors) {
  need(await wait(() => records.filter(a => !a.closed).every(a => a.pending.size === 0 && performance.now() - a.lastActivity > 650)), 'BROWSER_REQUESTS_DID_NOT_SETTLE');
}
async function readOnly(label, action, onlyHistory = false) {
  await quiet(); const before = await fingerprint();
  const mutations = actors.map(a => a.mutations), callEvents = actors.map(a => a.callUpdated);
  const attempts = historyWriteAttempts; historyReadsOnly = onlyHistory;
  try { await action(); await quiet(); }
  finally { historyReadsOnly = false; }
  const after = await fingerprint();
  need(equal(before, after), 'READ_CHANGED_BUSINESS_ROWS');
  need(equal(mutations, actors.map(a => a.mutations)) && attempts === historyWriteAttempts, 'READ_SENT_MUTATION');
  need(equal(callEvents, actors.map(a => a.callUpdated)), 'READ_EMITTED_CALL_EVENT');
  readOnlyEvidence.push({ label, tables: before.map(item => item.table), before: hash(before), after: hash(after), unchanged: true, callMvccUnchanged: true, browserWrites: 0, callEvents: 0 });
}

// Only known scoped readers may cancel. No blanket ERR_ABORTED, navigation, HTTP, or teardown waiver.
// A GET cancelled during its CORS preflight can fail its OPTIONS request instead of the GET.
function cancelledScopedRead(req, url) {
  if (req.failure()?.errorText !== 'net::ERR_ABORTED' || url.origin !== API) return false;
  const keys = { '/api/calls/history': ['limit', 'before'], '/api/search': ['q', 'type', 'channelId', 'userId', 'from', 'to', 'sort', 'offset', 'limit'], '/api/saved': [] }[url.pathname];
  if (!keys || [...url.searchParams.keys()].some(key => !keys.includes(key))) return false;
  return req.method() === 'GET' || req.method() === 'OPTIONS' && req.headers()['access-control-request-method'] === 'GET';
}
function countDenied(a, kind) {
  const field = { capture: 'mediaAttempts', rtc: 'rtcAttempts', socket: 'externalSockets', external: 'externalWindows' }[kind];
  if (field) a[field] += 1; else a.payloadErrors += 1;
}
async function signIn(a) {
  await gate(() => a.page.goto(WEB, { waitUntil: 'domcontentloaded' }));
  need(await sees(a, 'Sign in to'), 'SIGNIN_FORM_MISSING');
  need(await evaluate(a, () => !localStorage.getItem('teamtalk.token') && !document.querySelector('select')), 'FRESH_SIGNIN_OR_ROLE_PICKER_WRONG');
  await fill(a, 'Email', a.email); await fill(a, 'Password', a.password);
  need(await evaluate(a, () => document.querySelector('input[autocomplete="current-password"]')?.type === 'password'), 'PASSWORD_NOT_MASKED');
  await click(a, 'Sign in');
  need(await gate(() => ui.inWorkspace(a.page)) && await wait(() => a.ready > 0), 'REAL_SIGNIN_OR_WS_FAILED');
  a.token = await evaluate(a, () => localStorage.getItem('teamtalk.token'));
  need(typeof a.token === 'string' && a.token.length > 20, 'SESSION_NOT_AVAILABLE'); secrets.add(a.token);
  const identity = await expect('/api/auth/me', a);
  need(identity.user.id === a.id && identity.user.email === a.email && identity.user.isActive && !identity.user.isDemo && identity.user.role === (a.key === 'admin' ? 'admin' : 'member'), 'WRONG_REAL_IDENTITY');
  a.verifiedIdentity = true;
}
async function actor(key) {
  const context = await gate(() => browser.createBrowserContext());
  const a = { ...people[key], key, context, page: null, verifiedIdentity: false, closed: false, ready: 0,
    pageErrors: 0, consoleErrors: 0, consoleWarnings: 0, httpErrors: 0, networkErrors: 0, payloadErrors: 0, socketErrors: 0,
    externalRequests: 0, externalSockets: 0, externalWindows: 0, metaRequests: 0, mediaAttempts: 0, rtcAttempts: 0,
    forbiddenCallWrites: 0, callSignals: 0, callUpdated: 0, callTerminal: 0, userUpdated: 0, channelLeft: 0,
    historyRequests: 0, historyResponses: 0, historyCursors: 0, searchRequests: 0, fileResponses: 0, savedResponses: 0,
    mutations: 0, cancelledReads: 0, cancelledPreflights: 0, navigations: 0, declineRequests: 0,
    pending: new Set(), lastActivity: performance.now(), themeColors: {}, lastHistoryQuery: null, lastSearchQuery: null, allowedDecline: null };
  actors.push(a); people[key] = a;
  const page = a.page = await gate(() => context.newPage()); page.who = key;
  page.setDefaultTimeout(12_000); page.setDefaultNavigationTimeout(15_000);
  await gate(() => page.setViewport({ width: 1440, height: 1000 }));
  await gate(() => page.emulateTimezone('Asia/Calcutta'));
  await gate(() => page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]));
  await gate(() => context.overridePermissions(WEB, []));
  await gate(() => page.exposeFunction('__workspaceDenied', kind => countDenied(a, kind)));
  await gate(() => page.evaluateOnNewDocument((socketUrl, webOrigin) => {
    const denied = kind => { void window.__workspaceDenied(kind); };
    const noMedia = () => { denied('capture'); return Promise.reject(new DOMException('Capture is prohibited in this journey.', 'NotAllowedError')); };
    if (navigator.mediaDevices) for (const key of ['getUserMedia', 'getDisplayMedia', 'enumerateDevices']) {
      Object.defineProperty(navigator.mediaDevices, key, { configurable: true, value: noMedia });
    }
    for (const key of ['getUserMedia', 'webkitGetUserMedia', 'mozGetUserMedia']) Object.defineProperty(navigator, key, { configurable: true, value: (_constraints, _success, failure) => {
      denied('capture'); failure?.(new DOMException('Capture is prohibited in this journey.', 'NotAllowedError'));
    } });
    // Refuse before native construction: even a regression cannot create media/STUN/TURN traffic.
    for (const key of ['RTCPeerConnection', 'webkitRTCPeerConnection']) if (window[key]) {
      window[key] = new Proxy(window[key], { construct() { denied('rtc'); throw new DOMException('RTC is prohibited in this journey.', 'NotAllowedError'); } });
    }
    const NativeSocket = window.WebSocket;
    window.WebSocket = new Proxy(NativeSocket, { construct(target, args) {
      if (String(args[0]) !== socketUrl) { denied('socket'); throw new DOMException('External socket blocked.', 'SecurityError'); }
      return Reflect.construct(target, args);
    } });
    const nativeOpen = window.open;
    window.open = function (target, ...rest) {
      let local = false; try { local = new URL(String(target), location.href).origin === webOrigin; } catch { /* fail closed */ }
      if (!local) { denied('external'); return null; }
      return nativeOpen.call(this, target, ...rest);
    };
    window.__workspaceSafetyReady = true;
  }, WS, WEB));
  page.on('pageerror', () => { a.pageErrors += 1; });
  page.on('console', message => {
    if (message.type() === 'error') a.consoleErrors += 1;
    if (message.type() === 'warn' || message.type() === 'warning') a.consoleWarnings += 1;
    // No message text, arguments, location, headers or raw exception is retained.
  });
  page.on('dialog', dialog => { a.pageErrors += 1; void dialog.dismiss().catch(() => { a.pageErrors += 1; }); });
  page.on('popup', popup => { a.externalWindows += 1; void popup.close().catch(() => { a.pageErrors += 1; }); });
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) a.navigations += 1; });
  await gate(() => page.setRequestInterception(true));
  page.on('request', req => {
    let url; try { url = new URL(req.url()); } catch { a.networkErrors += 1; void req.abort().catch(() => { a.networkErrors += 1; }); return; }
    if (url.hostname === 'www.meta.ai' || url.hostname === 'meta.ai' || url.hostname.endsWith('.meta.ai')) a.metaRequests += 1;
    const allowed = [API, WEB].includes(url.origin) || url.protocol === 'data:' || url.protocol === 'blob:' && url.origin === WEB || url.href === 'about:blank';
    if (!allowed) { a.externalRequests += 1; void req.abort('blockedbyclient').catch(() => { a.networkErrors += 1; }); return; }
    if (url.origin === API) {
      a.pending.add(req); a.lastActivity = performance.now();
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method())) {
        a.mutations += 1;
        if (historyReadsOnly) historyWriteAttempts += 1;
        if (url.pathname.startsWith('/api/calls')) {
          const permitted = req.method() === 'POST' && a.key === 'peer' && a.allowedDecline && url.pathname === `/api/calls/${a.allowedDecline}/decline` && a.declineRequests === 0;
          if (!permitted) { a.forbiddenCallWrites += 1; void req.abort('blockedbyclient').catch(() => { a.networkErrors += 1; }); return; }
          a.declineRequests += 1;
        }
      }
      if (url.pathname === '/api/calls/history' && req.method() === 'GET') {
        a.historyRequests += 1; a.lastHistoryQuery = Object.fromEntries(url.searchParams);
        if (url.searchParams.has('before')) a.historyCursors += 1;
        if (url.searchParams.get('limit') !== '25') a.payloadErrors += 1;
      }
      if (url.pathname === '/api/search' && req.method() === 'GET') { a.searchRequests += 1; a.lastSearchQuery = Object.fromEntries(url.searchParams); }
    }
    void req.continue().catch(() => { a.networkErrors += 1; });
  });
  page.on('requestfinished', req => { if (a.pending.delete(req)) a.lastActivity = performance.now(); });
  page.on('requestfailed', req => {
    a.pending.delete(req); a.lastActivity = performance.now();
    let url; try { url = new URL(req.url()); } catch { a.networkErrors += 1; return; }
    if (cancelledScopedRead(req, url)) {
      if (req.method() === 'OPTIONS') a.cancelledPreflights += 1; else a.cancelledReads += 1;
    } else a.networkErrors += 1;
  });
  page.on('response', response => {
    if (response.status() >= 400) a.httpErrors += 1;
    let url; try { url = new URL(response.url()); } catch { a.networkErrors += 1; return; }
    if (url.origin !== API || response.request().method() !== 'GET' || response.status() !== 200) return;
    if (url.pathname === '/api/calls/history') a.historyResponses += 1;
    if (/^\/api\/files\/\d+(?:\/thumb)?$/.test(url.pathname)) a.fileResponses += 1;
    if (url.pathname === '/api/saved') a.savedResponses += 1;
  });
  const cdp = a.cdp = await gate(() => page.createCDPSession()); await gate(() => cdp.send('Network.enable'));
  cdp.on('Network.webSocketCreated', event => { if (event.url !== WS) a.externalSockets += 1; });
  cdp.on('Network.webSocketFrameError', () => { a.socketErrors += 1; });
  cdp.on('Network.webSocketFrameReceived', event => {
    try {
      const message = JSON.parse(event.response.payloadData); // Inspect in memory; NEVER serialize frames.
      if (message.t === 'ready') { a.ready += 1; if (message.userId !== a.id) a.payloadErrors += 1; }
      if (message.t === 'call.signal') a.callSignals += 1;
      if (message.t === 'user.updated') a.userUpdated += 1;
      if (message.t === 'channel.left') a.channelLeft += 1;
      if (message.t === 'call.updated') {
        a.callUpdated += 1;
        if (![message.call.callerId, message.call.calleeId].includes(a.id)) a.payloadErrors += 1;
        if (['ended', 'declined', 'missed', 'failed'].includes(message.call.state)) a.callTerminal += 1;
      }
    } catch { a.payloadErrors += 1; }
  });
  await signIn(a); await quiet([a]); return a;
}
async function closeLayers(a) {
  for (let i = 0; i < 6; i += 1) {
    const layer = await evaluate(a, () => document.querySelector('[data-popover]') ? 'popover'
      : document.querySelector('button[aria-label="Close picture"]') ? 'picture'
        : document.querySelector('[aria-label="Side panel"]') ? 'panel'
          : document.querySelector('[role="dialog"][aria-label="List of conversations"]') ? 'drawer'
            : [...document.querySelectorAll('[role="dialog"]')].some(node => ['Browse channels', 'Meetings'].includes(node.querySelector('h2')?.textContent.trim())) ? 'ordinary'
              : [...document.querySelectorAll('button')].some(node => node.textContent.trim() === 'Close call notice') ? 'notice'
                : document.querySelector('[role="dialog"]') ? 'unknown' : null);
    if (!layer) return;
    need(layer !== 'unknown', 'UNEXPECTED_DIALOG_NO_AUTOMATIC_ACTION');
    if (layer === 'popover' || layer === 'drawer') await gate(() => a.page.keyboard.press('Escape'));
    else await click(a, { picture: 'Close picture', panel: 'Close panel', ordinary: 'Close', notice: 'Close call notice' }[layer]);
    await gate(() => pause(60));
  }
  throw new Failure('LAYER_CLOSE_DID_NOT_SETTLE');
}
async function nav(a, label) {
  await closeLayers(a);
  if (!await evaluate(a, () => Boolean(document.querySelector('nav[aria-label="Conversations"]')))) await click(a, 'Open the list of conversations');
  await click(a, label);
  const route = { Updates: '/updates', Calls: '/calls', 'Meta AI': '/meta-ai', 'Task Management': '/tasks', 'Admin panel': '/admin' }[label];
  if (route) need(await until(a, wanted => location.pathname === wanted, route), 'SECTION_ROUTE_WRONG');
  if (['Updates', 'Calls', 'Meta AI'].includes(label)) need(await until(a, title => document.querySelector('main h1')?.textContent.trim() === title, label), 'SECTION_HEADING_WRONG');
  await quiet([a]);
}
async function conversation(a, channel) {
  await closeLayers(a);
  if (!await evaluate(a, () => Boolean(document.querySelector('nav[aria-label="Conversations"]')))) await click(a, 'Open the list of conversations');
  const selector = `nav[aria-label="Conversations"] a[href="/c/${channel.id}"]`;
  need(await until(a, sel => Boolean(document.querySelector(sel)), selector), 'CONVERSATION_LINK_MISSING');
  const link = await gate(() => a.page.$(selector)); await gate(() => link.click()); await link.dispose();
  need(await until(a, id => location.pathname === `/c/${id}` && Boolean(document.querySelector('main h1')), channel.id), 'CONVERSATION_ROUTE_WRONG');
  await quiet([a]);
}
async function callsView(a) {
  await nav(a, 'Calls');
  need(await until(a, () => document.querySelector('section[aria-label="Your call history"]')?.getAttribute('aria-busy') === 'false'), 'CALL_HISTORY_NOT_READY');
  // A link to the route already open need not remount it. SQL metadata fixtures deliberately do
  // NOT fake WS events: explicitly refresh between scenarios, never during the live invite test.
  await click(a, 'Refresh call history'); await quiet([a]);
  need(await until(a, () => document.querySelector('section[aria-label="Your call history"]')?.getAttribute('aria-busy') === 'false'), 'CALL_HISTORY_REFRESH_NOT_READY');
}
async function openMedia(a, text = '') {
  await nav(a, 'Meta AI'); await nav(a, 'Media');
  need(await sees(a, 'Shared file search · current access only') && await evaluate(a, () => document.activeElement?.getAttribute('aria-label') === 'Search shared files'), 'MEDIA_NOT_FILES_SEARCH');
  if (text) { await fill(a, 'Search shared files', text); await gate(() => pause(400)); await quiet([a]); }
}
async function fileResults(a, expected) {
  need(await until(a, names => {
    const region = document.querySelector('[aria-label="Media results"]');
    const actual = [...(region?.querySelectorAll('ul > li p.font-semibold') ?? [])].map(node => node.textContent.trim()).sort();
    return region?.getAttribute('aria-busy') === 'false' && JSON.stringify(actual) === JSON.stringify([...names].sort());
  }, expected), 'MEDIA_RESULT_SET_WRONG');
}
async function updatesMatch(a, archived = false) {
  const expected = await rows(`select c.id,c.name,c.visibility,cm.user_id is not null as joined,c.archived_at is not null as archived
    from channels c left join channel_members cm on cm.channel_id=c.id and cm.user_id=$1
    where c.kind='channel' and c.is_announcement and ($2::boolean or c.archived_at is null)
      and (c.visibility='public' or cm.user_id is not null) order by (c.archived_at is not null),c.name,c.id`, [a.id, archived]);
  need(await until(a, wanted => {
    const items = [...document.querySelectorAll('ul[aria-label="Announcement channels"] > li')];
    return items.length === wanted.length && items.every((node, i) => {
      const item = wanted[i];
      return node.querySelector('h2')?.textContent.trim() === `#${item.name}` && node.querySelector('a')?.getAttribute('href') === `/c/${item.id}`
        && node.textContent.includes(item.joined ? 'Joined' : 'Public preview') && (!item.archived || node.textContent.includes('Archived · read-only'));
    });
  }, expected), 'UPDATES_NOT_DATABASE_MEMBERSHIP_FILTERED');
  need(await sees(a, `${expected.length} announcement ${expected.length === 1 ? 'channel' : 'channels'} shown`), 'UPDATES_COUNT_WRONG');
  return expected;
}
async function history(person, before) {
  const data = await expect(`/api/calls/history?${query({ limit: 25, before })}`, person);
  need(equal(Object.keys(data).sort(), ['calls', 'nextCursor']) && Array.isArray(data.calls) && data.calls.length <= 25, 'HISTORY_ENVELOPE_WRONG');
  need(data.nextCursor === null || typeof data.nextCursor === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(data.nextCursor), 'HISTORY_CURSOR_NOT_OPAQUE');
  for (const call of data.calls) {
    need(equal(Object.keys(call).sort(), [...HISTORY_KEYS].sort()) && [call.callerId, call.calleeId].includes(person.id), 'HISTORY_EXPOSED_NONDISPLAY_OR_OTHER_PERSON_DATA');
  }
  return data;
}
async function storedHistory(person) {
  // Independent SQL truth, not an import of the production history/presentation helpers.
  return rows(`select c.id,c.channel_id as "channelId",c.caller_id as "callerId",c.callee_id as "calleeId",c.kind,c.state,c.reason,
    to_char(c.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "createdAt",
    to_char(c.answered_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "answeredAt",
    to_char(c.started_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "startedAt",
    to_char(c.ended_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "endedAt",
    case when c.started_at is not null and c.ended_at>=c.started_at then floor(extract(epoch from c.ended_at-c.started_at))::int else null end as seconds
    from calls c join channels ch on ch.id=c.channel_id
    join users caller on caller.id=c.caller_id join users callee on callee.id=c.callee_id
    where $1 in (c.caller_id,c.callee_id) and caller.is_active and callee.is_active and ch.kind='dm' and ch.archived_at is null
      and (select count(*) from channel_members cm where cm.channel_id=ch.id)=2
      and exists(select 1 from channel_members cm where cm.channel_id=ch.id and cm.user_id=c.caller_id)
      and exists(select 1 from channel_members cm where cm.channel_id=ch.id and cm.user_id=c.callee_id)
    order by c.created_at desc,c.id desc`, [person.id]);
}
const displayDto = value => Object.fromEntries(HISTORY_KEYS.map(key => [key, value[key]]));
const duration = seconds => seconds === null ? 'Not recorded' : seconds >= 3600 ? `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m ${seconds % 60}s` : seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
async function historyDom(a, expected) {
  const wanted = expected.map(call => ({ id: call.id, channel: call.channelId, at: call.createdAt, duration: duration(call.seconds),
    peer: Object.values(people).find(person => person.id === (call.callerId === a.id ? call.calleeId : call.callerId))?.name,
    direction: call.callerId === a.id ? 'Outgoing' : 'Incoming', kind: call.kind === 'voice' ? 'Voice call' : 'Video call',
    status: call.state === 'missed' && call.callerId === a.id ? 'No answer' : { declined: 'Declined', missed: 'Missed call', ended: 'Ended', failed: 'Failed', ringing: 'Ringing', connecting: 'Connecting', active: 'In progress' }[call.state] }));
  need(await until(a, records => {
    const items = [...document.querySelectorAll('ol[aria-label="Call history"] > li')];
    return items.length === records.length && items.every((node, i) => {
      const call = records[i];
      return node.dataset.callHistoryId === call.id && node.querySelector('h2')?.textContent.trim() === call.peer && node.querySelector('time')?.getAttribute('datetime') === call.at
        && node.querySelector('dd')?.textContent.trim() === call.duration && node.querySelector('a')?.getAttribute('href') === `/c/${call.channel}`
        && [call.direction, call.kind, call.status].every(text => node.textContent.includes(text));
    });
  }, wanted), 'HISTORY_UI_DIFFERS_FROM_STORED_METADATA');
  need(await sees(a, `${wanted.length} ${wanted.length === 1 ? 'call' : 'calls'} shown`), 'HISTORY_UI_COUNT_WRONG');
}
async function allHistory(person) {
  const result = [], used = new Set(); let cursor;
  for (let page = 0; page < 4; page += 1) {
    const data = await history(person, cursor); result.push(...data.calls);
    if (data.nextCursor === null) {
      need(new Set(result.map(call => call.id)).size === result.length, 'HISTORY_PAGINATION_DUPLICATES'); return result;
    }
    need(!used.has(data.nextCursor), 'HISTORY_CURSOR_LOOP'); used.add(data.nextCursor); cursor = data.nextCursor;
  }
  throw new Failure('HISTORY_PAGE_BOUND_EXCEEDED');
}
async function metaDom(a) {
  // Keyboard navigation commits asynchronously; inspect the same full contract after rendering.
  need(await until(a, destination => {
    const section = document.querySelector('section[aria-label="About Meta AI external service"]');
    const links = [...(section?.querySelectorAll('a') ?? [])];
    if (links.length !== 1) return false;
    const link = links[0];
    return link.getAttribute('href') === destination && link.href === destination && link.target === '_blank'
      && JSON.stringify(link.rel.split(/\s+/).filter(Boolean).sort()) === JSON.stringify(['noopener', 'noreferrer'])
      && link.getAttribute('referrerpolicy') === 'no-referrer'
      && ['not a native TeamTalk integration', 'not affiliated', 'No TeamTalk messages, files or conversation context are sent automatically', 'Nothing is embedded or prefetched', 'only when you choose', 'terms and privacy policy', 'separate account'].every(text => section.textContent.includes(text))
      && !document.querySelector('iframe,embed,object')
      && ![...document.querySelectorAll('link[rel="prefetch"],link[rel="preconnect"],link[rel="dns-prefetch"],link[rel="prerender"]')].some(node => new URL(node.href, location.href).origin !== location.origin);
  }, META), 'META_DISCLOSURE_OR_EXTERNAL_LINK_POLICY_WRONG');
}
async function theme(a, mode, width) {
  await closeLayers(a); await gate(() => a.page.setViewport({ width: 1440, height: 1000 }));
  // Viewport completion is not React breakpoint completion. Let resize listeners and the
  // desktop sidebar commit before taking a menu-element handle (mobile/desktop nodes differ).
  need(await until(a, () => innerWidth === 1440 && Boolean(document.querySelector('nav[aria-label="Conversations"]')) && !document.querySelector('[aria-label="List of conversations"]')), 'DESKTOP_BREAKPOINT_NOT_READY');
  await gate(() => a.page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); }));
  await gate(() => ui.clickLike(a.page, 'account menu')); await click(a, mode === 'dark' ? 'Dark' : 'Light');
  need(await until(a, wanted => document.documentElement.classList.contains('dark') === (wanted === 'dark') && getComputedStyle(document.documentElement).colorScheme === wanted, mode), 'ACTUAL_THEME_NOT_APPLIED');
  await gate(() => a.page.keyboard.press('Escape'));
  const color = await evaluate(a, () => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim());
  need(Boolean(color), 'THEME_COLOR_MISSING'); a.themeColors[mode] = color;
  if (a.themeColors.light && a.themeColors.dark) need(a.themeColors.light !== a.themeColors.dark, 'THEME_COLORS_DID_NOT_CHANGE');
  await gate(() => a.page.setViewport({ width, height: width === 390 ? 844 : 1000 }));
  need(await until(a, wanted => innerWidth === wanted && (wanted < 768
    ? !document.querySelector('nav[aria-label="Conversations"]') && Boolean(document.querySelector('button[aria-label="Open the list of conversations"]'))
    : Boolean(document.querySelector('nav[aria-label="Conversations"]'))), width), 'CAPTURE_BREAKPOINT_NOT_READY');
  await gate(() => a.page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); }));
}
async function capture(a, label) {
  let mask;
  try {
    need(a.verifiedIdentity && !a.closed && new URL(a.page.url()).origin === WEB, 'UNSAFE_CAPTURE_CONTEXT');
    const identity = await expect('/api/auth/me', a);
    need(identity.user.id === a.id && identity.user.email === a.email && identity.user.isActive && !identity.user.isDemo, 'UNSAFE_CAPTURE_IDENTITY');
    need(await evaluate(a, token => localStorage.getItem('teamtalk.token') === token && Boolean(document.querySelector('main')) && window.__workspaceSafetyReady, a.token), 'UNSAFE_CAPTURE_SESSION');
    const sensitive = ['form', 'input', 'textarea', 'select', 'code', 'pre', '[contenteditable]', '[data-mid]', '[data-toast]', '[role="alert"]',
      'nav[aria-label="Conversations"] .safe-bottom', '[aria-label="Side panel"] .line-clamp-3', '[aria-label="Media results"] .line-clamp-2', '[aria-label="Search results"] .line-clamp-3'];
    // Explicit descendants prevent a child's visibility:visible from defeating a parent mask.
    const selector = sensitive.flatMap(sel => [sel, `${sel} *`]).join(',');
    mask = await gate(() => a.page.addStyleTag({ content: `${selector}{visibility:hidden!important}` }));
    need(await evaluate(a, sel => [...document.querySelectorAll(sel)].every(node => getComputedStyle(node).visibility === 'hidden'), selector), 'CAPTURE_MASK_NOT_APPLIED');
    // Scan only in harness memory; never inject another actor's credentials into this context.
    const visibleText = await evaluate(a, () => document.body.innerText);
    need(![...secrets].some(value => visibleText.includes(value)), 'CAPTURE_SECRET_SCAN_FAILED');
    const filename = `${label}.png`, target = path.join(shots, filename);
    need(!fs.existsSync(target), 'CAPTURE_ALREADY_EXISTS');
    await gate(() => a.page.screenshot({ path: target, fullPage: false }));
    need((fs.statSync(target).mode & 0o077) === 0, 'CAPTURE_NOT_PRIVATE');
    captures.push({ label, actor: a.key, filename, verifiedSyntheticIdentity: true, formAuthAndMessagesHidden: true });
  } catch (error) { counters.captureErrors += 1; throw error; }
  finally {
    if (mask) {
      try { await bounded(() => mask.evaluate(node => node.remove()), 2000, 'MASK_RESTORE_TIMEOUT'); await mask.dispose(); }
      catch { counters.captureErrors += 1; }
    }
  }
}
async function audit(a, view, width, mode) {
  const label = `${view}-${width}-${mode}`;
  need(await until(a, wanted => innerWidth === wanted.width && document.documentElement.classList.contains('dark') === (wanted.mode === 'dark') && getComputedStyle(document.documentElement).colorScheme === wanted.mode, { width, mode }), 'AUDIT_THEME_OR_WIDTH_WRONG');
  await gate(() => a.page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(document.getAnimations().filter(animation => animation.playState === 'running' && Number.isFinite(animation.effect?.getComputedTiming().iterations)).map(animation => animation.finished.catch(() => undefined)));
  }));
  axeSource ??= fs.readFileSync(path.join(ROOT, 'node_modules/axe-core/axe.min.js'), 'utf8');
  // Same installed axe/CDP mechanism as lib.mjs, but STRICT raw incomplete handling: no SETTLE,
  // severity filter, rules disabled, exclusions, hidden/dimmed waivers, selectors, HTML or raw text.
  if (!await evaluate(a, () => typeof window.axe?.run === 'function')) await gate(() => a.page.evaluate(`${axeSource}\n;undefined`));
  const axe = await evaluate(a, async () => {
    const result = await window.axe.run(document, { resultTypes: ['violations', 'incomplete'] });
    const safe = entries => entries.map(entry => ({ rule: /^[a-z][a-z0-9-]+$/.test(entry.id) ? entry.id : 'unclassified-rule', impact: ['minor', 'moderate', 'serious', 'critical'].includes(entry.impact) ? entry.impact : 'unknown', nodes: entry.nodes.length }));
    return { violations: safe(result.violations), unresolved: safe(result.incomplete) };
  });
  const overflowCount = (await gate(() => ui.sideways(a.page))).length; // Descriptions never enter artifacts.
  const sectionsFit = await evaluate(a, () => [...document.querySelectorAll('ul[aria-label="Workspace sections"] > li > a,ul[aria-label="Workspace sections"] > li > button')].every(node => {
    const rect = node.getBoundingClientRect(); return rect.width >= 44 && rect.height >= 44;
  }));
  accessibility.push({ label, view, width, theme: mode, axe, allDefaultRules: true, allSeverities: true, unresolvedWaived: 0, violationsWaived: 0, overflowCount, sectionTargetsAtLeast44: sectionsFit });
  await capture(a, label); // Safe masked capture even if axe fails; NEVER a catch/failure fallback.
  need(axe.violations.length === 0 && axe.unresolved.length === 0, 'STRICT_ACCESSIBILITY_AUDIT_FAILED');
  need(overflowCount === 0 && sectionsFit, 'SECTION_LAYOUT_FAILED');
}
async function visual(a, view, width, mode) {
  await theme(a, mode, width);
  if (view === 'updates') { await nav(a, 'Updates'); await updatesMatch(a); }
  if (view === 'calls') { await callsView(a); await historyDom(a, (await storedHistory(a)).slice(0, 25)); }
  if (view === 'communities') { await nav(a, 'Meta AI'); await nav(a, 'Communities'); need(await sees(a, 'Browse channels'), 'BROWSE_DIALOG_MISSING'); }
  if (view === 'media-empty') { await openMedia(a); need(await sees(a, 'Find shared files'), 'MEDIA_EMPTY_GUIDANCE_MISSING'); }
  if (view === 'media-results') { await openMedia(a, QUERY); await fileResults(a, Object.values(files).map(file => file.name)); }
  if (view === 'starred') { await nav(a, 'Meta AI'); await nav(a, 'More'); await click(a, 'Starred'); need(await sees(a, PUBLIC_MESSAGE), 'STARRED_FIXTURE_MISSING'); await quiet([a]); }
  if (view === 'meta-ai') { await nav(a, 'Meta AI'); await metaDom(a); }
  if (view === 'more') { await nav(a, 'Updates'); await nav(a, 'More'); need(await sees(a, 'Starred opens your existing saved messages.'), 'MORE_DISCLOSURE_MISSING'); }
  await audit(a, view, width, mode); await closeLayers(a);
}
async function focus(a, selector) {
  const state = await evaluate(a, sel => {
    const node = document.querySelector(sel);
    const present = Boolean(node), visible = Boolean(node?.checkVisibility() && node.getBoundingClientRect().width > 0);
    const drawerPresent = Boolean(document.querySelector('[role="dialog"][aria-label="List of conversations"]'));
    node?.focus();
    return { present, visible, drawerPresent, focused: Boolean(node && document.activeElement === node) };
  }, selector);
  // Only fixed check labels and booleans: never selector text, identities or raw DOM.
  (evidence.keyboardFocus ??= []).push({ check: current.id, drawerControl: selector.startsWith('ul['), ...state });
  need(state.focused, 'KEYBOARD_FOCUS_TARGET_MISSING');
}
const key = (a, value) => gate(() => a.page.keyboard.press(value));

function killOwned(child, signal = 'SIGTERM') {
  if (child.exitCode !== null || child.signalCode !== null) return;
  // Only process groups created by this file. Never look up a PID by port/name or kill a shared service.
  try { process.kill(-child.pid, signal); } catch { child.kill(signal); }
}
async function childCommand(executable, args, { input = '', kind, ms = 90_000, env = {} } = {}) {
  alive();
  const child = spawn(executable, args, { cwd: path.join(ROOT, 'frontend'), detached: true,
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: path.join(dir, 'tmp'), LANG: 'C', LC_ALL: 'C', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const record = { child, done: null }; children.add(record);
  const remainders = { stdout: '', stderr: '' };
  const inspect = (chunk, stream) => {
    if (kind === 'build') buildDiagnostics[`${stream}Chunks`] += 1;
    const text = remainders[stream] + chunk.toString(); const lines = text.split('\n'); remainders[stream] = lines.pop()?.slice(-2048) ?? '';
    for (const line of lines) {
      if (line.includes('[guard] blocked')) counters.childGuardBlocked += 1;
      if (kind === 'build' && /(?:\(!\)|\bwarning\b|\bwarn\b)/i.test(line)) buildDiagnostics.warningLines += 1;
    }
  };
  child.stdout.on('data', chunk => inspect(chunk, 'stdout')); child.stderr.on('data', chunk => inspect(chunk, 'stderr'));
  child.stdin.on('error', () => undefined); // Child outcome is authoritative; input is never logged.
  record.done = new Promise(resolve => { child.once('error', () => resolve(-1)); child.once('close', code => { children.delete(record); resolve(code); }); });
  const abort = () => killOwned(child); controller.signal.addEventListener('abort', abort, { once: true });
  child.stdin.end(input);
  try {
    const status = await gate(() => bounded(() => record.done, ms, 'CHILD_TIMEOUT'));
    need(status === 0, kind === 'build' ? 'PRODUCTION_BUILD_FAILED' : 'PRIVATE_INITDB_FAILED');
  } finally {
    controller.signal.removeEventListener('abort', abort);
    for (const text of Object.values(remainders)) if (text.includes('[guard] blocked')) counters.childGuardBlocked += 1;
    if (child.exitCode === null && child.signalCode === null) killOwned(child);
  }
}
async function buildProduction() {
  frontendBuild = 'running'; need(!fs.existsSync(dist), 'BUILD_DIRECTORY_NOT_FRESH');
  try {
    await childCommand(process.execPath, ['--import', path.join(ROOT, 'e2e/guard.mjs'), path.join(ROOT, 'frontend/node_modules/vite/bin/vite.js'), 'build', '--outDir', dist],
      { kind: 'build', ms: 110_000, env: { NODE_ENV: 'production', VITE_API_URL: API, VITE_WS_URL: WS, NO_COLOR: '1' } });
    const index = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
    need(index.includes('Content-Security-Policy') && index.includes(`connect-src 'self' ${API} ${WS}`) && !index.includes('/@vite/client'), 'REAL_PRODUCTION_LOCAL_CSP_MISSING');
    need(counters.childGuardBlocked === 0, 'BUILD_ATTEMPTED_EXTERNAL_NETWORK'); frontendBuild = 'passed';
  } catch (error) { frontendBuild = 'failed'; throw error; }
}
async function startWeb() {
  need(await portFree(5322), 'WEB_PORT_NO_LONGER_FREE');
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.json': 'application/json' };
  web = http.createServer((req, res) => {
    let pathname;
    try { const url = new URL(req.url ?? '/', WEB); if (url.origin !== WEB) { res.writeHead(403).end(); return; } pathname = decodeURIComponent(url.pathname); }
    catch { res.writeHead(400).end(); return; }
    const requested = path.resolve(dist, '.' + pathname);
    if (requested !== dist && !requested.startsWith(dist + path.sep)) { res.writeHead(403).end(); return; }
    const file = fs.existsSync(requested) && fs.statSync(requested).isFile() ? requested : path.join(dist, 'index.html');
    res.writeHead(200, { 'content-type': mime[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store',
      'permissions-policy': 'camera=(), microphone=(), display-capture=()', 'x-dns-prefetch-control': 'off', 'referrer-policy': 'no-referrer' });
    const stream = fs.createReadStream(file); stream.once('error', () => { counters.webErrors += 1; res.destroy(); }); stream.pipe(res);
  });
  web.on('error', () => { counters.webErrors += 1; });
  await gate(() => new Promise((resolve, reject) => { web.once('error', () => reject(new Failure('WEB_START_FAILED'))); web.listen(5322, '127.0.0.1', () => { ownedPorts.add(5322); resolve(); }); }));
}
const ACTOR_ERRORS = ['pageErrors', 'consoleErrors', 'consoleWarnings', 'httpErrors', 'networkErrors', 'payloadErrors', 'socketErrors', 'externalRequests', 'externalSockets', 'externalWindows', 'metaRequests', 'mediaAttempts', 'rtcAttempts', 'forbiddenCallWrites', 'callSignals'];
function runtimeClean() { return Object.values(counters).every(value => value === 0) && historyWriteAttempts === 0 && actors.every(a => ACTOR_ERRORS.every(name => a[name] === 0)); }
async function stop() {
  stopPromise ??= (async () => {
    stopping = true;
    const stage = async (name, action, ms = 25_000) => {
      try { await bounded(action, ms, 'TEARDOWN_STAGE_TIMEOUT'); cleanup[name] = { pass: true }; }
      catch (error) { cleanup[name] = { pass: false, code: codeOf(error) }; }
    };
    await stage('browsers', async () => {
      for (const record of children) {
        killOwned(record.child);
        try { await bounded(() => record.done, 3000, 'CHILD_STOP_TIMEOUT'); }
        catch { killOwned(record.child, 'SIGKILL'); await bounded(() => record.done, 3000, 'CHILD_KILL_TIMEOUT'); }
      }
      if (browserOpening) await bounded(() => browserOpening.catch(() => undefined), 17_000, 'BROWSER_LAUNCH_DRAIN_TIMEOUT');
      if (browser) {
        try { await bounded(() => browser.close(), 10_000, 'BROWSER_CLOSE_TIMEOUT'); }
        catch {
          const child = browser.process();
          if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await bounded(() => new Promise(resolve => child.once('exit', resolve)), 3000, 'BROWSER_KILL_TIMEOUT'); }
          throw new Failure('BROWSER_REQUIRED_FORCED_STOP');
        }
      }
      actors.forEach(a => { a.closed = true; a.verifiedIdentity = false; });
    }, 40_000);
    await stage('api', async () => {
      if (apiOpening) await bounded(() => apiOpening.catch(() => undefined), 15_000, 'API_START_DRAIN_TIMEOUT');
      if (running) { await running.close(); running = null; }
      else { stopScheduler?.(); stopCleanup?.(); if (stopCallMaintenance) await stopCallMaintenance(); if (closeDb) await closeDb(); }
    });
    await stage('poolConnections', async () => {
      if (databaseCreated && pg?.process && pg.process.exitCode === null) cleanup.poolDrain = await waitForAppConnectionsToClose(pg, DATABASE);
    }, 8000);
    await stage('web', async () => {
      if (web?.listening) await new Promise((resolve, reject) => { web.close(error => error ? reject(new Failure('WEB_CLOSE_FAILED')) : resolve()); web.closeAllConnections(); });
    }, 5000);
    await stage('postgres', async () => {
      if (pgOpening) await bounded(() => pgOpening.catch(() => undefined), 5000, 'POSTGRES_START_DRAIN_TIMEOUT');
      if (pg?.process && (pg.process.exitCode !== null || pg.process.signalCode !== null)) pg.process = undefined;
      if (pg) await bounded(() => pg.stop(), 12_000, 'POSTGRES_STOP_TIMEOUT');
    }, 20_000);
    // A failed stop is NOT relabelled a pass. Only our retained cluster's process may be forced down.
    if (cleanup.postgres?.pass === false && pg?.process && pg.process.exitCode === null && pg.process.signalCode === null) {
      const ownedPostgres = pg.process;
      ownedPostgres.kill('SIGINT');
      try { await bounded(() => new Promise(resolve => {
        if (ownedPostgres.exitCode !== null || ownedPostgres.signalCode !== null) resolve(); else ownedPostgres.once('exit', resolve);
      }), 3000, 'POSTGRES_EXIT_TIMEOUT'); }
      catch { if (ownedPostgres.exitCode === null && ownedPostgres.signalCode === null) ownedPostgres.kill('SIGKILL'); }
      cleanup.postgres.forced = true;
    }
    if (pg?.process && (pg.process.exitCode !== null || pg.process.signalCode !== null)) pg.process = undefined;
    await stage('ports', async () => {
      const ports = [...ownedPorts].sort((a, b) => a - b), free = [];
      for (const port of ports) free.push(await portFree(port));
      cleanup.portChecks = { preflightPassed, owned: ports, free, noSharedServiceTouched: true };
      need(free.every(Boolean), 'OWNED_PORT_NOT_RELEASED');
    }, 9000);
  })();
  return stopPromise;
}

add('preflight', 'Fixed loopback ports and fresh owner-only retained paths, no target overrides', async () => {
  need(process.platform === 'darwin' && process.getuid?.() !== 0, 'SUPPORTED_NONROOT_MAC_REQUIRED');
  need(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..') === ROOT && fs.realpathSync(ROOT) === ROOT, 'WRONG_CHECKOUT');
  need(process.argv.length === 2 && process.execArgv.length === 0, 'NO_TARGET_OR_RUNTIME_ARGUMENTS_ACCEPTED');
  need(!['DEBUG', 'NODE_DEBUG', 'NODE_OPTIONS', 'SSLKEYLOGFILE', 'CHROME_LOG_FILE'].some(name => process.env[name]), 'DEBUG_OR_TRACE_ENVIRONMENT_PROHIBITED');
  for (const port of PORTS) need(await portFree(port), 'DEDICATED_PORT_BUSY'); preflightPassed = true;
  safeDirectory(dir, true); safeDirectory(path.join(dir, 'tmp')); safeDirectory(path.join(dir, 'files')); safeDirectory(shots, true);
  need((fs.statSync(dir).mode & 0o077) === 0 && fs.statSync(dir).uid === process.getuid(), 'PRIVATE_DIRECTORY_NOT_OWNER_ONLY');
  process.env.NODE_ENV = 'test'; process.env.TMPDIR = path.join(dir, 'tmp');
});
add('installed-tools', 'Only installed helpers, native binaries and dependencies; no install/reset helpers', async () => {
  ui = await gate(() => import('./lib.mjs'));
  ({ waitForAppConnectionsToClose } = await gate(() => import('./fixture-db.mjs')));
  ({ default: puppeteer } = await gate(() => import('puppeteer-core')));
  // Preserve our ordered finally on signals; remove ONLY eager signal hooks introduced by this import.
  const prior = new Map(['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => [signal, new Set(process.listeners(signal))]));
  ({ default: EmbeddedPostgres } = await gate(() => import('embedded-postgres')));
  for (const [signal, listeners] of prior) for (const listener of process.listeners(signal)) if (!listeners.has(listener)) process.removeListener(signal, listener);
  binaries = await gate(() => import(`@embedded-postgres/${process.platform}-${process.arch}`));
  need(ui.root === ROOT && fs.existsSync(ui.CHROME) && fs.existsSync(path.join(ROOT, 'node_modules/axe-core/axe.min.js')), 'INSTALLED_TOOL_MISSING');
  for (const binary of [binaries.initdb, binaries.postgres]) fs.accessSync(binary, fs.constants.X_OK);
  ({ loadConfig } = await gate(() => import('../backend/src/config.ts')));
  ({ start } = await gate(() => import('../backend/src/app.ts')));
  ({ db, tx, closeDb } = await gate(() => import('../backend/src/db.ts')));
  ({ stopScheduler } = await gate(() => import('../backend/src/services/scheduler.ts')));
  ({ stopCleanup } = await gate(() => import('../backend/src/services/cleanup.ts')));
  ({ stopCallMaintenance } = await gate(() => import('../backend/src/services/calls.ts')));
});
add('production-build', 'Actual Vite production build into this run only, with unmodified production CSP', buildProduction);
add('real-stack', 'Fresh real PostgreSQL/API/web; disabled mail, seed, purge, previews and all ICE servers', async () => {
  const password = credential();
  // Do NOT call EmbeddedPostgres.initialise(): it creates a plaintext password file.
  await childCommand(binaries.initdb, [`--pgdata=${databaseDir}`, '--username=teamtalk', '--auth=scram-sha-256', '--pwfile=/dev/stdin', '--encoding=UTF8', '--locale=C'], { input: `${password}\n`, kind: 'initdb', ms: 60_000 });
  need(await portFree(54352), 'PG_PORT_NO_LONGER_FREE');
  pg = new EmbeddedPostgres({ databaseDir, port: 54352, user: 'teamtalk', password, persistent: true, createPostgresUser: false, autoRehydrateSymlinks: false,
    postgresFlags: ['-h', '127.0.0.1', '-k', '', '-c', 'logging_collector=off', '-c', 'log_statement=none', '-c', 'log_min_error_statement=panic', '-c', 'log_parameter_max_length_on_error=0'],
    onLog: line => { if (/\b(?:ERROR|FATAL|PANIC):/.test(String(line))) counters.postgresErrors += 1; if (/\bWARNING:/.test(String(line))) counters.postgresWarnings += 1; },
    onError: () => { counters.postgresErrors += 1; } });
  ownedPorts.add(54352); pgOpening = pg.start(); await gate(() => bounded(() => pgOpening, 45_000, 'PG_START_TIMEOUT'));
  const control = pg.getPgClient('postgres', '127.0.0.1');
  try { await gate(() => bounded(() => control.connect(), 5000, 'PG_CONTROL_CONNECT_TIMEOUT')); await gate(() => control.query('create database workspace_sections_browser')); databaseCreated = true; }
  finally { await bounded(() => control.end(), 5000, 'PG_CONTROL_CLOSE_TIMEOUT'); }
  config = loadConfig({ NODE_ENV: 'test', PORT: '4322', LISTEN_HOST: '127.0.0.1', DATABASE_URL: `postgresql://teamtalk:${password}@127.0.0.1:54352/${DATABASE}`,
    JWT_SECRET: credential(), CORS_ORIGIN: WEB, PUBLIC_APP_URL: WEB, WORKSPACE_NAME: 'Isolated Workspace Sections',
    DEMO_MODE: 'false', SEED_DEMO: 'false', ALLOW_SIGNUP: 'true', EMPLOYEE_AUTH: 'false', EMAIL_PROVIDER: 'disabled', EMAIL_FROM: '', RESEND_API_KEY: '',
    PURGE_UNUSED_UPLOADS: 'false', LINK_PREVIEWS: 'false', CALLS_ENABLED: 'true', CALL_STUN_URLS: '', CALL_TURN_URLS: '', CALL_TURN_SHARED_SECRET: '', CALL_MAX_SECONDS: '180',
    FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LOG_REQUESTS: 'false' });
  need(!config.employeeAuth.enabled && config.employeeAuth.emailProvider === 'disabled' && !config.employeeAuth.resendApiKey && !config.seedDemo && !config.demoMode && !config.purgeUnusedUploads && !config.linkPreviews && !config.logRequests
    && config.calling.enabled && !config.calling.stunUrls.length && !config.calling.turnUrls.length && !config.calling.turnSharedSecret, 'UNSAFE_LOCAL_CONFIG');
  need(await portFree(4322), 'API_PORT_NO_LONGER_FREE');
  apiOpening = start(config, () => undefined).then(async value => { running = value; ownedPorts.add(4322); if (stopping) await value.close(); return value; });
  await gate(() => bounded(() => apiOpening, 60_000, 'API_START_TIMEOUT')); await startWeb();
  const owned = await row("select current_database() as name,current_setting('data_directory') as directory,current_setting('listen_addresses') as listen");
  need(owned.name === DATABASE && owned.directory === databaseDir && owned.listen === '127.0.0.1' && running.port === 4322, 'NOT_OWNED_LOCAL_STACK');
  need((await row('select count(*)::int as n from users')).n === 0 && (await row('select count(*)::int as n from calls')).n === 0, 'FRESH_DB_NOT_EMPTY');
});
add('accounts', 'Four API-created synthetic accounts, first Admin and three Members, no seed worker', async () => {
  for (const [key, name] of Object.entries(ACTORS)) {
    const email = `${key}@workspace-sections.company.test`, password = credential(); secrets.add(email);
    const data = await expect('/api/auth/signup', null, 201, 'POST', { name, email, password });
    need(data.user.role === (key === 'admin' ? 'admin' : 'member') && !data.user.isDemo && data.user.isActive, 'FIXTURE_ACCOUNT_ROLE_WRONG');
    need(typeof data.token === 'string', 'SIGNUP_TOKEN_MISSING'); secrets.add(data.token);
    people[key] = { key, name, email, password, id: data.user.id, token: data.token };
  }
  const publicConfig = await expect('/api/config', null);
  need(publicConfig.demoLogins.length === 0 && !publicConfig.workspace.demoMode, 'DEMO_DATA_EXPOSED');
  const callConfig = await expect('/api/calls/config', people.member);
  need(callConfig.enabled === true && callConfig.relayConfigured === false && equal(callConfig.iceServers, []), 'API_ADVERTISED_STUN_OR_TURN');
});
add('signin', 'Four separate incognito contexts, real form sign-ins and authenticated browser WebSockets', async () => {
  browserOpening = puppeteer.launch({ executablePath: ui.CHROME, headless: true, pipe: true, timeout: 15_000, userDataDir: path.join(dir, 'chrome'),
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: path.join(dir, 'tmp') },
    args: ['--no-proxy-server', '--disable-background-networking', '--disable-extensions', '--disable-sync', '--disable-component-update', '--no-first-run', '--no-default-browser-check', '--mute-audio',
      '--disable-features=MediaRouter', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] })
    .then(async value => { browser = value; browser.on('disconnected', () => { if (!stopping) counters.unexpectedBrowserExit += 1; }); if (stopping) await value.close(); return value; });
  await gate(() => browserOpening);
  for (const key of Object.keys(ACTORS)) await actor(key);
  need(new Set(actors.map(a => a.context)).size === 4 && new Set(actors.map(a => a.token)).size === 4, 'SESSIONS_NOT_ISOLATED');
  need((await row('select count(*)::int as n from users')).n === 4, 'WRONG_FIXTURE_ACCOUNT_COUNT');
});
add('navigation-contract', 'Screenshot mappings are internal links/real existing tools; old labels remain', async () => {
  for (const a of actors) {
    need(await evaluate(a, admin => {
      const list = document.querySelector('ul[aria-label="Workspace sections"]');
      const entries = [...(list?.children ?? [])].map(li => li.firstElementChild);
      const text = node => node.getAttribute('aria-label') || [...node.querySelectorAll('span')].find(span => span.classList.contains('flex-1'))?.textContent.trim();
      const labels = entries.map(text);
      const paths = entries.filter(node => node.tagName === 'A').map(node => node.getAttribute('href'));
      const tools = document.querySelector('ul[aria-label="Workspace tools"]')?.textContent ?? '';
      return JSON.stringify(labels) === JSON.stringify(['Chats', 'Updates', 'Communities', 'Calls', 'Media', 'Meta AI', 'More'])
        && JSON.stringify(paths) === JSON.stringify(['/', '/updates', '/calls', '/meta-ai'])
        && ['Search', 'Saved messages', 'Meetings', 'Task Management'].every(label => tools.includes(label)) && tools.includes('Admin panel') === admin;
    }, a.key === 'admin'), 'NAV_MAPPING_OR_LEGACY_LABELS_CHANGED');
  }
});
add('calls-empty', 'Call history begins honestly empty for every actor, without media or side effects', async () => {
  for (const a of actors) { await callsView(a); need(await sees(a, 'No calls to show'), 'EMPTY_CALLS_NOT_HONEST'); }
  await readOnly('empty-call-history', async () => { for (const a of actors) need(equal(await history(a), { calls: [], nextCursor: null }), 'EMPTY_HISTORY_FABRICATED'); }, true);
});
add('api-setup', 'Real API conversations and public/private/archived announcement channels in this database', async () => {
  const create = async (key, actor, input) => { channels[key] = (await expect('/api/channels', actor, 201, 'POST', input)).channel; };
  await create('public', people.admin, { name: 'sections-public', visibility: 'public', description: 'Synthetic public browse and file-search channel.', memberIds: [people.member.id] });
  await create('private', people.member, { name: 'sections-private', visibility: 'private', description: 'Synthetic restricted file-search channel.', memberIds: [people.peer.id] });
  await create('updatesPublic', people.admin, { name: 'sections-updates-public', visibility: 'public', description: 'Synthetic lasting public announcements.', isAnnouncement: true });
  await create('updatesPrivate', people.admin, { name: 'sections-updates-private', visibility: 'private', description: 'Synthetic member-only announcements.', isAnnouncement: true, memberIds: [people.member.id] });
  await create('updatesArchived', people.admin, { name: 'sections-updates-archive', visibility: 'public', description: 'Synthetic archived announcements.', isAnnouncement: true });
  for (const key of ['updatesPublic', 'updatesPrivate', 'updatesArchived']) await expect(`/api/channels/${channels[key].id}/messages`, people.admin, 201, 'POST', { body: ANNOUNCEMENT });
  await expect(`/api/channels/${channels.updatesArchived.id}/archive`, people.admin, 200, 'POST');
  channels.dm = (await expect('/api/dms', people.member, 200, 'POST', { userIds: [people.peer.id] })).channel;
  channels.otherDm = (await expect('/api/dms', people.admin, 200, 'POST', { userIds: [people.outsider.id] })).channel;
  need(channels.dm.kind === 'dm' && channels.otherDm.kind === 'dm', 'PAIR_FIXTURES_NOT_DIRECT');
  await quiet();
});
add('chats-message', 'Chats keeps the last conversation path; genuine composed message persists and reaches peer', async () => {
  // The recipient's new DM is intentionally hidden until its first message. Do not require a
  // sidebar link before that real delivery; that would test the opposite of the existing contract.
  need((await row('select hidden from channel_members where channel_id=$1 and user_id=$2', [channels.dm.id, people.peer.id]))?.hidden === true, 'NEW_RECIPIENT_DM_NOT_INITIALLY_HIDDEN');
  await conversation(people.member, channels.dm);
  await gate(() => ui.send(people.member.page, CHAT_MESSAGE));
  await conversation(people.peer, channels.dm);
  need(await sees(people.peer, CHAT_MESSAGE), 'REAL_MESSAGE_WS_NOT_DELIVERED');
  const stored = await row('select id,body,user_id,channel_id from messages where body=$1', [CHAT_MESSAGE]);
  need(stored?.user_id === people.member.id && stored.channel_id === channels.dm.id, 'COMPOSED_MESSAGE_NOT_STORED'); chatMessageId = stored.id;
  await nav(people.member, 'Updates'); await nav(people.member, 'Chats');
  need(await until(people.member, id => location.pathname === `/c/${id}`, channels.dm.id) && await sees(people.member, CHAT_MESSAGE), 'CHATS_NO_LONGER_LAST_CONVERSATION');
});
add('communities-private-boundary', 'Communities is real Browse channels; nonmembers and Admin cannot discover private huddle', async () => {
  for (const a of [people.admin, people.outsider]) {
    await nav(a, 'Meta AI'); const before = new URL(a.page.url()).pathname; await nav(a, 'Communities');
    need(await sees(a, 'Public channels, and private channels you belong to.') && new URL(a.page.url()).pathname === before, 'COMMUNITIES_NOT_EXISTING_BROWSE');
    need(await evaluate(a, hidden => {
      const dialog = [...document.querySelectorAll('[role="dialog"]')].find(node => node.querySelector('h2')?.textContent === 'Browse channels');
      return Boolean(dialog && !dialog.textContent.includes(hidden));
    }, channels.private.name), 'BROWSE_LEAKED_PRIVATE_CHANNEL');
    await fill(a, 'Search channels', channels.private.name); need(await sees(a, 'No channel matches'), 'PRIVATE_CHANNEL_SEARCH_LEAK');
    await closeLayers(a);
  }
});
add('communities-join', 'Outsider browses and joins an allowed public channel using its existing Join control', async () => {
  const a = people.outsider;
  need(!(await row('select 1 from channel_members where channel_id=$1 and user_id=$2', [channels.public.id, a.id])), 'JOIN_FIXTURE_ALREADY_MEMBER');
  await nav(a, 'Communities'); await fill(a, 'Search channels', channels.public.name);
  await gate(() => ui.clickIn(a.page, '[role="dialog"] li', channels.public.name, 'Join'));
  need(await until(a, id => location.pathname === `/c/${id}` && !document.querySelector('[role="dialog"]'), channels.public.id), 'BROWSE_JOIN_NAVIGATION_FAILED');
  need(Boolean(await row('select 1 from channel_members where channel_id=$1 and user_id=$2', [channels.public.id, a.id])), 'PUBLIC_JOIN_NOT_DURABLE');
});
add('updates-membership', 'Updates lists real public and joined private announcements, not ordinary channels/statuses', async () => {
  for (const a of actors) { await nav(a, 'Updates'); await updatesMatch(a); need(await sees(a, 'not disappearing status posts'), 'UPDATES_MAPPING_DISCLOSURE_MISSING'); }
  for (const a of [people.peer, people.outsider]) need(await evaluate(a, name => !document.querySelector('main')?.textContent.includes(name), channels.updatesPrivate.name), 'PRIVATE_ANNOUNCEMENT_LEAK');
});
add('updates-archived', 'Show archived includes actual archived announcement metadata and restores default filter', async () => {
  await nav(people.member, 'Updates'); await gate(() => ui.tick(people.member.page, 'Show archived')); await updatesMatch(people.member, true);
  await gate(() => ui.tick(people.member.page, 'Show archived')); await updatesMatch(people.member, false);
});
add('updates-links', 'Announcement links open the actual public preview/private conversations without auto-joining', async () => {
  const a = people.member;
  for (const name of ['updatesPublic', 'updatesPrivate']) {
    await nav(a, 'Updates'); await click(a, `Open announcement channel ${channels[name].name}`);
    need(await until(a, id => location.pathname === `/c/${id}`, channels[name].id) && await sees(a, ANNOUNCEMENT), 'ANNOUNCEMENT_LINK_NOT_REAL_CONVERSATION');
  }
  need(!(await row('select 1 from channel_members where channel_id=$1 and user_id=$2', [channels.updatesPublic.id, a.id])), 'UPDATES_AUTO_JOINED_PUBLIC_PREVIEW');
  for (const person of [people.peer, people.outsider]) await expect(`/api/channels/${channels.updatesPrivate.id}`, person, 404);
});
async function uploadThroughComposer(a, channel, definitions, text) {
  await conversation(a, channel);
  // A route and some h1 can precede the new channel's composer. Wait for the actual destination
  // label, not an upload event on a detached input left over from the previous conversation.
  need(await until(a, label => Boolean(document.querySelector(`main textarea[aria-label="${label}"]`)) && Boolean(document.querySelector('main input[type="file"]')), `Message #${channel.name}`), 'DESTINATION_COMPOSER_NOT_READY');
  for (const item of definitions) {
    item.path = path.join(dir, 'files', item.name); fs.writeFileSync(item.path, item.bytes, { flag: 'wx', mode: 0o600 });
  }
  await gate(() => ui.attach(a.page, definitions.map(item => item.path)));
  const finished = await gate(() => ui.uploadsDone(a.page, definitions.length));
  if (!finished) {
    (evidence.uploadDiagnostics ??= []).push({ expectedCount: definitions.length, actor: a.key,
      dom: await evaluate(a, wanted => ({ inputCount: document.querySelectorAll('main input[type="file"]').length,
        attachmentCount: document.querySelectorAll('main ul[aria-label="Files to send"] li').length,
        uploadingCount: [...document.querySelectorAll('main ul[aria-label="Files to send"] li')].filter(node => node.textContent.includes('Uploading')).length,
        failedCount: document.querySelectorAll('main ul[aria-label="Files to send"] li.border-danger').length,
        expectedComposer: Boolean(document.querySelector(`main textarea[aria-label="${wanted}"]`)),
        errorToasts: document.querySelectorAll('[data-toast="error"]').length }), `Message #${channel.name}`),
      storedFiles: (await row('select count(*)::int as n from files where channel_id=$1', [channel.id])).n });
  }
  need(finished, 'UPLOAD_DID_NOT_FINISH');
  need((await gate(() => ui.attachments(a.page))).every(item => !item.failed), 'UPLOAD_FAILED');
  await gate(() => ui.send(a.page, text));
  need(await sees(a, text), 'ATTACHMENT_MESSAGE_NOT_RENDERED');
  await quiet([a]); // An optimistic message is not proof of an attachment transaction committing.
  const storedMessage = await row('select id,user_id,channel_id from messages where body=$1', [text]);
  need(storedMessage?.user_id === a.id && storedMessage.channel_id === channel.id, 'ATTACHMENT_MESSAGE_NOT_STORED');
  for (const item of definitions) {
    const stored = await row('select id,name,kind,size,sha256,message_id,channel_id,octet_length(data)::int as bytes from files where name=$1', [item.name]);
    need(stored?.message_id === storedMessage.id && stored.channel_id === channel.id && stored.size === item.bytes.length && stored.bytes === item.bytes.length && stored.sha256 === hash(item.bytes), 'UPLOADED_BYTES_OR_ATTACHMENT_LINK_WRONG');
    files[item.key] = { id: stored.id, name: stored.name, kind: stored.kind, size: stored.size, sha256: stored.sha256, messageId: stored.message_id, channelId: stored.channel_id };
  }
  await quiet(); return storedMessage.id;
}
add('upload-public', 'Real small synthetic PNG/text uploads attach to a message; stored bytes match inputs', async () => {
  publicMessageId = await uploadThroughComposer(people.member, channels.public, [
    { key: 'publicImage', name: 'workspaceprobe-public.png', bytes: ui.makePng(24, 24) },
    { key: 'publicText', name: 'workspaceprobe-public.txt', bytes: Buffer.from('workspaceprobe: synthetic text attachment for local file-search checks.\n') },
  ], PUBLIC_MESSAGE);
});
add('upload-private', 'Real small synthetic private PNG attachment is stored only in the restricted conversation', async () => {
  privateMessageId = await uploadThroughComposer(people.member, channels.private, [{ key: 'privateImage', name: 'workspaceprobe-private.png', bytes: ui.makePng(20, 16) }], PRIVATE_MESSAGE);
  privateFilesFingerprint = await fingerprint(['files']);
});
add('media-empty', 'Media opens existing SearchPanel in files mode; blank state sends no file-browse search', async () => {
  const a = people.member, before = a.searchRequests; await openMedia(a);
  need(await sees(a, 'Find shared files') && await sees(a, 'does not browse all files with a blank search'), 'MEDIA_BLANK_SEARCH_NOT_DISCLOSED');
  await gate(() => pause(650)); await quiet([a]);
  need(a.searchRequests === before && !await evaluate(a, () => Boolean(document.querySelector('[role="group"][aria-label="What to search"]'))), 'MEDIA_ISSUED_BLANK_SEARCH_OR_MESSAGE_MODE');
});
add('media-search', 'Keyword file search returns actual permitted uploads and matches server/database metadata', async () => {
  const a = people.member; await fill(a, 'Search shared files', QUERY); await gate(() => pause(400)); await quiet([a]);
  await fileResults(a, Object.values(files).map(file => file.name));
  need(a.lastSearchQuery?.type === 'files' && a.lastSearchQuery.q === QUERY && a.lastSearchQuery.limit === '20', 'MEDIA_NOT_REAL_FILE_SEARCH_REQUEST');
  const data = await expect(`/api/search?${query({ type: 'files', q: QUERY, limit: 20 })}`, a);
  need(data.total === 3 && equal(data.files.map(item => item.file.id).sort((x, y) => x - y), Object.values(files).map(file => file.id).sort((x, y) => x - y)) && data.messages.length === 0, 'SEARCH_DIFFERS_FROM_REAL_UPLOADS');
});
add('media-filters', 'Conversation/person filters work with blank text; clearing filters restores no-browse guidance', async () => {
  const a = people.member;
  await choose(a, 'In', `#${channels.public.name}`); await fill(a, 'Search shared files', ''); await gate(() => pause(400)); await quiet([a]);
  await fileResults(a, [files.publicImage.name, files.publicText.name]);
  // The existing HTTP client omits an empty q rather than sending q=.
  need(a.lastSearchQuery?.channelId === String(channels.public.id) && (a.lastSearchQuery.q ?? '') === '' && a.lastSearchQuery.type === 'files', 'BLANK_FILTER_SEARCH_NOT_REAL');
  await choose(a, 'Shared by', people.admin.name); await quiet([a]); await fileResults(a, []); need(await sees(a, 'Nothing found'), 'FILE_PERSON_FILTER_IGNORED');
  await choose(a, 'Shared by', people.member.name); await quiet([a]); await fileResults(a, [files.publicImage.name, files.publicText.name]);
  const before = a.searchRequests; await click(a, 'Clear filters'); need(await sees(a, 'Find shared files'), 'FILE_FILTER_CLEAR_FAILED');
  await gate(() => pause(500)); await quiet([a]); need(a.searchRequests === before, 'CLEAR_ISSUED_UNFILTERED_BROWSE');
});
add('media-picture', 'File search opens the actual uploaded picture; authorized bytes and image dimensions match', async () => {
  const a = people.member; await openMedia(a, QUERY); await fileResults(a, Object.values(files).map(file => file.name));
  await click(a, `Open picture ${files.publicImage.name}`);
  need(await until(a, name => {
    const modal = document.querySelector(`[role="dialog"][aria-label="Picture: ${name}"]`);
    const image = modal?.querySelector('img'); return Boolean(image?.complete && image.naturalWidth === 24 && image.naturalHeight === 24);
  }, files.publicImage.name), 'REAL_PICTURE_NOT_OPEN');
  const fetched = await request(`/api/files/${files.publicImage.id}`, a, 'GET', undefined, true);
  need(fetched.status === 200 && hash(fetched.data) === files.publicImage.sha256, 'AUTHORIZED_FILE_BYTES_WRONG');
  await click(a, 'Close picture');
});
add('media-message', 'Show file in conversation navigates to the actual attached message, not a placeholder', async () => {
  const a = people.member; await click(a, `Show ${files.publicText.name} in the conversation`);
  need(await until(a, expected => location.pathname === `/c/${expected.channel}` && document.querySelector(`main [data-mid="${expected.message}"]`)?.textContent.includes(expected.text),
    { channel: channels.public.id, message: publicMessageId, text: PUBLIC_MESSAGE }), 'FILE_SOURCE_NAVIGATION_FAILED');
  await closeLayers(a);
});
add('media-outsiders', 'Outsider and nonmember Admin see public uploads only; private search/file reads are masked', async () => {
  for (const a of [people.admin, people.outsider]) {
    await openMedia(a, QUERY); await fileResults(a, [files.publicImage.name, files.publicText.name]);
    need(await evaluate(a, hidden => !document.querySelector('[aria-label="Side panel"]')?.textContent.includes(hidden), files.privateImage.name), 'PRIVATE_MEDIA_LEAK');
    const result = await expect(`/api/search?${query({ type: 'files', q: QUERY })}`, a);
    need(result.total === 2 && result.files.every(item => item.file.channelId === channels.public.id), 'ADMIN_OR_OUTSIDER_FILE_SCOPE_WRONG');
    await expect(`/api/search?${query({ type: 'files', q: QUERY, channelId: channels.private.id })}`, a, 404);
    await expect(`/api/files/${files.privateImage.id}`, a, 404);
    await closeLayers(a);
  }
});
add('media-revocation', 'Real private-channel removal and WS clear open private picture, file results and filter choices', async () => {
  const a = people.peer; await openMedia(a, QUERY); await fileResults(a, Object.values(files).map(file => file.name));
  await click(a, `Open picture ${files.privateImage.name}`);
  need(await until(a, () => { const img = document.querySelector('[role="dialog"][aria-label^="Picture:"] img'); return img?.complete && img.naturalWidth > 0; }), 'PRIVATE_PICTURE_NOT_LOADED_BEFORE_REVOCATION');
  const left = a.channelLeft, searches = a.searchRequests;
  await expect(`/api/channels/${channels.private.id}/members/${a.id}`, people.member, 204, 'DELETE');
  need(await wait(() => a.channelLeft > left && a.searchRequests > searches), 'REAL_FILE_ACL_WS_REFRESH_MISSING');
  await fileResults(a, [files.publicImage.name, files.publicText.name]);
  need(await until(a, hidden => !document.querySelector('[role="dialog"][aria-label^="Picture:"]') && ![...document.querySelectorAll('img')].some(img => img.alt === hidden), files.privateImage.name), 'REMOVED_MEMBER_RETAINED_OPEN_PICTURE');
  need(await evaluate(a, forbidden => {
    const panel = document.querySelector('[aria-label="Side panel"]'); return Boolean(panel && forbidden.every(text => !panel.textContent.includes(text)));
  }, [channels.private.name, files.privateImage.name, PRIVATE_MESSAGE]), 'REMOVED_MEMBER_RETAINED_FILE_OR_FILTER');
  need(equal(await fingerprint(['files']), privateFilesFingerprint), 'MEMBERSHIP_CHANGE_MODIFIED_FILE_BYTES');
});
add('media-readonly', 'Real denied file/search reads change no business rows; Admin has no private override', async () => {
  for (const a of actors) await nav(a, 'Meta AI');
  await readOnly('file-acl-negative-reads', async () => {
    for (const a of [people.peer, people.admin, people.outsider]) {
      await expect(`/api/files/${files.privateImage.id}`, a, 404);
      await expect(`/api/files/${files.privateImage.id}/thumb`, a, 404);
      await expect(`/api/channels/${channels.private.id}/files`, a, 404);
      await expect(`/api/messages/${privateMessageId}`, a, 404);
    }
  });
});
add('save-message', 'Actual message Save for later action creates the signed-in person’s durable saved entry', async () => {
  const a = people.member; await conversation(a, channels.public);
  await gate(() => ui.onMessage(a.page, publicMessageId, 'Save for later'));
  need(await wait(async () => Boolean(await row('select 1 from saved_messages where user_id=$1 and message_id=$2', [a.id, publicMessageId]))), 'SAVE_ACTION_NOT_DURABLE');
  need(await gate(() => ui.messageHas(a.page, publicMessageId, 'Remove from saved', { timeout: 8000 })), 'SAVED_MESSAGE_CONTROL_NOT_UPDATED');
});
add('starred', 'More > Starred opens the existing saved-message list and its real entry opens the source', async () => {
  const a = people.member; await nav(a, 'More'); need(await sees(a, 'Starred opens your existing saved messages.'), 'STARRED_ALIAS_NOT_DISCLOSED');
  await click(a, 'Starred'); need(await sees(a, 'Only you can see this list') && await sees(a, PUBLIC_MESSAGE), 'STARRED_NOT_REAL_SAVED_LIST');
  await gate(() => ui.clickIn(a.page, '[aria-label="Side panel"] li', PUBLIC_MESSAGE, null));
  need(await until(a, id => location.pathname === `/c/${id}`, channels.public.id) && await sees(a, PUBLIC_MESSAGE), 'SAVED_SOURCE_LINK_FAILED');
  await closeLayers(a);
});
add('saved-alias', 'Original Saved messages shortcut resolves the same entry; other accounts have separate lists', async () => {
  const a = people.member; await nav(a, 'Saved messages'); need(await sees(a, PUBLIC_MESSAGE), 'ORIGINAL_SAVED_ALIAS_BROKEN');
  const saved = await expect('/api/saved', a);
  need(saved.items.length === 1 && saved.items[0].message.id === publicMessageId, 'SAVED_API_ENTRY_WRONG');
  await closeLayers(a);
  for (const other of [people.peer, people.admin, people.outsider]) {
    need((await expect('/api/saved', other)).items.length === 0, 'SAVED_LIST_CROSSED_ACCOUNTS');
    await nav(other, 'Saved messages'); need(await sees(other, 'Nothing saved yet'), 'EMPTY_SAVED_NOT_HONEST'); await closeLayers(other);
  }
});
add('search-alias', 'Original Search remains message-first and finds the actual composed conversation message', async () => {
  const a = people.member; await nav(a, 'Search');
  need(await evaluate(a, () => [...document.querySelectorAll('[role="group"][aria-label="What to search"] button')].some(node => node.textContent === 'Messages' && node.getAttribute('aria-pressed') === 'true')), 'ORIGINAL_SEARCH_NOT_MESSAGE_FIRST');
  await fill(a, 'Search messages and files', 'conversation message');
  const result = await expect(`/api/search?${query({ type: 'messages', q: 'conversation message' })}`, a);
  const found = result.messages.find(item => item.message.id === chatMessageId);
  need(result.total === 1 && found?.message.body === CHAT_MESSAGE, 'ORIGINAL_SEARCH_API_RESULT_WRONG');
  // Search intentionally renders the server's headline fragment, not necessarily the full body.
  // Compare that exact fragment, then open the result and verify the original message by its ID.
  const plainSnippet = found.snippet.replace(/[\u0002\u0003]/g, '');
  need(await until(a, expected => {
    const rows = [...document.querySelectorAll('[aria-label="Search results"] ul > li')];
    return rows.length === 1 && rows[0].querySelector('.line-clamp-3')?.textContent === expected;
  }, plainSnippet), 'ORIGINAL_SEARCH_SNIPPET_WRONG');
  const open = await gate(() => a.page.$('[aria-label="Search results"] ul > li button'));
  need(Boolean(open), 'ORIGINAL_SEARCH_OPEN_ACTION_MISSING'); await gate(() => open.click()); await open.dispose();
  need(await until(a, expected => location.pathname === `/c/${expected.channelId}` &&
    document.querySelector(`main [data-mid="${expected.id}"]`)?.textContent.includes(expected.body),
    { channelId: channels.dm.id, id: chatMessageId, body: CHAT_MESSAGE }), 'ORIGINAL_SEARCH_DID_NOT_OPEN_REAL_MESSAGE');
  evidence.originalSearch = { exactApiMessageAndBody: true, exactHeadlineRendered: true, openedOriginalMessageById: true };
  await closeLayers(a);
});
add('legacy-tools', 'Meetings stays its existing dialog, Task Management stays /tasks and Admin stays /admin', async () => {
  const a = people.member; await nav(a, 'Meta AI'); const before = new URL(a.page.url()).pathname;
  await nav(a, 'Meetings'); need(await sees(a, 'No meetings here') && new URL(a.page.url()).pathname === before, 'MEETINGS_PATH_OR_DIALOG_CHANGED');
  need((await expect('/api/meetings', a)).meetings.length === 0, 'MEETING_FIXTURE_NOT_EMPTY'); await closeLayers(a);
  await nav(a, 'Task Management'); need(await sees(a, 'Task management') && await sees(a, 'No tasks have been assigned in this scope.'), 'TASK_PATH_CHANGED');
  await nav(people.admin, 'Admin panel'); need(await until(people.admin, () => Boolean(document.querySelector('[role="tablist"][aria-label="Admin sections"]'))), 'ADMIN_PATH_CHANGED');
  // No dependency on task-policy/release wording; parent is revising that separately.
});
add('calls-live-invite-decline', 'Real API invite and UI Decline refresh history over WS with no media, acceptance or manual refresh', async () => {
  for (const a of actors) await callsView(a);
  const a = people.member, b = people.peer;
  const before = [a, b].map(person => ({ ws: person.callUpdated, reads: person.historyRequests, navigations: person.navigations }));
  const unrelated = [people.admin.callUpdated, people.outsider.callUpdated];
  realCallClient = randomBytes(18).toString('base64url'); secrets.add(realCallClient);
  const created = await expect('/api/calls', a, 201, 'POST', { channelId: channels.dm.id, kind: 'voice', clientId: realCallClient });
  realCallId = created.call.id; need(created.call.state === 'ringing' && created.call.startedAt === null, 'REAL_INVITE_NOT_RINGING');
  need(await sees(b, 'Incoming voice call'), 'REAL_INVITE_NOT_DELIVERED_TO_UI');
  need(await wait(() => a.callUpdated > before[0].ws && b.callUpdated > before[1].ws && a.historyRequests > before[0].reads && b.historyRequests > before[1].reads), 'RINGING_HISTORY_WS_REFRESH_MISSING');
  await historyDom(a, await storedHistory(a));
  b.allowedDecline = realCallId; await click(b, 'Decline');
  need(await wait(async () => (await row('select state from calls where id=$1', [realCallId]))?.state === 'declined'), 'UI_DECLINE_NOT_STORED');
  need(await wait(() => [a, b].every((person, i) => person.callUpdated >= before[i].ws + 2 && person.historyRequests >= before[i].reads + 2)), 'TERMINAL_HISTORY_WS_REFRESH_MISSING');
  for (const person of [a, b]) {
    if (await has(person, 'Close call notice')) await click(person, 'Close call notice');
    await historyDom(person, await storedHistory(person));
  }
  b.allowedDecline = null;
  need([a, b].every((person, i) => person.navigations === before[i].navigations) && equal(unrelated, [people.admin.callUpdated, people.outsider.callUpdated]), 'CALL_REFRESH_NAVIGATED_OR_LEAKED_TO_OUTSIDERS');
  const stored = await row('select state,answered_at,started_at,ended_at,reason from calls where id=$1', [realCallId]);
  need(stored.state === 'declined' && stored.reason === 'declined' && stored.ended_at && stored.answered_at === null && stored.started_at === null && b.declineRequests === 1, 'UNACCEPTED_CALL_METADATA_WRONG');
  need(runtimeClean(), 'INVITE_DECLINE_USED_MEDIA_OR_UNEXPECTED_TRANSPORT'); realLifecycleCompleted = true;
  evidence.realLifecycle = { source: 'REAL_API_INVITE_AND_UI_DECLINE', callsCreated: 1, accepted: 0, connected: 0, recordedDuration: 'Not recorded', browserWsRefreshesAtLeast: 2, manualHistoryRefreshes: 0, nativeMediaProof: false };
});
add('terminal-call-fixtures', '31 labelled synthetic terminal metadata rows, including tied timestamps and known durations', async () => {
  need(realLifecycleCompleted && (await row('select count(*)::int as n from calls')).n === 1, 'CALL_FIXTURE_BASELINE_WRONG');
  const specs = [];
  for (const [channel, first, second, count, at] of [
    [channels.dm, people.member, people.peer, 28, '2020-01-02T03:04:05.123456Z'],
    [channels.otherDm, people.admin, people.outsider, 3, '2020-01-01T03:04:05.123456Z'],
  ]) {
    for (let i = 0; i < count; i += 1) {
      const variant = i % 7, state = ['ended', 'ended', 'ended', 'declined', 'missed', 'failed', 'ended'][variant];
      const seconds = [0, 67, 3665, null, null, null, null][variant];
      specs.push({ id: randomUUID(), channel: channel.id, caller: i % 2 ? second.id : first.id, callee: i % 2 ? first.id : second.id,
        at, state, seconds, kind: i % 2 ? 'video' : 'voice', answered: seconds !== null || state === 'failed', reason: { ended: 'hangup', declined: 'declined', missed: 'ring_timeout', failed: 'connection_timeout' }[state] });
    }
  }
  // Fixture-only SQL, not calls claimed to have traversed native media. No users/channels/sessions
  // are directly written; terminal rows cannot ring, expire, or enter maintenance's live set.
  await gate(() => tx(async t => {
    for (const spec of specs) {
      alive();
      await t.query(`insert into calls (id,channel_id,caller_id,callee_id,caller_client_id,callee_client_id,kind,state,created_at,answered_at,started_at,ended_at,expires_at,reason)
        values($1,$2,$3,$4,'synthetic-metadata-fixture',case when $9::boolean then 'synthetic-metadata-fixture' else null end,$5,$6,$7::timestamptz,
          case when $9::boolean then $7::timestamptz+interval '1 second' else null end,
          case when $8::int is not null then $7::timestamptz+interval '2 seconds' else null end,
          $7::timestamptz+(coalesce($8::int,3)+2)*interval '1 second',$7::timestamptz+interval '4 hours',$10)`,
      [spec.id, spec.channel, spec.caller, spec.callee, spec.kind, spec.state, spec.at, spec.seconds, spec.answered, spec.reason]);
    }
    alive();
  }));
  for (const spec of specs) fixtureIds.add(spec.id); historyFixtureCount = specs.length;
  need(historyFixtureCount === 31 && (await row('select count(*)::int as n from calls')).n === 32, 'TERMINAL_FIXTURE_COUNT_WRONG');
  evidence.metadataFixtures = { source: 'SYNTHETIC_TERMINAL_METADATA_FIXTURES_NOT_NATIVE_MEDIA', rows: 31, primaryPair: 28, unrelatedPair: 3, tiedMicrosecondCreationTimes: true, knownDurationsSeconds: [0, 67, 3665], unconnectedDurations: 'Not recorded', liveRowsInserted: 0, sessionIdsInserted: 0 };
});
add('history-api-pagination', 'Opaque 25-row cursor pages match stored order, DTO allowlist and all metadata exactly', async () => {
  const a = people.member, truth = await storedHistory(a), first = await history(a);
  need(truth.length === 29 && first.calls.length === 25 && first.nextCursor !== null, 'HISTORY_FIRST_PAGE_WRONG');
  firstHistoryCursor = first.nextCursor; firstHistoryBoundary = first.calls.at(-1);
  need(equal(first.calls.map(displayDto), truth.slice(0, 25).map(displayDto)), 'HISTORY_FIRST_PAGE_NOT_SQL_ORDER');
  const second = await history(a, firstHistoryCursor);
  need(second.calls.length === 4 && second.nextCursor === null && equal(second.calls.map(displayDto), truth.slice(25).map(displayDto)), 'HISTORY_CURSOR_SKIPPED_TIED_ROWS');
  need(equal((await allHistory(a)).map(displayDto), truth.map(displayDto)), 'HISTORY_METADATA_NOT_STORED_TRUTH');
  await expect('/api/calls/history?limit=25', null, 401);
  await expect('/api/calls/history?limit=25&before=not-a-real-cursor', a, 400);
  await expect('/api/calls/history?limit=25&userId=1', a, 400);
  evidence.historyPagination = { pageSizes: [25, 4], unique: 29, allNamedDisplayFieldsCompared: true, opaqueCursorPassedUnchanged: true, cursorDecodedByHarness: false };
});
add('history-browser-pagination', 'Calls Refresh and Load earlier use actual 25-row pages; counts/durations equal SQL', async () => {
  const a = people.member; await callsView(a); const truth = await storedHistory(a); await historyDom(a, truth.slice(0, 25));
  need(await has(a, 'Load earlier calls'), 'HISTORY_MORE_CONTROL_MISSING'); const cursors = a.historyCursors;
  await click(a, 'Load earlier calls'); await quiet([a]); await historyDom(a, truth);
  need(a.historyCursors === cursors + 1 && a.lastHistoryQuery.before === firstHistoryCursor && !await has(a, 'Load earlier calls') && await sees(a, 'End of currently available history'), 'HISTORY_UI_CURSOR_OR_END_WRONG');
  await click(a, 'Refresh call history'); await quiet([a]); await historyDom(a, truth.slice(0, 25));
});
add('history-peer-view', 'Peer sees inverse directions and missed/no-answer labels, with the same stored durations', async () => {
  const a = people.peer; await callsView(a); await historyDom(a, (await storedHistory(a)).slice(0, 25));
  await click(a, 'Load earlier calls'); await quiet([a]); await historyDom(a, await storedHistory(a));
  const api = await allHistory(a); need(api.length === 29 && api.every(call => [call.callerId, call.calleeId].includes(a.id)), 'PEER_HISTORY_SCOPE_WRONG');
});
add('history-outsiders', 'Outsider and Admin see ONLY their own three calls, even with another actor’s cursor', async () => {
  for (const a of [people.admin, people.outsider]) {
    await callsView(a); const truth = await storedHistory(a); need(truth.length === 3, 'UNRELATED_PAIR_FIXTURE_WRONG'); await historyDom(a, truth);
    const data = await allHistory(a); need(equal(data.map(displayDto), truth.map(displayDto)) && data.every(call => call.channelId === channels.otherDm.id), 'ADMIN_OR_OUTSIDER_HISTORY_OVERRIDE');
    const cursorData = await history(a, firstHistoryCursor);
    const expected = truth.filter(call => call.createdAt < firstHistoryBoundary.createdAt || call.createdAt === firstHistoryBoundary.createdAt && call.id < firstHistoryBoundary.id);
    need(equal(cursorData.calls.map(displayDto), expected.map(displayDto)), 'FOREIGN_CURSOR_GRANTED_OTHER_HISTORY');
  }
});
add('history-readonly', 'History browser/API reads and pagination change no business rows, MVCC or call events', async () => {
  for (const a of actors) await callsView(a);
  await readOnly('populated-call-history-and-pagination', async () => {
    for (const a of actors) {
      await allHistory(a); await click(a, 'Refresh call history'); await quiet([a]);
      if (await has(a, 'Load earlier calls')) { await click(a, 'Load earlier calls'); await quiet([a]); }
    }
  }, true);
});
add('history-hidden-dm', 'Closing a DM in the sidebar is not losing membership or eligible history', async () => {
  const a = people.member; await expect(`/api/channels/${channels.dm.id}/hide`, a, 200, 'POST');
  need((await row('select hidden from channel_members where channel_id=$1 and user_id=$2', [channels.dm.id, a.id]))?.hidden === true, 'DM_HIDE_NOT_DURABLE');
  await click(a, 'Refresh call history'); await quiet([a]); await historyDom(a, (await storedHistory(a)).slice(0, 25));
  need((await allHistory(a)).length === 29, 'HIDDEN_DM_LOST_HISTORY');
});
add('history-conversation-link', 'Read-only history opens the existing DM without starting a call or capturing media', async () => {
  const a = people.member, before = await fingerprint(['calls']);
  const link = await gate(() => a.page.$('ol[aria-label="Call history"] > li a')); need(Boolean(link), 'HISTORY_CONVERSATION_LINK_MISSING');
  await gate(() => link.click()); await link.dispose();
  need(await until(a, id => location.pathname === `/c/${id}`, channels.dm.id) && await sees(a, CHAT_MESSAGE), 'HISTORY_CONVERSATION_LINK_WRONG');
  await quiet([a]); need(equal(before, await fingerprint(['calls'])) && runtimeClean(), 'CONVERSATION_LINK_STARTED_MEDIA_OR_CALL');
});
add('meta-disclosure', 'Meta AI is internal disclosure then exact opt-in external link; zero automatic outside traffic', async () => {
  const a = people.member; await nav(a, 'Meta AI'); await metaDom(a);
  await gate(() => pause(700)); await quiet();
  need(actors.every(person => person.metaRequests === 0 && person.externalRequests === 0 && person.externalWindows === 0 && person.mediaAttempts === 0 && person.rtcAttempts === 0), 'META_AUTO_FETCH_NAVIGATION_OR_MEDIA');
  // Deliberately never click/Enter/fetch the external link, even to test noopener.
  await click(a, 'Back to chats'); need(await until(a, () => /^\/c\/\d+$/.test(location.pathname)), 'META_INTERNAL_RETURN_BROKEN');
  evidence.metaAi = { exactHref: META, target: '_blank', rel: ['noopener', 'noreferrer'], referrerPolicy: 'no-referrer', disclosureVerified: true, externalLinkActivated: false, automaticExternalRequests: 0 };
});
add('keyboard-desktop', 'Real Tab/Enter/Space/Escape navigates sections and More without activating external Meta AI', async () => {
  const a = people.member; await theme(a, 'light', 1440); await nav(a, 'Meta AI');
  await focus(a, 'ul[aria-label="Workspace sections"] a[href="/"]'); await key(a, 'Tab');
  need(await evaluate(a, () => document.activeElement?.getAttribute('href') === '/updates'), 'TAB_TO_UPDATES_FAILED'); await key(a, 'Enter');
  need(await until(a, () => location.pathname === '/updates' && document.querySelector('ul[aria-label="Workspace sections"] a[aria-current="page"]')?.getAttribute('href') === '/updates'), 'KEYBOARD_UPDATES_NOT_CURRENT');
  await key(a, 'Tab'); need(await evaluate(a, () => document.activeElement?.getAttribute('aria-label') === 'Communities'), 'TAB_TO_COMMUNITIES_FAILED'); await key(a, 'Enter');
  need(await sees(a, 'Browse channels'), 'KEYBOARD_BROWSE_FAILED'); await key(a, 'Escape');
  need(await evaluate(a, () => document.activeElement?.getAttribute('aria-label') === 'Communities'), 'BROWSE_FOCUS_NOT_RESTORED');
  await key(a, 'Tab'); await key(a, 'Enter'); need(await until(a, () => location.pathname === '/calls'), 'KEYBOARD_CALLS_FAILED');
  await key(a, 'Tab'); await key(a, 'Enter'); need(await until(a, () => document.activeElement?.getAttribute('aria-label') === 'Search shared files'), 'KEYBOARD_MEDIA_FAILED'); await key(a, 'Escape');
  await focus(a, 'ul[aria-label="Workspace sections"] a[href="/meta-ai"]'); await key(a, 'Enter'); await metaDom(a); await key(a, 'Tab'); await key(a, 'Space');
  need(await until(a, () => document.activeElement?.textContent.trim() === 'Starred'), 'MORE_DID_NOT_FOCUS_STARRED'); await key(a, 'Escape');
  need(await evaluate(a, () => document.activeElement?.getAttribute('aria-expanded') === 'false' && document.activeElement?.textContent.includes('More')), 'MORE_FOCUS_NOT_RESTORED');
  await key(a, 'Space'); await key(a, 'Enter'); need(await sees(a, PUBLIC_MESSAGE), 'KEYBOARD_STARRED_FAILED'); await closeLayers(a);
});

// Every default axe violation (minor/moderate/serious/critical/unknown) AND raw unresolved result fails.
for (const mode of ['light', 'dark']) for (const width of [1440, 390]) for (const view of VIEWS) {
  add(`visual-${view}-${width}-${mode}`, `${view}: strict axe, layout and privacy-masked screenshot at ${width}px ${mode}`, () => visual(people.member, view, width, mode));
}
for (const mode of ['light', 'dark']) add(`visual-drawer-390-${mode}`, `Mobile drawer: strict axe/layout and masked screenshot at 390px ${mode}`, async () => {
  const a = people.member; await theme(a, mode, 390); await nav(a, 'Meta AI'); await click(a, 'Open the list of conversations');
  need(await until(a, () => Boolean(document.querySelector('[role="dialog"][aria-label="List of conversations"][aria-modal="true"]'))), 'MOBILE_DRAWER_MISSING');
  await audit(a, 'drawer', 390, mode); await key(a, 'Escape');
});
add('keyboard-mobile', 'Mobile drawer keyboard focus containment, Escape return and internal section navigation', async () => {
  const a = people.member; await theme(a, 'light', 390); await nav(a, 'Meta AI');
  const opener = 'button[aria-label="Open the list of conversations"]';
  const openDrawer = async () => {
    // Protocol completion of Enter is not React commit/effect completion. Require the
    // actual closed/open/focused states; never retry a failed focus or lengthen a timeout.
    need(await until(a, sel => !document.querySelector('[role="dialog"][aria-label="List of conversations"]')
      && Boolean(document.querySelector(sel)?.checkVisibility()), opener), 'DRAWER_NOT_CLOSED_BEFORE_OPEN');
    await focus(a, opener); await key(a, 'Enter');
    need(await until(a, () => {
      const drawer = document.querySelector('[role="dialog"][aria-label="List of conversations"][aria-modal="true"]');
      return Boolean(drawer?.checkVisibility() && document.activeElement === drawer);
    }), 'DRAWER_DID_NOT_RECEIVE_FOCUS');
  };
  // Exercise three navigation cycles on a slower browser; every cycle must pass.
  await gate(() => a.cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 }));
  try {
    await openDrawer();
    await key(a, 'Tab'); need(await evaluate(a, () => document.activeElement?.getAttribute('href') === '/'), 'DRAWER_FIRST_TAB_NOT_CHATS');
    const focusEnd = async last => evaluate(a, useLast => {
      const dialog = document.querySelector('[role="dialog"][aria-label="List of conversations"]');
      const elements = [...(dialog?.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex="0"]') ?? [])].filter(node => node.checkVisibility() && node.getBoundingClientRect().width > 0);
      const node = useLast ? elements.at(-1) : elements[0]; node?.focus(); return Boolean(node && document.activeElement === node);
    }, last);
    need(await focusEnd(true), 'DRAWER_LAST_FOCUS_TARGET_MISSING'); await key(a, 'Tab');
    need(await evaluate(a, () => document.activeElement?.getAttribute('href') === '/' && Boolean(document.activeElement?.closest('[aria-label="List of conversations"]'))), 'MOBILE_DRAWER_FOCUS_ESCAPED');
    await gate(() => a.page.keyboard.down('Shift')); try { await key(a, 'Tab'); } finally { await gate(() => a.page.keyboard.up('Shift')); }
    need(await evaluate(a, () => Boolean(document.activeElement?.closest('[aria-label="List of conversations"]')) && document.activeElement.textContent.includes('account menu')), 'MOBILE_REVERSE_TAB_ESCAPED');
    await key(a, 'Escape');
    need(await until(a, () => !document.querySelector('[role="dialog"][aria-label="List of conversations"]')
      && document.activeElement?.getAttribute('aria-label') === 'Open the list of conversations'), 'DRAWER_ESCAPE_FOCUS_NOT_RESTORED');
    for (let cycle = 0; cycle < 3; cycle += 1) {
      for (const [selector, heading] of [['a[href="/updates"]', 'Updates'], ['a[href="/calls"]', 'Calls'], ['a[href="/meta-ai"]', 'Meta AI']]) {
        await openDrawer(); await focus(a, `ul[aria-label="Workspace sections"] ${selector}`); await key(a, 'Enter');
        need(await until(a, title => !document.querySelector('[aria-label="List of conversations"]') && document.querySelector('main h1')?.textContent === title, heading), 'MOBILE_KEYBOARD_SECTION_NOT_OPEN');
      }
    }
    await openDrawer();
    await focus(a, 'ul[aria-label="Workspace sections"] > li:last-child > button'); await key(a, 'Space');
    need(await until(a, () => document.activeElement?.textContent.trim() === 'Starred' && Boolean(document.activeElement.closest('#mobile-workspace-more'))), 'MOBILE_MORE_DID_NOT_FOCUS_INLINE_STARRED');
    await key(a, 'Escape');
    need(await until(a, () => !document.querySelector('#mobile-workspace-more') && document.activeElement?.textContent.includes('More') && document.activeElement.getAttribute('aria-expanded') === 'false'), 'MOBILE_MORE_ESCAPE_NOT_RESTORED');
    await key(a, 'Space'); await key(a, 'Enter');
    need(await sees(a, PUBLIC_MESSAGE) && !await evaluate(a, () => Boolean(document.querySelector('[aria-label="List of conversations"]'))), 'MOBILE_STARRED_KEYBOARD_FAILED');
    await closeLayers(a);
    await metaDom(a); await nav(a, 'Media'); need(await until(a, () => Boolean(document.querySelector('[role="dialog"][aria-label="Side panel"]')) && !document.querySelector('[aria-label="List of conversations"]')), 'MOBILE_MEDIA_NOT_FULL_PANEL');
    await closeLayers(a);
    evidence.mobileKeyboard = { navigationCycles: 3, cpuSlowdown: 4, everyDrawerReceivedFocus: true, focusContainmentAndReturn: true };
  } finally {
    await gate(() => a.cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }));
  }
});
add('eligible-counterpart-revocation', 'Real account eligibility change removes old calls; terminal metadata itself remains intact', async () => {
  const a = people.member, peer = people.peer; await theme(a, 'light', 1440);
  await callsView(a); await historyDom(a, (await storedHistory(a)).slice(0, 25));
  await nav(peer, 'Meta AI'); await quiet([peer]);
  // Close this actor BEFORE its deliberate deactivation: no blanket browser 401/error allowance.
  await gate(() => peer.context.close()); peer.closed = true; peer.verifiedIdentity = false;
  const before = await fingerprint(['calls']), updates = a.userUpdated, reads = a.historyRequests;
  await expect(`/api/admin/users/${peer.id}`, people.admin, 200, 'PATCH', { isActive: false }); accountRevoked = true;
  need(await wait(() => a.userUpdated > updates && a.historyRequests > reads), 'ELIGIBILITY_WS_DID_NOT_REFRESH_HISTORY');
  need(await sees(a, 'No calls to show') && equal(await history(a), { calls: [], nextCursor: null }), 'INELIGIBLE_PEER_HISTORY_RETAINED');
  need(equal(before, await fingerprint(['calls'])), 'ACCOUNT_ELIGIBILITY_REWROTE_TERMINAL_CALLS');
  evidence.eligibility = { realAdminDeactivationOfOwnSyntheticPeer: true, peerContextClosedBeforeDeactivation: true, terminalMetadataUnchanged: true, historyClearedOverWs: true };
});
add('history-revoked-readonly', 'Filtered-out history and other actors’ reads remain read-only after actual eligibility revocation', async () => {
  for (const a of actors.filter(person => !person.closed)) await callsView(a);
  await readOnly('history-after-real-peer-deactivation', async () => {
    need((await allHistory(people.member)).length === 0, 'REVOKED_HISTORY_RETURNED');
    for (const a of [people.admin, people.outsider]) need((await allHistory(a)).length === 3, 'UNRELATED_OWN_HISTORY_CHANGED');
    await click(people.member, 'Refresh call history');
  }, true);
});
add('final-integrity', 'Only declared synthetic fixtures/actions exist; no mail, task grants, live calls or data deletion', async () => {
  const roles = await rows('select role,count(*)::int as n from users group by role order by role');
  need(equal(roles, [{ role: 'admin', n: 1 }, { role: 'member', n: 3 }]) && accountRevoked, 'FINAL_ROLES_OR_ACCOUNT_SCENARIO_WRONG');
  need((await row('select count(*)::int as n from calls')).n === 32 && (await row("select count(*)::int as n from calls where state in ('ringing','connecting','active')")).n === 0, 'FINAL_CALL_METADATA_WRONG');
  need((await row('select count(*)::int as n from files')).n === 3 && equal(await fingerprint(['files']), privateFilesFingerprint), 'ATTACHMENT_DATA_CHANGED');
  need((await row('select count(*)::int as n from saved_messages')).n === 1 && (await row('select count(*)::int as n from email_verifications')).n === 0, 'SAVED_OR_MAIL_STATE_WRONG');
  for (const table of ['meetings', 'task_hierarchy', 'work_tasks', 'task_evaluations', 'task_access_history']) need((await row(`select count(*)::int as n from ${table}`)).n === 0, 'UNRELATED_BUSINESS_DATA_CREATED');
  need(fixtureIds.size === 31 && !fixtureIds.has(realCallId) && realLifecycleCompleted, 'CALL_PROVENANCE_MIXED');
  evidence.finalCounts = { syntheticAccounts: 4, adminAccounts: 1, intentionallyInactivePeer: 1, uploadedFiles: 3, savedMessages: 1, realUnacceptedCall: 1, syntheticTerminalCallFixtures: 31, activeCalls: 0, meetings: 0, taskGrants: 0, emailVerifications: 0 };
});
add('runtime-policy', 'All planned visual cases and runtime/network/media/privacy counters pass with no waivers', async () => {
  await quiet();
  need(accessibility.length === EXPECTED_VISUAL_CASES && captures.length === EXPECTED_VISUAL_CASES, 'VISUAL_MATRIX_INCOMPLETE');
  need(actors.length === 4 && actors.every(a => a.ready > 0) && people.peer.declineRequests === 1 && people.admin.callUpdated === 0 && people.outsider.callUpdated === 0, 'REAL_WS_COVERAGE_INCOMPLETE');
  need(runtimeClean(), 'UNEXPECTED_RUNTIME_OR_PRIVACY_ERROR');
});

const cleanupCheck = { id: 'ordered-teardown', name: 'Browser -> API -> physical pool drain -> web -> PG; owned ports released', pass: null, status: 'not_run' };
const finalRuntimeCheck = { id: 'runtime-through-teardown', name: 'Strict runtime/privacy counters remain clean through teardown', pass: null, status: 'not_run' };
const privacyCheck = { id: 'report-privacy', name: 'Report contains no credentials, identities, raw diagnostics, requests or frames', pass: null, status: 'not_run' };
checks.push(cleanupCheck, finalRuntimeCheck, privacyCheck);
let completed = false;
try {
  need(checks.length === EXPECTED_CHECKS && new Set(checks.map(check => check.id)).size === EXPECTED_CHECKS, 'CHECK_PLAN_COUNT_WRONG');
  watchdog = setTimeout(() => cancel('RUN_WATCHDOG_10_MINUTES'), RUN_MS);
  for (const entry of plan) await runStep(entry);
  completed = true;
} catch (error) {
  if (!current || current.pass !== false) checks.push({ id: 'harness-failure', name: 'Harness lifecycle failure', pass: false, status: 'failed', code: codeOf(error) });
  say(`FAIL workspace-sections/${current?.id ?? 'setup'}: ${codeOf(error)}`); process.exitCode = 1;
  // NEVER photograph on failure: identity/masking may itself be what failed.
} finally {
  clearTimeout(watchdog);
  try { await stop(); } catch { cleanup.unexpected = { pass: false, code: 'UNEXPECTED_TEARDOWN_FAILURE' }; }
  const cleaned = ['browsers', 'api', 'poolConnections', 'web', 'postgres', 'ports'].every(name => cleanup[name]?.pass === true) && !cleanup.unexpected;
  Object.assign(cleanupCheck, { pass: cleaned, status: cleaned ? 'passed' : 'failed', ...(!cleaned ? { code: 'ORDERED_TEARDOWN_FAILED' } : {}) });
  const cleanRuntime = runtimeClean();
  Object.assign(finalRuntimeCheck, { pass: cleanRuntime, status: cleanRuntime ? 'passed' : 'failed', ...(!cleanRuntime ? { code: 'UNEXPECTED_RUNTIME_OR_PRIVACY_ERROR' } : {}) });
  Object.assign(privacyCheck, { pass: true, status: 'passed' });
  const actorFields = ['key', 'ready', ...ACTOR_ERRORS, 'callUpdated', 'callTerminal', 'userUpdated', 'channelLeft', 'historyRequests', 'historyResponses', 'historyCursors', 'searchRequests', 'fileResponses', 'savedResponses', 'mutations', 'cancelledReads', 'cancelledPreflights', 'navigations', 'declineRequests'];
  const result = {
    runId, startedIst, finishedIst: istNow(), elapsedMs: Math.round(performance.now() - started), success: false,
    passed: 0, failed: 0, notRun: 0, planned: EXPECTED_CHECKS, checks, realEmailsSent: 0,
    execution: { frontendMode: 'production', frontendBuild, backendMode: 'test', api: API, web: WEB, pgPort: 54352,
      limitsMs: { step: STEP_MS, journey: RUN_MS, browserTeardown: 40_000, apiTeardown: 25_000, poolDrain: 8000, webTeardown: 5000, pgTeardown: 20_000, portVerification: 9000 }, targetOverridesAccepted: false },
    fixtureProvenance: { freshRetainedDatabaseOnly: true, sharedDatabaseResetOrReuse: false, syntheticAccountsPlanned: 4, isolatedIncognitoContextsPlanned: 4,
      setup: 'Real signup/channel/DM/message APIs; uploads and sign-ins use real forms; one API call invite and UI decline.',
      callMetadata: '31 synthetic terminal metadata fixtures, NOT native-media evidence; 28 primary-pair and 3 unrelated-pair rows.',
      actualTerminalFixtureRows: historyFixtureCount, actualInviteDeclineCompleted: realLifecycleCompleted, collaborationJourneyRerun: false,
      metadataOnlyDoesNotProveMedia: true, passwordsAndBearerTokensMemoryOnly: true, initdbPasswordViaStdin: true,
      historySnapshotsExcludeOnlyAuthenticationBookkeepingAndPresenceTimestamp: true },
    safety: { emailProvider: 'disabled', realEmailsSent: 0, demoMode: false, seedDemo: false, purgeUnusedUploads: false, linkPreviews: false,
      callsEnabledForExplicitInviteDeclineOnly: true, callAccepts: 0, stunTurnConfigured: false, nativeMediaProhibited: true,
      mediaAttempts: actors.reduce((n, a) => n + a.mediaAttempts, 0), rtcAttempts: actors.reduce((n, a) => n + a.rtcAttempts, 0),
      externalRequests: actors.reduce((n, a) => n + a.externalRequests, 0), metaRequests: actors.reduce((n, a) => n + a.metaRequests, 0),
      externalLinkActivated: false, guardBlocks: counters.guardBlocked + counters.childGuardBlocked, historyWriteAttempts,
      traceOrHarRecorded: false, rawDiagnosticsOrHeadersRecorded: false, automaticFailureScreenshot: false, axeRulesDisabled: 0, violationsWaived: 0, unresolvedWaived: 0 },
    warningDisclosure: { build: buildDiagnostics, root: counters.rootWarnings, node: counters.nodeWarnings, postgres: counters.postgresWarnings,
      browser: actors.reduce((n, a) => n + a.consoleWarnings, 0), runtimeWarningsFail: true,
      note: 'Raw diagnostics are drained, never saved. Vite may warn that the new private outDir is outside its project; build warning counts are disclosed, not hidden as browser runtime exceptions. No runtime/a11y waivers.' },
    counters, httpStatuses, actors: actors.map(a => Object.fromEntries(actorFields.map(name => [name, a[name]]))), accessibility, captures, readOnlyEvidence, evidence, cleanup,
    screenshots: `reports/screenshots/workspace-sections/${runId}/`, retainedPrivateRun: `.tmp/workspace-sections-${runId}/`,
    limitations: [
      'Local synthetic fixtures only; no live targets, mail, provider, seed worker, purge, installs or shared database reset.',
      'Production frontend against backend test mode (fast fixture password hashes and disabled rate limits), not a deployment approval or task-policy grant.',
      'One real unaccepted invite/decline proves metadata/WS lifecycle only. The 31 labelled SQL call fixtures are not real-media proof; use the existing collaboration journey for that separate evidence.',
      'No microphone/camera/display/device enumeration or native RTC is allowed. Safety refusal probes are not successful-media mocks.',
      'Only the exact external-link DOM contract is checked. Meta AI is never opened or requested; external account, regional availability and provider behavior are intentionally untested.',
      'History no-write fingerprints cover real declined and synthetic terminal rows, not an artificial expired live call. Authentication bookkeeping/presence timestamps are excluded; call MVCC is included.',
      'Four accounts, small synthetic files and bounded 25-row pagination; not load testing, TLS/NAT/TURN validation, security certification or cross-browser/physical-device testing.',
      '34 strict default-axe/layout cases use 1440/390 Chrome viewports in both themes. Raw unresolved axe results fail; no automatic settling/exclusion or severity waiver.',
      'Report output is attempted in finally even on setup/build/check/watchdog failure. An unwritable output filesystem or external SIGKILL cannot be recovered by JavaScript.',
    ],
  };
  try {
    if ([...secrets].some(secret => JSON.stringify(result).includes(secret))) {
      Object.assign(privacyCheck, { pass: false, status: 'failed', code: 'REPORT_PRIVACY_FILTER_FAILED' });
      // Preserve fixed check ledger/counters and required outcome fields; discard optional evidence.
      result.evidence = {}; result.readOnlyEvidence = []; result.accessibility = []; result.captures = []; result.actors = [];
      need(![...secrets].some(secret => JSON.stringify(result).includes(secret)), 'SAFE_REPORT_PRIVACY_FILTER_FAILED');
    }
    result.success = completed && cleaned && cleanRuntime && checks.every(check => check.pass === true);
    result.passed = checks.filter(check => check.pass === true).length;
    result.failed = checks.filter(check => check.pass === false).length;
    result.notRun = checks.filter(check => check.pass === null).length;
    safeDirectory(path.join(ROOT, 'reports'));
    fs.writeFileSync(reportPath, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    say(`Workspace sections: ${result.passed} passed, ${result.failed} failed, ${result.notRun} not run. ${reportPath}`);
  } catch { say('FAIL workspace-sections/report: SAFE_REPORT_WRITE_FAILED'); process.exitCode = 1; }
  if (!result.success) process.exitCode = 1;
  for (const [name, value] of Object.entries(originalConsole)) console[name] = value;
  process.emitWarning = originalEmitWarning;
  for (const [name, value] of Object.entries(originalEnv)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  process.umask(originalUmask);
  process.removeListener('unhandledRejection', onAsyncError); process.removeListener('uncaughtException', onAsyncError);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.removeListener(signal, onInterrupt);
  // A failed teardown may leave a dependency handle alive. Only AFTER attempting the final report
  // may we force this harness to exit; the report continues to state cleanup FAILED, never success.
  if (!cleaned) process.exit(1);
}
