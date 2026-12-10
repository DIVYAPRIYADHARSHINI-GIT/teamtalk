// Parent-run acceptance harness. Authoring check ONLY: node --check e2e/collaboration.mjs
// Execute later, after the feature/OTP agents finish: node e2e/collaboration.mjs
//
// Real production React build + in-process API + fresh private PostgreSQL. No existing database,
// shared scratch folder, app source, demo reset, email provider, external media, or live host is used.
// Chrome supplies SYNTHETIC devices; real getUserMedia/RTCPeerConnection transport is not mocked.
// Direct single-machine media proves neither physical-device behavior nor NAT/TURN traversal.
// Only aggregate RTP/track/event counts leave the browser probe. Never record auth frames, request
// bodies/headers, device labels/ids, SDP, candidates, addresses, raw errors, traces, or browser logs.
// Normal app storage stays in private, ignored test profiles; no credentials are copied to reports.
import './guard.mjs';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import { waitForAppConnectionsToClose } from './fixture-db.mjs';
import {
  root, CHROME, fill, field, choose, click, clickLike, clickIn, tick, has, enabled, pressed,
  until, sees, inWorkspace, openConversation, sidebarNameWith, axeReport,
} from './lib.mjs';
// Deliberately do NOT import startStack, openBrowser, gotoApp, signIn, apiCall, live or checker:
// they use shared ports/paths, reset data, infer connectivity from green, or retain raw diagnostics.

const API_PORT = 4317;
const WEB_PORT = 5317;
const PG_PORT = 54347;
const API = `http://127.0.0.1:${API_PORT}`;
const WEB = `http://127.0.0.1:${WEB_PORT}`;
const WS = `ws://127.0.0.1:${API_PORT}/ws`;
const run = randomBytes(8).toString('hex');
const dir = path.join(root, '.tmp', `collaboration-${run}`);
const dist = path.join(dir, 'web');
const dbDir = path.join(dir, 'database');
const shots = path.join(root, 'reports', 'screenshots', 'collaboration', run);
const resultPath = path.join(root, 'reports', `collaboration-browser-${run}.json`);
const started = performance.now();
const actors = [];
const checks = [];
const issues = [];
const mediaResults = [];
const accessibility = [];
const captures = [];
const children = new Set();
const timers = new Set();
const launches = new Set();
const ownedPorts = new Set();
const counters = { nodeNetworkBlocked: 0, serverInfo: 0, serverWarnings: 0, serverErrors: 0, expectedTransport: 0 };
const serverDiagnostics = { runningWarnings: 0, teardownWarnings: 0, poolIdleClosed: 0, otherWarnings: 0, runningErrors: 0, teardownErrors: 0 };
const cleanup = { browsersStarted: 0, browsersClosed: 0, forcedBrowsers: 0, childrenStopped: false,
  api: 'not_started', staticServer: 'not_started', postgres: 'not_started', poolDrain: { status: 'not_started' }, portsReleased: false, complete: false };
const savedConsole = Object.fromEntries(['log', 'warn', 'error'].map((key) => [key, console[key]]));
const originalUmask = process.umask(0o077);
const aborter = new AbortController();
let current = 'setup';
let failed = null;
let failureCapture = null;
let stopping = false;
let stopFlight;
let backend;
let running;
let apiFlight;
let pgFlight;
let testPg;
let databaseCreated = false;
let pgControl;
let web;
let readyForReports = false;
let offlineWindow = null;
let a;
let b;
let demoLogins;
let userCount;
let callId;
let meetingId;
let joinMeetingId;
let meetingTitle;
let meetingStarts;
let editedTitle;
let joinTitle;
let inviteBaseline;
let calleeBaseline;
let deniedBaseline;
let scheduleMediaBaseline;
let completedJourney = false;
let rejectFault;
const fault = new Promise((_, reject) => { rejectFault = reject; });
void fault.catch(() => undefined);

class HarnessFailure extends Error {
  constructor(code) { super(code); this.name = 'HarnessFailure'; this.code = code; }
}
const safeErrorName = (error) => ['Error', 'TypeError', 'RangeError', 'TimeoutError', 'ProtocolError',
  'TargetCloseError', 'AbortError', 'NotAllowedError', 'HarnessFailure'].includes(error?.name) ? error.name : 'Error';
const line = (message) => process.stdout.write(`${message}\n`); // callers supply fixed labels/codes only
function requireThat(value, code = 'ASSERTION_FAILED') { if (!value) throw new HarnessFailure(code); }
function continuing() { if (failed || stopping) throw new HarnessFailure('RUN_STOPPED'); }
function bounded(promise, ms, code) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new HarnessFailure(code)), ms);
    timer.unref(); timers.add(timer);
  });
  return Promise.race([promise, timeout]).finally(() => { clearTimeout(timer); timers.delete(timer); });
}
function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { timers.delete(timer); resolve(); }, ms);
    timer.unref(); timers.add(timer);
  });
}
async function poll(fn, ms = 10_000) {
  const end = performance.now() + ms;
  do {
    continuing();
    if (await fn()) return true;
    await sleep(100);
  } while (performance.now() < end);
  return false;
}
// Race every UI action against the first fault; a late operation cannot continue the journey.
async function act(fn) {
  continuing();
  const value = await Promise.race([Promise.resolve().then(fn), fault]);
  continuing();
  return value;
}
const press = (actor, label) => act(() => click(actor.page, label));
const enter = (actor, label, value) => act(() => fill(actor.page, label, value));
const escape = (actor) => act(() => actor.page.keyboard.press('Escape'));

async function capture(actor, label) {
  if (!readyForReports || !actor.page || actor.page.isClosed()) return false;
  const name = `${label}-${actor.who}.png`;
  let mask;
  let saved = false;
  let restored = false;
  try {
    // Privacy-only photograph mask. It does not change field values, types, handlers or app state.
    // Never take an unmasked fallback screenshot, even for the made-up visibility-test password.
    mask = await bounded(actor.page.evaluateHandle(() => {
      const style = document.createElement('style');
      style.textContent = 'input, textarea, [contenteditable="true"] { visibility: hidden !important; }';
      document.head.append(style);
      return style;
    }), 2000, 'CAPTURE_MASK_TIMEOUT');
    await bounded(actor.page.screenshot({ path: path.join(shots, name), fullPage: false }), 3500, 'CAPTURE_TIMEOUT');
    saved = true;
  } catch { /* Record failure below; do not take an unmasked fallback. */ }
  finally {
    if (mask) {
      try { await bounded(mask.evaluate((node) => node.remove()), 1000, 'CAPTURE_RESTORE_TIMEOUT'); restored = true; }
      catch { /* A crashed/closed page cannot restore its screenshot-only style. */ }
      await mask.dispose().catch(() => undefined);
    }
  }
  captures.push({ actor: actor.who, file: name, saved, maskRestored: restored, inputsHidden: true });
  return saved && restored;
}
function firstFailure(code, error, actor) {
  if (failed) return;
  failed = { check: current, code, name: safeErrorName(error), ...(actor ? { actor } : {}), classification: 'pending_investigation' };
  // Start capturing at the event/check that failed, not at the end of a later scenario.
  failureCapture = Promise.all(actors.map((person) => capture(person, 'failure')));
  rejectFault(new HarnessFailure(code));
  aborter.abort();
}
function issue(code, actor = 'harness', extra = {}) {
  if (stopping) return;
  issues.push({ code, actor, ...extra }); // extra is constructed from enums/counts, never raw errors
  firstFailure(code, undefined, actor);
}
async function step(name, body) {
  continuing();
  current = name;
  try {
    await act(body);
    checks.push({ name, pass: true });
    line(`PASS ${name}`);
  } catch (error) {
    const code = error instanceof HarnessFailure ? error.code : 'UNEXPECTED_ERROR';
    firstFailure(code, error);
    checks.push({ name, pass: false, code: failed.code, classification: 'pending_investigation' });
    await failureCapture;
    throw error;
  }
}
// The API and guard share this process. Do not forward a dependency's potentially sensitive text.
console.log = (...args) => {
  if (typeof args[0] === 'string' && args[0].startsWith('[guard] blocked')) {
    counters.nodeNetworkBlocked += 1; issue('NODE_NETWORK_BLOCKED');
  } else counters.serverInfo += 1;
};
console.warn = (...args) => {
  counters.serverWarnings += 1;
  serverDiagnostics[stopping ? 'teardownWarnings' : 'runningWarnings'] += 1;
  // Fixed classification only; never retain a driver message, URL, statement or parameters.
  serverDiagnostics[args[0] === '[db] idle connection closed' ? 'poolIdleClosed' : 'otherWarnings'] += 1;
  issue('SERVER_WARNING');
};
console.error = () => {
  counters.serverErrors += 1;
  serverDiagnostics[stopping ? 'teardownErrors' : 'runningErrors'] += 1;
  issue('SERVER_ERROR');
};

function portFree(port) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', (error) => error.code === 'EADDRINUSE' ? resolve(false) : reject(new HarnessFailure('PORT_PROBE_FAILED')));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}
function killChild(child, signal = 'SIGTERM') {
  if (child.exitCode !== null || child.signalCode !== null) return;
  // These are only process groups created by this harness, never a PID found by port/name.
  try { process.kill(-child.pid, signal); } catch { child.kill(signal); }
}
async function childCommand(executable, args, { input, env = process.env, timeout = 90_000 } = {}) {
  continuing();
  const child = spawn(executable, args, {
    cwd: path.join(root, 'frontend'), detached: true, signal: aborter.signal,
    env: { ...env, DEBUG: '', NODE_DEBUG: '', NODE_OPTIONS: '', SSLKEYLOGFILE: '', CHROME_LOG_FILE: '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.add(child);
  child.stdin.on('error', () => undefined); // failure/exit below is authoritative, never print a secret input
  child.stdout.on('data', (chunk) => {
    if (chunk.includes('[guard] blocked')) { counters.nodeNetworkBlocked += 1; issue('CHILD_NETWORK_BLOCKED'); }
  });
  child.stderr.on('data', () => undefined); // drain, but never save raw build/initdb diagnostics
  const done = new Promise((resolve, reject) => {
    child.once('error', () => reject(new HarnessFailure('CHILD_PROCESS_ERROR')));
    child.once('exit', (code) => { children.delete(child); resolve(code); });
  });
  child.stdin.end(input ?? '');
  try { requireThat(await bounded(done, timeout, 'CHILD_PROCESS_TIMEOUT') === 0, 'CHILD_PROCESS_FAILED'); }
  finally { if (child.exitCode === null && child.signalCode === null) killChild(child); }
}

// This runs before ANY application script. Both proxies delegate verbatim to the native functions.
// References stay in this closure; the test-only global returns summaries, not instances or secrets.
function installMediaObserver() {
  const peers = [];
  const locals = new Set();
  const remotes = new Set();
  let requests = 0, resolved = 0, rejected = 0, denied = 0, submits = 0;
  const NativePeer = window.RTCPeerConnection;
  const nativeGetUserMedia = navigator.mediaDevices?.getUserMedia;
  document.addEventListener('submit', () => { submits += 1; }, true);
  if (NativePeer) window.RTCPeerConnection = new Proxy(NativePeer, {
    construct(target, args, newTarget) {
      const peer = Reflect.construct(target, args, newTarget);
      peers.push(peer);
      peer.addEventListener('track', (event) => { remotes.add(event.track); });
      return peer;
    },
  });
  if (nativeGetUserMedia) navigator.mediaDevices.getUserMedia = new Proxy(nativeGetUserMedia, {
    apply(target, receiver, args) {
      requests += 1;
      const result = Reflect.apply(target, receiver, args);
      void result.then((stream) => {
        resolved += 1;
        for (const track of stream.getTracks()) locals.add(track);
      }, (error) => {
        rejected += 1;
        if (error?.name === 'NotAllowedError' || error?.name === 'PermissionDeniedError') denied += 1;
      });
      return result; // same native promise; no synthesized stream, permission result, SDP or stats
    },
  });
  const tracks = (set, kind) => {
    const all = [...set].filter((track) => track.kind === kind);
    const live = all.filter((track) => track.readyState === 'live');
    return { total: all.length, live: live.length, enabled: live.filter((track) => track.enabled).length,
      ended: all.filter((track) => track.readyState === 'ended').length };
  };
  const snapshot = () => ({
    installed: Boolean(NativePeer && nativeGetUserMedia), requests, resolved, rejected, denied, submits,
    peerCount: peers.length, openPeers: peers.filter((peer) => peer.signalingState !== 'closed').length,
    connectedPeers: peers.filter((peer) => peer.connectionState === 'connected').length,
    iceServerEntries: peers.reduce((n, peer) => n + (peer.getConfiguration().iceServers?.length ?? 0), 0),
    local: { audio: tracks(locals, 'audio'), video: tracks(locals, 'video') },
    remote: { audio: tracks(remotes, 'audio'), video: tracks(remotes, 'video') },
    boundElements: [...document.querySelectorAll('video[data-call-video], audio[data-remote-audio]')].filter((el) => el.srcObject !== null).length,
  });
  const rtp = async () => {
    const result = { audio: { rxPackets: 0, rxBytes: 0, txPackets: 0, txBytes: 0 },
      video: { rxPackets: 0, rxBytes: 0, txPackets: 0, txBytes: 0, framesDecoded: 0 } };
    for (const peer of peers.filter((item) => item.connectionState === 'connected')) {
      const stats = await peer.getStats();
      for (const stat of stats.values()) {
        // NEVER serialize the RTCStatsReport: candidate/transport records contain addresses.
        if (!['inbound-rtp', 'outbound-rtp'].includes(stat.type)) continue;
        const kind = stat.kind ?? stat.mediaType;
        if (kind !== 'audio' && kind !== 'video') continue;
        const row = result[kind];
        if (stat.type === 'inbound-rtp') {
          row.rxPackets += Number(stat.packetsReceived ?? 0);
          row.rxBytes += Number(stat.bytesReceived ?? 0);
          if (kind === 'video') row.framesDecoded += Number(stat.framesDecoded ?? 0);
        } else {
          row.txPackets += Number(stat.packetsSent ?? 0);
          row.txBytes += Number(stat.bytesSent ?? 0);
        }
      }
    }
    const video = document.querySelector('video[data-call-video="remote"]');
    const audio = document.querySelector('audio[data-remote-audio="true"]');
    return { ...result,
      remoteVideo: { bound: video?.srcObject instanceof MediaStream, ready: (video?.readyState ?? 0) >= 2,
        hasPixels: (video?.videoWidth ?? 0) > 0 && (video?.videoHeight ?? 0) > 0, time: video?.currentTime ?? 0 },
      remoteAudioBound: audio?.srcObject instanceof MediaStream,
    };
  };
  Object.defineProperty(window, '__collaborationProbe', { value: Object.freeze({ snapshot, rtp }), configurable: false });
}
const probe = (actor) => act(() => actor.page.evaluate(() => window.__collaborationProbe.snapshot()));
const rtp = (actor) => act(() => actor.page.evaluate(() => window.__collaborationProbe.rtp()));
const idleMedia = (sample) => sample.openPeers === 0 && sample.local.audio.live === 0 && sample.local.video.live === 0
  && sample.remote.audio.live === 0 && sample.remote.video.live === 0 && sample.boundElements === 0;

function endpoint(raw) {
  try {
    const url = new URL(raw);
    if (url.origin === WEB) return 'web';
    if (url.origin !== API) return 'other';
    const fixed = { '/api/config': 'config', '/api/auth/login': 'login', '/api/auth/signup': 'signup',
      '/api/auth/logout': 'logout', '/api/auth/me': 'me', '/api/bootstrap': 'bootstrap',
      '/api/me/availability': 'availability', '/api/calls': 'call-create',
      '/api/calls/config': 'call-config', '/api/calls/current': 'call-current', '/api/meetings': 'meetings' };
    if (fixed[url.pathname]) return fixed[url.pathname];
    if (/^\/api\/meetings\/[0-9a-f-]{36}\/calendar$/.test(url.pathname)) return 'calendar';
    if (/^\/api\/calls\/[0-9a-f-]{36}(?:\/(?:signal|accept|decline|end|connected|heartbeat))?$/.test(url.pathname)) return 'call-control';
    return 'api-other';
  } catch { return 'other'; }
}
function allowedRequest(raw) {
  try {
    const u = new URL(raw);
    return !u.username && !u.password && ((u.protocol === 'http:' && [WEB, API].includes(u.origin))
      || u.protocol === 'data:' || (u.protocol === 'blob:' && u.origin === WEB) || u.href === 'about:blank');
  } catch { return false; }
}
function intentionalOffline(actor) {
  return offlineWindow?.actor === actor && performance.now() < offlineWindow.until;
}
function expectOfflineTransport(actor, resource, method, errorText) {
  // No broad error/HTTP-status switch. Only these GETs, this actor, this bounded outage, this error.
  const allowed = intentionalOffline(actor) && method === 'GET' && ['bootstrap', 'call-current'].includes(resource)
    && errorText === 'net::ERR_INTERNET_DISCONNECTED' && offlineWindow.httpCount < 3;
  if (allowed) { offlineWindow.httpCount += 1; counters.expectedTransport += 1; }
  return allowed;
}
function liveSocket(actor) { return [...actor.sockets.values()].some((socket) => socket.open && socket.ready); }
async function newActor(who) {
  continuing();
  const actor = { who, browser: null, page: null, sockets: new Map(), pending: new Set(),
    events: { ready: 0, presence: 0, userUpdated: 0, meetingUpdated: 0, callUpdated: 0, closed: 0 },
    counts: { requests: 0, responses: 0, login: 0, signup: 0, availability: 0, callCreate: 0, calendar: 0,
      runtime: 0, console: 0, requestFailures: 0, httpFailures: 0, outside: 0, wsErrors: 0 },
    completedDownloads: 0, downloadNames: new Map(), downloads: path.join(dir, `downloads-${who}`) };
  actors.push(actor);
  fs.mkdirSync(actor.downloads, { mode: 0o700 });
  const launch = puppeteer.launch({
    executablePath: CHROME, headless: true, pipe: true, dumpio: false, timeout: 25_000,
    handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, // our finally owns ordered teardown
    userDataDir: path.join(dir, `profile-${who}`),
    env: { ...process.env, DEBUG: '', NODE_DEBUG: '', SSLKEYLOGFILE: '', CHROME_LOG_FILE: '' },
    args: [
      // Fake devices prevent hardware access. Permissions are controlled by the browser API,
      // not --use-fake-ui-for-media-stream, which overrides a real denial in current Chrome.
      '--use-fake-device-for-media-stream',
      '--disable-background-networking', '--disable-component-update', '--disable-sync',
      '--disable-extensions', '--disable-breakpad', '--disable-crash-reporter', '--disable-logging',
      '--disable-features=MediaRouter,OptimizationHints,WebRtcHideLocalIpsWithMdns',
      '--allow-loopback-in-peer-connection', '--mute-audio', '--no-first-run', '--no-default-browser-check',
      '--password-store=basic', '--use-mock-keychain',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      // Numeric off-machine URLs cannot bypass DNS blocking. Local UI/API still use direct HTTP.
      '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=127.0.0.1;localhost',
    ],
  }).then(async (browser) => {
    actor.browser = browser; cleanup.browsersStarted += 1;
    if (stopping) await browser.close();
    return browser;
  });
  launches.add(launch);
  // Keep a pending launch registered even if the watchdog wins the action's race.
  void launch.then(() => launches.delete(launch), () => launches.delete(launch));
  await act(() => launch);
  const browser = actor.browser;
  // The fake-device launch flags are mandatory on BOTH independent Chrome processes.
  await browser.defaultBrowserContext().overridePermissions(WEB, ['microphone', 'camera']);
  const page = (await browser.pages())[0] ?? await browser.newPage();
  actor.page = page; page.who = who; page.touch = false;
  page.setDefaultTimeout(10_000); page.setDefaultNavigationTimeout(15_000);
  await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1, isMobile: false, hasTouch: false });
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  await page.emulateTimezone('Asia/Kolkata');
  await page.emulateFocusedPage(true);
  await page.evaluateOnNewDocument(installMediaObserver);
  page.on('pageerror', (error) => { actor.counts.runtime += 1; issue('PAGE_RUNTIME_ERROR', who, { name: safeErrorName(error) }); });
  page.on('error', () => issue('PAGE_CRASH', who));
  page.on('dialog', (dialog) => { issue('UNEXPECTED_BROWSER_DIALOG', who); void dialog.dismiss().catch(() => undefined); });
  page.on('console', (message) => {
    if (!['error', 'warn'].includes(message.type())) return;
    const resource = endpoint(message.location().url);
    const offlineResource = intentionalOffline(actor) && offlineWindow.consoleCount < 3 && ['bootstrap', 'call-current'].includes(resource)
      && message.text() === 'Failed to load resource: net::ERR_INTERNET_DISCONNECTED';
    const offlineSocket = intentionalOffline(actor) && offlineWindow.wsCount < 3
      && message.text().startsWith(`WebSocket connection to '${WS}' failed:`)
      && message.text().endsWith('net::ERR_INTERNET_DISCONNECTED');
    if (offlineResource || offlineSocket) {
      counters.expectedTransport += 1;
      if (offlineSocket) offlineWindow.wsCount += 1;
      else offlineWindow.consoleCount += 1;
      return;
    }
    actor.counts.console += 1; issue('PAGE_CONSOLE_ERROR', who, { resource });
  });
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    actor.counts.requests += 1; actor.pending.add(request);
    const resource = endpoint(request.url());
    if (request.method() === 'POST' && resource === 'login') actor.counts.login += 1;
    if (request.method() === 'POST' && resource === 'signup') actor.counts.signup += 1;
    if (request.method() === 'PUT' && resource === 'availability') actor.counts.availability += 1;
    if (request.method() === 'POST' && resource === 'call-create') actor.counts.callCreate += 1;
    if (request.method() === 'GET' && resource === 'calendar') actor.counts.calendar += 1;
    const allowed = allowedRequest(request.url());
    if (!allowed) { actor.counts.outside += 1; issue('EXTERNAL_REQUEST_BLOCKED', who); }
    void (allowed ? request.continue() : request.abort('blockedbyclient')).catch(() => {
      if (!stopping) issue('REQUEST_INTERCEPTION_FAILED', who);
    });
  });
  page.on('requestfinished', (request) => actor.pending.delete(request));
  page.on('requestfailed', (request) => {
    actor.pending.delete(request);
    const resource = endpoint(request.url());
    if (expectOfflineTransport(actor, resource, request.method(), request.failure()?.errorText)) return;
    actor.counts.requestFailures += 1; issue('REQUEST_FAILED', who, { resource });
  });
  page.on('response', (response) => {
    actor.counts.responses += 1;
    if (response.status() < 400) return;
    // Permission denial is NOT an HTTP exception: it must reject before POST /api/calls.
    actor.counts.httpFailures += 1;
    issue('HTTP_ERROR', who, { resource: endpoint(response.url()), status: response.status() });
  });
  const cdp = await page.createCDPSession();
  cdp.on('Network.webSocketCreated', (event) => {
    if (event.url !== WS) { actor.counts.outside += 1; issue('UNEXPECTED_SOCKET_REQUEST', who); return; }
    actor.sockets.set(event.requestId, { open: false, ready: false });
  });
  cdp.on('Network.webSocketHandshakeResponseReceived', (event) => {
    const socket = actor.sockets.get(event.requestId);
    if (socket) socket.open = event.response.status === 101;
    if (!socket?.open) issue('SOCKET_HANDSHAKE_FAILED', who);
  });
  cdp.on('Network.webSocketClosed', (event) => {
    actor.sockets.delete(event.requestId); actor.events.closed += 1;
  });
  cdp.on('Network.webSocketFrameError', (event) => {
    if (intentionalOffline(actor) && actor.sockets.has(event.requestId) && offlineWindow.wsCount < 3
      && ['net::ERR_INTERNET_DISCONNECTED', 'Error in connection establishment: net::ERR_INTERNET_DISCONNECTED'].includes(event.errorMessage)) {
      offlineWindow.wsCount += 1; counters.expectedTransport += 1; return;
    }
    actor.counts.wsErrors += 1; issue('SOCKET_TRANSPORT_ERROR', who);
  });
  // Never subscribe to FrameSent (the authentication frame). Inspect ONLY an event-type prefix of
  // received frames; discard their bodies, including call.signal, without parsing or retaining them.
  cdp.on('Network.webSocketFrameReceived', (event) => {
    const type = /^\s*\{\s*"t"\s*:\s*"(ready|presence|user\.updated|meeting\.updated|call\.updated)"(?=\s*[,}])/.exec(event.response.payloadData.slice(0, 80))?.[1];
    const key = { ready: 'ready', presence: 'presence', 'user.updated': 'userUpdated', 'meeting.updated': 'meetingUpdated', 'call.updated': 'callUpdated' }[type];
    if (key) actor.events[key] += 1;
    if (type === 'ready' && actor.sockets.has(event.requestId)) actor.sockets.get(event.requestId).ready = true;
  });
  await cdp.send('Network.enable');
  const downloads = await browser.target().createCDPSession();
  downloads.on('Browser.downloadWillBegin', (event) => {
    // Do not retain event.url. Download names must come from the real calendar endpoint contract.
    if (!/^teamtalk-meeting-[0-9a-f-]{36}\.ics$/.test(event.suggestedFilename)) { issue('UNEXPECTED_DOWNLOAD', who); return; }
    actor.downloadNames.set(event.guid, event.suggestedFilename);
  });
  downloads.on('Browser.downloadProgress', (event) => {
    if (event.state === 'completed' && actor.downloadNames.has(event.guid)) actor.completedDownloads += 1;
    if (event.state === 'canceled') issue('DOWNLOAD_CANCELLED', who);
  });
  await downloads.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: actor.downloads, eventsEnabled: true });
  await act(() => page.goto(WEB, { waitUntil: 'domcontentloaded' }));
  requireThat(await until(page, () => Boolean(document.querySelector('input[type="email"]')), 15_000), 'SIGNIN_NOT_READY');
  requireThat((await probe(actor)).installed, 'NATIVE_MEDIA_OBSERVER_UNAVAILABLE');
  return actor;
}

// These GETs are observations, not alternate ways to perform the UI actions under test. Auth stays
// inside the actual signed-in document. Only selected non-secret fields cross the CDP boundary.
async function readApi(actor, kind, id = null) {
  return act(() => actor.page.evaluate(async ({ base, kind, id }) => {
    const suffix = { config: '/api/calls/config', current: '/api/calls/current', availability: '/api/auth/me' }[kind]
      ?? (kind === 'call' && /^[0-9a-f-]{36}$/.test(id ?? '') ? `/api/calls/${id}` : null);
    if (!suffix) throw new Error('READ_TARGET_INVALID');
    const response = await fetch(base + suffix, { headers: { Authorization: `Bearer ${localStorage.getItem('teamtalk.token')}` },
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!response.ok) return { status: response.status };
    const data = await response.json();
    if (kind === 'config') return { status: response.status, enabled: data.enabled === true,
      emptyIce: Array.isArray(data.iceServers) && data.iceServers.length === 0, relay: data.relayConfigured === true };
    if (kind === 'availability') return { status: response.status, availability: data.user?.availability };
    const call = data.call;
    return { status: response.status, call: call ? { id: call.id, state: call.state, kind: call.kind, meetingId: call.meetingId } : null };
  }, { base: API, kind, id }));
}
const dock = (actor, state, connected = false, timeout = 15_000) => until(actor.page, (state, connected) => {
  const node = document.querySelector('[data-call-state]');
  return node?.getAttribute('data-call-state') === state && node.getAttribute('data-media-connected') === String(connected);
}, timeout, state, connected);
async function terminal(state, id) {
  for (const actor of [a, b]) {
    requireThat(await dock(actor, state), 'TERMINAL_CALL_UI_MISSING');
    const response = await readApi(actor, 'call', id);
    requireThat(response.status === 200 && response.call?.state === state, 'TERMINAL_SERVER_STATE_MISMATCH');
  }
  requireThat(await poll(async () => idleMedia(await probe(a)) && idleMedia(await probe(b))), 'MEDIA_NOT_RELEASED');
  requireThat((await readApi(a, 'current')).call === null && (await readApi(b, 'current')).call === null, 'LIVE_CALL_REMAINED');
  for (const actor of [a, b]) {
    // A terminal notice really auto-dismisses after eight seconds. Absence after release is valid;
    // a still-visible terminal notice must have its real Close call notice control.
    if (await has(actor.page, 'Close call notice')) await press(actor, 'Close call notice');
    requireThat(await until(actor.page, () => !document.querySelector('[data-call-state]')), 'NOTICE_NOT_CLOSED');
  }
}
async function realMedia(kind, label, expectedMeeting = null) {
  requireThat(await dock(a, 'active', true, 40_000) && await dock(b, 'active', true, 40_000), 'ACTIVE_MEDIA_UI_TIMEOUT');
  const [left, right] = await Promise.all([readApi(a, 'current'), readApi(b, 'current')]);
  requireThat(left.status === 200 && right.status === 200 && left.call?.state === 'active' && right.call?.state === 'active'
    && left.call.id === right.call.id && left.call.kind === kind && right.call.kind === kind
    && left.call.meetingId === expectedMeeting && right.call.meetingId === expectedMeeting, 'SERVER_CALL_NOT_ACTIVE');
  callId = left.call.id;
  const initial = await Promise.all([rtp(a), rtp(b)]);
  let samples;
  const increasing = (next, before) => next.rxPackets > before.rxPackets && next.rxBytes > before.rxBytes
    && next.txPackets > before.txPackets && next.txBytes > before.txBytes;
  requireThat(await poll(async () => {
    samples = await Promise.all([rtp(a), rtp(b)]);
    return samples.every((sample, i) => increasing(sample.audio, initial[i].audio)
      && (kind === 'voice' ? sample.remoteAudioBound : increasing(sample.video, initial[i].video)
        && sample.video.framesDecoded > 0 && sample.remoteVideo.bound && sample.remoteVideo.ready && sample.remoteVideo.hasPixels
        && sample.remoteVideo.time > initial[i].remoteVideo.time + 0.2));
  }, 15_000), 'REAL_REMOTE_RTP_OR_PLAYBACK_MISSING');
  const tracks = await Promise.all([probe(a), probe(b)]);
  requireThat(tracks.every((sample) => sample.connectedPeers === 1 && sample.openPeers === 1 && sample.iceServerEntries === 0
    && sample.local.audio.live === 1 && sample.remote.audio.live === 1
    && sample.local.video.live === (kind === 'video' ? 1 : 0)
    && sample.remote.video.live === (kind === 'video' ? 1 : 0)), 'NATIVE_TRACK_OR_DIRECT_CONFIG_MISMATCH');
  mediaResults.push({ label, kind, serverActiveBoth: true, nativeConnectedBoth: true, syntheticDevices: true, iceServers: 0,
    participants: samples.map((sample, i) => ({ actor: [a, b][i].who, audio: sample.audio,
      ...(kind === 'video' ? { video: sample.video, remoteVideoReady: sample.remoteVideo.ready,
        remoteVideoAdvancedSeconds: Number((sample.remoteVideo.time - initial[i].remoteVideo.time).toFixed(3)) } : {}) })) });
}
async function incoming(kind) {
  requireThat(await dock(a, 'ringing') && await dock(b, 'ringing'), 'INCOMING_CALL_MISSING');
  requireThat(await sees(b.page, `Incoming ${kind} call`), 'INCOMING_LABEL_MISSING');
  const response = await readApi(a, 'current');
  requireThat(response.status === 200 && response.call?.state === 'ringing' && response.call.kind === kind, 'SERVER_NOT_RINGING');
  callId = response.call.id;
  // Observe a real interval, rather than checking once before an unintended async capture starts.
  const end = performance.now() + 650;
  do {
    const sample = await probe(b);
    requireThat(sample.requests === calleeBaseline.requests && idleMedia(sample), 'CALLEE_CAPTURED_BEFORE_ACCEPT');
    requireThat(await dock(b, 'ringing'), 'CALLEE_AUTO_ACCEPTED');
    await sleep(100);
  } while (performance.now() < end);
  const caller = await probe(a);
  requireThat(caller.local.audio.live === 1 && caller.local.video.live === (kind === 'video' ? 1 : 0), 'CALLER_CAPTURE_MISSING');
}
async function acceptIncoming() {
  // Recheck immediately before the explicit click, including time spent auditing the ringing UI.
  const sample = await probe(b);
  requireThat(sample.requests === calleeBaseline.requests && idleMedia(sample), 'CALLEE_CAPTURED_BEFORE_ACCEPT');
  requireThat(await dock(b, 'ringing'), 'CALLEE_AUTO_ACCEPTED');
  await press(b, 'Accept call');
}
async function peerStatus(actor, label, color) {
  return until(actor.page, (label, color) => {
    const header = document.querySelector('main header');
    const dot = header?.querySelector(`[title="${label}"]`);
    const pigment = dot?.querySelector(`.${color}`);
    if (!pigment || !header.innerText.split('·').some((part) => part.trim().startsWith(label))) return false;
    if (color !== 'bg-presence-offline') return true;
    const rgb = getComputedStyle(pigment).backgroundColor.match(/[\d.]+/g)?.map(Number);
    return Boolean(rgb && rgb[0] > rgb[1] && rgb[0] > rgb[2]);
  }, 12_000, label, color);
}
async function availability(value, label, color, blocked) {
  const beforeEvent = b.events.userUpdated;
  const beforePut = a.counts.availability;
  const documentBefore = await b.page.evaluate(() => performance.timeOrigin);
  await act(() => clickLike(a.page, 'account menu'));
  await press(a, label);
  requireThat(await poll(async () => (await pressed(a.page, label)) === true && (await enabled(a.page, label)) === true), 'AVAILABILITY_NOT_SAVED');
  requireThat((await readApi(a, 'availability')).availability === value && a.counts.availability === beforePut + 1, 'AVAILABILITY_API_MISMATCH');
  await escape(a);
  requireThat(await peerStatus(b, label === 'Available' ? 'Online' : label, color), 'PEER_PRESENCE_NOT_UPDATED');
  requireThat(b.events.userUpdated > beforeEvent && liveSocket(a) && liveSocket(b)
    && await b.page.evaluate((before) => performance.timeOrigin === before, documentBefore), 'AVAILABILITY_NOT_LIVE');
  requireThat(await enabled(b.page, 'Start voice call') === !blocked && await enabled(b.page, 'Start video call') === !blocked,
    'PRESENCE_CALL_GATE_MISMATCH');
}
async function setTheme(actor, theme) {
  await act(() => clickLike(actor.page, 'account menu'));
  await press(actor, theme === 'dark' ? 'Dark' : 'Light');
  requireThat(await until(actor.page, (dark) => {
    const css = getComputedStyle(document.body);
    return document.documentElement.classList.contains('dark') === dark
      && getComputedStyle(document.documentElement).colorScheme === (dark ? 'dark' : 'light')
      && css.backgroundColor === (dark ? 'rgb(20, 21, 26)' : 'rgb(255, 255, 255)');
  }, 5000, theme === 'dark'), 'ACTUAL_THEME_MISMATCH');
}
async function audit(actor, label) {
  // Audit the finished UI, not the transparent intermediate frame of a just-opened dialog.
  // Keep real animations enabled; wait only for finite UI animations/transitions, never media.
  await act(() => bounded(actor.page.evaluate(async () => {
    const animations = document.getAnimations().filter((animation) => animation.playState === 'running'
      && Number.isFinite(animation.effect?.getComputedTiming().iterations));
    await Promise.all(animations.map((animation) => animation.finished.catch(() => undefined)));
  }), 2000, 'UI_ANIMATION_DID_NOT_SETTLE'));
  requireThat(await actor.page.evaluate((dark) => document.documentElement.classList.contains('dark') === dark
    && getComputedStyle(document.body).backgroundColor === (dark ? 'rgb(20, 21, 26)' : 'rgb(255, 255, 255)'), label.endsWith('-dark')), 'AUDIT_ACTUAL_THEME_MISMATCH');
  const report = await act(() => axeReport(actor.page));
  // No axe rule is disabled. video-caption is the PRERECORDED-media rule (WCAG1.2.2).
  // Manual adjudication is allowed ONLY for these actual live two-party MediaStream elements,
  // with an active native call and no URL/file/source. Real RTP/playback was already asserted.
  // This does not invent captions or claim full WCAG certification: built-in live captions remain absent.
  // https://www.w3.org/WAI/WCAG22/Understanding/captions-live
  const prefix = 'video-caption: ', suffix = ' needs a person to look at it';
  const review = report.undecided.filter((text) => text.startsWith(prefix) && text.endsWith(suffix));
  const liveStreams = review.length ? await actor.page.evaluate((selectors) => selectors.map((selector) => {
    const node = document.querySelector(selector);
    const call = node?.closest('[data-call-state="active"][data-media-connected="true"]');
    return node instanceof HTMLVideoElement && Boolean(call) && ['local', 'remote'].includes(node.dataset.callVideo)
      && node.srcObject instanceof MediaStream && node.srcObject.active
      && node.srcObject.getVideoTracks().length > 0 && node.srcObject.getVideoTracks().every((track) => track.readyState === 'live')
      && !node.hasAttribute('src') && node.currentSrc === '' && node.querySelector('source') === null;
  }), review.map((text) => text.slice(prefix.length, -suffix.length))) : [];
  const adjudicated = new Set(review.filter((_, i) => liveStreams[i]));
  const unresolved = report.undecided.filter((text) => !adjudicated.has(text));
  // Keep rule ids/counts only, never selectors, HTML, SDP or participant media in the JSON.
  accessibility.push({ actor: actor.who, label, serious: report.serious.length, lesser: report.lesser.length,
    seriousRules: report.serious.map((text) => /^[a-z-]+/.exec(text)?.[0] ?? 'unknown'),
    lesserRules: report.lesser.map((text) => /^[a-z-]+/.exec(text)?.[0] ?? 'unknown'),
    unresolved: unresolved.length, measured: report.settled, obscured: report.hidden, dimmed: report.dimmed.length,
    liveVideoPrerecordedRuleNotApplicable: adjudicated.size,
    liveCaptioning: adjudicated.size ? 'not provided; verified two-party live MediaStreams, not prerecorded media' : undefined,
    unresolvedRules: unresolved.map((text) => /^[a-z-]+/.exec(text)?.[0] ?? 'unknown'),
    unresolvedKinds: unresolved.map((text) => text.includes('spoken name') ? 'label-match' : text.includes('no longer') ? 'element-changed' : text.includes('needs a person') ? 'manual-review' : text.includes('could not be measured') ? 'unmeasurable' : 'contrast') });
  requireThat(report.serious.length === 0 && report.lesser.length === 0 && unresolved.length === 0, 'AXE_AUDIT_FAILED');
  requireThat(await capture(actor, label), 'SCREENSHOT_FAILED');
}
const rowSelector = (id) => { requireThat(/^[0-9a-f-]{36}$/.test(id), 'MEETING_ID_INVALID'); return `[data-meeting-id="${id}"]`; };
const meetingShown = (actor, title) => until(actor.page, (title) => [...document.querySelectorAll('[data-meeting-id]')].some((node) => node.querySelector('h3')?.textContent === title), 10_000, title);
async function meetingKey(actor, title) {
  const id = await actor.page.evaluate((title) => [...document.querySelectorAll('[data-meeting-id]')].find((node) => node.querySelector('h3')?.textContent === title)?.dataset.meetingId, title);
  rowSelector(id); return id;
}
const meetingPress = (actor, id, label) => act(() => clickIn(actor.page, rowSelector(id), '', label));
async function futureDefault(actor) {
  const input = await field(actor.page, 'Meeting starts');
  const valid = await input.evaluate((node) => {
    const delta = new Date(node.value).getTime() - Date.now();
    return node.type === 'datetime-local' && delta > 4 * 60_000 && delta <= 6 * 60_000;
  });
  requireThat(valid, 'MEETING_DEFAULT_NOT_FIVE_MINUTES_AHEAD');
  requireThat(await sees(actor.page, 'no email invitation is sent.'), 'MEETING_EMAIL_LIMITATION_MISSING');
}
async function responsiveAudit(theme, phone) {
  if (!phone) {
    await act(() => a.page.setViewport({ width: 1440, height: 1000 }));
    await setTheme(a, theme);
    await audit(a, `account-desktop-${theme}`);
    await escape(a);
    await press(a, 'Schedule a meeting');
    await audit(a, `schedule-desktop-${theme}`);
    await press(a, 'Close');
    await press(a, 'Meetings');
    await audit(a, `meetings-desktop-${theme}`);
    await press(a, 'Close');
    return;
  }
  // Width-only emulation avoids a reload/new document, and does not pretend to be a physical phone.
  await act(() => a.page.setViewport({ width: 390, height: 844 }));
  requireThat(await until(a.page, () => {
    const button = document.querySelector('main header button[aria-label="Calls and meetings"]');
    return Boolean(button?.checkVisibility()) && !document.querySelector('main header button[aria-label="Start voice call"]');
  }), 'COMPACT_HEADER_MISSING');
  requireThat(await a.page.evaluate((dark) => document.documentElement.classList.contains('dark') === dark
    && getComputedStyle(document.documentElement).colorScheme === (dark ? 'dark' : 'light')
    && getComputedStyle(document.body).backgroundColor === (dark ? 'rgb(20, 21, 26)' : 'rgb(255, 255, 255)'), theme === 'dark'), 'PHONE_THEME_MISMATCH');
  await press(a, 'Calls and meetings');
  for (const label of ['Start voice call', 'Start video call', 'Schedule a meeting', 'View meetings']) {
    requireThat(await has(a.page, label) && await enabled(a.page, label) === true, 'PHONE_ACTION_UNAVAILABLE');
  }
  await audit(a, `calls-menu-phone-${theme}`);
  await press(a, 'Schedule a meeting');
  await futureDefault(a);
  await audit(a, `schedule-phone-${theme}`);
  await press(a, 'Close');
  await press(a, 'Calls and meetings');
  await press(a, 'View meetings');
  await audit(a, `meetings-phone-${theme}`);
  await press(a, 'Close');
  await press(a, 'Open the list of conversations');
  requireThat(await until(a.page, () => Boolean(document.querySelector('[role="dialog"][aria-label="List of conversations"]'))), 'PHONE_DRAWER_DID_NOT_OPEN');
  await act(() => a.page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); }));
  await act(() => clickLike(a.page, 'account menu'));
  requireThat(await until(a.page, () => document.querySelector('[data-popover][aria-label="Account"]')?.checkVisibility()), 'PHONE_ACCOUNT_MENU_DID_NOT_OPEN');
  // Scrolling a separate list must not dismiss a menu whose fixed footer anchor has not moved.
  await act(() => a.page.evaluate(() => { const list = document.querySelector('nav[aria-label="Conversations"] .scroll'); if (list) list.scrollTop = list.scrollTop > 0 ? 0 : list.scrollHeight; }));
  await act(() => a.page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); }));
  requireThat(await until(a.page, () => Boolean(document.activeElement?.closest('[data-popover][aria-label="Account"]'))), 'PHONE_ACCOUNT_MENU_LOST_FOCUS_ON_UNRELATED_SCROLL');
  await audit(a, `account-phone-${theme}`);
  requireThat(await a.page.evaluate(() => Boolean(document.querySelector('[data-popover][aria-label="Account"]'))), 'PHONE_ACCOUNT_MENU_DISAPPEARED_DURING_AUDIT');
  // The popover captures Escape; React removes its document listener after the close commits.
  // Two back-to-back CDP keypresses can both hit that listener and leave the drawer open. Verify
  // each actual dismissal instead of carrying an occluding drawer into the next viewport case.
  await escape(a);
  requireThat(await until(a.page, () => !document.querySelector('[data-popover]')), 'ACCOUNT_MENU_DID_NOT_CLOSE');
  await act(() => a.page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); }));
  requireThat(await a.page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"][aria-label="List of conversations"]'))), 'ACCOUNT_DISMISSAL_DID_NOT_RESTORE_DRAWER_FOCUS');
  await escape(a);
  requireThat(await until(a.page, () => !document.querySelector('[role="dialog"][aria-label="List of conversations"]')), 'PHONE_DRAWER_DID_NOT_CLOSE');
  requireThat(await a.page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) <= innerWidth + 1), 'PHONE_OVERFLOW');
  await act(() => a.page.setViewport({ width: 1440, height: 1000 }));
}

async function setupWeb() {
  continuing();
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.json': 'application/json' };
  web = http.createServer((request, response) => {
    let pathname;
    try { pathname = decodeURIComponent(new URL(request.url ?? '/', WEB).pathname); }
    catch { response.writeHead(400).end(); return; }
    const file = path.resolve(dist, `.${pathname}`);
    if (file !== dist && !file.startsWith(`${dist}${path.sep}`)) { response.writeHead(403).end(); return; }
    const use = fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(dist, 'index.html');
    // Serve the unmodified built HTML, including its real CSP. No injected app/debug script.
    response.writeHead(200, { 'Content-Type': types[path.extname(use)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    response.end(fs.readFileSync(use));
  });
  await new Promise((resolve, reject) => { web.once('error', reject); web.listen(WEB_PORT, '127.0.0.1', resolve); });
  ownedPorts.add(WEB_PORT); cleanup.staticServer = 'running';
}

async function journey() {
  await step('01 isolated paths, free ports and local production build', async () => {
    requireThat(process.platform === 'darwin' && process.getuid?.() !== 0, 'SUPPORTED_NONROOT_MAC_REQUIRED');
    requireThat(!process.env.DEBUG && !process.env.NODE_DEBUG && !process.env.SSLKEYLOGFILE && !process.env.CHROME_LOG_FILE, 'DEBUG_LOGGING_MUST_BE_OFF');
    for (const port of [API_PORT, WEB_PORT, PG_PORT]) requireThat(await portFree(port), 'ISOLATED_PORT_BUSY');
    fs.mkdirSync(path.join(root, '.tmp'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(dir, { mode: 0o700 }); // exclusive fresh run; never reuse/reset/remove another directory
    fs.mkdirSync(shots, { recursive: true, mode: 0o700 });
    readyForReports = true;
    await childCommand(process.execPath, ['--import', path.join(root, 'e2e', 'guard.mjs'),
      path.join(root, 'frontend', 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--outDir', dist],
    { timeout: 120_000, env: { ...process.env, NODE_ENV: 'production', VITE_API_URL: API, VITE_WS_URL: WS } });
    const html = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
    requireThat(html.includes('Content-Security-Policy') && html.includes(`connect-src 'self' ${API} ${WS}`), 'LOCAL_PRODUCTION_CSP_MISSING');
  });
  await step('02 fresh PostgreSQL and demo API with all ICE servers and email disabled', async () => {
    process.env.NODE_ENV = 'test';
    // Keep embedded-postgres's natural beforeExit cleanup, but not its eager signal-exit hooks:
    // those would stop PostgreSQL before browsers and bypass our finally. Remove ONLY the signal
    // listeners newly installed by this import; do not touch any pre-existing process listeners.
    const priorSignals = new Map(['SIGINT', 'SIGTERM'].map((signal) => [signal, new Set(process.listeners(signal))]));
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    for (const [signal, prior] of priorSignals) {
      for (const listener of process.listeners(signal)) if (!prior.has(listener)) process.removeListener(signal, listener);
    }
    continuing();
    const [{ loadConfig }, { start }, dbModule, scheduler, housekeeping, calls] = await Promise.all([
      import('../backend/src/config.ts'), import('../backend/src/app.ts'), import('../backend/src/db.ts'),
      import('../backend/src/services/scheduler.ts'), import('../backend/src/services/cleanup.ts'), import('../backend/src/services/calls.ts'),
    ]);
    backend = { loadConfig, start, ...dbModule, ...scheduler, ...housekeeping, stopCallMaintenance: calls.stopCallMaintenance };
    const binaries = await import(`@embedded-postgres/${process.platform}-${process.arch}`);
    pgControl = binaries.pg_ctl;
    const pgPassword = randomBytes(32).toString('hex');
    // embedded-postgres.initialise() writes a temporary plaintext password file. Use its already-
    // installed initdb binary with stdin instead, then its normal persistent start/stop lifecycle.
    await childCommand(binaries.initdb, [`--pgdata=${dbDir}`, '--username=teamtalk', '--auth=scram-sha-256',
      '--pwfile=/dev/stdin', '--encoding=UTF8', '--locale=C'], { input: `${pgPassword}\n`, timeout: 60_000 });
    continuing();
    testPg = new EmbeddedPostgres({ databaseDir: dbDir, port: PG_PORT, user: 'teamtalk', password: pgPassword,
      persistent: true, createPostgresUser: false, autoRehydrateSymlinks: false,
      // TCP only: a socket path below this long workspace path exceeds macOS's Unix-socket limit.
      postgresFlags: ['-h', '127.0.0.1', '-k', '', '-c', 'logging_collector=off', '-c', 'log_statement=none',
        '-c', 'log_min_error_statement=panic', '-c', 'log_parameter_max_length_on_error=0'],
      onLog: () => undefined, onError: () => issue('POSTGRES_RUNTIME_ERROR') });
    cleanup.postgres = 'starting'; ownedPorts.add(PG_PORT);
    pgFlight = testPg.start();
    await act(() => bounded(pgFlight, 45_000, 'POSTGRES_START_TIMEOUT'));
    cleanup.postgres = 'running';
    const client = testPg.getPgClient('postgres', '127.0.0.1');
    try {
      await bounded(client.connect(), 5000, 'PRIVATE_DATABASE_CONNECT_TIMEOUT');
      continuing();
      await bounded(client.query('CREATE DATABASE collaboration_browser'), 5000, 'PRIVATE_DATABASE_CREATE_TIMEOUT');
      databaseCreated = true;
    } finally { await bounded(client.end(), 5000, 'PRIVATE_DATABASE_CLIENT_CLOSE_TIMEOUT'); }
    continuing();
    const config = loadConfig({ NODE_ENV: 'test', PORT: String(API_PORT), LISTEN_HOST: '127.0.0.1',
      DATABASE_URL: `postgresql://teamtalk:${pgPassword}@127.0.0.1:${PG_PORT}/collaboration_browser`,
      JWT_SECRET: randomBytes(32).toString('hex'), CORS_ORIGIN: WEB, PUBLIC_APP_URL: WEB,
      DEMO_MODE: 'true', SEED_DEMO: 'true', EMPLOYEE_AUTH: 'false', ALLOW_SIGNUP: 'true',
      EMAIL_PROVIDER: 'disabled', RESEND_API_KEY: '', EMAIL_FROM: '',
      CALLS_ENABLED: 'true', CALL_STUN_URLS: '', CALL_TURN_URLS: '', CALL_TURN_SHARED_SECRET: '', CALL_MAX_SECONDS: '180',
      FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false',
      WORKSPACE_NAME: 'Collaboration Synthetic Workspace' });
    requireThat(config.demoMode && !config.employeeAuth.enabled && config.calling.stunUrls.length === 0
      && config.calling.turnUrls.length === 0 && !config.calling.turnSharedSecret, 'ISOLATION_CONFIG_MISMATCH');
    cleanup.api = 'starting'; ownedPorts.add(API_PORT);
    apiFlight = start(config, () => undefined).then(async (server) => {
      running = server;
      if (stopping) await server.close();
      return server;
    });
    await act(() => bounded(apiFlight, 60_000, 'API_START_TIMEOUT'));
    cleanup.api = 'running';
    await act(setupWeb);
    const response = await fetch(`${API}/api/config`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    requireThat(response.status === 200, 'PUBLIC_CONFIG_FAILED');
    const data = await response.json();
    requireThat(data.workspace?.demoMode === true && !data.workspace.employeeAuth, 'NOT_PUBLIC_DEMO_MODE');
    demoLogins = ['Maya Fernandes', 'Arjun Mehta'].map((name) => data.demoLogins.find((person) => person.name === name));
    requireThat(demoLogins.every((person) => person && person.email.endsWith('@teamtalk.example')
      && typeof person.password === 'string' && person.password.length > 0), 'DEMO_FIXTURES_UNAVAILABLE');
    userCount = (await backend.db.one('select count(*)::int as n from users')).n;
  });
  await step('03 two independent headless Chrome processes with only synthetic devices', async () => {
    a = await newActor('maya'); b = await newActor('arjun');
    requireThat(a.browser !== b.browser && a.browser.process()?.pid !== b.browser.process()?.pid, 'ACTORS_NOT_INDEPENDENT');
    for (const actor of [a, b]) {
      const sample = await probe(actor);
      requireThat(sample.requests === 0 && idleMedia(sample), 'MEDIA_CAPTURED_ON_LOAD');
      requireThat(await actor.page.evaluate(() => !localStorage.getItem('teamtalk.token')), 'PROFILE_NOT_FRESH');
    }
  });
  let fakePassword;
  await step('04 sign-in password defaults masked with explicit label and 44px non-submit eye', async () => {
    fakePassword = `Visibility-only-${randomBytes(12).toString('hex')}`;
    await enter(a, 'Email', 'visibility@fixture.example');
    await enter(a, 'Password', fakePassword);
    const input = await field(a.page, 'Password');
    requireThat(await input.evaluate((node, expected) => {
      const label = [...document.querySelectorAll('label')].find((item) => item.textContent.trim() === 'Password');
      const eye = document.querySelector('button[aria-label="Show Password"]');
      const box = eye?.getBoundingClientRect();
      return node.type === 'password' && node.value === expected && node.autocomplete === 'current-password'
        && label?.control === node && label.htmlFor === node.id && !label.contains(eye)
        && eye?.type === 'button' && eye.getAttribute('aria-controls') === node.id && eye.getAttribute('aria-pressed') === 'false'
        && box.width >= 44 && box.height >= 44;
    }, fakePassword), 'PASSWORD_PRIVACY_SEMANTICS_FAILED');
  });
  await step('05 sign-in eye changes masked/text/masked without submission, value loss or session', async () => {
    await press(a, 'Show Password');
    requireThat(await (await field(a.page, 'Password')).evaluate((node, expected) => node.type === 'text' && node.value === expected, fakePassword), 'PASSWORD_REVEAL_FAILED');
    requireThat(await pressed(a.page, 'Hide Password') === true, 'PASSWORD_TOGGLE_STATE_FAILED');
    await press(a, 'Hide Password');
    requireThat(await (await field(a.page, 'Password')).evaluate((node, expected) => node.type === 'password' && node.value === expected, fakePassword), 'PASSWORD_REMASK_FAILED');
    requireThat((await probe(a)).submits === 0 && a.counts.login === 0 && a.counts.signup === 0
      && await a.page.evaluate(() => !localStorage.getItem('teamtalk.token')), 'EYE_SUBMITTED_OR_SIGNED_IN');
  });
  await step('06 ordinary signup eye works without creating a user or sending mail', async () => {
    await press(a, 'Create an account');
    requireThat(await sees(a.page, 'Create your account'), 'SIGNUP_NOT_OPEN');
    await enter(a, 'Your name', 'Visibility Fixture');
    requireThat(await (await field(a.page, 'Password')).evaluate((node) => node.type === 'password' && node.autocomplete === 'new-password'), 'SIGNUP_PASSWORD_DEFAULT_FAILED');
    await enter(a, 'Password', fakePassword);
    await press(a, 'Show Password');
    requireThat(await (await field(a.page, 'Password')).evaluate((node, expected) => node.type === 'text' && node.value === expected, fakePassword), 'SIGNUP_EYE_FAILED');
    await press(a, 'Hide Password');
    requireThat(await (await field(a.page, 'Password')).evaluate((node, expected) => node.type === 'password' && node.value === expected, fakePassword), 'SIGNUP_REMASK_FAILED');
    requireThat((await probe(a)).submits === 0 && a.counts.signup === 0 && a.counts.login === 0, 'SIGNUP_EYE_SUBMITTED');
    await press(a, 'Sign in');
    fakePassword = null;
  });
  await step('07 both demo actors sign in through the real form and receive authenticated WS ready', async () => {
    for (const [i, actor] of [a, b].entries()) {
      await enter(actor, 'Email', demoLogins[i].email);
      await enter(actor, 'Password', demoLogins[i].password);
      requireThat(await (await field(actor.page, 'Password')).evaluate((node) => node.type === 'password'), 'LOGIN_PASSWORD_UNMASKED');
      await press(actor, 'Sign in');
      requireThat(await inWorkspace(actor.page) && await poll(() => liveSocket(actor), 15_000), 'AUTHENTICATED_SOCKET_MISSING');
      requireThat(actor.counts.login === 1 && (await probe(actor)).requests === 0, 'LOGIN_CAPTURE_OR_SUBMISSION_COUNT');
    }
    demoLogins = null; // do not retain or serialize the fetched credentials
  });
  await step('08 real one-to-one DM and authenticated call configuration have no STUN or TURN', async () => {
    await act(() => openConversation(a.page, 'Arjun Mehta'));
    await act(() => openConversation(b.page, 'Maya Fernandes'));
    for (const actor of [a, b]) {
      const config = await readApi(actor, 'config');
      requireThat(config.status === 200 && config.enabled && config.emptyIce && !config.relay, 'CALL_CONFIG_NOT_DIRECT');
      requireThat(await poll(async () => await enabled(actor.page, 'Start voice call') === true
        && await enabled(actor.page, 'Start video call') === true && await enabled(actor.page, 'Schedule a meeting') === true), 'DM_ACTIONS_UNAVAILABLE');
    }
  });
  await step('09 default Available remains Online green and account menu has exactly four choices', async () => {
    requireThat(await peerStatus(a, 'Online', 'bg-online') && await peerStatus(b, 'Online', 'bg-online'), 'DEFAULT_PRESENCE_MISMATCH');
    await act(() => clickLike(a.page, 'account menu'));
    requireThat(await a.page.evaluate(() => {
      const buttons = [...document.querySelectorAll('[role="group"][aria-labelledby="account-availability-title"] button')];
      return buttons.length === 4 && ['Available', 'Away', 'Do not disturb', 'In a meeting'].every((text, i) => buttons[i].textContent.includes(text))
        && buttons[0].getAttribute('aria-pressed') === 'true';
    }), 'AVAILABILITY_CHOICES_MISMATCH');
    await escape(a);
  });
  await step('10 Away persists through PUT and reaches the other DM header over live WS', () => availability('away', 'Away', 'bg-presence-away', false));
  await step('11 Do not disturb updates live and disables both caller actions', () => availability('dnd', 'Do not disturb', 'bg-presence-dnd', true));
  await step('12 In a meeting updates live and disables both caller actions', () => availability('in_meeting', 'In a meeting', 'bg-presence-meeting', true));
  await step('13 Available restores call eligibility without refreshing either document', () => availability('available', 'Available', 'bg-online', false));
  await step('14 genuine Arjun network disconnect makes self and peer Offline red, not Available', async () => {
    requireThat(await poll(() => b.pending.size === 0), 'REQUESTS_NOT_QUIET_BEFORE_OFFLINE');
    offlineWindow = { actor: b, until: performance.now() + 30_000, httpCount: 0, consoleCount: 0, wsCount: 0 };
    await act(() => b.page.setOfflineMode(true));
    requireThat(await until(b.page, () => {
      const account = [...document.querySelectorAll('nav[aria-label="Conversations"] button')].find((button) => button.textContent.includes('account menu'));
      const dot = account?.querySelector('.bg-presence-offline');
      const rgb = dot ? getComputedStyle(dot).backgroundColor.match(/[\d.]+/g)?.map(Number) : null;
      return navigator.onLine === false && document.querySelector('[data-conn="offline"]') && account?.textContent.includes('Offline · Chosen: Available')
        && !account.querySelector('.bg-online') && rgb && rgb[0] > rgb[1] && rgb[0] > rgb[2];
    }), 'SELF_NOT_OFFLINE_RED');
    requireThat(await poll(() => !liveSocket(b)) && await peerStatus(a, 'Offline', 'bg-presence-offline'), 'PEER_NOT_OFFLINE_AFTER_REAL_DISCONNECT');
    requireThat(await peerStatus(b, 'Status unavailable', 'border-presence-unknown'), 'DISCONNECTED_OBSERVER_FALSE_PRESENCE');
    requireThat(await enabled(a.page, 'Start voice call') === false && await enabled(a.page, 'Start video call') === false, 'OFFLINE_CALL_ALLOWED');
    requireThat(await capture(a, 'peer-offline-red') && await capture(b, 'self-offline-red'), 'SCREENSHOT_FAILED');
  });
  await step('15 reconnect obtains a new WS ready and truthful Online status', async () => {
    const before = b.events.ready;
    await act(() => b.page.setOfflineMode(false));
    requireThat(await poll(() => b.events.ready > before && liveSocket(b), 20_000), 'WS_RECONNECT_FAILED');
    offlineWindow = null;
    requireThat(await peerStatus(a, 'Online', 'bg-online') && await peerStatus(b, 'Online', 'bg-online'), 'RECONNECTED_PRESENCE_FAILED');
    requireThat(await b.page.evaluate(() => navigator.onLine), 'BROWSER_STILL_OFFLINE');
    requireThat((await probe(a)).requests === 0 && (await probe(b)).requests === 0, 'PRESENCE_FLOW_CAPTURED_MEDIA');
  });
  await step('16 voice invite rings without callee capture or auto-accept', async () => {
    await setTheme(a, 'light'); await escape(a);
    await setTheme(b, 'dark'); await escape(b); // call dialogs are exercised in verified light AND dark
    calleeBaseline = await probe(b);
    await press(a, 'Start voice call'); await incoming('voice');
    await audit(a, 'voice-ringing-light'); await audit(b, 'voice-incoming-dark');
  });
  await step('17 explicit voice acceptance connects native RTP audio in both directions', async () => {
    await acceptIncoming();
    await realMedia('voice', 'direct-voice');
    await audit(a, 'voice-active-light'); await audit(b, 'voice-active-dark');
  });
  await step('18 mute and unmute change the real microphone track and accessible pressed state', async () => {
    await press(a, 'Mute microphone');
    requireThat(await pressed(a.page, 'Unmute microphone') === true && (await probe(a)).local.audio.enabled === 0, 'MUTE_TRACK_MISMATCH');
    await press(a, 'Unmute microphone');
    requireThat(await pressed(a.page, 'Mute microphone') === false && (await probe(a)).local.audio.enabled === 1, 'UNMUTE_TRACK_MISMATCH');
  });
  await step('19 voice Hang up ends server call and releases every observed media track', async () => {
    await press(a, 'Hang up'); await terminal('ended', callId);
  });
  await step('20 video invitation still requires explicit acceptance and offers audio-only answering', async () => {
    calleeBaseline = await probe(b);
    await press(a, 'Start video call'); await incoming('video');
    requireThat(await has(b.page, 'Answer audio only'), 'AUDIO_ONLY_ANSWER_CONTROL_MISSING');
  });
  await step('21 video acceptance carries real RTP and advancing remote video on both sides', async () => {
    await acceptIncoming(); await realMedia('video', 'direct-video');
    await audit(a, 'video-active-light'); await audit(b, 'video-active-dark');
  });
  await step('22 camera controls change real video track enabled flags without ending the call', async () => {
    await press(a, 'Turn camera off');
    requireThat(await pressed(a.page, 'Turn camera on') === true && (await probe(a)).local.video.enabled === 0
      && await sees(a.page, 'You · camera off'), 'CAMERA_OFF_TRACK_MISMATCH');
    await press(a, 'Turn camera on');
    requireThat(await pressed(a.page, 'Turn camera off') === false && (await probe(a)).local.video.enabled === 1
      && await dock(a, 'active', true), 'CAMERA_ON_TRACK_MISMATCH');
  });
  await step('23 closing an active call panel really hangs up and stops all media', async () => {
    await press(b, 'Close'); await terminal('ended', callId);
  });
  await step('24 Decline is realtime and never captures the callee microphone or camera', async () => {
    calleeBaseline = await probe(b);
    await press(a, 'Start voice call'); await incoming('voice');
    await press(b, 'Decline'); await terminal('declined', callId);
    requireThat((await probe(b)).requests === calleeBaseline.requests, 'DECLINE_CAPTURED_MEDIA');
  });
  await step('25 caller Cancel and incoming panel Close release the ring without callee capture', async () => {
    calleeBaseline = await probe(b);
    await press(a, 'Start voice call'); await incoming('voice');
    await press(a, 'Cancel call'); await terminal('ended', callId);
    await press(a, 'Start video call'); await incoming('video');
    await press(b, 'Close'); await terminal('declined', callId);
    requireThat((await probe(b)).requests === calleeBaseline.requests, 'CANCEL_OR_CLOSE_CAPTURED_MEDIA');
  });
  await step('26 browser-origin permission denial rejects the real native getUserMedia request', async () => {
    await a.browser.defaultBrowserContext().overridePermissions(WEB, []);
    requireThat(await a.page.evaluate(async () => {
      const mic = await navigator.permissions.query({ name: 'microphone' });
      const camera = await navigator.permissions.query({ name: 'camera' });
      if (mic.state !== 'denied' || camera.state !== 'denied') return false;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
        stream.getTracks().forEach((track) => track.stop());
        return false; // fake UI must NOT override a genuine denied origin permission
      } catch (error) { return error?.name === 'NotAllowedError' || error?.name === 'PermissionDeniedError'; }
    }), 'NATIVE_PERMISSION_DENIAL_NOT_ENFORCED');
    deniedBaseline = { ...(await probe(a)), creates: a.counts.callCreate };
    requireThat(idleMedia(deniedBaseline), 'DENIED_PROBE_LEFT_MEDIA');
  });
  await step('27 denied call start reports failure without any live server call or media leak', async () => {
    try {
      calleeBaseline = await probe(b);
      await press(a, 'Start video call');
      requireThat(await sees(a.page, 'Microphone or camera permission was denied.'), 'DENIAL_UI_MISSING');
      const sample = await probe(a);
      requireThat(sample.requests === deniedBaseline.requests + 1 && sample.denied === deniedBaseline.denied + 1
        && idleMedia(sample) && a.counts.callCreate === deniedBaseline.creates, 'DENIED_START_CAPTURED_OR_POSTED');
      requireThat((await readApi(a, 'current')).call === null && (await readApi(b, 'current')).call === null
        && (await probe(b)).requests === calleeBaseline.requests, 'DENIED_START_CREATED_CALL');
      requireThat(await capture(a, 'permission-denied'), 'SCREENSHOT_FAILED');
      await press(a, 'Close call notice');
    } finally {
      if (!a.page.isClosed() && !stopping) await a.browser.defaultBrowserContext().overridePermissions(WEB, ['microphone', 'camera']);
    }
  });
  await step('28 schedule a five-minute-future in-app meeting through the real fields', async () => {
    scheduleMediaBaseline = [await probe(a), await probe(b)];
    await press(b, 'Meetings'); // recipient list is open BEFORE create, not reopened to mask a missed WS event
    requireThat(await sees(b.page, 'No meetings here'), 'PRIVATE_DB_NOT_EMPTY_OF_MEETINGS');
    inviteBaseline = { events: b.events.meetingUpdated, document: await b.page.evaluate(() => performance.timeOrigin) };
    await press(a, 'Schedule a meeting'); await futureDefault(a);
    meetingTitle = `Synthetic planning ${run}`;
    meetingStarts = await (await field(a.page, 'Meeting starts')).evaluate((node) => new Date(node.value).toISOString());
    await enter(a, 'Meeting title', meetingTitle);
    await act(() => choose(a.page, 'Meeting type', 'Voice meeting'));
    await enter(a, 'Duration (minutes)', '15');
    await press(a, 'Schedule meeting');
    requireThat(await meetingShown(a, meetingTitle), 'CREATED_MEETING_NOT_LISTED');
    meetingId = await meetingKey(a, meetingTitle);
  });
  await step('29 invitation arrives live; only the organizer gets Edit and Cancel controls', async () => {
    requireThat(await meetingShown(b, meetingTitle) && b.events.meetingUpdated > inviteBaseline.events
      && await b.page.evaluate((before) => performance.timeOrigin === before, inviteBaseline.document), 'INVITATION_NOT_LIVE');
    for (const [i, actor] of [a, b].entries()) {
      requireThat(await actor.page.evaluate((selector, organizer) => {
        const row = document.querySelector(selector);
        const buttons = [...(row?.querySelectorAll('button') ?? [])];
        const named = (name) => buttons.find((button) => button.textContent.trim() === name);
        return Boolean(row) && Boolean(named('Edit meeting')) === organizer && Boolean(named('Cancel meeting')) === organizer
          && named('Join meeting')?.disabled === false && Boolean(named('Calendar file'));
      }, rowSelector(meetingId), i === 0), 'MEETING_ROLE_CONTROLS_MISMATCH');
      requireThat((await probe(actor)).requests === scheduleMediaBaseline[i].requests, 'INVITATION_AUTO_CAPTURED_MEDIA');
    }
  });
  await step('30 actual Calendar file UI download contains valid UTC VCALENDAR and trusted join URL', async () => {
    const before = b.completedDownloads;
    const beforeGets = b.counts.calendar;
    await meetingPress(b, meetingId, 'Calendar file');
    requireThat(await poll(() => b.completedDownloads === before + 1), 'CALENDAR_DOWNLOAD_NOT_COMPLETED');
    const filename = `teamtalk-meeting-${meetingId}.ics`;
    const calendar = fs.readFileSync(path.join(b.downloads, filename), 'utf8');
    const unfolded = calendar.replace(/\r\n[ \t]/g, '');
    const join = /^URL:(.+)$/m.exec(unfolded)?.[1]?.trim();
    const url = join ? new URL(join) : null;
    const utcStamp = (instant) => new Date(instant).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const conversationPath = await a.page.evaluate(() => location.pathname);
    requireThat(calendar.startsWith('BEGIN:VCALENDAR\r\n') && calendar.endsWith('END:VCALENDAR\r\n')
      && unfolded.includes('BEGIN:VEVENT\r\n') && unfolded.includes('VERSION:2.0\r\n')
      && unfolded.includes(`UID:${meetingId}@teamtalk\r\n`) && /^DTSTART:\d{8}T\d{6}Z\r?$/m.test(unfolded)
      && /^DTEND:\d{8}T\d{6}Z\r?$/m.test(unfolded) && /^DTSTAMP:\d{8}T\d{6}Z\r?$/m.test(unfolded)
      && unfolded.includes(`DTSTART:${utcStamp(meetingStarts)}\r\n`)
      && unfolded.includes(`DTEND:${utcStamp(Date.parse(meetingStarts) + 15 * 60_000)}\r\n`)
      && unfolded.includes(`SUMMARY:${meetingTitle}\r\n`) && unfolded.includes('STATUS:CONFIRMED\r\n')
      && url?.origin === WEB && /^\/c\/\d+$/.test(url.pathname) && url.pathname === conversationPath && url.searchParams.get('meeting') === meetingId
      && !url.hash && !url.username && !url.password && !/Bearer |token=|ATTENDEE|mailto:/i.test(unfolded)
      && b.counts.calendar === beforeGets + 1, 'CALENDAR_CONTENT_INVALID');
    // Only the byte count is reported; the downloaded fixture remains under the ignored run dir.
    counters.calendarBytes = Buffer.byteLength(calendar);
  });
  await step('31 organizer edits title, type and duration with live recipient updates', async () => {
    const events = b.events.meetingUpdated;
    await meetingPress(a, meetingId, 'Edit meeting');
    editedTitle = `Synthetic revised ${run}`;
    await enter(a, 'Meeting title', editedTitle);
    await act(() => choose(a.page, 'Meeting type', 'Video meeting'));
    await enter(a, 'Duration (minutes)', '20');
    await press(a, 'Save meeting');
    requireThat(await meetingShown(a, editedTitle) && await meetingShown(b, editedTitle) && b.events.meetingUpdated > events,
      'MEETING_EDIT_NOT_LIVE');
    requireThat(await b.page.evaluate((selector, before) => {
      const row = document.querySelector(selector);
      return row?.textContent.includes('Video') && row.textContent.includes('20 minutes') && performance.timeOrigin === before;
    }, rowSelector(meetingId), inviteBaseline.document), 'MEETING_EDIT_FIELDS_OR_DOCUMENT_MISMATCH');
  });
  await step('32 confirmed cancellation reaches the recipient and preserves cancelled history', async () => {
    await act(() => tick(b.page, 'Show past and cancelled'));
    requireThat(await meetingShown(b, editedTitle), 'PAST_FILTER_NOT_READY');
    const events = b.events.meetingUpdated;
    await meetingPress(a, meetingId, 'Cancel meeting');
    requireThat(await sees(a.page, 'Cancel this meeting?'), 'CANCEL_CONFIRMATION_MISSING');
    await audit(a, 'cancel-meeting-light');
    await act(() => clickIn(a.page, '[role="dialog"]', 'Cancel this meeting?', 'Cancel meeting', { exact: true }));
    requireThat(await until(a.page, () => ![...document.querySelectorAll('[role="dialog"] h2')].some((node) => node.textContent === 'Cancel this meeting?')), 'CANCEL_CONFIRMATION_STUCK');
    await act(() => tick(a.page, 'Show past and cancelled'));
    for (const actor of [a, b]) {
      requireThat(await until(actor.page, (selector) => {
        const row = document.querySelector(selector);
        const buttons = [...(row?.querySelectorAll('button') ?? [])];
        return row?.textContent.includes('Cancelled') && buttons.find((button) => button.textContent.trim() === 'Join meeting')?.disabled === true
          && !buttons.some((button) => ['Edit meeting', 'Cancel meeting'].includes(button.textContent.trim()));
      }, 10_000, rowSelector(meetingId)), 'CANCELLED_MEETING_NOT_RETAINED');
    }
    requireThat(b.events.meetingUpdated > events && await b.page.evaluate((before) => performance.timeOrigin === before, inviteBaseline.document), 'CANCELLATION_NOT_LIVE');
    await press(a, 'Close');
  });
  await step('33 joining a second future meeting within the real join window rings an actual call', async () => {
    await press(a, 'Schedule a meeting'); await futureDefault(a);
    joinTitle = `Synthetic join ${run}`;
    await enter(a, 'Meeting title', joinTitle);
    await act(() => choose(a.page, 'Meeting type', 'Voice meeting'));
    await press(a, 'Schedule meeting');
    requireThat(await meetingShown(a, joinTitle) && await meetingShown(b, joinTitle), 'JOIN_INVITATION_MISSING');
    joinMeetingId = await meetingKey(a, joinTitle);
    calleeBaseline = await probe(b);
    await meetingPress(a, joinMeetingId, 'Join meeting'); await incoming('voice');
    requireThat((await readApi(a, 'current')).call?.meetingId === joinMeetingId, 'JOIN_CALL_NOT_LINKED_TO_MEETING');
  });
  await step('34 meeting callee accepts explicitly and both peers exchange native audio RTP', async () => {
    await acceptIncoming(); await realMedia('voice', 'meeting-voice', joinMeetingId);
  });
  await step('35 meeting Hang up cleans both peers and leaves no active server calls', async () => {
    await press(b, 'Hang up'); await terminal('ended', callId);
    await press(b, 'Close'); // recipient Meetings dialog remained underneath its call panel
    requireThat((await backend.db.one("select count(*)::int as n from calls where state in ('ringing','connecting','active')")).n === 0, 'SERVER_CALL_LEAK');
  });
  await step('36 desktop light theme audits actual account, scheduling and meetings dialogs', () => responsiveAudit('light', false));
  await step('37 phone light theme exposes compact controls and accessible collaboration dialogs', () => responsiveAudit('light', true));
  await step('38 desktop dark theme audits actual account, scheduling and meetings dialogs', () => responsiveAudit('dark', false));
  await step('39 phone dark theme exposes compact controls and accessible collaboration dialogs', () => responsiveAudit('dark', true));
  await step('40 public channels and group DMs do not expose unsupported call or scheduling controls', async () => {
    await act(() => openConversation(a.page, 'general'));
    const noActions = () => a.page.evaluate(() => !document.querySelector('main header [aria-label="Calls and meetings"], main header button[aria-label="Schedule a meeting"], main header button[aria-label="Start voice call"], main header button[aria-label="Start video call"]'));
    requireThat(await noActions(), 'CHANNEL_EXPOSES_CALL_ACTIONS');
    const group = await sidebarNameWith(a.page, ['Arjun', 'Sana']);
    requireThat(group, 'SEEDED_GROUP_DM_MISSING');
    await act(() => openConversation(a.page, group));
    requireThat(await noActions(), 'GROUP_DM_EXPOSES_CALL_ACTIONS');
    await act(() => openConversation(a.page, 'Arjun Mehta'));
  });
  await step('41 actual Arjun sign-out closes WS, removes session and makes the peer Offline red', async () => {
    await act(() => clickLike(b.page, 'account menu'));
    await press(b, 'Sign out');
    requireThat(await until(b.page, () => !localStorage.getItem('teamtalk.token') && Boolean(document.querySelector('input[type="email"]'))), 'LOGOUT_NOT_COMPLETE');
    requireThat(await poll(() => !liveSocket(b)) && await peerStatus(a, 'Offline', 'bg-presence-offline'), 'LOGOUT_PEER_NOT_OFFLINE');
    requireThat(await enabled(a.page, 'Start voice call') === false && await enabled(a.page, 'Start video call') === false, 'LOGGED_OUT_PEER_CALLABLE');
    requireThat(await capture(a, 'signed-out-peer-dark'), 'SCREENSHOT_FAILED');
  });
  await step('42 no new users, residual media, unexpected browser errors or external requests', async () => {
    requireThat((await backend.db.one('select count(*)::int as n from users')).n === userCount, 'UNEXPECTED_USER_CREATED');
    requireThat((await backend.db.one("select count(*)::int as n from calls where state in ('ringing','connecting','active')")).n === 0, 'FINAL_SERVER_CALL_LEAK');
    requireThat(idleMedia(await probe(a)) && idleMedia(await probe(b)), 'FINAL_MEDIA_LEAK');
    requireThat(issues.length === 0 && counters.nodeNetworkBlocked === 0 && actors.every((actor) => actor.counts.runtime === 0
      && actor.counts.console === 0 && actor.counts.requestFailures === 0 && actor.counts.httpFailures === 0
      && actor.counts.outside === 0 && actor.counts.wsErrors === 0 && actor.counts.signup === 0), 'UNEXPECTED_RUNTIME_OR_NETWORK_ERRORS');
  });
  completedJourney = true;
}

async function closeBrowser(actor) {
  const browser = actor.browser;
  if (!browser) return;
  const child = browser.process();
  if (child && (child.exitCode !== null || child.signalCode !== null)) { cleanup.browsersClosed += 1; return; }
  try { await bounded(browser.close(), 8000, 'BROWSER_CLOSE_TIMEOUT'); }
  catch {
    cleanup.forcedBrowsers += 1;
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      try { await bounded(exited, 2000, 'BROWSER_TERM_TIMEOUT'); }
      catch { child.kill('SIGKILL'); await bounded(exited, 2000, 'BROWSER_KILL_TIMEOUT').catch(() => undefined); }
    }
  }
  if (!child || child.exitCode !== null || child.signalCode !== null) cleanup.browsersClosed += 1;
}
function stop() {
  stopFlight ??= (async () => {
    stopping = true; offlineWindow = null;
    // Late launches/startups are bounded and also close themselves when they see stopping=true.
    await bounded(Promise.allSettled([...launches]), 26_000, 'LAUNCH_CLEANUP_TIMEOUT').catch(() => undefined);
    cleanup.pendingLaunches = launches.size;
    await Promise.all(actors.map(closeBrowser)); // browsers MUST close before API/Postgres
    for (const child of children) killChild(child);
    for (const child of [...children]) {
      const exit = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((resolve) => child.once('exit', resolve));
      try { await bounded(exit, 2500, 'CHILD_STOP_TIMEOUT'); }
      catch { killChild(child, 'SIGKILL'); await bounded(exit, 2000, 'CHILD_KILL_TIMEOUT').catch(() => undefined); }
    }
    cleanup.childrenStopped = [...children].every((child) => child.exitCode !== null || child.signalCode !== null);
    if (apiFlight) await bounded(apiFlight.catch(() => undefined), 5000, 'API_START_CLEANUP_TIMEOUT').catch(() => undefined);
    try {
      if (running) await bounded(running.close(), 12_000, 'API_CLOSE_TIMEOUT');
      else if (backend) {
        backend.stopScheduler(); backend.stopCleanup();
        await bounded(backend.stopCallMaintenance(), 5000, 'CALL_MAINTENANCE_CLOSE_TIMEOUT');
        await bounded(backend.closeDb(), 5000, 'DATABASE_POOL_CLOSE_TIMEOUT');
      }
      if (testPg && databaseCreated) {
        cleanup.poolDrain = { status: 'running' };
        try {
          const drain = await bounded(waitForAppConnectionsToClose(testPg, 'collaboration_browser'), 8000, 'PHYSICAL_POOL_DRAIN_TIMEOUT');
          cleanup.poolDrain = { status: 'passed', ...drain };
        } catch (error) {
          cleanup.poolDrain = { status: 'failed' };
          throw error;
        }
      }
      if (cleanup.api !== 'not_started') cleanup.api = 'stopped';
    } catch {
      cleanup.api = 'failed';
      running?.hub.close(); running?.server.closeAllConnections();
      if (backend) { backend.stopScheduler(); backend.stopCleanup(); await bounded(backend.closeDb(), 3000, 'POOL_FALLBACK_TIMEOUT').catch(() => undefined); }
    }
    try {
      if (web?.listening) {
        await bounded(new Promise((resolve, reject) => {
          web.close((error) => error ? reject(error) : resolve()); web.closeAllConnections();
        }), 4000, 'STATIC_CLOSE_TIMEOUT');
      }
      if (cleanup.staticServer !== 'not_started') cleanup.staticServer = 'stopped';
    } catch { cleanup.staticServer = 'failed'; }
    if (testPg) {
      if (pgFlight) await bounded(pgFlight.catch(() => undefined), 1500, 'PG_START_CLEANUP_TIMEOUT').catch(() => undefined);
      try { await bounded(testPg.stop(), 10_000, 'POSTGRES_STOP_TIMEOUT'); cleanup.postgres = 'stopped'; }
      catch {
        cleanup.postgres = 'failed';
        // Last resort is scoped by our freshly-created data dir, never by another process's port.
        // Do not call process.exit(): let embedded-postgres finish its own shutdown bookkeeping.
        if (pgControl) {
          let child;
          try {
            await bounded(new Promise((resolve) => {
              child = spawn(pgControl, ['-D', dbDir, 'stop', '-m', 'immediate', '-w', '-t', '5'], { stdio: 'ignore' });
              child.once('error', resolve); child.once('exit', resolve);
            }), 6000, 'PG_FALLBACK_TIMEOUT');
          } catch { /* cleanup is already marked failed */ }
          finally { if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
        }
      }
    }
    cleanup.portsReleased = true;
    for (const port of ownedPorts) {
      try { if (!await bounded(portFree(port), 2000, 'PORT_RELEASE_TIMEOUT')) cleanup.portsReleased = false; }
      catch { cleanup.portsReleased = false; }
    }
    cleanup.complete = cleanup.browsersClosed === cleanup.browsersStarted && cleanup.forcedBrowsers === 0 && cleanup.pendingLaunches === 0
      && cleanup.childrenStopped && cleanup.portsReleased
      && (!databaseCreated || cleanup.poolDrain.status === 'passed' && cleanup.poolDrain.final === 0)
      && ['not_started', 'stopped'].includes(cleanup.api) && ['not_started', 'stopped'].includes(cleanup.staticServer)
      && ['not_started', 'stopped'].includes(cleanup.postgres);
  })();
  return stopFlight;
}

const watchdog = setTimeout(() => firstFailure('TEN_MINUTE_WATCHDOG'), 10 * 60_000);
watchdog.unref();
const interrupt = () => firstFailure('INTERRUPTED');
const stopSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
for (const signal of stopSignals) process.on(signal, interrupt);
try {
  await journey();
} catch (error) {
  if (!failed) firstFailure(error instanceof HarnessFailure ? error.code : 'UNEXPECTED_ERROR', error);
  if (!checks.some((check) => !check.pass)) checks.push({ name: current, pass: false, code: failed.code, classification: 'pending_investigation' });
  await failureCapture;
} finally {
  clearTimeout(watchdog);
  await stop().catch(() => { cleanup.complete = false; });
  const serverClean = counters.nodeNetworkBlocked === 0 && counters.serverWarnings === 0 && counters.serverErrors === 0;
  if (!failed && !serverClean) failed = { check: '43 ordered shutdown', code: 'UNEXPECTED_TEARDOWN_DIAGNOSTIC', name: 'HarnessFailure', classification: 'pending_investigation' };
  checks.push({ name: '43 browsers, API, physical pool connections, static server and private PostgreSQL shut down', pass: cleanup.complete && serverClean,
    ...(!cleanup.complete ? { code: 'CLEANUP_INCOMPLETE', classification: 'pending_investigation' }
      : !serverClean ? { code: 'UNEXPECTED_TEARDOWN_DIAGNOSTIC', classification: 'pending_investigation' } : {}) });
  for (const timer of timers) clearTimeout(timer);
  timers.clear();
  for (const signal of stopSignals) process.removeListener(signal, interrupt);
  const success = completedJourney && !failed && cleanup.complete;
  const result = {
    run, mode: 'collaboration-local-synthetic-direct', success,
    classification: success ? 'passed' : 'pending_investigation',
    elapsedSeconds: Math.round((performance.now() - started) / 1000),
    plannedJourneyChecks: 42, journeyChecksRun: checks.length - 1, notRunJourneyChecks: Math.max(0, 43 - checks.length),
    passed: checks.filter((check) => check.pass).length, failed: checks.filter((check) => !check.pass).length,
    checks, failure: failed, issues, counts: counters, serverDiagnostics,
    actors: actors.map((actor) => ({ actor: actor.who, counts: actor.counts, receivedEventCounts: actor.events, completedDownloads: actor.completedDownloads })),
    media: mediaResults, accessibility, captures, cleanup,
    screenshots: `reports/screenshots/collaboration/${run}/`,
    retainedPrivateRun: `.tmp/collaboration-${run}/`,
    realEmailsSent: 0, emailProvider: 'disabled', newUsersRequested: 0,
    limitations: [
      'Synthetic Chrome devices and direct single-machine media only; not physical camera/microphone or NAT/TURN certification.',
      'Phone checks use responsive viewport widths, not a physical mobile browser.',
      'Two independent actor processes; this browser harness does not exercise competing-tab first-accept-wins, inactive-account access or audio-only acceptance.',
      'Meeting start-through-Join and explicit recipient Accept are exercised; matching-existing-invite Join is not claimed.',
      'The private fixture list checks organizer controls and recipient updates, not isolation from a third unrelated participant.',
      'Any failed check is pending investigation, not an automatic application-bug diagnosis.',
    ],
  };
  try {
    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    fs.writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  } catch {
    line('FAIL RESULT_WRITE_FAILED');
    process.exitCode = 1;
  }
  line(`Collaboration: ${result.passed}/${checks.length} checks; ${result.classification}; cleanup ${cleanup.complete ? 'complete' : 'incomplete'}.`);
  process.exitCode = process.exitCode || (success ? 0 : 1);
  for (const [key, original] of Object.entries(savedConsole)) console[key] = original;
  process.umask(originalUmask);
}
