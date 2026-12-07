// Shared helpers for the browser tests. They build the web app, start a private database, the API,
// a small web server for the built app and a test website (all on this computer only), drive the
// Chrome that is already installed, and stop everything again.
//
// The built app keeps its Content-Security-Policy during the tests, so a blocked script, style, picture
// or connection shows up as an error. For that reason the helpers never add scripts to the page; they
// look at it and act on it from outside, through the browser's testing connection.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import puppeteer from 'puppeteer-core';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const API_PORT = 4313;
const WEB_PORT = 5313;
const SITE_PORT = 5314;
const PG_PORT = 54341;
export const API = `http://127.0.0.1:${API_PORT}`;
export const WEB = `http://127.0.0.1:${WEB_PORT}`;
export const SITE = `http://127.0.0.1:${SITE_PORT}`;
export const scratch = path.join(root, '.tmp', 'e2e');
/** `node e2e/run.mjs --scratch` is for working on the tests themselves: failure pictures then stay out of the bug folder. */
export const scratchRun = process.argv.includes('--scratch');
export const bugDir = path.join(root, 'reports', 'screenshots', scratchRun ? 'scratch' : 'bugs');
export const appShots = path.join(root, 'reports', 'screenshots', 'app');
const PORTS = [
  ['API', API_PORT],
  ['web app', WEB_PORT],
  ['test website', SITE_PORT],
  ['database', PG_PORT],
];

export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A made-up word that appears nowhere else, so a message can be recognised (letters only: one search word). */
export const nonce = () => `x${Array.from({ length: 6 }, () => 'bcfghjklmnpqrtvwz'[Math.floor(Math.random() * 17)]).join('')}`;

/** Calls `fn` again and again until it returns something truthy. Returns false when the time is up. */
export async function eventually(fn, timeout = 6000, every = 100) {
  const end = Date.now() + timeout;
  for (;;) {
    let value = false;
    try {
      value = await fn();
    } catch {
      value = false;
    }
    if (value) return value;
    if (Date.now() >= end) return false;
    await pause(every);
  }
}

const parts = (date, month) =>
  Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', year: 'numeric', month, day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
/** "01 Dec 2026, 10:15:02 IST" */
export function istNow(date = new Date()) {
  const p = parts(date, 'short');
  return `${p.day} ${p.month} ${p.year}, ${p.hour}:${p.minute}:${p.second} IST`;
}
/** "20261201-101502" in IST, for file names. */
export function stamp(date = new Date()) {
  const p = parts(date, '2-digit');
  return `${p.year}${p.month}${p.day}-${p.hour}${p.minute}${p.second}`;
}

export const slug = (text) =>
  String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 70);

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(1500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' };

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
}
const closeServer = (server) =>
  new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
    server.closeAllConnections?.();
  });

/**
 * Starts everything the browser tests need. `limitSeconds` is a hard stop: when it is reached,
 * everything is stopped and the run fails.
 */
export async function startStack({ limitSeconds = 900 } = {}) {
  for (const [name, port] of PORTS) {
    if (await portOpen(port)) throw new Error(`Port ${port} (${name}) is already in use. Another test run may still be going; nothing was started.`);
  }
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.mkdirSync(scratch, { recursive: true });
  fs.mkdirSync(bugDir, { recursive: true });
  fs.mkdirSync(appShots, { recursive: true });

  const stack = {
    browsers: new Set(),
    pages: new Set(),
    problems: [], // console errors, page errors and failed requests
    apiErrors: [], // API answers with status 400 or higher
    outside: [], // requests to anything other than this computer
    sockets: [], // addresses of the live connections the pages opened
    // Set while errors are expected. Either a reason (text), or a function that gets the name of the
    // person and returns a reason or null, when only one person's errors are expected.
    tolerate: null,
    onProblem: null, // set by the checker: photographs the page at the moment something goes wrong
    covered: [], // buttons that were about to be pressed while a pop-up message lay on them
    coveredChrome: [], // fixed parts of the screen (headers, tabs, tool bars) a pop-up message lay on
    siteHits: 0,
    downloads: path.join(scratch, 'downloads'),
    files: path.join(scratch, 'files'),
    startedAt: new Date(),
  };
  fs.mkdirSync(stack.downloads, { recursive: true });
  fs.mkdirSync(stack.files, { recursive: true });

  // 1. Build the web app the same way it is built for hosting.
  const webDir = path.join(scratch, 'web');
  const vite = path.join(root, 'frontend', 'node_modules', 'vite', 'bin', 'vite.js');
  const build = spawnSync(process.execPath, [vite, 'build', '--outDir', webDir, '--emptyOutDir'], { cwd: path.join(root, 'frontend'), env: { ...process.env, NODE_ENV: 'production', VITE_API_URL: API }, encoding: 'utf8' });
  if (build.status !== 0) throw new Error(`The web app did not build:\n${build.stdout}\n${build.stderr}`);

  // 2. The database and the API, in a helper process that stops itself if this one dies.
  const logFile = path.join(scratch, 'server.log');
  const log = fs.createWriteStream(logFile);
  const waiters = [];
  const services = spawn(process.execPath, ['e2e/services.mjs', JSON.stringify({ dbDir: path.join(scratch, 'db'), pgPort: PG_PORT, apiPort: API_PORT, webOrigin: WEB, maxSeconds: limitSeconds + 30 })], {
    cwd: root,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buffer = '';
  let servicesExited = false;
  const onOutput = (data) => {
    log.write(data);
    buffer += data.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('[services] ')) continue;
      const message = line.slice(11);
      for (const waiter of [...waiters]) {
        if (!waiter.pattern.test(message)) continue;
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(message);
      }
    }
  };
  services.stdout.on('data', onOutput);
  services.stderr.on('data', (data) => log.write(data));
  services.stdin.on('error', () => undefined);
  services.on('exit', () => {
    servicesExited = true;
    for (const waiter of waiters.splice(0)) waiter.resolve(null);
  });
  const waitLine = (pattern, timeout = 60_000) =>
    new Promise((resolve) => {
      const waiter = { pattern, resolve };
      waiters.push(waiter);
      setTimeout(() => {
        const at = waiters.indexOf(waiter);
        if (at >= 0) waiters.splice(at, 1);
        resolve(null);
      }, timeout);
    });
  const readLog = () => {
    try {
      return fs.readFileSync(logFile, 'utf8');
    } catch {
      return '';
    }
  };
  const logTail = () => readLog().split('\n').slice(-25).join('\n');

  async function healthy(timeout = 40_000) {
    const end = Date.now() + timeout;
    while (Date.now() < end && !servicesExited) {
      try {
        if ((await fetch(`${API}/health`)).ok) return true;
      } catch {
        // not up yet
      }
      await pause(200);
    }
    return false;
  }
  /** Starts the API. `settings` are extra environment settings, for example LINK_PREVIEWS. */
  stack.startApi = async (settings = {}) => {
    services.stdin.write(`api start ${JSON.stringify(settings)}\n`);
    if (!(await healthy())) throw new Error(`The API did not start.\n${logTail()}`);
  };
  stack.stopApi = async () => {
    const stopped = waitLine(/^API STOPPED/, 15_000);
    services.stdin.write('api stop\n');
    await stopped;
    if (await portOpen(API_PORT)) throw new Error('The API did not stop.');
  };
  /** What the guard inside the API process reported: how often it was loaded, and anything it refused. */
  stack.guard = () => {
    const lines = readLog().split('\n');
    return { loaded: lines.filter((l) => l.includes('[guard] this process can only reach this computer')).length, blocked: lines.filter((l) => l.includes('[guard] blocked')) };
  };
  stack.serverLog = readLog;

  // 3. A web server for the built app. Every unknown address shows the app, as on the real host.
  const web = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? '/', WEB).pathname);
    let file = path.join(webDir, pathname);
    if (!file.startsWith(webDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(webDir, 'index.html');
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });

  // 4. A test website, so link previews can be tried without contacting any outside website.
  const site = http.createServer((_req, res) => {
    stack.siteHits += 1;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><html><head><title>Fallback title</title><meta property="og:title" content="Release notes for version 1.4"><meta property="og:description" content="Everything that changed in this release."><meta property="og:site_name" content="Sunbird Blog"></head><body>Test page</body></html>',
    );
  });

  let stopping = null;
  stack.stop = () => {
    stopping ??= (async () => {
      clearTimeout(watchdog);
      for (const browser of stack.browsers) await browser.close().catch(() => undefined);
      const done = servicesExited ? Promise.resolve() : new Promise((resolve) => services.once('exit', resolve));
      if (!servicesExited) services.stdin.end('quit\n');
      await Promise.race([done, pause(20_000)]);
      if (!servicesExited) services.kill('SIGKILL');
      await closeServer(web).catch(() => undefined);
      await closeServer(site).catch(() => undefined);
      await new Promise((resolve) => log.end(resolve));
      await pause(300);
      const left = [];
      for (const [name, port] of PORTS) if (await portOpen(port)) left.push(`${name} (${port})`);
      fs.rmSync(path.join(scratch, 'db'), { recursive: true, force: true });
      fs.rmSync(path.join(scratch, 'profiles'), { recursive: true, force: true });
      stack.left = left;
      return left;
    })();
    return stopping;
  };
  const watchdog = setTimeout(() => {
    console.error(`\nFAIL  the time limit of ${limitSeconds} s was reached; stopping everything`);
    void stack.stop().finally(() => process.exit(2));
  }, limitSeconds * 1000);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void stack.stop().finally(() => process.exit(130)));

  try {
    const ready = await waitLine(/^DB (READY|FAILED)/, 90_000);
    if (!ready || !ready.startsWith('DB READY')) throw new Error(`The test database did not start: ${ready ?? 'no answer'}\n${logTail()}`);
    await stack.startApi();
    await listen(web, WEB_PORT);
    await listen(site, SITE_PORT);
  } catch (err) {
    await stack.stop();
    throw err;
  }
  return stack;
}

// ---- the browser -----------------------------------------------------------------------------

function track(stack, page, who) {
  page.who = who;
  page.stack = stack;
  stack.pages.add(page);
  page.on('close', () => stack.pages.delete(page));
  const tolerated = () => (typeof stack.tolerate === 'function' ? stack.tolerate(who) : stack.tolerate);
  const problem = (kind, text) => {
    const entry = { who, kind, text, tolerated: tolerated() };
    stack.problems.push(entry);
    stack.onProblem?.(page, entry, 'ERROR');
  };
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (/^Failed to load resource/.test(text)) return; // counted from the responses and failed requests below
    problem('console error', text);
  });
  page.on('pageerror', (err) => problem('page error', String(err?.stack ?? err)));
  // The app never uses the browser's own alert boxes, so one that opens means a script ran that should not have.
  page.on('dialog', (dialog) => {
    problem('browser alert box', `${dialog.type()}: ${dialog.message()}`);
    void dialog.dismiss().catch(() => undefined);
  });
  page.on('requestfailed', (req) => {
    const reason = req.failure()?.errorText ?? '';
    if (reason === 'net::ERR_ABORTED') return; // the page itself cancelled it (a download, or leaving the page)
    problem('failed request', `${req.method()} ${req.url().split('?')[0].slice(0, 100)} ${reason}`);
  });
  page.on('response', (res) => {
    const url = res.url();
    if (!url.startsWith(API) || res.status() < 400) return;
    const entry = { who, kind: `${res.status()} ${res.request().method()} ${new URL(url).pathname}`, method: res.request().method(), path: new URL(url).pathname, status: res.status(), tolerated: tolerated(), expected: false };
    stack.apiErrors.push(entry);
    stack.onProblem?.(page, entry, 'API');
  });
  page.on('request', (req) => {
    const url = req.url();
    if (/^(data|blob|about|chrome|devtools):/.test(url)) return;
    const host = new URL(url).hostname;
    if (host !== '127.0.0.1' && host !== 'localhost') stack.outside.push({ who, url: url.slice(0, 120) });
  });
  // Live connections are not ordinary requests, so their addresses are collected separately.
  page
    .createCDPSession()
    .then(async (session) => {
      session.on('Network.webSocketCreated', (event) => stack.sockets.push({ who, url: event.url }));
      await session.send('Network.enable');
    })
    .catch(() => undefined);
}

let browserCount = 0;

/** Opens a separate Chrome for one person, so each person has their own window, storage and focus. */
export async function openBrowser(stack, who, { width = 1440, height = 900, mobile = false, permissions = [] } = {}) {
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    pipe: true, // Chrome exits by itself if this test run dies
    userDataDir: path.join(scratch, 'profiles', `${++browserCount}-${slug(who)}`),
    args: [
      `--window-size=${width},${height}`,
      // Only this computer can be reached from the test browser. Any other host name fails to resolve.
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--mute-audio',
    ],
  });
  stack.browsers.add(browser);
  if (permissions.length) await browser.defaultBrowserContext().overridePermissions(WEB, permissions);
  const page = (await browser.pages())[0] ?? (await browser.newPage());
  await page.setViewport({ width, height, deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile });
  // The same starting point on every computer: the device is "set to light" unless a test says otherwise.
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  // Each test browser counts as the window its person is looking at.
  await page.emulateFocusedPage(true);
  const session = await browser.target().createCDPSession();
  await session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: stack.downloads });
  page.touch = mobile;
  track(stack, page, who);
  return page;
}

/** A second tab in the same browser (it shares the sign-in with the first). */
export async function openTab(stack, page, who) {
  const tab = await page.browser().newPage();
  const viewport = page.viewport();
  if (viewport) await tab.setViewport(viewport);
  await tab.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  await tab.emulateFocusedPage(true);
  tab.touch = page.touch;
  track(stack, tab, who);
  return tab;
}

export async function closeBrowser(stack, page) {
  const browser = page.browser();
  for (const other of [...stack.pages]) if (other.browser() === browser) stack.pages.delete(other);
  stack.browsers.delete(browser);
  await browser.close().catch(() => undefined);
}

/**
 * Presses something the way this person would: a tap on a phone, a mouse click otherwise. When a
 * pop-up message lies on top of it, the pop-up is dismissed first, as a person would do (and counted).
 */
async function press(page, el) {
  const covered = await el
    .evaluate((node) => {
      const r = node.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!top || node.contains(top) || !top.closest('[data-toast]')) return null;
      return (node.getAttribute('aria-label') || node.textContent || node.tagName).replace(/\s+/g, ' ').trim().slice(0, 60);
    })
    .catch(() => null);
  if (covered !== null) {
    // Remembered, so the run can report which buttons a pop-up message was lying on.
    page.popupsInTheWay = (page.popupsInTheWay ?? 0) + 1;
    (page.covered ??= []).push(covered);
    page.stack?.covered.push(`${page.who}: ${covered}`);
    await clearToasts(page);
  } else {
    // Every press is also a moment to look at where the pop-up messages are, on whatever screen this is.
    let chrome = await popupCovers(page).catch(() => []);
    if (chrome.length > 0) {
      // A pop-up finds its place within a moment when the screen changes. Only what stays covered counts.
      await pause(350);
      const still = await popupCovers(page).catch(() => []);
      chrome = chrome.filter((name) => still.includes(name));
    }
    for (const name of chrome) page.stack?.coveredChrome.push(`${page.who}: ${name}`);
  }
  return page.touch ? el.tap() : el.click();
}

// ---- looking at the page -------------------------------------------------------------------------

/**
 * Asks the page again and again until `fn` returns something truthy, and returns that value.
 * Returns false when the time is up. Never throws. `fn` must return plain values (not elements).
 */
export async function until(page, fn, timeout = 8000, ...args) {
  const end = Date.now() + timeout;
  for (;;) {
    let value = false;
    try {
      value = await page.evaluate(fn, ...args);
    } catch {
      value = false; // the page is loading
    }
    if (value) return value;
    if (Date.now() >= end) return false;
    await pause(80);
  }
}
/** True when `fn` stays falsy for the whole of `ms`. */
export async function never(page, fn, ms, ...args) {
  return !(await until(page, fn, ms, ...args));
}

/** True when the page shows this text (waits for it). */
export const sees = (page, text, timeout = 8000) => until(page, (t) => document.body.innerText.includes(t), timeout, text).then(Boolean);
/** The same, ignoring capital letters (some labels are styled in capitals). */
export const seesAnyCase = (page, text, timeout = 8000) => until(page, (t) => document.body.innerText.toLowerCase().includes(t.toLowerCase()), timeout, text).then(Boolean);
/** True when an element matching the selector shows this text (waits for it). */
export const seesIn = (page, selector, text, timeout = 8000) => until(page, (s, t) => [...document.querySelectorAll(s)].some((el) => el.innerText.includes(t)), timeout, selector, text).then(Boolean);
/** True once the page no longer shows this text. */
export const gone = (page, text, timeout = 8000) => until(page, (t) => !document.body.innerText.includes(t), timeout, text).then(Boolean);
export const goneIn = (page, selector, text, timeout = 8000) => until(page, (s, t) => ![...document.querySelectorAll(s)].some((el) => el.innerText.includes(t)), timeout, selector, text).then(Boolean);
/** True when the text does not show up during `ms`. */
export const staysWithout = (page, text, ms = 1500) => never(page, (t) => document.body.innerText.includes(t), ms, text);
export const count = (page, selector) => page.evaluate((s) => document.querySelectorAll(s).length, selector);
export const exists = (page, selector, timeout = 6000) => until(page, (s) => Boolean(document.querySelector(s)), timeout, selector).then(Boolean);
export const absent = (page, selector, timeout = 6000) => until(page, (s) => !document.querySelector(s), timeout, selector).then(Boolean);
export const textOf = (page, selector) => page.evaluate((s) => document.querySelector(s)?.innerText ?? null, selector);
export const heading = (page) => page.evaluate(() => document.querySelector('main h1')?.textContent.trim() ?? null);
/** Waits until the conversation (or page) with this heading is open. */
export const headingIs = (page, text, timeout = 8000) => until(page, (t) => document.querySelector('main h1')?.textContent.trim() === t, timeout, text).then(Boolean);

// Finds things the way a person does: by the words on them. A pop-up menu wins over a dialog, and a
// dialog wins over the page behind it.
const FIND = String.raw`
  const norm = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
  // checkVisibility() is false for what is inside a closed fold-out list: the browser still measures such things.
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && el.checkVisibility(); };
  // The first words on something, leaving out decoration, counters for screen readers and the choices of a drop-down.
  const primary = (el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = norm(node.nodeValue);
      if (!text) continue;
      if (node.parentElement.closest('[aria-hidden="true"], select, textarea, .sr-only')) continue;
      return text;
    }
    return '';
  };
  const scopes = () => { const p = document.querySelectorAll('[data-popover]'); const d = document.querySelectorAll('[role="dialog"]:not([data-popover])'); return [p[p.length - 1], d[d.length - 1], document].filter(Boolean); };
  const findControl = (name, within) => {
    for (const scope of within ? [within] : scopes()) {
      const els = [...scope.querySelectorAll('button, a[href], summary')].filter(visible);
      const hit = els.find((el) => norm(el.getAttribute('aria-label')) === name) ?? els.find((el) => norm(el.textContent) === name) ?? els.find((el) => !el.getAttribute('aria-label') && primary(el) === name);
      if (hit) return hit;
    }
    return null;
  };
  const findControlLike = (pattern, within) => {
    const re = new RegExp(pattern);
    for (const scope of within ? [within] : scopes()) {
      const els = [...scope.querySelectorAll('button, a[href], summary')].filter(visible);
      const hit = els.find((el) => re.test(norm(el.getAttribute('aria-label')))) ?? els.find((el) => !el.getAttribute('aria-label') && re.test(norm(el.textContent)));
      if (hit) return hit;
    }
    return null;
  };
  const findField = (label) => {
    for (const scope of scopes()) {
      const direct = [...scope.querySelectorAll('input, textarea, select')].filter((el) => el.type !== 'hidden' && el.type !== 'file' && visible(el)).find((el) => norm(el.getAttribute('aria-label')) === label || norm(el.getAttribute('placeholder')) === label);
      if (direct) return direct;
      for (const lab of scope.querySelectorAll('label')) {
        if (primary(lab) !== label) continue;
        // Supports both implicit labels and the explicit htmlFor/id association used when a
        // password input has a separate show/hide button (the button must not sit in its label).
        const field = lab.control ?? lab.querySelector('input, textarea, select');
        if (field && visible(field)) return field;
      }
    }
    return null;
  };
  const findBox = (selector, text, exact) => [...document.querySelectorAll(selector)].find((el) => (exact ? [...el.querySelectorAll('*')].some((x) => x.children.length === 0 && norm(x.textContent) === text) : el.innerText.includes(text))) ?? null;
`;
const finder = (params, body) => new Function(...params, `${FIND}\n${body}`);
const CONTROL = finder(['name'], 'return findControl(name);');
const CONTROL_LIKE = finder(['pattern'], 'return findControlLike(pattern);');
const FIELD = finder(['label'], 'return findField(label);');
const IN_ELEMENT = finder(['within', 'name'], 'return findControl(name, within);');
const IN_ELEMENT_LIKE = finder(['within', 'pattern'], 'return findControlLike(pattern, within);');
const BOX = finder(['selector', 'text', 'exact'], 'return findBox(selector, text, exact);');
// The same questions answered with yes or no (an element cannot be sent back from the page as a value).
const HAS_CONTROL = finder(['name'], 'return Boolean(findControl(name));');
const NO_CONTROL = finder(['name'], 'return !findControl(name);');
const HAS_CONTROL_LIKE = finder(['pattern'], 'return Boolean(findControlLike(pattern));');
const HAS_FIELD = finder(['label'], 'return Boolean(findField(label));');
const HAS_IN_ELEMENT = finder(['within', 'name'], 'return Boolean(findControl(name, within));');
const HAS_BOX = finder(['selector', 'text', 'exact'], 'return Boolean(findBox(selector, text, exact));');
const NO_BOX = finder(['selector', 'text', 'exact'], 'return !findBox(selector, text, exact);');
const HAS_IN_BOX = finder(['selector', 'text', 'exact', 'name'], 'const box = findBox(selector, text, exact); return Boolean(box && findControl(name, box));');
const BOX_TEXT = finder(['selector', 'text', 'exact'], 'return findBox(selector, text, exact)?.innerText ?? null;');
const NAME_LIKE = finder(['pattern'], 'const el = findControlLike(pattern); return el ? norm(el.getAttribute("aria-label") || el.textContent) : null;');
const ENABLED = finder(['name'], 'const el = findControl(name); return el ? !el.disabled : null;');
const PRESSED = finder(['name'], 'const el = findControl(name); return el ? (el.getAttribute("aria-checked") ?? el.getAttribute("aria-pressed") ?? el.getAttribute("aria-selected")) === "true" : null;');
const IN_NAME_LIKE = finder(['within', 'pattern'], 'const el = findControlLike(pattern, within); return el ? norm(el.getAttribute("aria-label") || el.textContent) : null;');

/** Waits for `fn` to return an element and gives back a handle to it. Throws with `what` when it never does. */
async function handle(page, fn, args, timeout, what) {
  const end = Date.now() + timeout;
  for (;;) {
    let found = null;
    try {
      found = await page.evaluateHandle(fn, ...args);
    } catch {
      found = null; // the page is loading
    }
    const el = found?.asElement?.() ?? null;
    if (el) return el;
    await found?.dispose?.().catch(() => undefined);
    if (Date.now() >= end) throw new Error(`${page.who} does not see ${what}`);
    await pause(80);
  }
}

/** Clicks the button, link or tab with this name (its label, the words on it, or its first words). */
export async function click(page, name, timeout = 6000) {
  await press(page, await handle(page, CONTROL, [name], timeout, `a button or link named "${name}"`));
}
/** Clicks the first button or link whose name matches the pattern (a regular expression as text). */
export async function clickLike(page, pattern, timeout = 6000) {
  await press(page, await handle(page, CONTROL_LIKE, [pattern], timeout, `a button or link like /${pattern}/`));
}
/** True when a button, link or tab with this name is on screen right now. */
export const has = (page, name) => page.evaluate(HAS_CONTROL, name);
export const hasSoon = (page, name, timeout = 6000) => until(page, HAS_CONTROL, timeout, name).then(Boolean);
export const hasLike = (page, pattern) => page.evaluate(HAS_CONTROL_LIKE, pattern);
export const lacksSoon = (page, name, timeout = 6000) => until(page, NO_CONTROL, timeout, name).then(Boolean);
/** The name (label or words) of the first button or link that matches the pattern, or null. */
export const nameLike = (page, pattern) => page.evaluate(NAME_LIKE, pattern);
/** Whether the named button can be pressed (false when it is disabled, null when it is not there). */
export const enabled = (page, name) => page.evaluate(ENABLED, name);
/** The state of a switch, tab or toggle button: true, false, or null when it is not there. */
export const pressed = (page, name) => page.evaluate(PRESSED, name);

export const field = (page, label, timeout = 6000) => handle(page, FIELD, [label], timeout, `a field labelled "${label}"`);
export const hasField = (page, label) => page.evaluate(HAS_FIELD, label);

/** Types into the field with this label, replacing what was there. */
export async function fill(page, label, value) {
  const el = await field(page, label);
  await el.focus();
  const had = await el.evaluate((node) => {
    node.select?.();
    return node.value !== '';
  });
  if (had) await page.keyboard.press('Backspace');
  if (value) await el.type(value);
}
/** Sets a date or time field (these cannot be typed into the same way on every computer). */
export async function setValue(page, label, value) {
  const el = await field(page, label);
  await el.evaluate((node, v) => {
    const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(node, v);
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
}
/** Picks a choice of a drop-down by the words on it (or the words it starts with). */
export async function choose(page, label, optionText) {
  const el = await field(page, label);
  const ok = await el.evaluate((node, text) => {
    const options = [...node.options];
    const option = options.find((o) => o.textContent.trim() === text) ?? options.find((o) => o.textContent.trim().startsWith(text));
    if (!option) return false;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(node, option.value);
    node.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, optionText);
  if (!ok) throw new Error(`${page.who}: "${label}" has no choice "${optionText}"`);
}
/** Clicks the checkbox or radio button with this label. */
export async function tick(page, label) {
  await press(page, await field(page, label));
}
export async function fieldValue(page, label) {
  return (await field(page, label)).evaluate((node) => node.value);
}
export async function isTicked(page, label) {
  return (await field(page, label)).evaluate((node) => node.checked === true);
}
export async function fieldDisabled(page, label) {
  return (await field(page, label)).evaluate((node) => node.disabled === true);
}

/**
 * Clicks something inside one entry of a list or one row of a table: the entry that shows `text`.
 * With `name` null, the entry itself is clicked (its first button or link).
 */
export async function clickIn(page, selector, text, name, { exact = false } = {}) {
  const box = await handle(page, BOX, [selector, text, exact], 6000, `an entry showing "${text}"`);
  const el = name === null ? await handle(page, (b) => b.querySelector('button, a[href]'), [box], 4000, `a way to open "${text}"`) : await handle(page, IN_ELEMENT, [box, name], 5000, `"${name}" next to "${text}"`);
  await press(page, el);
}
export const hasBox = (page, selector, text, { exact = false, timeout = 6000 } = {}) => until(page, HAS_BOX, timeout, selector, text, exact).then(Boolean);
export const noBox = (page, selector, text, { exact = false, timeout = 6000 } = {}) => until(page, NO_BOX, timeout, selector, text, exact).then(Boolean);
export const hasIn = (page, selector, text, name, { exact = false } = {}) => page.evaluate(HAS_IN_BOX, selector, text, exact, name);
/** What one entry of a list or one row of a table shows, as text. */
export const boxText = (page, selector, text, { exact = false } = {}) => page.evaluate(BOX_TEXT, selector, text, exact);

/** Closes whatever is open (menus, dialogs, the side panel, pop-up messages), so the next scene starts clean. */
export async function tidy(page) {
  let stuck = 0;
  for (let i = 0; i < 10; i++) {
    const open = await page
      .evaluate(() => {
        if (document.querySelector('[data-popover]')) return 'popover';
        if (document.querySelector('textarea[aria-label="Edit message"]')) return 'edit';
        const dialogs = [...document.querySelectorAll('[role="dialog"]:not([data-popover])')];
        const last = dialogs[dialogs.length - 1];
        // The list of conversations (on a phone) and the side panel are dialogs too while they cover the page.
        if (last) return last.matches('nav') || last.querySelector('nav[aria-label="Conversations"]') ? 'drawer' : last.getAttribute('aria-label') === 'Side panel' ? 'panel' : 'dialog';
        if (document.querySelector('[aria-label="Side panel"] button[aria-label="Close panel"]')) return 'panel';
        if (document.querySelector('[data-toast]')) return 'toast';
        return null;
      })
      .catch(() => null);
    if (!open) return;
    try {
      if (open === 'popover') await page.keyboard.press('Escape');
      else if (open === 'edit') await click(page, 'Cancel', 1500);
      else if (open === 'drawer') {
        const size = page.viewport();
        if (stuck++ === 0 || !size) await page.keyboard.press('Escape');
        else if (page.touch) await page.touchscreen.tap(size.width - 6, Math.round(size.height / 2));
        else await page.mouse.click(size.width - 6, Math.round(size.height / 2));
      } else if (open === 'panel') await click(page, 'Close panel', 1500);
      else if (open === 'toast') await clearToasts(page);
      else await clickLike(page, '^(Close|Cancel|Done|Close picture)$', 1500);
    } catch {
      await page.keyboard.press('Escape').catch(() => undefined);
    }
    await pause(60);
  }
}

// ---- messages ----------------------------------------------------------------------------------

/** Where the conversation is ('main') and where an open thread is ('aside'). */
const boxSelector = (scope) => (scope === 'main' ? 'main textarea[aria-label^="Message"]' : `${scope} textarea[aria-label="Reply in thread"]`);
const messageBox = (page, scope) => handle(page, (s) => document.querySelector(s), [boxSelector(scope)], 8000, 'a message box');

/**
 * Puts text into the message box of the conversation, or of the open thread with scope 'aside'.
 * Lines are joined with Shift+Enter, as a person does. With `keys` the text is typed key by key.
 */
export async function typeMessage(page, text, { scope = 'main', keys = false } = {}) {
  const box = await messageBox(page, scope);
  await press(page, box);
  const lines = text.split('\n');
  for (const [i, line] of lines.entries()) {
    if (line) await (keys ? box.type(line, { delay: 15 }) : page.keyboard.sendCharacter(line));
    if (i < lines.length - 1) {
      await page.keyboard.down('Shift');
      await page.keyboard.press('Enter');
      await page.keyboard.up('Shift');
    }
  }
  return box;
}
export async function send(page, text, options) {
  await typeMessage(page, text, options);
  await page.keyboard.press('Enter');
}
export const draft = (page, scope = 'main') => page.evaluate((s) => document.querySelector(s)?.value ?? null, boxSelector(scope));
/** Selects everything in the message box (as Ctrl+A or Cmd+A would). */
export async function selectDraft(page, scope = 'main') {
  const box = await messageBox(page, scope);
  await box.focus();
  await box.evaluate((node) => node.select());
  return box;
}
export async function clearBox(page, scope = 'main') {
  const box = await selectDraft(page, scope);
  if (await box.evaluate((node) => node.value !== '')) await page.keyboard.press('Backspace');
}

const ROW_ID = (text, scope) => {
  const rows = [...document.querySelectorAll(`${scope} [data-mid]`)].filter((row) => row.textContent.includes(text));
  return rows.length ? rows[rows.length - 1].dataset.mid : null;
};
/** The id of the newest message that contains this text, once it is on screen (or null). */
export async function messageId(page, text, { scope = 'main', timeout = 8000 } = {}) {
  return (await until(page, ROW_ID, timeout, text, scope)) || null;
}
/** How many messages on screen contain this text. */
export const messageCount = (page, text, scope = 'main') => page.evaluate((t, s) => [...document.querySelectorAll(`${s} [data-mid]`)].filter((row) => row.textContent.includes(t)).length, text, scope);
const rowHandle = (page, mid, scope) => handle(page, (s) => document.querySelector(s), [`${scope} [data-mid="${mid}"]`], 6000, `message ${mid}`);

/** Points at a message (so its tools show) and clicks something on it: a tool, a reaction, a button. */
export async function onMessage(page, mid, name, { scope = 'main' } = {}) {
  const row = await rowHandle(page, mid, scope);
  if (!page.touch) await row.hover();
  await press(page, await handle(page, IN_ELEMENT, [row, name], 5000, `"${name}" on message ${mid}`));
}
export async function onMessageLike(page, mid, pattern, { scope = 'main' } = {}) {
  const row = await rowHandle(page, mid, scope);
  if (!page.touch) await row.hover();
  await press(page, await handle(page, IN_ELEMENT_LIKE, [row, pattern], 5000, `something like /${pattern}/ on message ${mid}`));
}
export async function messageHas(page, mid, name, { scope = 'main', timeout = 0 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const row = await page.$(`${scope} [data-mid="${mid}"]`);
    if (row && (await page.evaluate(HAS_IN_ELEMENT, row, name).catch(() => false))) return true;
    if (Date.now() >= end) return false;
    await pause(80);
  }
}
/** What a message shows, as text (null when it is not on screen). */
export const messageText = (page, mid, scope = 'main') => page.evaluate((id, s) => document.querySelector(`${s} [data-mid="${id}"]`)?.innerText ?? null, mid, scope);
export const messageShows = (page, mid, text, { scope = 'main', timeout = 8000 } = {}) =>
  until(page, (id, s, t) => (document.querySelector(`${s} [data-mid="${id}"]`)?.innerText ?? '').includes(t), timeout, mid, scope, text).then(Boolean);
export const messageLacks = (page, mid, text, { scope = 'main', timeout = 8000 } = {}) =>
  until(page, (id, s, t) => !(document.querySelector(`${s} [data-mid="${id}"]`)?.innerText ?? '').includes(t), timeout, mid, scope, text).then(Boolean);
export const messageGone = (page, mid, { scope = 'main', timeout = 8000 } = {}) => until(page, (id, s) => !document.querySelector(`${s} [data-mid="${id}"]`), timeout, mid, scope).then(Boolean);
/** When a message was sent, as the page records it (an ISO time). */
export const messageTime = (page, mid, scope = 'main') => page.evaluate((id, s) => document.querySelector(`${s} [data-mid="${id}"] time`)?.getAttribute('datetime') ?? null, mid, scope);
/** The name of the first button on a message that matches the pattern (for example "Read by 2 of 7"), or null. */
export async function messageControl(page, mid, pattern, { scope = 'main' } = {}) {
  const row = await page.$(`${scope} [data-mid="${mid}"]`);
  return row ? page.evaluate(IN_NAME_LIKE, row, pattern).catch(() => null) : null;
}

/**
 * Writes a message that mentions someone the way a person does: types "@" and the first letters,
 * picks the suggestion with Enter, types the rest and sends. Returns whether the suggestion was offered.
 */
export async function sendMention(page, before, letters, handle, after, { scope = 'main' } = {}) {
  await typeMessage(page, `${before}@${letters}`, { scope, keys: true });
  const offered = await until(page, (h) => [...document.querySelectorAll('ul[role="listbox"] li[role="option"]')].some((li) => li.textContent.includes(`@${h}`)), 4000, handle);
  if (offered) await page.keyboard.press('Enter');
  else await page.keyboard.sendCharacter(`${handle.slice(letters.length)} `);
  await page.keyboard.sendCharacter(after);
  await page.keyboard.press('Enter');
  return Boolean(offered);
}

/** Waits until a message carries a reaction with this name and this count (0 means: no such reaction). */
export const waitReaction = (page, mid, name, wanted, timeout = 6000) =>
  until(
    page,
    (id, n, w) => {
      const row = document.querySelector(`main [data-mid="${id}"]`);
      if (!row) return false;
      const pill = [...row.querySelectorAll('button[aria-pressed][aria-label*=":"]')].find((el) => el.getAttribute('aria-label').startsWith(`${n}:`));
      return Number(pill?.querySelector('.tabular-nums')?.textContent ?? 0) === w;
    },
    timeout,
    mid,
    name,
    wanted,
  ).then(Boolean);

/** The options of a poll as shown: [{ text, tally, chosen, disabled, voters }]. */
export const pollOptions = (page, mid) =>
  page.evaluate(
    (id) =>
      [...(document.querySelector(`main [data-poll="${id}"]`)?.querySelectorAll('li') ?? [])].map((li) => {
        const button = li.querySelector('button');
        const spans = button?.querySelectorAll('span.relative > span') ?? [];
        return {
          text: spans[1]?.textContent.trim() ?? '',
          tally: (spans[2]?.textContent ?? '').replace(/\s+/g, ' ').trim(),
          chosen: button?.getAttribute('aria-pressed') === 'true',
          disabled: button?.disabled === true,
          voters: li.querySelector('p')?.textContent.trim() ?? '',
        };
      }),
    mid,
  );
/** Waits until the poll shows these tallies, for example { Pizza: '1 vote · 50%' }. Returns the last state seen. */
export async function waitPoll(page, mid, want, timeout = 6000) {
  const end = Date.now() + timeout;
  for (;;) {
    const options = await pollOptions(page, mid);
    const ok = Object.entries(want).every(([text, tally]) => options.find((o) => o.text === text)?.tally === tally);
    if (ok || Date.now() >= end) return { ok, shown: options.map((o) => `${o.text}: ${o.tally}${o.chosen ? ' (chosen)' : ''}`).join('; ') };
    await pause(100);
  }
}

// ---- the sidebar ---------------------------------------------------------------------------------

const SIDEBAR_LINK = (name) => {
  const norm = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
  return [...document.querySelectorAll('nav[aria-label="Conversations"] a[href^="/c/"]')].find((a) => a.checkVisibility() && norm(a.querySelector('span.truncate')?.textContent) === name) ?? null;
};
const SIDEBAR_NAMES = () => [...document.querySelectorAll('nav[aria-label="Conversations"] a[href^="/c/"]')].filter((a) => a.checkVisibility()).map((a) => (a.querySelector('span.truncate')?.textContent ?? '').replace(/\s+/g, ' ').trim());
const IN_SIDEBAR = (name) => [...document.querySelectorAll('nav[aria-label="Conversations"] a[href^="/c/"]')].some((a) => a.checkVisibility() && (a.querySelector('span.truncate')?.textContent ?? '').replace(/\s+/g, ' ').trim() === name);
const NOT_IN_SIDEBAR = (name) => ![...document.querySelectorAll('nav[aria-label="Conversations"] a[href^="/c/"]')].some((a) => a.checkVisibility() && (a.querySelector('span.truncate')?.textContent ?? '').replace(/\s+/g, ' ').trim() === name);

/** Opens a conversation by its name in the sidebar and waits until its messages are shown. */
export async function openConversation(page, name) {
  await press(page, await handle(page, SIDEBAR_LINK, [name], 8000, `a conversation named "${name}" in the sidebar`));
  if (!(await headingIs(page, name))) throw new Error(`${page.who}: "${name}" did not open`);
  await until(page, () => {
    const list = document.querySelector('main [role="region"]');
    return Boolean(list) && !list.classList.contains('invisible');
  });
}
/** The names of the conversations shown in the sidebar, in order. */
export const sidebarNames = (page) => page.evaluate(SIDEBAR_NAMES);
export const inSidebar = (page, name, timeout = 6000) => until(page, IN_SIDEBAR, timeout, name).then(Boolean);
export const notInSidebar = (page, name, timeout = 6000) => until(page, NOT_IN_SIDEBAR, timeout, name).then(Boolean);
/** Closes a direct conversation with the small "x" that appears on its sidebar row. */
export async function closeDm(page, name) {
  const link = await handle(page, SIDEBAR_LINK, [name], 6000, `a conversation named "${name}" in the sidebar`);
  if (!page.touch) await link.hover();
  await click(page, `Close the conversation with ${name}`);
}
/** Waits for a sidebar name that contains all of these words (a group conversation is named after its people). */
export async function sidebarNameWith(page, words, timeout = 6000) {
  const end = Date.now() + timeout;
  for (;;) {
    const hit = (await sidebarNames(page)).find((name) => words.every((w) => name.includes(w)));
    if (hit) return hit;
    if (Date.now() >= end) return null;
    await pause(100);
  }
}

/** What the sidebar row of a conversation shows: its badges and whether it is muted. */
export const sidebarRow = (page, name) =>
  page.evaluate((n) => {
    const norm = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
    const link = [...document.querySelectorAll('nav[aria-label="Conversations"] a[href^="/c/"]')].find((a) => norm(a.querySelector('span.truncate')?.textContent) === n);
    if (!link) return null;
    const badges = [...link.querySelectorAll('span.rounded-full.tabular-nums')].map((b) => ({ count: Number((b.querySelector('[aria-hidden]')?.textContent ?? '0').replace('+', '')), alert: b.classList.contains('bg-badge') }));
    return {
      alert: badges.find((b) => b.alert)?.count ?? 0,
      quiet: badges.find((b) => !b.alert)?.count ?? 0,
      muted: Boolean(link.querySelector('[aria-label="Muted"]')),
      online: Boolean(link.querySelector('.bg-online')),
      current: link.getAttribute('aria-current') === 'page',
      preview: link.textContent.includes('preview'),
    };
  }, name);
/** Waits until the sidebar row of a conversation shows these values (give only the ones that matter). */
export async function waitRow(page, name, want, timeout = 6000) {
  const end = Date.now() + timeout;
  for (;;) {
    const row = await sidebarRow(page, name);
    if (row && Object.entries(want).every(([key, value]) => row[key] === value)) return true;
    if (Date.now() >= end) return false;
    await pause(100);
  }
}
/** The red badges of the sidebar added up (what is waiting for this person). */
export const alertTotal = (page) =>
  page.evaluate(() => [...document.querySelectorAll('nav[aria-label="Conversations"] a[href^="/c/"] span.rounded-full.tabular-nums.bg-badge [aria-hidden]')].reduce((sum, el) => sum + Number(el.textContent.replace('+', '')), 0));
/** The number shown next to one of the quick links at the top of the sidebar ("Mentions and replies"). */
export const quickCount = (page, label) =>
  page.evaluate((l) => {
    const button = [...document.querySelectorAll('nav[aria-label="Conversations"] button[aria-pressed]')].find((b) => b.querySelector('span.truncate')?.textContent.trim() === l);
    if (!button) return null;
    const badge = button.querySelector('span.rounded-full.tabular-nums [aria-hidden]') ?? button.querySelector('span.tabular-nums');
    return badge ? Number(badge.textContent.replace('+', '')) : 0;
  }, label);
export async function waitQuick(page, label, wanted, timeout = 6000) {
  const end = Date.now() + timeout;
  for (;;) {
    if ((await quickCount(page, label)) === wanted) return true;
    if (Date.now() >= end) return false;
    await pause(100);
  }
}

// ---- pop-up messages -------------------------------------------------------------------------------

export const toastShown = (page, text, timeout = 6000) => until(page, (t) => [...document.querySelectorAll('[data-toast]')].some((el) => el.innerText.includes(t)), timeout, text).then(Boolean);
/** True when no pop-up message with this text appears during `ms`. */
export const noToast = (page, text, ms = 1800) => never(page, (t) => [...document.querySelectorAll('[data-toast]')].some((el) => el.innerText.includes(t)), ms, text);
export const toastTexts = (page) => page.evaluate(() => [...document.querySelectorAll('[data-toast]')].map((el) => el.innerText.replace(/\s+/g, ' ').trim()));
/** Dismisses every pop-up message, the way a person does: with its close button. */
export async function clearToasts(page) {
  for (let i = 0; i < 8; i++) {
    const button = await page.$('[data-toast] button[aria-label="Dismiss"]');
    if (!button) return;
    await press(page, button).catch(() => undefined);
    await pause(40);
  }
}
/** Clicks the pop-up message that shows this text (pop-ups about a message lead to it). */
export async function openToast(page, text) {
  const el = await handle(page, (t) => [...document.querySelectorAll('[data-toast]')].find((card) => card.innerText.includes(t))?.querySelector('button.text-left') ?? null, [text], 5000, `a pop-up message with "${text}"`);
  await press(page, el);
}

/**
 * The fixed parts of the screen that a pop-up message is lying on right now: buttons, links and fields
 * of headers, rows of tabs, filter bars, footers and the message box. Returns their names (empty when
 * nothing is covered). Things inside a scrolling list do not count: a pop-up floats over the content,
 * and the content can be scrolled out from under it.
 */
export const popupCovers = (page) =>
  page.evaluate(() => {
    const toasts = [...document.querySelectorAll('[data-toast]')];
    if (toasts.length === 0) return [];
    const out = new Set();
    const name = (el) => (el.getAttribute('aria-label') || el.textContent || el.tagName).replace(/\s+/g, ' ').trim().slice(0, 50);
    for (const el of document.querySelectorAll('button, a[href], input, select, textarea, summary')) {
      if (el.closest('[data-toast]')) continue;
      // Content that scrolls does not count, but a header, a footer, a row of tabs or a bar of buttons always does.
      if (el.closest('.scroll') && !el.closest('header, footer, [role="tablist"], [data-keep-clear]')) continue;
      const c = el.getBoundingClientRect();
      if (c.width === 0 || c.height === 0) continue;
      for (const toast of toasts) {
        const t = toast.getBoundingClientRect();
        const left = Math.max(c.left, t.left);
        const right = Math.min(c.right, t.right);
        const top = Math.max(c.top, t.top);
        const bottom = Math.min(c.bottom, t.bottom);
        if (right - left < 1 || bottom - top < 1) continue;
        // What is drawn at the middle of the overlap, front to back.
        const stack = document.elementsFromPoint((left + right) / 2, (top + bottom) / 2);
        const onTop = stack.findIndex((x) => x.closest('[data-toast]'));
        const under = stack.findIndex((x) => !x.closest('[data-toast]'));
        if (onTop !== -1 && under !== -1 && onTop < under && el.contains(stack[under])) out.add(name(el));
      }
    }
    return [...out];
  });

/** Where the first pop-up message is on the screen, or null when there is none. */
export const popupBox = (page) =>
  page.evaluate(() => {
    const toast = document.querySelector('[data-toast]');
    if (!toast) return null;
    const r = toast.getBoundingClientRect();
    return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), text: toast.innerText.replace(/\s+/g, ' ').trim().slice(0, 80) };
  });

// ---- signing in --------------------------------------------------------------------------------

export async function gotoApp(page, where = '/') {
  await page.goto(`${WEB}${where}`, { waitUntil: 'domcontentloaded' });
}
/** True once the workspace is on screen: the sidebar, or on a phone the button that opens it. */
export const inWorkspace = (page, timeout = 15_000) => until(page, () => Boolean(document.querySelector('nav[aria-label="Conversations"], button[aria-label="Open the list of conversations"]')), timeout).then(Boolean);
/** True once the sign-in page is on screen. */
export const onSignIn = (page, timeout = 10_000) =>
  until(page, () => Boolean(document.querySelector('input[type="password"]')) && !document.querySelector('nav[aria-label="Conversations"], button[aria-label="Open the list of conversations"]'), timeout).then(Boolean);
/** True once live updates are flowing: the person's own dot at the bottom of the sidebar is green. */
export const live = (page, timeout = 15_000) => until(page, () => Boolean(document.querySelector('nav[aria-label="Conversations"] button[aria-haspopup="dialog"] .bg-online')), timeout).then(Boolean);
/** What the status line at the top says about the connection, or null when there is none. */
export const statusLine = (page) => page.evaluate(() => document.querySelector('[data-conn]')?.innerText.replace(/\s+/g, ' ').trim() ?? null);

export async function signIn(page, email, password) {
  await gotoApp(page);
  await fill(page, 'Email', email);
  await fill(page, 'Password', password);
  await page.keyboard.press('Enter');
}

// ---- talking to the API directly (to prepare and to double-check) --------------------------------

export async function apiCall(method, pathname, token, body) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${API}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, body: res.status === 204 ? null : type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()), headers: res.headers };
}
export async function apiLogin(email, password) {
  const res = await apiCall('POST', '/api/auth/login', null, { email, password });
  if (res.status !== 200) throw new Error(`API sign-in failed for ${email}: ${res.status}`);
  return res.body.token;
}

// ---- checks -------------------------------------------------------------------------------------

/**
 * Records checks. A failed check photographs, at that moment, the page of every person its name
 * mentions (or every open page when it names nobody), into its own folder inside the bug-screenshot
 * folder.
 */
export function makeChecker(stack, runId) {
  const results = [];
  let section = '';
  const started = Date.now();
  const folder = `e2e-${runId}`;
  const shotDir = path.join(bugDir, folder);
  // Console errors, page errors and error answers of the API are photographed the moment they happen.
  let problemShots = 0;
  stack.onProblem = (page, entry, kind) => {
    if (entry.tolerated || problemShots >= 12 || page.isClosed()) return;
    fs.mkdirSync(shotDir, { recursive: true });
    const file = `${kind}-${String(++problemShots).padStart(2, '0')}-${slug(entry.kind)}--${slug(page.who)}.png`;
    entry.shot = `${folder}/${file}`;
    entry.shotDone = page.screenshot({ path: path.join(shotDir, file) }).catch(() => {
      entry.shot = null;
    });
  };
  async function check(name, ok, detail = '') {
    const pass = Boolean(ok);
    const shots = [];
    if (!pass) {
      fs.mkdirSync(shotDir, { recursive: true });
      const number = String(results.filter((r) => !r.pass).length + 1).padStart(2, '0');
      const open = [...stack.pages];
      // "Maya (phone)" names the phone, not also the window of "Maya".
      const mentioned = open.filter((page) => name.includes(page.who));
      const named = mentioned.filter((page) => !mentioned.some((other) => other.who !== page.who && other.who.includes(page.who)));
      for (const page of named.length ? named : open) {
        const file = `FAIL-${number}-${slug(name)}--${slug(page.who)}.png`;
        try {
          await page.screenshot({ path: path.join(shotDir, file) });
          shots.push(`${folder}/${file}`);
        } catch {
          // the page is gone
        }
      }
    }
    const note = detail === '' || detail === undefined || detail === null ? '' : String(detail);
    results.push({ section, name, pass, detail: note, shots, at: istNow() });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${note ? `  (${note})` : ''}${shots.length ? `\n      screenshots: ${shots.join(', ')}` : ''}`);
    return pass;
  }
  /** Runs one group of checks. If a step in it breaks, that is recorded as a failed check and the run goes on. */
  async function group(title, fn) {
    section = title;
    console.log(`\n== ${title}  [${istNow()}]`);
    try {
      await fn();
    } catch (err) {
      await check(`${title}: the steps ran to the end`, false, String(err?.message ?? err).split('\n')[0]);
    }
  }
  return { check, group, results, shotDir, folder, elapsed: () => Math.round((Date.now() - started) / 1000) };
}

/**
 * Marks error answers of the API as expected (give null for "any method"). Returns how many there were.
 * With `since`, only answers recorded from that position of `stack.apiErrors` onwards are looked at.
 */
export function expectApiError(stack, method, pathPattern, status, who, since = 0) {
  let found = 0;
  for (const e of stack.apiErrors.slice(since)) {
    if (e.expected || (method && e.method !== method) || !pathPattern.test(e.path) || e.status !== status || (who && e.who !== who)) continue;
    e.expected = true;
    found += 1;
    // The picture taken when it happened is not needed: this answer was caused on purpose.
    if (e.shot) {
      const file = path.join(bugDir, e.shot);
      e.shot = null;
      void Promise.resolve(e.shotDone).then(() => fs.rmSync(file, { force: true }));
    }
  }
  return found;
}

/** Saves a picture of the page for the report (reports/screenshots/app). */
export async function shot(page, name) {
  await page.screenshot({ path: path.join(appShots, `${name}.png`) }).catch(() => undefined);
}

// ---- test files ---------------------------------------------------------------------------------

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** A real PNG picture with some noise in it, so it is large enough for the browser to make a preview of it. */
export function makePng(width, height) {
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  let seed = 12345;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const noise = (seed >> 16) & 31;
      const at = y * stride + 1 + x * 3;
      raw[at] = Math.min(255, 60 + Math.round((x * 150) / width) + noise);
      raw[at + 1] = Math.min(255, 70 + Math.round((y * 120) / height) + noise);
      raw[at + 2] = 200 - noise;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bits per channel
  header[9] = 2; // colour type: RGB
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** Writes a test file into the scratch folder and returns its path. */
export function testFile(stack, name, data) {
  const file = path.join(stack.files, name);
  fs.writeFileSync(file, data);
  return file;
}

/** Attaches files to the message box of the conversation (or of the thread with scope 'aside'). */
export async function attach(page, files, scope = 'main') {
  const input = await handle(page, (s) => document.querySelector(s), [`${scope} input[type="file"]`], 6000, 'a way to attach files');
  await input.uploadFile(...files);
}
/** The files waiting in the message box: [{ name, note, failed }]. */
export const attachments = (page, scope = 'main') =>
  page.evaluate(
    (s) =>
      [...document.querySelectorAll(`${s} ul[aria-label="Files to send"] li`)].map((li) => {
        const lines = [...li.querySelectorAll('span.block')].map((el) => el.textContent.trim());
        return { name: lines[0] ?? '', note: lines[1] ?? '', failed: li.className.includes('border-danger') };
      }),
    scope,
  );
/** Waits until `wanted` files are in the message box and none is still uploading. */
export const uploadsDone = (page, wanted, timeout = 20_000) =>
  until(
    page,
    (w) => {
      const items = [...document.querySelectorAll('main ul[aria-label="Files to send"] li')];
      return items.length === w && items.every((li) => !li.textContent.includes('Uploading'));
    },
    timeout,
    wanted,
  ).then(Boolean);

/** Waits for a downloaded file and returns its contents (null when it never arrives). */
export async function downloaded(stack, name, timeout = 10_000) {
  const file = path.join(stack.downloads, name);
  const end = Date.now() + timeout;
  for (;;) {
    if (fs.existsSync(file) && fs.statSync(file).size > 0) {
      await pause(200); // let the browser finish writing
      return fs.readFileSync(file);
    }
    if (Date.now() >= end) return null;
    await pause(150);
  }
}
export const downloadNames = (stack) => fs.readdirSync(stack.downloads);

/** Reads CSV text into rows of cells (quoted cells may contain commas and line breaks). */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

// ---- accessibility and layout ---------------------------------------------------------------------

let axeSource = null;

/**
 * Settles, by measuring the page, the two kinds of thing axe-core lists as "needs review" in this app:
 *
 * - color-contrast, when it cannot work out what is behind a text (a bar drawn behind a poll option,
 *   something that is on top of the text). The text colour and every background layer behind it are
 *   read from the page and put together, and the worst case is taken.
 * - label-content-name-mismatch on a button that shows only an emoji. An emoji is a picture, not
 *   written words, and it is hidden from screen readers, so the spoken name is all there is.
 *
 * Takes the selectors axe-core reported. Returns the ones it could not settle as fine, with the reason.
 */
const SETTLE = (items) => {
  const parse = (css) => {
    const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+%?))?\s*\)/.exec(css);
    if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : Number(m[4])];
    const s = /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)/.exec(css);
    if (s) return [Number(s[1]) * 255, Number(s[2]) * 255, Number(s[3]) * 255, s[4] === undefined ? 1 : s[4].endsWith('%') ? parseFloat(s[4]) / 100 : Number(s[4])];
    return null;
  };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
  const lum = (c) => {
    const f = (v) => {
      const x = v / 255;
      return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const ratio = (a, b) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const out = [];
  for (const { rule, target } of items) {
    let el = null;
    try {
      el = document.querySelector(target);
    } catch {
      el = null;
    }
    if (!el) {
      out.push(`${rule}: ${target} is no longer on the page`);
      continue;
    }
    if (rule === 'label-content-name-mismatch') {
      const words = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.parentElement.closest('[aria-hidden="true"]')) words.push(node.nodeValue);
      }
      const written = words.join('').replace(/[^\p{L}\p{N}]+/gu, '');
      if (written !== '') out.push(`${rule}: ${target} shows the words "${words.join(' ').trim().slice(0, 40)}", which are not in its spoken name "${el.getAttribute('aria-label')}"`);
      continue;
    }
    if (rule !== 'color-contrast') {
      out.push(`${rule}: ${target} needs a person to look at it`);
      continue;
    }
    const style = getComputedStyle(el);
    const text = parse(style.color);
    let r = el.getBoundingClientRect();
    if (!text || r.width === 0 || r.height === 0) {
      out.push(`${rule}: ${target} could not be measured`);
      continue;
    }
    // Text that is scrolled out of its list is brought into view for the measurement and the lists
    // are put back afterwards, so the screen is left as it was found. "Out of its list" means that
    // its middle is outside the window or outside a box around it that cuts off what does not fit.
    const moved = [];
    const cutOff = () => {
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return true;
      for (let p = el.parentElement; p; p = p.parentElement) {
        const s = getComputedStyle(p);
        if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
        const box = p.getBoundingClientRect();
        if (x < box.left || x > box.right || y < box.top || y > box.bottom) return true;
      }
      return false;
    };
    if (cutOff()) {
      for (let p = el.parentElement; p; p = p.parentElement) if (p.scrollHeight > p.clientHeight + 1 || p.scrollWidth > p.clientWidth + 1) moved.push([p, p.scrollTop, p.scrollLeft]);
      el.scrollIntoView({ block: 'center', inline: 'center' });
      r = el.getBoundingClientRect();
    }
    const restore = () => {
      for (const [p, top, left] of moved) {
        p.scrollTop = top;
        p.scrollLeft = left;
      }
    };
    // Everything painted at the middle of the text, front to back, down to the page.
    const stack = document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const at = stack.indexOf(el);
    const paint = (node) => {
      const c = parse(getComputedStyle(node).backgroundColor);
      return c && c[3] > 0 ? c : null;
    };
    if (at === -1) {
      const stillCutOff = cutOff();
      restore();
      // It cannot be brought into view at all: nobody can see it. Otherwise something keeps it out
      // of reach of the pointer, and it is reported for a person to look at.
      out.push(stillCutOff ? 'hidden' : `${rule}: ${target} could not be measured (it is on screen, but not what the pointer meets where it stands)`);
      continue;
    }
    // In front of the text: its own children do not paint over its letters, everything else does
    // (the dimmed layer behind an open dialog, for example).
    const front = stack.slice(0, at).filter((node) => !el.contains(node)).map(paint).filter(Boolean);
    // Fully covered text is not on show. It is neither fine nor wrong here: it is counted apart.
    if (front.some((c) => c[3] >= 0.999)) {
      restore();
      out.push('hidden');
      continue;
    }
    // Text behind the dimmed layer of an open dialog is deliberately out of use: it cannot be reached
    // and its contrast is measured on the screen where it is in use. Counted apart as well, with the
    // contrast it has while dimmed.
    const dimmed = stack.slice(0, at).some((node) => !el.contains(node) && node.closest('[role="dialog"][aria-modal="true"], .bg-overlay') && !node.contains(el));
    const under = stack.slice(at);
    const wide = (node) => {
      const box = node.getBoundingClientRect();
      return box.left <= r.left + 0.5 && box.right >= r.right - 0.5;
    };
    // Painted from the back, starting from white, the default of a browser window. Done twice: with
    // every layer behind the text, and without the layers that cover only a part of the row (the bar
    // that shows a poll result), because the text may or may not be standing on such a layer.
    const seen = (layers) => {
      let surface = [255, 255, 255, 1];
      for (const layer of layers) surface = over(layer, surface);
      let letters = over(text, surface);
      // What lies in front tints the letters and their background alike. The frontmost layer comes
      // first in the list, so it is put on last.
      for (const layer of [...front].reverse()) {
        surface = over(layer, surface);
        letters = over(layer, letters);
      }
      return ratio(letters, surface);
    };
    const all = under.map(paint).filter(Boolean).reverse();
    const rowWide = under.filter(wide).map(paint).filter(Boolean).reverse();
    const size = parseFloat(style.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
    const need = large ? 3 : 4.5;
    const worst = Math.min(seen(all), seen(rowWide));
    restore();
    if (dimmed) out.push(`dimmed:${worst.toFixed(2)}`);
    else if (worst < need) out.push(`${rule}: ${target} has a contrast of ${worst.toFixed(2)} to 1, and ${need} is needed`);
  }
  return out;
};

/**
 * Runs axe-core on the page with every rule it runs by default (nothing is switched off). Returns the
 * serious and critical problems, separately the moderate and minor ones, and what axe-core could not
 * decide by itself (its "needs review" list, for example a text whose background it cannot work out).
 */
export async function axeReport(page) {
  axeSource ??= fs.readFileSync(path.join(root, 'node_modules', 'axe-core', 'axe.min.js'), 'utf8');
  // Handed to the browser through its testing connection, so the page's own script rules stay switched on.
  if (!(await page.evaluate(() => typeof window.axe?.run === 'function'))) await page.evaluate(`${axeSource}\n;undefined`);
  const result = await page.evaluate(() => window.axe.run(document, { resultTypes: ['violations', 'incomplete'] }));
  const line = (v) =>
    `${v.id} (${v.impact}, ${v.nodes.length}): ${v.nodes
      .slice(0, 8)
      .map((n) => `${n.target.join(' ')}${n.any?.[0]?.data?.contrastRatio ? ` [${n.any[0].data.contrastRatio}:1, ${n.any[0].data.fgColor} on ${n.any[0].data.bgColor}]` : ''}`)
      .join(' | ')}`;
  const bad = (v) => v.impact === 'serious' || v.impact === 'critical';
  // What axe-core lists as "needs review" is measured here; only what is still not fine is handed back.
  const open = result.incomplete.flatMap((v) => v.nodes.map((n) => ({ rule: v.id, target: n.target[n.target.length - 1] })));
  const measured = open.length > 0 ? await page.evaluate(SETTLE, open) : [];
  const hidden = measured.filter((m) => m === 'hidden').length;
  const dimmed = measured.filter((m) => m.startsWith('dimmed:')).map((m) => Number(m.slice(7)));
  const stillOpen = measured.filter((m) => m !== 'hidden' && !m.startsWith('dimmed:'));
  return {
    serious: result.violations.filter(bad).map(line),
    lesser: result.violations.filter((v) => !bad(v)).map(line),
    // Measured and found fine; text behind the dimmed layer of an open dialog; text that is fully covered.
    settled: open.length - measured.length,
    dimmed,
    hidden,
    undecided: stillOpen,
  };
}
/** The serious and critical accessibility problems axe-core finds on the page. */
export const axeProblems = async (page) => (await axeReport(page)).serious;

/**
 * Sets the device of this page to light or dark. The app follows the device unless the person chose
 * a theme themselves. Waits until the page has changed and its colours have settled.
 */
export async function setScheme(page, scheme) {
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
  await until(page, (dark) => document.documentElement.classList.contains('dark') === dark, 3000, scheme === 'dark');
  await pause(260);
}

/**
 * Things that stick out sideways: the page itself, a list that scrolls sideways although it should
 * only scroll up and down, or anything that reaches past the edge of the window. Boxes that are meant
 * to scroll sideways inside themselves (a wide table, a code block, a row of tabs) are fine as long
 * as the box itself fits. Returns a list of descriptions (empty when the layout fits).
 */
export const sideways = (page) =>
  page.evaluate(() => {
    const out = [];
    const width = window.innerWidth;
    const doc = document.documentElement;
    const widest = Math.max(doc.scrollWidth, document.body.scrollWidth);
    if (widest > width + 1) out.push(`the page is ${widest} wide in a window of ${width}`);
    const label = (el) => `${el.tagName.toLowerCase()}${el.getAttribute('aria-label') ? `[${el.getAttribute('aria-label')}]` : ''}${typeof el.className === 'string' && el.className ? `.${el.className.split(/\s+/).slice(0, 3).join('.')}` : ''}`;
    const add = (text) => {
      if (out.length < 6 && !out.includes(text)) out.push(text);
    };
    for (const el of document.querySelectorAll('.scroll')) {
      if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1) add(`${label(el)} scrolls sideways: what is in it is ${el.scrollWidth} wide, the list ${el.clientWidth}`);
    }
    for (const el of document.body.querySelectorAll('*')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || (r.right <= width + 1 && r.left >= -1)) continue;
      // Inside a box that scrolls or cuts off on purpose? Then that box is what has to fit.
      let inside = false;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (getComputedStyle(p).overflowX !== 'visible') {
          inside = true;
          break;
        }
      }
      if (!inside) add(`${label(el)} reaches from ${Math.round(r.left)} to ${Math.round(r.right)} in a window ${width} wide`);
    }
    return out;
  });
