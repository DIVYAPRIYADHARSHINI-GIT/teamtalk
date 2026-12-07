// Availability integration tests on their own PostgreSQL database. The parent mounts presenceRoutes.
// No external services: use the legacy demo seed, generated credentials, HTTP and authenticated WS.
// Never pass credentials, tokens, whole auth/bootstrap responses, or database errors to matchers.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Availability, DemoLoginDto, UserDto } from '../src/api.ts';
import { start, type Running } from '../src/app.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { db } from '../src/db.ts';
import { PRESENCE_DATABASE_URL, makeApi, Socket, testPassword, type Api } from './helpers.ts';

const MODES: Availability[] = ['available', 'away', 'dnd', 'in_meeting'];
type Account = { id: number; token: string; email: string; password: string };
let running: Running;
let config: Config;
let api: Api;
let actor: Account;
let peer: Account;

async function login(credentials: Pick<DemoLoginDto, 'email' | 'password'>): Promise<Account> {
  const { email, password } = credentials;
  const reply = await api.post('/api/auth/login', null, { email, password });
  expect(reply.status).toBe(200);
  expect(typeof reply.body.token === 'string' && reply.body.token.length > 0).toBe(true);
  return { email, password, id: reply.body.user.id, token: reply.body.token };
}

async function availabilityOf(account: Account): Promise<Availability> {
  const reply = await api.get('/api/auth/me', account.token);
  expect(reply.status).toBe(200);
  return reply.body.user.availability;
}

beforeAll(async () => {
  // Explicit environment: do not inherit a real mailbox, call service, or deployment credentials.
  config = loadConfig({
    NODE_ENV: 'test', PORT: '0', LISTEN_HOST: '127.0.0.1',
    DATABASE_URL: PRESENCE_DATABASE_URL, JWT_SECRET: testPassword(),
    DEMO_MODE: 'true', SEED_DEMO: 'true', EMPLOYEE_AUTH: 'false', EMAIL_PROVIDER: 'disabled',
    CALLS_ENABLED: 'false', CALL_STUN_URLS: '', CALL_TURN_URLS: '',
    RATE_LIMITS: 'false', FAST_PASSWORD_HASH: 'true', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false',
  });
  running = await start(config, () => undefined);
  api = makeApi(`http://127.0.0.1:${running.port}`);
  const reply = await api.get('/api/config');
  expect(reply.status).toBe(200);
  const members = (reply.body.demoLogins as DemoLoginDto[]).filter((user) => user.role === 'member');
  expect(members.length >= 2).toBe(true);
  actor = await login(members[0]!);
  peer = await login(members[1]!);
});

afterAll(async () => {
  await running?.close();
});

describe('chosen availability stays separate from live connectivity', () => {
  it('defaults seeded users to available without creating an online connection', async () => {
    const reply = await api.get('/api/bootstrap', actor.token);
    expect(reply.status).toBe(200);
    expect(reply.body.me.availability).toBe('available');
    expect((reply.body.users as UserDto[]).every((user) => user.availability === 'available')).toBe(true);
    expect(reply.body.online.includes(actor.id)).toBe(false);
    expect(running.hub.isOnline(actor.id)).toBe(false);
    const row = await db.one<{ availability: Availability }>('select availability from users where id = $1', [actor.id]);
    expect(row?.availability).toBe('available');
  });

  it.each(MODES)('stores %s for the actor only, leaving profile and scheduled DND hours untouched', async (availability) => {
    const before = await api.get('/api/auth/me', actor.token);
    const otherBefore = await api.get('/api/auth/me', peer.token);
    expect(before.status).toBe(200);
    expect(otherBefore.status).toBe(200);
    const reply = await api.put('/api/me/availability', actor.token, { availability });
    expect(reply.status).toBe(200);
    expect(reply.body.user.id === actor.id).toBe(true);
    expect(reply.body.user.availability).toBe(availability);
    // Full-object comparisons are booleans so an unexpected auth field cannot leak on failure.
    expect(JSON.stringify(reply.body.user) === JSON.stringify({ ...before.body.user, availability })).toBe(true);
    expect('online' in reply.body.user).toBe(false);
    const otherAfter = await api.get('/api/auth/me', peer.token);
    expect(otherAfter.status).toBe(200);
    expect(JSON.stringify(otherAfter.body.user) === JSON.stringify(otherBefore.body.user)).toBe(true);
    expect(await availabilityOf(actor)).toBe(availability);
    const row = await db.one<{ availability: Availability }>('select availability from users where id = $1', [actor.id]);
    expect(row?.availability).toBe(availability);
    expect(running.hub.isOnline(actor.id)).toBe(false);
  });

  it.each([
    { label: 'offline', body: { availability: 'offline' } },
    { label: 'unknown', body: { availability: 'unknown' } },
    { label: 'wrong case', body: { availability: 'Available' } },
    { label: 'empty string', body: { availability: '' } },
    { label: 'null', body: { availability: null } },
    { label: 'number', body: { availability: 1 } },
    { label: 'array', body: { availability: ['available'] } },
    { label: 'missing value', body: {} },
  ])('rejects $label rather than storing or forging presence', async ({ body }) => {
    const before = await availabilityOf(actor);
    const otherBefore = await availabilityOf(peer);
    const reply = await api.put('/api/me/availability', actor.token, body);
    expect(reply.status).toBe(400);
    expect(reply.body.error?.code).toBe('validation');
    expect(await availabilityOf(actor)).toBe(before);
    expect(await availabilityOf(peer)).toBe(otherBefore);
    expect(running.hub.isOnline(actor.id)).toBe(false);
  });

  it('rejects attempts to target another account or write connectivity/private settings', async () => {
    const before = await availabilityOf(actor);
    const otherBefore = await availabilityOf(peer);
    for (const extra of [
      { userId: peer.id }, { id: peer.id }, { online: true }, { online: false },
      { isActive: false }, { name: 'Changed name' }, { dndEnabled: true },
    ]) {
      const reply = await api.put('/api/me/availability', actor.token, { availability: 'away', ...extra });
      expect(reply.status).toBe(400);
      expect(reply.body.error?.code).toBe('validation');
    }
    expect(await availabilityOf(actor)).toBe(before);
    expect(await availabilityOf(peer)).toBe(otherBefore);
    expect(running.hub.isOnline(actor.id)).toBe(false);
  });

  it('requires authentication, including for invalid requests', async () => {
    const before = await availabilityOf(actor);
    for (const token of [null, testPassword()]) {
      for (const availability of ['available', 'offline']) {
        const reply = await api.put('/api/me/availability', token, { availability });
        expect(reply.status).toBe(401);
      }
    }
    expect(await availabilityOf(actor)).toBe(before);
  });

  it('also constrains the database to the four non-null choices', async () => {
    const before = await availabilityOf(actor);
    for (const [value, expectedCode] of [['offline', '23514'], [null, '23502']] as const) {
      let code: unknown;
      try { await db.query('update users set availability = $2 where id = $1', [actor.id, value]); }
      catch (error) { code = (error as { code?: unknown }).code; }
      expect(code === expectedCode).toBe(true);
    }
    expect(await availabilityOf(actor)).toBe(before);
  });

  it('permits shared demo availability without relaxing profile/password protection', async () => {
    expect((await api.put('/api/me/availability', actor.token, { availability: 'away' })).status).toBe(200);
    expect((await api.patch('/api/me', actor.token, { name: 'Not a profile change' })).status).toBe(403);
    expect((await api.post('/api/auth/password', actor.token, { currentPassword: actor.password, newPassword: testPassword() })).status).toBe(403);
  });

  it('broadcasts the public user.updated event to authenticated users, including the actor', async () => {
    const ownSocket = await Socket.open(running.port, actor.token);
    const peerSocket = await Socket.open(running.port, peer.token);
    const anonymous = new Socket(running.port);
    try {
      await anonymous.opened;
      await ownSocket.sync();
      await peerSocket.sync();
      const presenceCount = peerSocket.all('presence').length;
      expect((await api.put('/api/me/availability', actor.token, { availability: 'dnd' })).status).toBe(200);
      for (const socket of [ownSocket, peerSocket]) {
        const event = await socket.wait('user.updated', (e) => e.user.id === actor.id && e.user.availability === 'dnd');
        expect(event.user.availability).toBe('dnd');
        for (const key of ['email', 'settings', 'password_hash', 'token', 'online']) expect(key in event.user).toBe(false);
      }
      await peerSocket.sync();
      expect(peerSocket.all('presence').length).toBe(presenceCount);
      expect(running.hub.isOnline(actor.id)).toBe(true);
      // A forbidden ping closes the unauthenticated connection AFTER any queued frames. This is
      // a deterministic fence: an accidentally broadcast update cannot hide behind a timing guess.
      anonymous.send({ t: 'ping' });
      expect(await anonymous.waitClosed()).toBe(4401);
      expect(anonymous.all('user.updated').length).toBe(0);
    } finally {
      ownSocket.close();
      peerSocket.close();
      anonymous.close();
    }
  });

  it('keeps Available offline after a real socket disconnect, and sends no fake online event', async () => {
    const ownSocket = await Socket.open(running.port, actor.token);
    const peerSocket = await Socket.open(running.port, peer.token);
    try {
      expect((await api.put('/api/me/availability', actor.token, { availability: 'dnd' })).status).toBe(200);
      ownSocket.close();
      await ownSocket.waitClosed();
      await peerSocket.wait('presence', (event) => event.userId === actor.id && !event.online, 8000);
      expect(await availabilityOf(actor)).toBe('dnd');
      const eventCount = peerSocket.events.length;
      expect((await api.put('/api/me/availability', actor.token, { availability: 'available' })).status).toBe(200);
      await peerSocket.wait('user.updated', (event) => event.user.id === actor.id && event.user.availability === 'available');
      await peerSocket.sync();
      expect(running.hub.isOnline(actor.id)).toBe(false);
      expect(peerSocket.events.slice(eventCount).some((event) => event.t === 'presence' && event.userId === actor.id && event.online)).toBe(false);
      const boot = await api.get('/api/bootstrap', peer.token);
      expect(boot.status).toBe(200);
      expect(boot.body.online.includes(actor.id)).toBe(false);
    } finally {
      ownSocket.close();
      peerSocket.close();
    }
  });

  it('continues delivering chat messages to a user who chose Do not disturb', async () => {
    const ownSocket = await Socket.open(running.port, actor.token);
    try {
      expect((await api.put('/api/me/availability', actor.token, { availability: 'dnd' })).status).toBe(200);
      const boot = await api.get('/api/bootstrap', actor.token);
      expect(boot.status).toBe(200);
      const direct = boot.body.channels.find((channel: { kind: string; memberIds: number[] | null }) => channel.kind === 'dm' && channel.memberIds?.includes(actor.id) && channel.memberIds.includes(peer.id));
      expect(Boolean(direct)).toBe(true);
      const sent = await api.post(`/api/channels/${direct.id}/messages`, peer.token, { body: 'Availability must not discard this chat message.' });
      expect(sent.status).toBe(201);
      const event = await ownSocket.wait('message.created', (e) => e.message.id === sent.body.message.id);
      expect(event.message.body).toBe('Availability must not discard this chat message.');
    } finally {
      ownSocket.close();
    }
  });

  it('persists both users’ independent choices across a server restart and a fresh login', async () => {
    expect((await api.put('/api/me/availability', actor.token, { availability: 'in_meeting' })).status).toBe(200);
    expect((await api.put('/api/me/availability', peer.token, { availability: 'away' })).status).toBe(200);
    await running.close();
    running = await start(config, () => undefined);
    api = makeApi(`http://127.0.0.1:${running.port}`);
    expect(await availabilityOf(actor)).toBe('in_meeting');
    expect(await availabilityOf(peer)).toBe('away');
    const fresh = await login(actor);
    expect(fresh.id === actor.id).toBe(true);
    expect(await availabilityOf(fresh)).toBe('in_meeting');
    const boot = await api.get('/api/bootstrap', fresh.token);
    expect(boot.status).toBe(200);
    expect(boot.body.me.availability).toBe('in_meeting');
    expect((boot.body.users as UserDto[]).find((user) => user.id === peer.id)?.availability).toBe('away');
    expect(boot.body.online.includes(actor.id)).toBe(false);
    expect(running.hub.isOnline(actor.id)).toBe(false);
  });
});
