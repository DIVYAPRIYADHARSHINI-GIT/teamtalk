// A second server on its own empty database, with the settings a real (non-demo) workspace uses:
// no demo data, link previews on, rate limits on.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { start, type Running } from '../src/app.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { db } from '../src/db.ts';
import { fetchPreview, resolveTarget } from '../src/services/previews.ts';
import { startScheduler, stopScheduler } from '../src/services/scheduler.ts';
import { DATABASE_URL_2, makeApi, Socket, testPassword, type Api } from './helpers.ts';

let running: Running;
let api: Api;
let config: Config;
let pages: http.Server;
let site = '';
let hits = 0; // requests received by the local test website
let adminToken = '';
let memberToken = '';
let general = 0;

const PAGE = `<!doctype html><html><head><title>Fallback title</title>
<meta property="og:title" content="Release notes &amp; fixes">
<meta property="og:description" content="Everything that changed in version 1.4.">
<meta property="og:site_name" content="Sunbird Blog">
<meta property="og:image" content="https://images.example.com/cover.png">
</head><body>Hello</body></html>`;
const PREVIEW = { title: 'Release notes & fixes', description: 'Everything that changed in version 1.4.', siteName: 'Sunbird Blog', image: 'https://images.example.com/cover.png' };

beforeAll(async () => {
  // A tiny website on this computer for the preview fetcher to read.
  pages = http.createServer((req, res) => {
    hits += 1;
    const path = (req.url ?? '').split('?')[0];
    if (path === '/page') res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE);
    else if (path === '/redirect') res.writeHead(302, { location: '/page' }).end();
    else if (path === '/loop') res.writeHead(302, { location: '/loop' }).end();
    else if (path === '/big') res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE + ' '.repeat(700 * 1024));
    else if (path === '/notes.txt') res.writeHead(200, { 'content-type': 'text/plain' }).end('<title>Not a web page</title>');
    else res.writeHead(404, { 'content-type': 'text/html' }).end('<title>Missing</title>');
  });
  await new Promise<void>((resolve) => pages.listen(0, '127.0.0.1', () => resolve()));
  site = `http://127.0.0.1:${(pages.address() as AddressInfo).port}`;

  config = loadConfig({
    NODE_ENV: 'test',
    PORT: '0',
    DATABASE_URL: DATABASE_URL_2,
    JWT_SECRET: testPassword(),
    DEMO_MODE: 'false',
    FAST_PASSWORD_HASH: 'true',
    LINK_PREVIEW_ALLOW_PRIVATE: 'true', // lets the fetcher reach the test website on 127.0.0.1
    LOG_REQUESTS: 'false',
  });
  running = await start(config, () => undefined);
  api = makeApi(`http://127.0.0.1:${running.port}`);
});

afterAll(async () => {
  await running?.close();
  await new Promise<void>((resolve) => pages.close(() => resolve()));
});

describe('a new workspace without demo data', () => {
  it('starts with the two default channels and no demo logins', async () => {
    const config = (await api.get('/api/config')).body;
    expect(config.workspace.demoMode).toBe(false);
    expect(config.demoLogins).toEqual([]);
  });

  it('makes the first person to sign up the admin, and everyone after that a member', async () => {
    const first = await api.post('/api/auth/signup', null, { name: 'Asha Verma', email: 'asha@example.org', password: testPassword() });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.user).toMatchObject({ role: 'admin', handle: 'asha', isDemo: false });
    const second = await api.post('/api/auth/signup', null, { name: 'Ben Okoro', email: 'ben@example.org', password: testPassword() });
    expect(second.body.user.role).toBe('member');
    adminToken = first.body.token;
    memberToken = second.body.token;

    const boot = (await api.get('/api/bootstrap', memberToken)).body;
    expect(boot.channels.map((c: { name: string }) => c.name)).toEqual(['general', 'announcements']);
    expect(boot.memberships).toHaveLength(2);
    expect(boot.users).toHaveLength(2);
    general = boot.channels[0].id;
    expect((await api.post(`/api/channels/${boot.channels[1].id}/messages`, memberToken, { body: 'hello' })).status).toBe(403); // announcements: admins only

    // Without demo mode, admins see real email addresses and there is no demo reset.
    const users = (await api.get('/api/admin/users', adminToken)).body.users;
    expect(users.map((u: { email: string }) => u.email).sort()).toEqual(['asha@example.org', 'ben@example.org']);
    expect((await api.post('/api/admin/demo/reset', adminToken)).status).toBe(404);
  });
});

describe('link previews', () => {
  it('reads the title, description and picture of a page, following redirects', async () => {
    expect(await fetchPreview(`${site}/page`, true)).toEqual(PREVIEW);
    expect(await fetchPreview(`${site}/redirect`, true)).toEqual(PREVIEW);
    expect(await fetchPreview(`${site}/big`, true)).toEqual(PREVIEW); // only the first 512 KB are read
  });

  it('gives no preview for things that are not web pages', async () => {
    expect(await fetchPreview(`${site}/notes.txt`, true)).toBeNull();
    expect(await fetchPreview(`${site}/missing`, true)).toBeNull();
    expect(await fetchPreview(`${site}/loop`, true)).toBeNull(); // a redirect that never ends
  });

  it('never fetches private or internal addresses', async () => {
    const before = hits;
    expect(await fetchPreview(`${site}/page`)).toBeNull();
    expect(hits).toBe(before); // refused before any request was sent
    const refused = [
      'http://localhost/',
      'http://127.0.0.1/',
      'http://127.1/',
      'http://2130706433/',
      'http://0x7f000001/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/',
      'http://192.168.1.1/admin',
      'http://printer/',
      'http://intranet.corp/',
      'http://service.internal/',
      'ftp://example.com/file',
      'file:///etc/passwd',
      `http://user:${testPassword()}@8.8.8.8/`,
      'http://8.8.8.8:8080/',
      'not a url',
    ];
    for (const url of refused) expect(await resolveTarget(url), url).toBeNull();
    expect(await resolveTarget('https://93.184.216.34/page')).toMatchObject({ address: '93.184.216.34', family: 4 });
  });

  it('adds a preview to a message shortly after it is posted, and reuses it for the next one', async () => {
    const socket = await Socket.open(running.port, memberToken);
    const url = `${site}/page`;
    const sent = await api.post(`/api/channels/${general}/messages`, adminToken, { body: `Have a look: ${url}` });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.message.previews).toEqual([]);
    const id = sent.body.message.id;
    const updated = await socket.wait('message.updated', (e) => e.message.id === id && e.message.previews.length === 1);
    expect(updated.message.previews[0]).toEqual({ url, ...PREVIEW });
    expect(updated.message.editedAt).toBeNull(); // adding a preview is not an edit
    expect((await api.get(`/api/messages/${id}`, memberToken)).body.message.previews).toHaveLength(1);

    const fetched = hits;
    const again = await api.post(`/api/channels/${general}/messages`, adminToken, { body: `The same link again ${url}` });
    await socket.wait('message.updated', (e) => e.message.id === again.body.message.id && e.message.previews.length === 1);
    expect(hits).toBe(fetched); // answered from the cache, the website was not asked again

    // The author can remove a preview; editing the link out of a message removes it too.
    expect((await api.del(`/api/messages/${id}/previews`, memberToken)).status).toBe(403);
    expect((await api.del(`/api/messages/${id}/previews`, adminToken)).body.message.previews).toEqual([]);
    const edited = await api.patch(`/api/messages/${again.body.message.id}`, adminToken, { body: 'No link any more' });
    expect(edited.body.message.previews).toEqual([]);
    socket.close();
  });
});

describe('a scheduled message that comes due while the server is stopped', () => {
  it('is sent as soon as the server starts again', async () => {
    const body = 'Sent after the server woke up';
    const item = (await api.post('/api/scheduled', memberToken, { channelId: general, body, sendAt: new Date(Date.now() + 3600_000).toISOString() })).body.item;
    expect(item.status).toBe('pending');
    // Its time passes without the running server noticing (as if the host had put the server to sleep) ...
    await db.query(`update scheduled_messages set send_at = now() - interval '5 minutes' where id = $1`, [item.id]);
    // ... and then the server is stopped and started again, which is what a free host does on the next visit.
    await running.close();
    running = await start(config, () => undefined);
    api = makeApi(`http://127.0.0.1:${running.port}`);

    let sent: { id: number; userId: number } | undefined;
    const deadline = Date.now() + 5000;
    while (!sent && Date.now() < deadline) {
      const page = (await api.get(`/api/channels/${general}/messages?limit=5`, memberToken)).body;
      sent = page.messages.find((m: { body: string }) => m.body === body);
      if (!sent) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(sent, 'the overdue message should have been sent at start-up').toBeTruthy();
    const mine = (await api.get('/api/scheduled', memberToken)).body.items;
    expect(mine.find((s: { id: number }) => s.id === item.id)).toMatchObject({ status: 'sent', sentMessageId: sent?.id });
    expect((await api.get('/api/auth/me', adminToken)).status).toBe(200); // people stay signed in across a restart
  });
});

describe('a scheduled message whose due time is passed by a jump of the clock', () => {
  // This is how a suspended machine looks to a timer that does not count the suspended time: the wall
  // clock is suddenly later, but no timer has run out. The jump is simulated with a clock that can be
  // moved forward. (It does not reproduce a real sleep of this computer.)
  let ahead = 0;
  const now = () => Date.now() + ahead;
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const schedule = async (body: string): Promise<number> => {
    const r = await api.post('/api/scheduled', memberToken, { channelId: general, body, sendAt: new Date(Date.now() + 3600_000).toISOString() });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.item.id;
  };
  const statusOf = async (id: number): Promise<string> => (await api.get('/api/scheduled', memberToken)).body.items.find((s: { id: number }) => s.id === id)?.status;
  let controlId = 0;

  afterAll(() => {
    ahead = 0;
    stopScheduler();
    startScheduler(); // back to the normal settings for the tests that follow
  });

  it('is not noticed by one long timer alone (control: the simulated jump really is invisible to timers)', async () => {
    stopScheduler();
    startScheduler({ heartbeatMs: 24 * 3600_000, now }); // one long timer, no regular look at the clock
    controlId = await schedule('Control: due in one hour');
    await pause(200); // the scheduler sets its one-hour timer
    ahead = 2 * 3600_000; // "two hours later": the clock moved on, the timer did not
    await pause(500);
    expect(await statusOf(controlId)).toBe('pending'); // an hour overdue and still not sent
  });

  it('is noticed by the regular look at the clock, and the message is sent once', async () => {
    stopScheduler();
    ahead = 0;
    startScheduler({ heartbeatMs: 40, now });
    const id = await schedule('Due in one hour');
    await pause(400);
    expect(await statusOf(id)).toBe('pending'); // not due yet, so nothing is sent early
    expect(await statusOf(controlId)).toBe('pending');

    const jumped = Date.now();
    ahead = 2 * 3600_000;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && ((await statusOf(id)) !== 'sent' || (await statusOf(controlId)) !== 'sent')) await pause(20);
    expect(await statusOf(id)).toBe('sent');
    expect(await statusOf(controlId)).toBe('sent');
    expect(Date.now() - jumped).toBeLessThan(2000);
    const page = (await api.get(`/api/channels/${general}/messages?limit=5`, memberToken)).body.messages;
    expect(page.filter((m: { body: string }) => m.body === 'Due in one hour')).toHaveLength(1); // sent once, not twice
  });
});

describe('rate limits', () => {
  // Keep this test last: afterwards this address is locked out of sign-in for 15 minutes.
  it('blocks sign-in after ten failed attempts from the same address', async () => {
    const wrong = { email: 'asha@example.org', password: testPassword() };
    for (let i = 0; i < 10; i++) expect((await api.post('/api/auth/login', null, wrong)).status).toBe(401);
    const blocked = await api.post('/api/auth/login', null, wrong);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('rate_limited');
    expect(blocked.body.error.message).toMatch(/15 minutes/);
    // People who are already signed in are not affected.
    expect((await api.get('/api/auth/me', adminToken)).status).toBe(200);
  });
});
