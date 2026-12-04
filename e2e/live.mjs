#!/usr/bin/env node
/**
 * Opt-in acceptance against REAL deployments. Nothing local is started or mocked.
 *
 * node e2e/live.mjs --web https://frontend.example --api https://api.example --mode warm
 * node e2e/live.mjs --web https://frontend.example --api https://api.example --mode sleep --warm-result reports/live/RUN-warm.json
 *
 * Review before running; confirm Render CORS first. Sleep needs EVERY other app session closed,
 * no external probes/deployments, and a Render service that actually sleeps. The fixed 21-minute
 * window cannot be shortened. Browser offline/online in warm mode is NOT evidence of Render sleep.
 *
 * Privacy: diagnostics are allowlisted codes/counts, not redacted copies of arbitrary logs. No HAR,
 * console dumps, response bodies, auth frames, tokens, passwords or account records are written.
 * Only Chrome's normal private session storage persists in ignored, owner-only .tmp/live profiles
 * (necessary to reopen both browsers without signing in again). Sleep closes BOTH browser processes;
 * browser offline emulation alone can still allow a preflight/background request. Screenshots show
 * only allowlisted UI text and our QA artifacts; unrelated page content is hidden for capture only.
 * No records, uploads, profiles or other files are reset/deleted, including on failure.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as timer } from 'node:timers/promises';
import puppeteer from 'puppeteer-core';
import { root, stamp, istNow, fill, click, until, inWorkspace, live, openConversation, send, attach, uploadsDone, messageId, messageCount, makePng } from './lib.mjs';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const IDLE_MS = 21 * 60_000;
const WAKE_MS = 180_000;
const SETTLE_MS = 2000;
const FAILURE = 'TEST_FAILURE_PENDING_INVESTIGATION';
const WAKE_TEXT = [
  'Waking up the server. On free hosting this can take up to a minute.',
  'Waking up the server. On free hosting this can take up to a minute…',
  'Waking up the server. On free hosting this can take up to a minute. Your messages are safe.',
  'Waking up the server. On free hosting this can take up to a minute; this page keeps trying by itself.',
];
const SAFE_UI = [...WAKE_TEXT, 'TeamTalk', 'Email', 'Password', 'Sign in', 'Search', 'Channels', 'Direct messages', 'Jump to latest', 'Loading TeamTalk…',
  'You are offline. TeamTalk reconnects by itself when your connection is back.', 'Connection lost. Reconnecting…', 'Connected again. Everything is up to date.'];
const WARM_KINDS = ['warm A-to-B', 'warm B-to-A', 'warm image A-to-B', 'warm offline B-to-A'];
const WS_TYPES = new Set(['ready', 'pong', 'presence', 'typing', 'message.created', 'message.updated', 'message.deleted', 'channel.updated', 'channel.joined', 'channel.left', 'notification.created', 'error', 'demo.reset']);
const TRANSIENT_NET = new Set(['ERR_INTERNET_DISCONNECTED', 'ERR_NETWORK_CHANGED', 'ERR_CONNECTION_CLOSED', 'ERR_CONNECTION_RESET', 'ERR_CONNECTION_REFUSED', 'ERR_TIMED_OUT', 'ERR_FAILED']);
const positiveId = (n) => Number.isSafeInteger(n) && n > 0;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const qaText = (run, kind) => `Deployment verification QA ${run}: ${kind}.`;
const pngName = (run) => `deployment-verification-${run}.png`;

class Failure extends Error {
  constructor(code, classification = FAILURE) { super(code); this.code = code; this.classification = classification; }
}
class RecordedFailure extends Failure {}
function need(ok, code, classification) { if (!ok) throw new Failure(code, classification); }
function diagnostic(error) {
  if (error instanceof Failure) return { code: error.code, classification: error.classification };
  const names = new Set(['TimeoutError', 'ProtocolError', 'TargetCloseError', 'AbortError', 'TypeError', 'SyntaxError', 'ReferenceError', 'RangeError']);
  return { code: names.has(error?.name) ? `REDACTED_${error.name}` : 'REDACTED_OPERATION_FAILURE', classification: FAILURE };
}
function emit(event, fields = {}) {
  // All callers supply constructed metadata, never an Error, API object or CDP event.
  try { fs.writeSync(1, `${JSON.stringify({ event, ...fields })}\n`); } catch { /* closed output pipe; cleanup still runs */ }
}
async function bounded(promise, ms) {
  let timeout;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Failure('OPERATION_TIMEOUT')), ms); })]);
  } finally { clearTimeout(timeout); }
}
function httpsOrigin(value) {
  try {
    const u = new URL(value);
    need(typeof value === 'string' && /^https:\/\/[^/?#\\\s]+\/?$/i.test(value), 'HTTPS_ORIGIN_REQUIRED');
    need(u.protocol === 'https:' && u.hostname && !u.username && !u.password && u.pathname === '/' && !u.search && !u.hash, 'HTTPS_ORIGIN_REQUIRED');
    return u.origin;
  } catch { throw new Failure('HTTPS_ORIGIN_REQUIRED', 'PRECONDITION'); }
}
function options(args) {
  if (args.length === 1 && args[0] === '--help') return null;
  const allowed = new Set(['--web', '--api', '--mode', '--warm-result']);
  const values = {};
  for (let i = 0; i < args.length; i += 2) {
    need(allowed.has(args[i]) && !Object.hasOwn(values, args[i]) && args[i + 1] && !args[i + 1].startsWith('--'), 'INVALID_ARGUMENTS', 'PRECONDITION');
    values[args[i]] = args[i + 1];
  }
  need(values['--mode'] === 'warm' || values['--mode'] === 'sleep', 'MODE_REQUIRED', 'PRECONDITION');
  need(values['--mode'] === 'sleep' ? Boolean(values['--warm-result']) : !values['--warm-result'], 'WARM_RESULT_ARGUMENT', 'PRECONDITION');
  return { web: httpsOrigin(values['--web']), api: httpsOrigin(values['--api']), mode: values['--mode'], warmResult: values['--warm-result'] };
}
function urlParts(raw) { try { return new URL(raw); } catch { return null; } }
const exited = (browser) => { const p = browser.process(); return !p || p.exitCode !== null || p.signalCode !== null; };
// CDP can omit webSocketClosed for a document destroyed by a hard reload. Keep that history,
// but only the current document's sockets can establish current readiness/isolation.
const currentSockets = (r) => [...r.sockets.values()].filter((s) => s.documentEpoch === r.documentEpoch);
const activeReady = (r) => currentSockets(r).some((s) => s.open && s.ready && !s.closed);
const socketCount = (r) => currentSockets(r).filter((s) => !s.closed).length;
const createdFrames = (r, id, since = 0) => r.frames.slice(since).filter((f) => f.t === 'message.created' && f.id === id).length;

class Harness {
  constructor(opts) {
    Object.assign(this, opts);
    this.runId = `${stamp()}-${randomBytes(4).toString('hex')}`;
    this.started = performance.now();
    this.wsOrigin = this.api.replace(/^https:/, 'wss:');
    this.wsUrl = `${this.wsOrigin}/ws`;
    this.privateDir = path.join(root, '.tmp', 'live', this.runId);
    this.shotDir = path.join(root, 'reports', 'screenshots', 'live', this.runId);
    this.resultPath = `reports/live/${this.runId}-${this.mode}.json`;
    this.abort = new AbortController();
    this.browsers = new Set();
    this.launches = new Set();
    this.records = [];
    this.shots = new Set();
    this.texts = new Set(SAFE_UI);
    this.qaImages = [];
    this.seq = 0;
    this.current = 'setup';
    this.finishing = false;
    this.idle = null;
    this.out = { schemaVersion: 1, run: this.runId, mode: this.mode, webOrigin: this.web, apiOrigin: this.api, wssOrigin: this.wsOrigin,
      startedIst: istNow(), status: 'failed', checks: [], issues: [], screenshots: [], health: {}, deliveries: [], createdMessages: [], nodeRequests: 0 };
  }
  elapsed() { return Math.round(performance.now() - this.started); }
  running() { this.abort.signal.throwIfAborted(); need(!this.finishing, 'RUN_STOPPING'); }
  stop(code, classification = FAILURE) { if (!this.abort.signal.aborted) this.abort.abort(new Failure(code, classification)); }
  delay(ms) { return timer(ms, undefined, { signal: this.abort.signal }); }
  async wait(fn, ms = 30_000, code = 'CONDITION_TIMEOUT') {
    const end = performance.now() + ms;
    for (;;) {
      this.running();
      const value = await fn();
      if (value) return value;
      need(performance.now() < end, code);
      await this.delay(100);
    }
  }
  async record(name, pass, evidence = {}) {
    const item = { name, pass: Boolean(pass), atIst: istNow(), ...evidence };
    this.out.checks.push(item);
    emit('CHECK', { run: this.runId, name, pass: item.pass, ...(item.code ? { code: item.code, classification: item.classification } : {}) });
    if (!pass) await Promise.all(this.records.filter((r) => !r.page.isClosed()).map((r) => this.shot(r, 'failure')));
    return item.pass;
  }
  async step(name, fn) {
    this.running();
    this.current = name;
    const started = performance.now();
    emit('CHECK_START', { run: this.runId, name, atIst: istNow() });
    try {
      const value = await fn(); // May be private in-memory data: NEVER copy this value into the report.
      this.running();
      await this.record(name, true, { durationMs: Math.round(performance.now() - started) });
      return value;
    } catch (error) {
      if (!this.finishing) {
        const safe = diagnostic(this.abort.signal.aborted ? this.abort.signal.reason : error);
        await this.record(name, false, safe);
        throw new RecordedFailure(safe.code, safe.classification);
      }
      throw error;
    }
  }
  issue(r, kind, code, expected = false) {
    const phase = r.transport;
    let item = this.out.issues.find((x) => x.who === r.who && x.launch === r.launch && x.kind === kind && x.code === code && x.phase === phase && x.expected === expected);
    if (item) item.count += 1;
    else {
      item = { who: r.who, launch: r.launch, kind, code, phase, expected, classification: expected ? 'EXPECTED_TRANSPORT' : FAILURE, count: 1, firstIst: istNow() };
      this.out.issues.push(item);
      if (!expected && !r.page.isClosed()) void this.shot(r, 'failure');
    }
    if (!expected) this.stop('UNEXPECTED_BROWSER_ERROR');
  }
  idleTraffic(counter) {
    if (!this.idle?.active) return;
    this.idle[counter] += 1;
    if (counter !== 'browserHttpAttempts' && counter !== 'browserWsAttempts') this.stop('OWN_BACKEND_TRAFFIC_DURING_IDLE');
  }
  shot(r, purpose) {
    const relative = `reports/screenshots/live/${this.runId}/${String(++this.seq).padStart(3, '0')}-${purpose}-${r.who}-${r.launch}.png`;
    const item = { who: r.who, purpose, classification: purpose === 'failure' ? FAILURE : 'PRIVACY_REDACTED_UI_EVIDENCE', atIst: istNow(), pass: false, path: null };
    this.out.screenshots.push(item);
    const task = (r.shotTail ?? Promise.resolve()).then(async () => {
      let mask;
      try {
        need(!r.page.isClosed(), 'SCREENSHOT_PAGE_CLOSED');
        if (purpose === 'wake') item.wakingVisibleAtCapture = (await uiState(r))?.waking === true;
        // Hide everything by default, reveal ONLY exact known strings and our verified PNG. No form
        // values, arbitrary errors, names, pre-existing messages, link addresses or account data.
        // This changes presentation for capture, not application state, sockets, clocks or responses.
        mask = await bounded(r.page.evaluateHandle((texts, images, api, key) => {
          const attr = 'data-live-evidence';
          const marked = [];
          const mark = (node, text = null) => {
            if (marked.some((m) => m.node === node)) return;
            marked.push({ node, text, old: node.getAttribute(attr) });
            node.setAttribute(attr, key);
          };
          for (const node of document.querySelectorAll('p, span, h1, h2, h3, button, label')) {
            const text = node.textContent.trim();
            if (texts.includes(text) && !node.querySelector('input, textarea, select')) mark(node, text);
          }
          for (const img of document.querySelectorAll('main [data-mid] img')) {
            try {
              const u = new URL(img.currentSrc || img.src);
              const mid = Number(img.closest('[data-mid]').dataset.mid);
              if (images.some((f) => f.messageId === mid && f.name === img.alt && u.origin === api && (u.pathname === `/api/files/${f.id}/thumb` || u.pathname === `/api/files/${f.id}`))) mark(img);
            } catch { /* never expose an unknown image */ }
          }
          const style = document.createElement('style');
          style.textContent = `body, body * { visibility: hidden !important; } body::before, body::after, body *::before, body *::after { visibility: hidden !important; } [${attr}="${key}"] { visibility: visible !important; }`;
          document.head.append(style);
          return { style, marked, attr, key };
        }, [...this.texts], this.qaImages, this.api, `s${this.seq}`), 6000);
        const valid = (s) => s.style.isConnected && getComputedStyle(document.body).visibility === 'hidden'
          && [...document.body.querySelectorAll('*')].every((el) => getComputedStyle(el).visibility === 'hidden' || el.getAttribute(s.attr) === s.key)
          && s.marked.every((m) => m.node.isConnected && (m.text === null || m.node.textContent.trim() === m.text));
        need(await mask.evaluate(valid), 'SCREENSHOT_REDACTION_UNAVAILABLE');
        const bytes = await bounded(r.page.screenshot({ type: 'png', fullPage: false, captureBeyondViewport: false }), 8000);
        // A navigation during capture must NOT cause an unredacted image to be saved.
        need(await mask.evaluate(valid), 'SCREENSHOT_DOCUMENT_CHANGED');
        fs.writeFileSync(path.join(root, relative), bytes, { flag: 'wx', mode: 0o600 });
        item.path = relative;
        item.pass = true;
      } catch { item.code = 'SAFE_SCREENSHOT_UNAVAILABLE'; }
      finally {
        if (mask) {
          await bounded(mask.evaluate((s) => {
            s.style.remove();
            for (const m of s.marked) if (m.node.isConnected) {
              if (m.old === null) m.node.removeAttribute(s.attr); else m.node.setAttribute(s.attr, m.old);
            }
          }).catch(() => undefined), 2000).catch(() => undefined);
          await mask.dispose().catch(() => undefined);
        }
      }
      return item;
    });
    r.shotTail = task.catch(() => undefined);
    this.shots.add(task);
    void task.finally(() => this.shots.delete(task)).catch(() => undefined);
    return task;
  }
  async request(endpoint, { method = 'GET', token = null, timeout = 90_000, preflight = null } = {}) {
    this.running();
    if (this.idle?.active) { this.idleTraffic('nodeCalls'); throw new Failure('NODE_REQUEST_DURING_IDLE'); }
    need(['GET /health', 'GET /api/config', 'GET /api/bootstrap', 'OPTIONS /api/auth/login', 'OPTIONS /api/bootstrap'].includes(`${method} ${endpoint}`), 'NODE_ENDPOINT_NOT_ALLOWED');
    this.out.nodeRequests += 1;
    const headers = { Origin: this.web, Connection: 'close' }; // No lingering Node keep-alive socket at idle.
    if (token) headers.Authorization = `Bearer ${token}`;
    if (preflight) Object.assign(headers, { 'Access-Control-Request-Method': preflight, 'Access-Control-Request-Headers': 'authorization,content-type' });
    const res = await fetch(`${this.api}${endpoint}`, { method, headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(timeout)]) });
    const cors = res.headers.get('access-control-allow-origin') === this.web;
    const methods = (res.headers.get('access-control-allow-methods') ?? '').split(',').map((s) => s.trim().toUpperCase());
    const allowedHeaders = (res.headers.get('access-control-allow-headers') ?? '').split(',').map((s) => s.trim().toLowerCase());
    const body = method === 'OPTIONS' ? (await res.arrayBuffer(), null) : await res.json();
    return { status: res.status, cors, methods, allowedHeaders, body }; // Private until explicitly projected by caller.
  }
  async health() {
    const res = await this.request('/health', { timeout: 90_000 });
    need(res.status === 200 && res.body?.ok === true && res.body.db === 'ok', 'HEALTH_FAILED', 'PRECONDITION');
    need(res.cors, 'FRONTEND_ORIGIN_NOT_ALLOWED_BY_BACKEND', 'PRECONDITION');
    need(Number.isFinite(res.body.uptimeSeconds) && res.body.uptimeSeconds >= 0, 'HEALTH_UPTIME_MISSING');
    return { atIst: istNow(), uptimeSeconds: res.body.uptimeSeconds };
  }
  async launch(who, name, profile = path.join(this.privateDir, `profile-${who}`), transport = 'normal') {
    this.running();
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
    const pending = puppeteer.launch({ executablePath: CHROME, headless: true, pipe: true, dumpio: false, userDataDir: profile,
      timeout: 30_000, protocolTimeout: 45_000, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      args: ['--window-size=1440,1000', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--disable-session-crashed-bubble', '--disable-save-password-bubble', '--mute-audio']
    }).then((browser) => { this.browsers.add(browser); return browser; });
    this.launches.add(pending);
    let browser;
    try { browser = await pending; } finally { this.launches.delete(pending); }
    if (this.finishing || this.abort.signal.aborted) { await this.close(browser); this.running(); }
    const pages = await browser.pages();
    need(pages.length <= 1, 'UNEXPECTED_RESTORED_BROWSER_TABS');
    const page = pages[0] ?? await browser.newPage();
    page.who = who; // UI helpers only; do not attach their local stack/URL machinery.
    const r = { browser, page, who, name, profile, launch: this.records.length + 1, transport, closing: false, navigating: false,
      allowLogin: false, navs: 0, documentEpoch: 0, frames: [], sockets: new Map(), readyCount: 0, lastReadyMs: null, handshakes: 0, closes: 0,
      httpRequests: 0, httpResponses: 0, httpFailures: 0, loginPosts: 0, bootstrapResponses: 0, pendingHttp: new Map() };
    this.records.push(r);
    await track(this, r); // Instrument before the first real navigation, including WSS creation.
    await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
    await page.setCacheEnabled(false);
    await page.setBypassServiceWorker(true);
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
    await page.emulateFocusedPage(true);
    browser.on('targetcreated', (target) => {
      if (['page', 'worker', 'service_worker', 'shared_worker'].includes(target.type()) && !r.closing) this.issue(r, 'target', 'UNOBSERVED_EXTRA_BROWSER_TARGET');
    });
    browser.on('disconnected', () => { if (!r.closing && !this.finishing) this.issue(r, 'browser', 'BROWSER_DISCONNECTED'); });
    return r;
  }
  async goto(r, pathname = '/') {
    this.running();
    need(pathname === '/' || /^\/c\/[1-9]\d*$/.test(pathname), 'UNSAFE_NAVIGATION_PATH');
    r.navigating = true;
    try { await r.page.goto(`${this.web}${pathname}`, { waitUntil: 'domcontentloaded', timeout: 60_000 }); }
    finally { r.navigating = false; }
    need(urlParts(r.page.url())?.origin === this.web, 'FRONTEND_REDIRECTED_ORIGIN');
  }
  async close(browser) {
    for (const r of this.records) if (r.browser === browser) { r.closing = true; r.transport = 'closing'; }
    // Closing the tabs prevents session-tab restoration. localStorage stays in B's private profile.
    await bounded(Promise.all(this.records.filter((r) => r.browser === browser && !r.page.isClosed()).map((r) => r.page.close({ runBeforeUnload: false }).catch(() => undefined))), 3000).catch(() => undefined);
    await bounded(browser.close().catch(() => undefined), 8000).catch(() => undefined);
    if (!exited(browser)) browser.process()?.kill('SIGKILL');
    const end = performance.now() + 4000;
    while (!exited(browser) && performance.now() < end) await timer(80);
    if (exited(browser)) this.browsers.delete(browser);
    return exited(browser);
  }
  async run() {
    let watchdog;
    let hardStop;
    let completed = false;
    const beginShutdown = () => {
      this.finishing = true;
      // Arm BEFORE failure photography too: broken CDP must not delay SIGTERM cleanup indefinitely.
      hardStop ??= setTimeout(() => {
        for (const browser of this.browsers) if (!exited(browser)) browser.process()?.kill('SIGKILL');
        this.out.checks.push({ name: 'bounded-cleanup', pass: false, code: 'FORCED_CLEANUP_TIMEOUT', classification: FAILURE, atIst: istNow() });
        this.save(false);
        process.exit(2); // pipe:true also disconnects Chrome if its launch was still completing.
      }, 45_000);
    };
    const signals = new Map(['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => [s, () => this.stop(`INTERRUPTED_${s}`)]));
    const unhandled = () => this.stop('UNHANDLED_RUNTIME_ERROR_REDACTED');
    try {
      process.umask(0o077);
      fs.mkdirSync(path.join(root, '.tmp', 'live'), { recursive: true, mode: 0o700 });
      fs.mkdirSync(this.privateDir, { mode: 0o700 });
      fs.mkdirSync(this.shotDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.join(root, 'reports', 'live'), { recursive: true });
      for (const [s, fn] of signals) process.on(s, fn);
      process.on('unhandledRejection', unhandled);
      process.on('uncaughtException', unhandled);
      watchdog = setTimeout(() => this.stop('WATCHDOG_TIME_LIMIT'), this.mode === 'sleep' ? 35 * 60_000 : 8 * 60_000);
      const stopped = new Promise((_, reject) => this.abort.signal.addEventListener('abort', () => reject(this.abort.signal.reason), { once: true }));
      await Promise.race([execute(this), stopped]);
      completed = true;
    } catch (error) {
      beginShutdown();
      if (!(error instanceof RecordedFailure)) await this.record(this.current, false, diagnostic(this.abort.signal.aborted ? this.abort.signal.reason : error));
    } finally {
      beginShutdown();
      clearTimeout(watchdog);
      await bounded(Promise.allSettled([...this.shots]), 15_000).catch(() => undefined);
      await bounded(Promise.allSettled([...this.launches]), 31_000).catch(() => undefined);
      const closed = await Promise.all([...this.browsers].map((b) => this.close(b)));
      this.out.checks.push({ name: 'all-launched-browsers-closed', pass: closed.every(Boolean) && this.browsers.size === 0, atIst: istNow(), remainingBrowsers: this.browsers.size });
      const clean = !this.out.issues.some((i) => !i.expected);
      this.out.checks.push({ name: 'no-unexpected-browser-errors', pass: clean, atIst: istNow(), unexpectedCount: this.out.issues.filter((i) => !i.expected).reduce((n, i) => n + i.count, 0) });
      const passed = completed && !this.abort.signal.aborted && this.out.checks.every((c) => c.pass);
      this.save(passed);
      clearTimeout(hardStop);
      for (const [s, fn] of signals) process.off(s, fn);
      process.off('unhandledRejection', unhandled);
      process.off('uncaughtException', unhandled);
    }
    return this.out.status === 'passed' ? 0 : 1;
  }
  save(passed) {
    this.out.status = passed ? 'passed' : 'failed';
    this.out.finishedIst = istNow();
    this.out.durationMs = this.elapsed();
    this.out.wss = this.records.map((r) => ({ who: r.who, launch: r.launch, origin: this.wsOrigin, path: '/ws',
      handshakes101: r.handshakes, readyFrames: r.readyCount, closedSockets: r.closes, events: r.frames,
      httpRequests: r.httpRequests, httpResponses: r.httpResponses, httpFailures: r.httpFailures, loginPosts: r.loginPosts }));
    try {
      fs.writeFileSync(path.join(root, this.resultPath), `${JSON.stringify(this.out, null, 2)}\n`, { flag: 'wx', mode: 0o644 });
      emit('LIVE_RESULT', { run: this.runId, mode: this.mode, status: this.out.status, path: this.resultPath, finishedIst: this.out.finishedIst });
      if (passed && this.mode === 'warm') emit('SLEEP_COMMAND', { command: `node e2e/live.mjs --web ${this.web} --api ${this.api} --mode sleep --warm-result ${this.resultPath}` });
    } catch {
      this.out.status = 'failed';
      emit('RESULT_WRITE_FAILED', { run: this.runId, code: 'SAFE_RESULT_COULD_NOT_BE_WRITTEN' });
    }
  }
}

async function track(h, r) {
  const session = await r.page.createCDPSession();
  const expectedTransport = () => ['offline', 'reconnect', 'wake', 'closing'].includes(r.transport);
  let loader = null;
  session.on('Page.frameNavigated', ({ frame }) => {
    // This event/loader tracks full document loads, not React Router's same-document URL changes.
    if (!frame.parentId && frame.loaderId !== loader) { loader = frame.loaderId; r.documentEpoch += 1; }
  });
  r.page.on('framenavigated', (frame) => { if (frame === r.page.mainFrame()) r.navs += 1; });
  r.page.on('pageerror', (error) => h.issue(r, 'pageerror', diagnostic(error).code)); // NEVER tolerated, even offline/asleep.
  r.page.on('error', () => h.issue(r, 'renderer', 'RENDERER_CRASH'));
  r.page.on('dialog', (dialog) => { h.issue(r, 'dialog', 'UNEXPECTED_DIALOG'); void dialog.dismiss().catch(() => undefined); });
  r.page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text(); // Inspect only in memory; do not save even a truncated copy.
    const fromApi = urlParts(message.location().url)?.origin === h.api;
    const ws = /^WebSocket connection to '([^']+)' failed:/.exec(text);
    const cors = /^Access to (?:fetch|XMLHttpRequest|image) at '([^']+)' from origin '([^']+)' has been blocked by CORS policy:/.exec(text);
    const resource = /^Failed to load resource:/.test(text);
    const knownFailure = /net::ERR_(?:INTERNET_DISCONNECTED|NETWORK_CHANGED|CONNECTION_CLOSED|CONNECTION_RESET|CONNECTION_REFUSED|TIMED_OUT|FAILED)\b/.test(text)
      || /status of (?:502|503|504)\b/.test(text);
    // Render's waking proxy can answer without app CORS headers. Tolerate ONLY this browser
    // transport diagnostic during wake, on the exact tested origins. Persistent CORS still fails
    // session readiness and the mandatory post-wake health/CORS check. pageerror is never exempt.
    const wakeCors = r.transport === 'wake' && cors && urlParts(cors[1])?.origin === h.api && cors[2] === h.web;
    const expected = wakeCors || (expectedTransport() && ((ws && ws[1] === h.wsUrl) || (fromApi && resource && knownFailure)));
    h.issue(r, 'console', wakeCors ? 'EXPECTED_WAKE_CORS_TRANSPORT' : expected ? 'EXPECTED_TRANSPORT_CONSOLE' : 'CONSOLE_ERROR_REDACTED', Boolean(expected));
  });
  session.on('Network.requestWillBeSent', (e) => {
    const u = urlParts(e.request.url);
    const backend = u?.origin === h.api;
    const frontend = u?.origin === h.web;
    if (!backend && !frontend) return;
    r.pendingHttp.set(e.requestId, { backend });
    if (backend) {
      r.httpRequests += 1;
      h.idleTraffic('browserHttpAttempts');
      if (u.pathname === '/api/auth/login' && e.request.method === 'POST') {
        r.loginPosts += 1;
        if (!r.allowLogin) h.issue(r, 'auth', 'UNEXPECTED_REAUTHENTICATION');
      }
    }
  });
  session.on('Network.responseReceived', (e) => {
    const u = urlParts(e.response.url);
    const backend = u?.origin === h.api;
    if (!backend && u?.origin !== h.web) return;
    if (backend) {
      r.httpResponses += 1;
      h.idleTraffic('browserHttpResponses'); // ANY response invalidates idle, not just HTTP 2xx.
      if (u.pathname === '/api/bootstrap' && e.response.status === 200) r.bootstrapResponses += 1;
    }
    if (e.response.status >= 400) {
      const expected = backend && ['wake', 'reconnect'].includes(r.transport) && [502, 503, 504].includes(e.response.status);
      h.issue(r, 'http', `HTTP_${Math.trunc(e.response.status)}`, expected);
    }
  });
  session.on('Network.loadingFinished', (e) => r.pendingHttp.delete(e.requestId));
  session.on('Network.loadingFailed', (e) => {
    const request = r.pendingHttp.get(e.requestId);
    r.pendingHttp.delete(e.requestId);
    if (!request) return;
    if (request.backend) r.httpFailures += 1;
    const match = /net::(ERR_[A-Z_]+)\b/.exec(e.errorText ?? '');
    const code = match && (TRANSIENT_NET.has(match[1]) || match[1] === 'ERR_ABORTED') ? match[1] : 'REQUEST_FAILED_REDACTED';
    const expected = code === 'ERR_ABORTED' || (request.backend && expectedTransport() && TRANSIENT_NET.has(code));
    h.issue(r, 'request', code, expected);
  });
  session.on('Network.webSocketCreated', (e) => {
    if (e.url !== h.wsUrl) { h.issue(r, 'wss', 'WSS_ENDPOINT_NOT_EXACT_BACKEND_WS'); return; }
    r.sockets.set(e.requestId, { documentEpoch: r.documentEpoch, open: false, ready: false, closed: false });
    h.idleTraffic('browserWsAttempts');
  });
  session.on('Network.webSocketHandshakeResponseReceived', (e) => {
    const s = r.sockets.get(e.requestId);
    if (!s) return;
    h.idleTraffic('browserWsResponses');
    if (e.response.status === 101) { s.open = true; r.handshakes += 1; }
    else h.issue(r, 'wss', `WS_HTTP_${Math.trunc(e.response.status)}`, expectedTransport() && [502, 503, 504].includes(e.response.status));
  });
  // Deliberately do not read response.payloadData on sent frames: that includes the auth frame.
  session.on('Network.webSocketFrameSent', () => h.idleTraffic('browserWsFramesSent'));
  session.on('Network.webSocketFrameReceived', (e) => {
    h.idleTraffic('browserWsFramesReceived');
    const s = r.sockets.get(e.requestId);
    if (!s || e.response.opcode !== 1) return;
    let safe;
    try {
      const frame = JSON.parse(e.response.payloadData);
      const t = WS_TYPES.has(frame?.t) ? frame.t : 'other';
      safe = { t };
      if (t === 'message.created' && positiveId(frame.message?.id)) safe.id = frame.message.id;
    } catch { h.issue(r, 'wss', 'INVALID_WS_JSON'); return; }
    if (r.frames.length >= 5000) { h.issue(r, 'wss', 'WS_EVIDENCE_LIMIT'); return; }
    r.frames.push(safe); // Only t and (for message.created) a numeric message id survive.
    if (safe.t === 'ready') { s.ready = true; r.readyCount += 1; r.lastReadyMs = h.elapsed(); }
    if (safe.t === 'error' || safe.t === 'demo.reset') h.issue(r, 'wss', 'UNEXPECTED_WS_APPLICATION_EVENT');
  });
  session.on('Network.webSocketClosed', (e) => {
    const s = r.sockets.get(e.requestId);
    if (s) { s.closed = true; s.open = false; r.closes += 1; }
  });
  session.on('Network.webSocketFrameError', () => h.issue(r, 'wss', 'WS_TRANSPORT_ERROR', expectedTransport()));
  await session.send('Page.enable');
  await session.send('Network.enable');
}

async function uiState(r) {
  try {
    return await bounded(r.page.evaluate((name, wakingText) => {
      const nav = document.querySelector('nav[aria-label="Conversations"]');
      const account = [...(nav?.querySelectorAll('button[aria-haspopup="dialog"]') ?? [])].find((b) => [...b.querySelectorAll('.sr-only')].some((s) => s.textContent.includes('account menu')));
      // The avatar also has font-semibold; use the actual name, not its decorative initials.
      const identity = account?.querySelector('span.block.truncate.font-semibold')?.textContent.trim() === name;
      const visible = (el) => { const b = el.getBoundingClientRect(); return el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }) && getComputedStyle(el).visibility === 'visible' && b.width > 0 && b.height > 0 && b.bottom > 0 && b.top < innerHeight; };
      return { workspace: Boolean(nav), identity, signedIn: Boolean(identity && localStorage.getItem('teamtalk.token')),
        live: Boolean(account?.querySelector('.bg-online')), online: navigator.onLine,
        offline: navigator.onLine === false && Boolean(document.querySelector('[data-conn="offline"]')),
        // A real connection banner also contains the "Try now" button; match its status text,
        // not the entire container's combined text. Only visible app status regions qualify.
        waking: [...document.querySelectorAll('[data-conn], p[role="status"], span[role="status"]')].some((el) => wakingText.some((text) => el.textContent.includes(text)) && visible(el)) };
    }, r.name, WAKE_TEXT), 3000);
  } catch { return null; } // Navigation can replace the execution context; pageerror is separately fatal.
}
async function ready(h, r, after = 0, ms = 45_000) {
  await h.wait(async () => { const u = await uiState(r); return u?.signedIn && u.live && u.online && r.readyCount > after && activeReady(r); }, ms, 'SIGNED_IN_LIVE_WSS_NOT_READY');
}
function conversationId(h, r) {
  const u = urlParts(r.page.url());
  const id = /^\/c\/([1-9]\d*)$/.exec(u?.pathname ?? '')?.[1];
  need(u?.origin === h.web && !u.search && !u.hash && positiveId(Number(id)), 'CONVERSATION_DEEP_LINK_INVALID');
  return Number(id);
}
async function latest(r) {
  const label = await r.page.evaluate(() => [...document.querySelectorAll('main button')].map((b) => b.textContent.trim()).find((t) => t === 'Jump to latest' || /^\d+ new messages?$/.test(t)) ?? null);
  if (label) await click(r.page, label);
  await r.page.evaluate(() => { const region = document.querySelector('main [role="region"]'); if (region) region.scrollTop = region.scrollHeight; });
}
async function openDemoDm(h, r, peer) {
  await click(r.page, 'Start a direct message');
  await fill(r.page, 'Search people', peer.name);
  const picker = await r.page.evaluateHandle((name) => {
    const hits = [...document.querySelectorAll('[role="dialog"] label')].filter((l) => l.querySelector('input[type="checkbox"]') && l.textContent.includes(name));
    return hits.length === 1 ? hits[0].querySelector('input[type="checkbox"]') : null;
  }, peer.name);
  try { need(picker.asElement(), 'DEMO_RECIPIENT_NOT_UNIQUE'); await picker.asElement().click(); }
  finally { await picker.dispose(); }
  await click(r.page, 'Start conversation');
  need(await until(r.page, (name) => document.querySelector('main h1')?.textContent.trim() === name, 15_000, peer.name), 'DEMO_DM_NOT_OPEN');
  await openConversation(r.page, peer.name);
  await latest(r);
}
async function setup(h) {
  await h.step('health-and-cors', async () => {
    h.out.health.initial = await h.health();
    for (const [endpoint, method] of [['/api/auth/login', 'POST'], ['/api/bootstrap', 'GET']]) {
      const res = await h.request(endpoint, { method: 'OPTIONS', preflight: method, timeout: 20_000 });
      need(res.status >= 200 && res.status < 300 && res.cors && res.methods.includes(method) && ['authorization', 'content-type'].every((v) => res.allowedHeaders.includes(v)), 'CORS_PREFLIGHT_FAILED', 'PRECONDITION');
    }
  });
  let demos = await h.step('public-demo-config-in-memory', async () => {
    const res = await h.request('/api/config');
    need(res.status === 200 && res.cors && res.body?.workspace?.demoMode === true && Array.isArray(res.body.demoLogins) && res.body.demoLogins.length === 3, 'PUBLIC_DEMO_CONFIG_REQUIRED', 'PRECONDITION');
    return ['Maya', 'Arjun'].map((first) => {
      const matches = res.body.demoLogins.filter((d) => typeof d.name === 'string' && new RegExp(`^${first}\\b`, 'i').test(d.name));
      need(matches.length === 1 && typeof matches[0].email === 'string' && typeof matches[0].password === 'string' && matches[0].email.length < 256 && matches[0].password.length > 0 && matches[0].password.length <= 128, 'DEMO_LOGIN_UNAVAILABLE', 'PRECONDITION');
      return { name: matches[0].name, email: matches[0].email, password: matches[0].password };
    });
  });
  const pair = [];
  try {
    await h.step('two-independent-browser-ui-logins', async () => {
      for (const [i, who] of ['A', 'B'].entries()) {
        const r = await h.launch(who, demos[i].name);
        pair.push(r);
        await h.goto(r);
        r.allowLogin = true;
        try {
          await fill(r.page, 'Email', demos[i].email);
          await fill(r.page, 'Password', demos[i].password);
          await r.page.keyboard.press('Enter');
          need(await inWorkspace(r.page, 60_000) && await live(r.page, 45_000), 'UI_LOGIN_DID_NOT_COMPLETE');
          await ready(h, r);
        } finally { r.allowLogin = false; }
      }
      const [a, b] = pair;
      await Promise.all(pair.map((r) => ready(h, r)));
      need(a.browser !== b.browser && a.browser.process()?.pid !== b.browser.process()?.pid && a.profile !== b.profile && a.name !== b.name && a.loginPosts > 0 && b.loginPosts > 0, 'BROWSERS_NOT_INDEPENDENT');
      h.out.independentSessions = { browserCount: 2, separateProcesses: true, separateProfiles: true, distinctDemoIdentities: true, uiLogins: 2 };
    });
  } finally { demos = null; } // No password survives in harness state or a result.
  return pair;
}

async function sendNew(h, r, kind) {
  h.running();
  const text = qaText(h.runId, kind);
  h.texts.add(text);
  need(await messageCount(r.page, text) === 0, 'QA_MARKER_ALREADY_EXISTS');
  await send(r.page, text); // Actual textarea + Enter, never an API-created substitute.
  const id = Number(await messageId(r.page, text, { timeout: 30_000 }));
  need(positiveId(id), 'MESSAGE_NOT_CONFIRMED');
  const item = { id, text };
  h.out.createdMessages.push(item);
  return item;
}
async function exchange(h, from, to, kind) {
  await latest(from);
  await latest(to);
  const before = to.frames.length;
  const navs = to.navs;
  const item = await sendNew(h, from, kind);
  await h.wait(async () => await messageCount(to.page, item.text) > 0 && createdFrames(to, item.id, before) > 0, 30_000, 'RECEIVER_MESSAGE_OR_WS_EVENT_MISSING');
  await h.delay(SETTLE_MS);
  const evidence = { from: from.who, to: to.who, messageId: item.id, receiverCount: await messageCount(to.page, item.text), senderCount: await messageCount(from.page, item.text),
    receiverMessageId: Number(await messageId(to.page, item.text)), wsMessageCreatedCount: createdFrames(to, item.id, before), receiverNavigations: to.navs - navs, observationMs: SETTLE_MS };
  h.out.deliveries.push(evidence);
  need(evidence.receiverCount === 1 && evidence.senderCount === 1 && evidence.receiverMessageId === item.id && evidence.wsMessageCreatedCount === 1 && evidence.receiverNavigations === 0, 'MESSAGE_NOT_EXACTLY_ONCE_WITHOUT_RELOAD');
  need(await until(to.page, (id) => {
    const row = document.querySelector(`main [data-mid="${id}"]`);
    if (!row) return false;
    row.scrollIntoView({ block: 'nearest' });
    const box = row.getBoundingClientRect();
    return row.checkVisibility() && box.bottom > 0 && box.top < innerHeight;
  }, 5000, item.id), 'RECEIVER_MESSAGE_NOT_VISIBLE');
  return item;
}
async function imageId(h, r, message, name) {
  const id = await until(r.page, (mid, filename, api) => {
    const row = document.querySelector(`main [data-mid="${mid}"]`);
    const img = [...(row?.querySelectorAll('img') ?? [])].find((i) => i.alt === filename);
    if (!img) return false;
    img.scrollIntoView({ block: 'nearest' });
    if (!img.complete || img.naturalWidth === 0 || !img.checkVisibility()) return false;
    try {
      const u = new URL(img.currentSrc || img.src);
      const found = /^\/api\/files\/([1-9]\d*)(?:\/thumb)?$/.exec(u.pathname);
      return u.origin === api && found ? Number(found[1]) : false; // Never return the token-bearing src.
    } catch { return false; }
  }, 30_000, message.id, name, h.api);
  need(positiveId(id), 'QA_IMAGE_NOT_RENDERED_FROM_BACKEND');
  return id;
}
async function verifyBytes(h, r, file) {
  h.running();
  need(!h.idle?.active, 'FILE_READ_DURING_IDLE');
  const read = await r.page.evaluate(async (api, id) => {
    const token = localStorage.getItem('teamtalk.token');
    if (!token) return { status: 0, bytes: 0, sha256: null };
    try {
      const res = await fetch(`${api}/api/files/${id}`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(30_000) });
      if (!res.ok) return { status: res.status, bytes: 0, sha256: null };
      const bytes = await res.arrayBuffer();
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      return { status: res.status, bytes: bytes.byteLength, sha256: [...digest].map((n) => n.toString(16).padStart(2, '0')).join('') };
    } catch { return { status: 0, bytes: 0, sha256: null }; }
  }, h.api, file.id);
  need(read.status === 200 && read.bytes === file.bytes && read.sha256 === file.sha256, 'AUTHENTICATED_ORIGINAL_FILE_HASH_MISMATCH');
  (h.out.fileReads ??= []).push({ who: r.who, id: file.id, name: file.name, sha256: read.sha256, bytes: read.bytes, atIst: istNow() });
}
async function findRecordedMessage(h, r, item) {
  if (await messageCount(r.page, item.text) === 0) {
    // A busy demo may have paged warm fixtures out. Use the actual search UI, not injected stores or
    // synthetic messages. Search queries stay in the browser; no request URL is ever recorded.
    await click(r.page, 'Search in this conversation');
    await fill(r.page, 'Search messages and files', `"${item.text}"`);
    need(await until(r.page, (text) => [...document.querySelectorAll('[aria-label="Side panel"] button')].some((b) => b.textContent.includes(text)), 20_000, item.text), 'PERSISTED_QA_SEARCH_MISSING');
    const hit = await r.page.evaluateHandle((text) => [...document.querySelectorAll('[aria-label="Side panel"] button')].find((b) => b.textContent.includes(text)), item.text);
    try { await hit.asElement().click(); } finally { await hit.dispose(); }
    need(await messageId(r.page, item.text, { timeout: 15_000 }) === String(item.id), 'PERSISTED_QA_ID_CHANGED');
    await click(r.page, 'Close panel');
  }
  need(await messageCount(r.page, item.text) === 1 && await messageId(r.page, item.text) === String(item.id), 'PERSISTED_QA_MESSAGE_MISSING_OR_DUPLICATED');
}
async function persistence(h, pair, fixture) {
  for (const [i, r] of pair.entries()) {
    await openConversation(r.page, pair[1 - i].name);
    need(conversationId(h, r) === fixture.conversationId, 'PERSISTED_CONVERSATION_CHANGED');
    for (const item of fixture.messages) await findRecordedMessage(h, r, item);
    const pictureMessage = fixture.messages.find((m) => m.id === fixture.file.messageId);
    await findRecordedMessage(h, r, pictureMessage);
    need(await imageId(h, r, pictureMessage, fixture.file.name) === fixture.file.id, 'PERSISTED_FILE_ID_CHANGED');
    await verifyBytes(h, r, fixture.file);
    await latest(r);
  }
}
async function offline(h, r) {
  const closedBefore = r.closes;
  r.transport = 'offline';
  await r.page.setOfflineMode(true); // Real Chrome network emulation; never fake navigator/app state.
  try {
    await h.wait(async () => (await uiState(r))?.offline && socketCount(r) === 0 && r.closes > closedBefore, 20_000, 'OFFLINE_UI_OR_WSS_CLOSE_NOT_OBSERVED');
  } finally {
    const ui = await uiState(r);
    (h.out.offlineEvidence ??= []).push({ who: r.who, atIst: istNow(), navigatorOffline: ui?.online === false,
      offlineBanner: ui?.offline === true, currentDocumentEpoch: r.documentEpoch, currentOpenSockets: socketCount(r),
      newlyObservedCloseEvents: r.closes - closedBefore,
      socketHistory: [...r.sockets.values()].map((s) => ({ documentEpoch: s.documentEpoch, currentDocument: s.documentEpoch === r.documentEpoch, open: s.open, ready: s.ready, closed: s.closed })) });
  }
}
async function warm(h, pair) {
  const [a, b] = pair;
  await h.step('open-demo-direct-conversation', async () => {
    await openDemoDm(h, a, b);
    await openDemoDm(h, b, a);
    need(conversationId(h, a) === conversationId(h, b), 'DEMO_CONVERSATIONS_DIFFER');
  });
  const fixture = { conversationId: conversationId(h, a), messages: [], file: null };
  h.out.fixtures = fixture;
  fixture.messages.push(await h.step('warm/message-A-to-B', () => exchange(h, a, b, WARM_KINDS[0])));
  fixture.messages.push(await h.step('warm/message-B-to-A', () => exchange(h, b, a, WARM_KINDS[1])));
  await h.step('warm/upload-ui-image-and-authenticated-original', async () => {
    const bytes = makePng(160, 100);
    const name = pngName(h.runId);
    const filePath = path.join(h.privateDir, name);
    fs.writeFileSync(filePath, bytes, { flag: 'wx', mode: 0o600 });
    await attach(a.page, [filePath]);
    need(await uploadsDone(a.page, 1, 60_000), 'UPLOAD_DID_NOT_SETTLE');
    need(await a.page.evaluate(() => [...document.querySelectorAll('main ul[aria-label="Files to send"] li')].every((li) => !li.className.includes('border-danger'))), 'UPLOAD_FAILED');
    const message = await exchange(h, a, b, WARM_KINDS[2]);
    fixture.messages.push(message);
    fixture.file = { id: await imageId(h, b, message, name), name, sha256: sha256(bytes), bytes: bytes.length, messageId: message.id };
    h.qaImages.push(fixture.file);
    await verifyBytes(h, b, fixture.file);
  });
  await h.step('warm/authenticated-conversation-deep-link-reload', async () => {
    const before = a.readyCount;
    need(conversationId(h, a) === fixture.conversationId, 'DEEP_LINK_NOT_OPEN');
    a.navigating = true;
    try { await a.page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 }); } finally { a.navigating = false; }
    await ready(h, a, before);
    need(conversationId(h, a) === fixture.conversationId, 'DEEP_LINK_RELOAD_LOST_ROUTE');
    await persistence(h, pair, fixture);
  });
  await h.step('warm/browser-offline-resync-NOT-render-sleep', async () => {
    const before = { ready: a.readyCount, navs: a.navs, boots: a.bootstrapResponses, bReady: b.readyCount, bCloses: b.closes };
    await offline(h, a);
    need((await uiState(b))?.online && activeReady(b), 'B_DID_NOT_STAY_ONLINE');
    const item = await sendNew(h, b, WARM_KINDS[3]);
    fixture.messages.push(item);
    need(await messageCount(a.page, item.text) === 0 && createdFrames(a, item.id) === 0, 'OFFLINE_A_RECEIVED_MESSAGE');
    need((await h.shot(a, 'offline')).pass, 'OFFLINE_EVIDENCE_UNAVAILABLE');
    a.transport = 'reconnect';
    await a.page.setOfflineMode(false);
    await ready(h, a, before.ready, 60_000);
    await h.wait(async () => a.bootstrapResponses > before.boots && await messageCount(a.page, item.text) > 0, 30_000, 'MISSING_MESSAGE_NOT_RESYNCED');
    await h.delay(SETTLE_MS);
    const evidence = { receiverCount: await messageCount(a.page, item.text), senderCount: await messageCount(b.page, item.text), receiverMessageId: Number(await messageId(a.page, item.text)), receiverNavigations: a.navs - before.navs, newReadyFrames: a.readyCount - before.ready,
      resyncBootstrapResponses: a.bootstrapResponses - before.boots, bReconnects: b.readyCount - before.bReady, bClosedSockets: b.closes - before.bCloses, missingMessageId: item.id, renderSleepTest: false };
    h.out.browserNetworkCheck = evidence;
    need(evidence.receiverCount === 1 && evidence.senderCount === 1 && evidence.receiverMessageId === item.id && evidence.receiverNavigations === 0 && evidence.bReconnects === 0 && evidence.bClosedSockets === 0 && activeReady(b), 'OFFLINE_RESYNC_NOT_EXACTLY_ONCE');
    a.transport = 'normal';
  });
  await h.step('warm/clean-ui-evidence', async () => {
    for (const r of pair) { await latest(r); need((await h.shot(r, 'warm')).pass, 'CLEAN_EVIDENCE_UNAVAILABLE'); }
  });
}

function readWarm(h) {
  // Only an explicitly supplied public report under this project may be read; never discover files,
  // inspect credential stores, follow a path into a profile, or copy an arbitrary JSON into results.
  let raw;
  try {
    const reports = fs.realpathSync(path.join(root, 'reports', 'live'));
    const filename = fs.realpathSync(path.resolve(root, h.warmResult));
    need(filename.startsWith(`${reports}${path.sep}`) && filename.endsWith('-warm.json'), 'WARM_RESULT_LOCATION', 'PRECONDITION');
    const stat = fs.statSync(filename);
    need(stat.isFile() && stat.size > 0 && stat.size <= 2 * 1024 * 1024, 'WARM_RESULT_SIZE', 'PRECONDITION');
    raw = JSON.parse(fs.readFileSync(filename, 'utf8'));
  } catch { throw new Failure('SAFE_WARM_RESULT_UNREADABLE', 'PRECONDITION'); }
  need(raw && raw.schemaVersion === 1 && raw.mode === 'warm' && raw.status === 'passed' && raw.webOrigin === h.web && raw.apiOrigin === h.api && raw.wssOrigin === h.wsOrigin, 'PASSED_WARM_RESULT_SAME_HOSTS_REQUIRED', 'PRECONDITION');
  need(typeof raw.run === 'string' && /^\d{8}-\d{6}-[a-f0-9]{8}$/.test(raw.run) && Array.isArray(raw.checks) && raw.checks.length > 0 && raw.checks.every((c) => c?.pass === true), 'WARM_RESULT_NOT_PASSED', 'PRECONDITION');
  const f = raw.fixtures;
  need(positiveId(f?.conversationId) && Array.isArray(f.messages) && f.messages.length === WARM_KINDS.length, 'WARM_FIXTURES_INVALID', 'PRECONDITION');
  const messages = WARM_KINDS.map((kind) => {
    const matches = f.messages.filter((m) => m?.text === qaText(raw.run, kind));
    need(matches.length === 1 && positiveId(matches[0].id), 'WARM_QA_MARKER_INVALID', 'PRECONDITION');
    return { id: matches[0].id, text: qaText(raw.run, kind) };
  });
  const bytes = makePng(160, 100);
  need(new Set(messages.map((m) => m.id)).size === messages.length && positiveId(f.file?.id) && f.file.name === pngName(raw.run) && f.file.sha256 === sha256(bytes) && f.file.bytes === bytes.length && f.file.messageId === messages[2].id, 'WARM_FILE_METADATA_INVALID', 'PRECONDITION');
  const fixture = { conversationId: f.conversationId, messages, file: { id: f.file.id, name: pngName(raw.run), sha256: sha256(bytes), bytes: bytes.length, messageId: messages[2].id } };
  h.out.warmRun = raw.run;
  h.out.fixtures = fixture;
  for (const m of messages) h.texts.add(m.text);
  h.qaImages.push(fixture.file);
  return fixture;
}
async function idleWindow(h, a, b) {
  await h.step('sleep/zero-online-precondition-and-final-health-baseline', async () => {
    let token = await a.page.evaluate(() => localStorage.getItem('teamtalk.token'));
    try {
      need(typeof token === 'string' && token.length > 0, 'A_SESSION_MISSING', 'PRECONDITION');
      // Preserve both signed-in profiles, but stop both browser processes. This is stronger than
      // emulated offline mode: no background refresh or CORS preflight can reach the backend.
      const closed = await Promise.all([h.close(a.browser), h.close(b.browser)]);
      need(closed.every(Boolean) && h.browsers.size === 0, 'TEST_BROWSERS_DID_NOT_CLOSE', 'PRECONDITION');
      await h.delay(6500);
      // A network drop can leave a half-open connection at the hosting proxy until the server's
      // two 25-second heartbeat intervals plus its 4-second grace have elapsed. This settling
      // happens BEFORE the real idle window; never waive the required zero-online result.
      const drainStarted = performance.now();
      const observations = [];
      for (;;) {
        const res = await h.request('/api/bootstrap', { token, timeout: 30_000 });
        need(res.status === 200 && res.cors && Array.isArray(res.body?.online), 'ONLINE_PRECONDITION_UNREADABLE', 'PRECONDITION');
        observations.push({ elapsedMs: Math.round(performance.now() - drainStarted), onlineUserCount: res.body.online.length });
        h.out.precondition = { onlineUserCount: res.body.online.length, browserAClosed: exited(a.browser), browserBClosed: exited(b.browser), drainObservations: observations };
        if (res.body.online.length === 0) break;
        need(performance.now() - drainStarted < 75_000, 'OTHER_APP_SESSIONS_PRESENT', 'PRECONDITION');
        await h.delay(5000);
      }
    } finally { token = null; }
    need(h.out.precondition.browserAClosed && h.out.precondition.browserBClosed && h.browsers.size === 0, 'IDLE_ISOLATION_NOT_ESTABLISHED', 'PRECONDITION');
    h.out.health.baseline = await h.health(); // LAST backend request before the idle timer. No probes follow.
    h.baselineAt = performance.now();
  });
  await h.step('sleep/real-21-minute-no-own-traffic-window', async () => {
    const started = performance.now();
    h.idle = { active: true, nodeCalls: 0, browserHttpAttempts: 0, browserHttpResponses: 0, browserWsAttempts: 0, browserWsResponses: 0, browserWsFramesSent: 0, browserWsFramesReceived: 0 };
    const evidence = { method: 'both-browser-processes-closed', startedIst: istNow(), expectedWakeIst: istNow(new Date(Date.now() + IDLE_MS)), requiredIdleMs: IDLE_MS, completed: false };
    h.out.idleWindow = evidence;
    emit('IDLE_WINDOW_START', { run: h.runId, startedIst: evidence.startedIst, expectedWakeIst: evidence.expectedWakeIst, idleSeconds: IDLE_MS / 1000, coordination: 'NO_BACKEND_PROBES_OR_DEPLOYMENTS' });
    try {
      await h.delay(IDLE_MS + 10); // One real timer, not polling; never a shortened/simulated sleep.
      evidence.completed = true;
    } finally {
      h.idle.active = false;
      Object.assign(evidence, { endedIst: istNow(), elapsedMs: Math.round(performance.now() - started), nodeCalls: h.idle.nodeCalls,
        browserHttpAttempts: h.idle.browserHttpAttempts, browserHttpResponses: h.idle.browserHttpResponses, browserWsAttempts: h.idle.browserWsAttempts,
        browserWsResponses: h.idle.browserWsResponses, browserWsFramesSent: h.idle.browserWsFramesSent, browserWsFramesReceived: h.idle.browserWsFramesReceived });
    }
    need(evidence.completed && evidence.elapsedMs >= IDLE_MS && evidence.nodeCalls === 0 && evidence.browserHttpAttempts === 0 && evidence.browserHttpResponses === 0 && evidence.browserWsAttempts === 0 && evidence.browserWsResponses === 0 && evidence.browserWsFramesSent === 0 && evidence.browserWsFramesReceived === 0, 'REAL_IDLE_WINDOW_INVALID');
    need(exited(a.browser) && exited(b.browser) && h.browsers.size === 0, 'IDLE_ISOLATION_LOST');
  });
}
async function wake(h, oldA, oldB) {
  const start = performance.now();
  const startElapsed = h.elapsed();
  const deadline = start + WAKE_MS;
  const evidence = { method: 'reopen-both-signed-in-profiles', startedIst: istNow(), patienceMs: WAKE_MS, bothReady: false, restartObserved: false,
    sessions: { A: { wakingObserved: false, wakingAtMs: null, readyAtMs: null }, B: { wakingObserved: false, wakingAtMs: null, readyAtMs: null } } };
  h.out.wake = evidence;
  emit('WAKE_WINDOW_START', { run: h.runId, startedIst: evidence.startedIst });
  const reopened = [];
  const loaded = new Set();
  let launchError = null;
  const shots = [];
  // The two real frontend cold loads wake the backend. There is no Node pre-warming request,
  // artificial latency or post-idle sign-in; the application must resume its saved sessions.
  const opening = Promise.all([oldA, oldB].map(async (old) => {
    const r = await h.launch(old.who, old.name, old.profile, 'wake');
    reopened.push(r);
    await h.goto(r);
    loaded.add(r.who);
  })).catch((error) => { launchError = error; });
  while (performance.now() < deadline) {
    h.running();
    if (launchError) throw launchError;
    let connectedNow = 0;
    for (const r of reopened) {
      const ui = await uiState(r); // DOM observations only, never network polling.
      const e = evidence.sessions[r.who];
      if (ui?.waking && !e.wakingObserved) {
        e.wakingObserved = true;
        e.wakingAtMs = Math.round(performance.now() - start);
        e.wakingIst = istNow();
        shots.push(h.shot(r, 'wake').then((shot) => { e.screenshot = shot.path; e.wakingVisibleAtCapture = shot.wakingVisibleAtCapture === true && shot.pass; }));
      }
      const newReady = r.readyCount > 0 && r.bootstrapResponses > 0 && loaded.has(r.who);
      if (ui?.signedIn && ui.live && ui.online && newReady && activeReady(r) && performance.now() <= deadline) {
        connectedNow += 1;
        if (e.readyAtMs === null) {
          e.readyAtMs = Math.round(performance.now() - start);
          e.readyFrameAtMs = r.lastReadyMs - startElapsed;
        }
      }
    }
    if (connectedNow === 2 && performance.now() <= deadline) { evidence.bothReady = true; break; }
    await h.delay(80);
  }
  await bounded(opening, 1000);
  if (launchError) throw launchError;
  await Promise.all(shots);
  const a = reopened.find((r) => r.who === 'A');
  const b = reopened.find((r) => r.who === 'B');
  evidence.newReadyFramesA = a?.readyCount ?? 0;
  evidence.newReadyFramesB = b?.readyCount ?? 0;
  evidence.aReauthentications = a?.loginPosts ?? 0;
  evidence.bReauthentications = b?.loginPosts ?? 0;
  evidence.aBootstrapResponses = a?.bootstrapResponses ?? 0;
  evidence.bBootstrapResponses = b?.bootstrapResponses ?? 0;
  // One post-wake health read, after the browser-only wake observation, even if no banner appeared.
  h.out.health.postWake = await h.health();
  const projected = h.out.health.baseline.uptimeSeconds + (performance.now() - h.baselineAt) / 1000;
  evidence.projectedUninterruptedUptimeSeconds = Math.round(projected);
  evidence.uptimeReductionSeconds = Math.round(projected - h.out.health.postWake.uptimeSeconds);
  evidence.requiredReductionSeconds = IDLE_MS / 1000 * 0.75;
  evidence.restartObserved = h.out.health.postWake.uptimeSeconds < 300 && evidence.uptimeReductionSeconds >= evidence.requiredReductionSeconds;
  evidence.wakingUiObserved = Object.values(evidence.sessions).some((e) => e.wakingObserved);
  evidence.wakingUiCaptured = Object.values(evidence.sessions).some((e) => e.wakingVisibleAtCapture);
  const aNow = a ? await uiState(a) : null;
  const bNow = b ? await uiState(b) : null;
  need(evidence.bothReady && a && b && a.browser !== b.browser && a.profile === oldA.profile && b.profile === oldB.profile && evidence.newReadyFramesA > 0 && evidence.newReadyFramesB > 0 && evidence.aReauthentications === 0 && evidence.bReauthentications === 0 && aNow?.signedIn && aNow.live && aNow.online && bNow?.signedIn && bNow.live && bNow.online && activeReady(a) && activeReady(b), 'WAKE_SAVED_SESSIONS_OR_NEW_READY_NOT_CONFIRMED');
  a.transport = b.transport = 'normal';
  return [a, b];
}
async function sleepMode(h, pair, fixture) {
  const [oldA, oldB] = pair;
  await h.step('sleep/confirm-warm-message-and-file-persistence', () => persistence(h, pair, fixture));
  await idleWindow(h, oldA, oldB);
  const [a, b] = await h.step('sleep/reopened-saved-profiles-and-live-sockets-ready', () => wake(h, oldA, oldB));
  // These failures remain failures even when subsequent persistence/messaging works. Never replace
  // genuine sleep evidence with warm network emulation or claim an unobserved banner was seen.
  await h.record('sleep/process-restarted-after-real-idle', h.out.wake.restartObserved, h.out.wake.restartObserved ? {} : { code: 'RENDER_SLEEP_RESTART_NOT_OBSERVED', classification: FAILURE });
  await h.record('sleep/visible-waking-ui-captured', h.out.wake.wakingUiObserved && h.out.wake.wakingUiCaptured, h.out.wake.wakingUiObserved && h.out.wake.wakingUiCaptured ? {} : { code: 'WAKING_UI_NOT_OBSERVED_OR_CAPTURED', classification: FAILURE });
  await h.step('sleep/post-wake-message-and-original-file-persistence', () => persistence(h, [a, b], fixture));
  await h.step('sleep/post-wake-message-A-to-B', () => exchange(h, a, b, 'sleep post-wake A-to-B'));
  await h.step('sleep/post-wake-message-B-to-A', () => exchange(h, b, a, 'sleep post-wake B-to-A'));
  await h.step('sleep/clean-ui-evidence', async () => {
    for (const r of [a, b]) { await latest(r); need((await h.shot(r, 'post-wake')).pass, 'CLEAN_EVIDENCE_UNAVAILABLE'); }
  });
}
async function execute(h) {
  const fixture = h.mode === 'sleep' ? await h.step('sleep/passed-safe-warm-result-precondition', () => readWarm(h)) : null;
  const pair = await setup(h);
  if (h.mode === 'warm') await warm(h, pair);
  else await sleepMode(h, pair, fixture);
}

let code = 2;
try {
  const opts = options(process.argv.slice(2));
  if (!opts) {
    emit('USAGE', { warm: 'node e2e/live.mjs --web <https-origin> --api <https-origin> --mode warm', sleep: 'node e2e/live.mjs --web <https-origin> --api <https-origin> --mode sleep --warm-result reports/live/<run>-warm.json' });
    code = 0;
  } else code = await new Harness(opts).run();
} catch (error) { emit('HARNESS_FAILED', diagnostic(error)); }
process.exit(code); // All tracked browsers are closed/killed first; no abandoned helper timers.
