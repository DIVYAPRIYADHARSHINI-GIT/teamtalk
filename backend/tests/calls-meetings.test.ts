// Isolated real PostgreSQL + HTTP/WebSocket coverage, NOT a browser/media or TURN connectivity test.
// Integration prerequisite (owned by the parent): app.start mounts callRoutes()/meetingRoutes(),
// awaits startCallMaintenance() before listening, and awaits stopCallMaintenance() before DB shutdown.
// No alternate test-only router/server, providers, demo reset, deletion, or persisted test credentials.
// Only global-setup.ts owns the disposable database. All passwords/tokens/relay credentials are generated
// in memory; assertions never pass them (or signaling payloads) to a failure formatter.
import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CallDto, CallKind, CallSignalDto, MeetingDto } from '../src/api.ts';
import { start, type Running } from '../src/app.ts';
import { hashPassword } from '../src/auth/password.ts';
import { authenticate, createSession } from '../src/auth/tokens.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { db, tx } from '../src/db.ts';
import { CALL_CONNECT_SECONDS, CALL_LEASE_SECONDS, CALL_RING_SECONDS, expireCalls, startCallMaintenance, stopCallMaintenance } from '../src/services/calls.ts';
import { assertMeetingJoin, escapeCalendarText, foldCalendarLine } from '../src/services/meetings.ts';
import type { AuthUser } from '../src/types.ts';
import { CALLS_DATABASE_URL, makeApi, Socket, testPassword, type Api, type Reply } from './helpers.ts';

type Person = { id: number; token: string; auth: AuthUser };
let running: Running;
let api: Api;
let config: Config;
let a: Person;
let b: Person;
let outsider: Person;
let admin: Person;
let ab = 0;
let ac = 0;
let bc = 0;
let group = 0;
let general = 0;
let personNumber = 0;
const people = new Map<number, Person>();
const sockets = new Map<number, Socket>();
const extraSockets: Socket[] = [];
const ownedCalls = new Set<string>();
const APP_URL = 'https://app.company.test';
const SDP = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=TeamTalk synthetic fixture\r\nt=0 0\r\n';
const ICE: CallSignalDto = { type: 'candidate', candidate: { candidate: 'candidate:1 1 UDP 2122260223 192.0.2.1 49152 typ host', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'fixture' } };

function status(reply: Reply, expected: number): void { expect(reply.status).toBe(expected); }
async function person(role: 'member' | 'admin' = 'member'): Promise<Person> {
  const n = ++personNumber;
  // Seed already-verified fixture accounts, without depending on the separately owned OTP flow.
  const row = await db.one<{ id: number }>(
    `insert into users (email, handle, name, role, password_hash, email_verified_at)
     values ($1, $2, $3, $4, $5, now()) returning id`,
    [`calls-person-${n}@company.test`, `callsperson${n}`, `Calls Person ${n}`, role, await hashPassword(testPassword())],
  );
  if (!row) throw new Error('Could not create a calls fixture account.');
  await db.query('insert into channel_members (channel_id, user_id) select id, $1 from channels where is_default on conflict do nothing', [row.id]);
  const session = await createSession(row.id, 'calls integration fixture');
  const auth = await authenticate(session.token);
  if (!auth) throw new Error('Could not authenticate a verified calls fixture.');
  const result = { id: row.id, token: session.token, auth };
  people.set(row.id, result);
  return result;
}
async function dm(owner: Person, ...invited: Person[]): Promise<number> {
  const reply = await api.post('/api/dms', owner.token, { userIds: invited.map((p) => p.id) });
  status(reply, 200);
  return reply.body.channel.id;
}
async function extraSocket(who: Person): Promise<Socket> {
  const socket = await Socket.open(running.port, who.token);
  extraSockets.push(socket);
  return socket;
}
async function ring(caller = a, channelId = ab, input: { kind?: CallKind; meetingId?: string } = {}): Promise<CallDto> {
  const reply = await api.post('/api/calls', caller.token, { channelId, kind: 'voice', clientId: randomUUID(), ...input });
  status(reply, 201);
  const call: CallDto = reply.body.call;
  ownedCalls.add(call.id);
  return call;
}
async function accept(call: CallDto): Promise<CallDto> {
  const reply = await api.post(`/api/calls/${call.id}/accept`, people.get(call.calleeId)!.token, { clientId: randomUUID() });
  status(reply, 200);
  return reply.body.call;
}
async function active(caller = a, channelId = ab): Promise<CallDto> {
  const call = await accept(await ring(caller, channelId));
  const first = await api.post(`/api/calls/${call.id}/connected`, caller.token, { clientId: call.callerClientId });
  status(first, 200);
  const second = await api.post(`/api/calls/${call.id}/connected`, people.get(call.calleeId)!.token, { clientId: call.calleeClientId });
  status(second, 200);
  return second.body.call;
}
async function hangup(call: CallDto): Promise<CallDto> {
  const reply = await api.post(`/api/calls/${call.id}/end`, people.get(call.callerId)!.token, { clientId: call.callerClientId });
  status(reply, 200);
  return reply.body.call;
}
async function sendSignal(call: CallDto, sender: Person, payload: CallSignalDto, signalId: string = randomUUID(), clientId?: string): Promise<Reply> {
  return api.post(`/api/calls/${call.id}/signal`, sender.token, {
    clientId: clientId ?? (sender.id === call.callerId ? call.callerClientId : call.calleeClientId), signalId, payload,
  });
}
function schedule(channelId = ab, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    channelId, title: 'Project check-in', kind: 'video',
    startsAt: new Date(Date.now() + 10 * 60_000).toISOString(), endsAt: new Date(Date.now() + 40 * 60_000).toISOString(),
    timeZone: 'Asia/Kolkata', ...patch,
  };
}
async function invite(owner = a, channelId = ab, patch: Record<string, unknown> = {}): Promise<MeetingDto> {
  const reply = await api.post('/api/meetings', owner.token, schedule(channelId, patch));
  status(reply, 201);
  return reply.body.meeting;
}
async function count(table: 'calls' | 'meetings'): Promise<number> {
  return (await db.one<{ n: number }>(`select count(*) as n from ${table}`))!.n;
}
async function syncSockets(): Promise<void> { await Promise.all([...sockets.values()].map((socket) => socket.sync())); }

beforeAll(async () => {
  config = loadConfig({
    NODE_ENV: 'test', PORT: '0', LISTEN_HOST: '127.0.0.1', DATABASE_URL: CALLS_DATABASE_URL, JWT_SECRET: testPassword(),
    EMPLOYEE_AUTH: 'true', ALLOWED_EMAIL_DOMAINS: 'company.test', INITIAL_ADMIN_EMAIL: 'calls-admin@company.test',
    PUBLIC_APP_URL: APP_URL, CORS_ORIGIN: APP_URL, EMAIL_PROVIDER: 'test', EMAIL_FROM: '', RESEND_API_KEY: '',
    DEMO_MODE: 'false', SEED_DEMO: 'false', ALLOW_SIGNUP: 'false',
    CALLS_ENABLED: 'true', CALL_STUN_URLS: '', CALL_TURN_URLS: '', CALL_TURN_SHARED_SECRET: '', CALL_MAX_SECONDS: '3600',
    FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false',
  });
  running = await start(config, () => undefined);
  api = makeApi(`http://127.0.0.1:${running.port}`);
  a = await person(); b = await person(); outsider = await person(); admin = await person('admin');
  for (const who of [a, b, outsider, admin]) sockets.set(who.id, await Socket.open(running.port, who.token));
  ab = await dm(a, b); ac = await dm(a, outsider); bc = await dm(b, outsider); group = await dm(a, b, outsider);
  general = (await db.one<{ id: number }>("select id from channels where name = 'general'"))!.id;
});

afterEach(async () => {
  vi.useRealTimers();
  // Only finish call fixtures created by this test; retain all metadata for persistence assertions.
  // This is not a workspace reset and does not remove any row or file.
  if (ownedCalls.size) {
    await db.query("update calls set expires_at = $2 where id = any($1::uuid[]) and state in ('ringing', 'connecting', 'active')", [[...ownedCalls], new Date(0)]);
    await expireCalls();
    ownedCalls.clear();
  }
  for (const socket of extraSockets) socket.close();
  await Promise.all(extraSockets.map((socket) => socket.waitClosed()));
  extraSockets.length = 0;
});

afterAll(async () => { await running?.close(); });

describe('calls authentication, configuration and eligibility', () => {
  it('requires authentication on every new endpoint', async () => {
    const id = randomUUID();
    for (const path of ['/api/calls/config', '/api/calls/current', `/api/calls/${id}`, '/api/meetings', `/api/meetings/${id}/calendar`]) {
      status(await api.get(path), 401);
    }
    status(await api.post('/api/calls', null, { channelId: ab, kind: 'voice', clientId: randomUUID() }), 401);
    for (const action of ['accept', 'decline', 'end', 'connected', 'heartbeat', 'signal']) {
      status(await api.post(`/api/calls/${id}/${action}`, null, { clientId: randomUUID(), signalId: randomUUID(), payload: ICE }), 401);
    }
    status(await api.post('/api/meetings', null, schedule()), 401);
    status(await api.patch(`/api/meetings/${id}`, null, { title: 'Changed title' }), 401);
    status(await api.post(`/api/meetings/${id}/cancel`), 401);
  });

  it('reports no relay without configuration and derives short-lived TURN credentials without exposing the shared secret', async () => {
    const plain = await api.get('/api/calls/config', a.token);
    status(plain, 200);
    expect(plain.body).toEqual({ enabled: true, iceServers: [], relayConfigured: false, ringSeconds: 45, maxCallSeconds: 3600 });
    expect(plain.headers.get('cache-control')).toBe('no-store');
    const previous = config.calling;
    const sharedSecret = testPassword();
    config.calling = { ...previous, turnUrls: ['turn:relay.invalid:3478'], turnSharedSecret: sharedSecret };
    try {
      const reply = await api.get('/api/calls/config', b.token);
      status(reply, 200);
      expect(reply.body.relayConfigured).toBe(true);
      const turn = reply.body.iceServers[0] as { urls: string[]; username: string; credential: string };
      expect(turn.urls).toEqual(['turn:relay.invalid:3478']);
      const [expiry, userId] = turn.username.split(':');
      const remaining = Number(expiry) - Math.floor(Date.now() / 1000);
      // One-hour calls need credentials that also cover connection setup, not expiry mid-call.
      expect(remaining >= 3600 + 120 && remaining <= 3600 + 600).toBe(true);
      expect(userId === String(b.id)).toBe(true);
      expect(turn.credential === createHmac('sha1', sharedSecret).update(turn.username).digest('base64')).toBe(true);
      expect(JSON.stringify(reply.body).includes(sharedSecret)).toBe(false);
      expect(reply.headers.get('cache-control')).toBe('no-store');
    } finally { config.calling = previous; }
  });

  it('covers the configured four-hour call plus setup margin with bounded relay credentials', async () => {
    const previous = config.calling;
    config.calling = { ...previous, maxSeconds: 14_400, turnUrls: ['turn:relay.invalid:3478'], turnSharedSecret: testPassword() };
    try {
      const reply = await api.get('/api/calls/config', a.token);
      status(reply, 200);
      const remaining = Number(reply.body.iceServers[0].username.split(':')[0]) - Math.floor(Date.now() / 1000);
      expect(remaining >= 14_400 + 120 && remaining <= 14_400 + 600).toBe(true);
      expect(reply.body.maxCallSeconds).toBe(14_400);
    } finally { config.calling = previous; }
  });

  it('honors the calls-enabled switch without creating a fake ringing record', async () => {
    const before = await count('calls');
    config.calling.enabled = false;
    try {
      expect((await api.get('/api/calls/config', a.token)).body.enabled).toBe(false);
      const reply = await api.post('/api/calls', a.token, { channelId: ab, kind: 'video', clientId: randomUUID() });
      status(reply, 403);
      expect(reply.body.error.code).toBe('calling_disabled');
      expect(await count('calls')).toBe(before);
    } finally { config.calling.enabled = true; }
  });

  it('refuses offline callers and callees honestly without inserting a call', async () => {
    const offline = await person();
    const channelId = await dm(a, offline);
    const before = await count('calls');
    const toOffline = await api.post('/api/calls', a.token, { channelId, kind: 'voice', clientId: randomUUID() });
    status(toOffline, 409);
    expect(toOffline.body.error.code).toBe('callee_offline');
    const fromOffline = await api.post('/api/calls', offline.token, { channelId, kind: 'voice', clientId: randomUUID() });
    status(fromOffline, 409);
    expect(fromOffline.body.error.code).toBe('caller_offline');
    expect(await count('calls')).toBe(before);
  });

  it.each(['dnd', 'in_meeting'])('reports busy when the callee is %s', async (availability) => {
    const before = await count('calls');
    await db.query('update users set availability = $2 where id = $1', [b.id, availability]);
    try {
      const reply = await api.post('/api/calls', a.token, { channelId: ab, kind: 'voice', clientId: randomUUID() });
      status(reply, 409);
      expect(reply.body.error.code).toBe('callee_busy');
      expect(await count('calls')).toBe(before);
    } finally { await db.query("update users set availability = 'available' where id = $1", [b.id]); }
  });

  it('permits an online Away callee, without changing their saved availability', async () => {
    await db.query("update users set availability = 'away' where id = $1", [b.id]);
    try {
      const call = await ring();
      expect(call.state).toBe('ringing');
      await hangup(call);
      expect((await db.one<{ availability: string }>('select availability from users where id = $1', [b.id]))!.availability).toBe('away');
    } finally { await db.query("update users set availability = 'available' where id = $1", [b.id]); }
  });

  it('never allows group/public-channel calls, outsider/admin overrides, or an arbitrary target field', async () => {
    for (const channelId of [general, group]) {
      status(await api.post('/api/calls', a.token, { channelId, kind: 'voice', clientId: randomUUID() }), 400);
      status(await api.post('/api/meetings', a.token, schedule(channelId)), 400);
    }
    for (const who of [outsider, admin]) {
      status(await api.post('/api/calls', who.token, { channelId: ab, kind: 'video', clientId: randomUUID() }), 404);
      status(await api.post('/api/meetings', who.token, schedule(ab)), 404);
    }
    status(await api.post('/api/calls', a.token, { channelId: ab, calleeId: outsider.id, kind: 'voice', clientId: randomUUID() }), 400);
    status(await api.post('/api/meetings', a.token, schedule(ab, { participantIds: [a.id, outsider.id] })), 400);
    const target = await person();
    const malformedDm = await dm(a, target);
    await db.query('insert into channel_members (channel_id, user_id) values ($1, $2)', [malformedDm, outsider.id]);
    status(await api.post('/api/calls', a.token, { channelId: malformedDm, kind: 'voice', clientId: randomUUID() }), 403);
    status(await api.post('/api/meetings', a.token, schedule(malformedDm)), 403);
  });

  it.each([
    { label: 'unverified', sql: 'email_verified_at = null' },
    { label: 'a demo account', sql: 'is_demo = true' },
    { label: 'outside the employee allowlist', sql: "email = 'calls-ineligible@outside.test'" },
    { label: 'deactivated', sql: 'is_active = false' },
  ])('refuses a target that is $label, and rechecks cached actor access', async ({ sql }) => {
    const target = await person();
    const channelId = await dm(a, target);
    await extraSocket(target);
    status(await api.get('/api/calls/config', target.token), 200); // warm the normal authentication cache
    await db.query(`update users set ${sql} where id = $1`, [target.id]);
    status(await api.post('/api/calls', a.token, { channelId, kind: 'voice', clientId: randomUUID() }), 403);
    status(await api.post('/api/meetings', a.token, schedule(channelId)), 403);
    status(await api.get('/api/calls/config', target.token), 401);
    status(await api.get('/api/meetings', target.token), 401);
  });
});

describe('atomic calls, tab ownership and signaling privacy', () => {
  it('returns the same current call to both participants, not outsiders, and notifies only the two users', async () => {
    const call = await ring();
    expect(call.state).toBe('ringing');
    expect(call.calleeClientId).toBeNull();
    expect(call.startedAt).toBeNull();
    expect(call.answeredAt).toBeNull();
    expect(Date.parse(call.expiresAt) - Date.parse(call.createdAt)).toBe(CALL_RING_SECONDS * 1000);
    expect((await api.get('/api/calls/current', a.token)).body.call).toEqual(call);
    expect((await api.get('/api/calls/current', b.token)).body.call).toEqual(call);
    expect((await api.get('/api/calls/current', outsider.token)).body.call).toBeNull();
    for (const who of [outsider, admin]) status(await api.get(`/api/calls/${call.id}`, who.token), 404);
    await sockets.get(a.id)!.wait('call.updated', (event) => event.call.id === call.id);
    await sockets.get(b.id)!.wait('call.updated', (event) => event.call.id === call.id);
    await syncSockets();
    for (const who of [outsider, admin]) expect(sockets.get(who.id)!.all('call.updated').filter((event) => event.call.id === call.id).length).toBe(0);
    expect(Object.keys(call).some((key) => /session|credential|secret|sdp|candidate/i.test(key))).toBe(false);
  });

  it('lets only one simultaneous same-DM call win and explains an incoming call without auto-accepting', async () => {
    const replies = await Promise.all([
      api.post('/api/calls', a.token, { channelId: ab, kind: 'voice', clientId: randomUUID() }),
      api.post('/api/calls', b.token, { channelId: ab, kind: 'voice', clientId: randomUUID() }),
    ]);
    for (const reply of replies) if (reply.status === 201) ownedCalls.add(reply.body.call.id);
    expect(replies.map((reply) => reply.status).sort()).toEqual([201, 409]);
    const call: CallDto = replies.find((reply) => reply.status === 201)!.body.call;
    const rejected = replies.find((reply) => reply.status === 409)!;
    expect(rejected.body.error.code).toBe('call_exists');
    expect(String(rejected.body.error.message).includes('incoming')).toBe(true);
    expect(call.state).toBe('ringing');
    expect(call.calleeClientId).toBeNull();
    expect((await api.get('/api/calls/current', a.token)).body.call.id).toBe(call.id);
    expect((await api.get('/api/calls/current', b.token)).body.call.id).toBe(call.id);
  });

  it('atomically prevents a user being callee in one call and caller in another', async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const replies = await Promise.all([
        api.post('/api/calls', a.token, { channelId: ab, kind: 'voice', clientId: randomUUID() }),
        api.post('/api/calls', b.token, { channelId: bc, kind: 'video', clientId: randomUUID() }),
      ]);
      for (const reply of replies) if (reply.status === 201) ownedCalls.add(reply.body.call.id);
      expect(replies.map((reply) => reply.status).sort()).toEqual([201, 409]);
      const busy = await db.one<{ n: number }>("select count(*) as n from calls where state in ('ringing', 'connecting', 'active') and (caller_id = $1 or callee_id = $1)", [b.id]);
      expect(busy!.n).toBe(1);
      await hangup(replies.find((reply) => reply.status === 201)!.body.call);
    }
  });

  it('claims the first accepting tab, permits its retries, and blocks every other tab or sign-in', async () => {
    const call = await ring();
    status(await api.post(`/api/calls/${call.id}/accept`, a.token, { clientId: call.callerClientId }), 403);
    const clients = [randomUUID(), randomUUID()];
    const replies = await Promise.all(clients.map((clientId) => api.post(`/api/calls/${call.id}/accept`, b.token, { clientId })));
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 409]);
    const accepted: CallDto = replies.find((reply) => reply.status === 200)!.body.call;
    const losingClient = clients.find((clientId) => clientId !== accepted.calleeClientId)!;
    expect(accepted.state).toBe('connecting');
    expect(Date.parse(accepted.expiresAt) - Date.parse(accepted.answeredAt!)).toBe(CALL_CONNECT_SECONDS * 1000);
    expect((await api.post(`/api/calls/${call.id}/accept`, b.token, { clientId: accepted.calleeClientId })).body.call).toEqual(accepted);
    for (const action of ['accept', 'end', 'connected', 'heartbeat']) {
      status(await api.post(`/api/calls/${call.id}/${action}`, b.token, { clientId: losingClient }), 409);
    }
    status(await sendSignal(accepted, b, { type: 'answer', sdp: SDP }, randomUUID(), losingClient), 409);
    status(await api.post(`/api/calls/${call.id}/decline`, b.token, { clientId: accepted.calleeClientId }), 409);
    status(await api.post(`/api/calls/${call.id}/end`, a.token, { clientId: randomUUID() }), 409);
    const otherSession = await createSession(b.id, 'another device');
    status(await api.post(`/api/calls/${call.id}/accept`, otherSession.token, { clientId: accepted.calleeClientId }), 403);
    const ended = await hangup(accepted);
    expect((await api.post(`/api/calls/${call.id}/accept`, b.token, { clientId: accepted.calleeClientId })).body.call).toEqual(ended);
  });

  it('relays offer/answer/candidates only to the known peer client, with concurrent signal-id retries delivered once', async () => {
    const ringing = await ring();
    status(await sendSignal(ringing, a, { type: 'offer', sdp: SDP }), 409);
    const call = await accept(ringing);
    const bOtherTab = await extraSocket(b);
    const offer: CallSignalDto = { type: 'offer', sdp: SDP };
    const offerId = randomUUID();
    const retries = await Promise.all([sendSignal(call, a, offer, offerId), sendSignal(call, a, offer, offerId)]);
    for (const reply of retries) status(reply, 204);
    status(await sendSignal(call, a, offer, offerId.toUpperCase()), 204); // UUID case does not create another signal
    status(await sendSignal(call, b, { type: 'answer', sdp: SDP }), 204);
    status(await sendSignal(call, a, ICE), 204);
    status(await sendSignal(call, b, ICE), 204);
    status(await sendSignal(call, b, offer), 403);
    status(await sendSignal(call, a, { type: 'answer', sdp: SDP }), 403);
    status(await sendSignal(call, outsider, ICE, randomUUID(), randomUUID()), 404);
    status(await sendSignal(call, admin, ICE, randomUUID(), randomUUID()), 404);
    await syncSockets(); await bOtherTab.sync();
    const receivedA = sockets.get(a.id)!.all('call.signal').filter((event) => event.callId === call.id);
    const receivedB = sockets.get(b.id)!.all('call.signal').filter((event) => event.callId === call.id);
    expect(receivedA.length).toBe(2);
    expect(receivedB.length).toBe(2);
    expect(receivedB.filter((event) => event.payload.type === 'offer').length).toBe(1);
    expect(receivedA.every((event) => event.toClientId === call.callerClientId && event.fromClientId === call.calleeClientId && event.fromUserId === b.id)).toBe(true);
    expect(receivedB.every((event) => event.toClientId === call.calleeClientId && event.fromClientId === call.callerClientId && event.fromUserId === a.id)).toBe(true);
    expect(JSON.stringify(receivedB.find((event) => event.payload.type === 'offer')!.payload) === JSON.stringify(offer)).toBe(true);
    expect(JSON.stringify(receivedA.find((event) => event.payload.type === 'candidate')!.payload) === JSON.stringify(ICE)).toBe(true);
    // The hub is user-scoped, so another tab receives only events explicitly addressed to the winner.
    expect(bOtherTab.all('call.signal').filter((event) => event.callId === call.id).every((event) => event.toClientId === call.calleeClientId)).toBe(true);
    for (const who of [outsider, admin]) expect(sockets.get(who.id)!.all('call.signal').filter((event) => event.callId === call.id).length).toBe(0);
    const metadata = await db.one<{ data: unknown }>('select to_jsonb(c) as data from calls c where id = $1', [call.id]);
    expect(JSON.stringify(metadata!.data).includes(JSON.stringify(SDP).slice(1, -1))).toBe(false);
    expect(JSON.stringify(metadata!.data).includes(ICE.candidate.candidate)).toBe(false);
    const columns = await db.many<{ column_name: string }>("select column_name from information_schema.columns where table_name = 'calls'");
    expect(columns.some((column) => /sdp|candidate|signal|credential|token|media/i.test(column.column_name))).toBe(false);
  });

  it('validates bounded signaling envelopes and never delivers rejected payloads', async () => {
    const call = await accept(await ring());
    const invalid = [
      { type: 'offer', sdp: 'x'.repeat(65_537) }, { type: 'offer', sdp: 'é'.repeat(40_000) }, { type: 'offer', sdp: 'bad\0description' },
      { type: 'candidate', candidate: { candidate: 'x'.repeat(2049), sdpMid: null, sdpMLineIndex: null } },
      { type: 'candidate', candidate: { candidate: '', sdpMid: 'x'.repeat(129), sdpMLineIndex: 0 } },
      { type: 'candidate', candidate: { candidate: '', sdpMid: null, sdpMLineIndex: -1 } },
      { type: 'candidate', candidate: { candidate: 'line\nbreak', sdpMid: null, sdpMLineIndex: null } },
      { type: 'offer', sdp: SDP, toUserId: outsider.id },
    ];
    for (const payload of invalid) status(await api.post(`/api/calls/${call.id}/signal`, a.token, { clientId: call.callerClientId, signalId: randomUUID(), payload }), 400);
    status(await api.post(`/api/calls/${call.id}/signal`, a.token, { clientId: call.callerClientId, signalId: 'not-a-uuid', payload: ICE }), 400);
    await sockets.get(b.id)!.sync();
    expect(sockets.get(b.id)!.all('call.signal').filter((event) => event.callId === call.id).length).toBe(0);
    status(await sendSignal(call, a, { type: 'candidate', candidate: { candidate: '', sdpMid: null, sdpMLineIndex: null, usernameFragment: null } }), 204);
  });

  it('enforces the 120/10s signaling rate and 256-candidate per-participant bound, even with general test rate limits disabled', async () => {
    const call = await active();
    const frozen = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] }); // network and server timers remain real; only the budget clock is deterministic
    vi.setSystemTime(frozen);
    try {
      const firstId = randomUUID();
      status(await sendSignal(call, a, ICE, firstId), 204);
      for (let i = 1; i < 120; i += 1) status(await sendSignal(call, a, ICE), 204);
      status(await sendSignal(call, a, ICE), 429);
      status(await sendSignal(call, a, ICE, firstId), 204); // retries consume neither rate nor candidate budget
      vi.setSystemTime(frozen + 10_000);
      for (let i = 0; i < 120; i += 1) status(await sendSignal(call, a, ICE), 204);
      vi.setSystemTime(frozen + 20_000);
      for (let i = 0; i < 16; i += 1) status(await sendSignal(call, a, ICE), 204);
      status(await sendSignal(call, a, ICE), 429);
      status(await sendSignal(call, b, ICE), 204); // the other participant has an independent budget
      await sockets.get(b.id)!.sync();
      expect(sockets.get(b.id)!.all('call.signal').filter((event) => event.callId === call.id).length).toBe(256);
    } finally { vi.useRealTimers(); }
  });
});

describe('call lifecycle, leases and access revocation', () => {
  it('requires two connected acknowledgements, and retries cannot move the start or hard deadline', async () => {
    const ringing = await ring();
    status(await api.post(`/api/calls/${ringing.id}/heartbeat`, a.token, { clientId: ringing.callerClientId }), 409);
    status(await api.post(`/api/calls/${ringing.id}/end`, b.token, { clientId: randomUUID() }), 409);
    const call = await accept(ringing);
    status(await api.post(`/api/calls/${call.id}/heartbeat`, a.token, { clientId: call.callerClientId }), 204);
    const first = await api.post(`/api/calls/${call.id}/connected`, a.token, { clientId: call.callerClientId });
    status(first, 200);
    expect(first.body.call.state).toBe('connecting');
    expect(first.body.call.startedAt).toBeNull();
    const second = await api.post(`/api/calls/${call.id}/connected`, b.token, { clientId: call.calleeClientId });
    status(second, 200);
    const connected: CallDto = second.body.call;
    expect(connected.state).toBe('active');
    expect(connected.startedAt !== null).toBe(true);
    expect(Date.parse(connected.expiresAt) - Date.parse(connected.startedAt!)).toBe(config.calling.maxSeconds * 1000);
    expect((await api.post(`/api/calls/${call.id}/connected`, a.token, { clientId: call.callerClientId })).body.call).toEqual(connected);
    await sockets.get(a.id)!.wait('call.updated', (event) => event.call.id === call.id && event.call.state === 'active');
    await sockets.get(b.id)!.wait('call.updated', (event) => event.call.id === call.id && event.call.state === 'active');
  });

  it('supports callee decline, caller ring cancellation and idempotent terminal end without deleting history', async () => {
    const call = await ring();
    status(await api.post(`/api/calls/${call.id}/decline`, a.token, { clientId: call.callerClientId }), 403);
    const reply = await api.post(`/api/calls/${call.id}/decline`, b.token, { clientId: randomUUID() });
    status(reply, 200);
    expect(reply.body.call.state).toBe('declined');
    expect(reply.body.call.endedAt !== null).toBe(true);
    expect(await hangup(call)).toEqual(reply.body.call);
    status(await api.post(`/api/calls/${call.id}/accept`, b.token, { clientId: randomUUID() }), 409);
    const cancelled = await ring();
    const ended = await hangup(cancelled);
    expect(ended.state).toBe('ended');
    expect(ended.reason).toBe('hangup');
    expect(ended.startedAt).toBeNull();
    expect(await hangup(cancelled)).toEqual(ended);
    expect((await db.one<{ n: number }>('select count(*) as n from calls where id = any($1::uuid[])', [[call.id, cancelled.id]]))!.n).toBe(2);
  });

  it.each([{ reason: 'media_failed', state: 'failed' }, { reason: 'page_closed', state: 'ended' }])('records $reason honestly', async ({ reason, state }) => {
    const call = await active();
    const reply = await api.post(`/api/calls/${call.id}/end`, b.token, { clientId: call.calleeClientId, reason });
    status(reply, 200);
    expect(reply.body.call.state).toBe(state);
    expect(reply.body.call.reason).toBe(reason);
    expect(reply.body.call.startedAt).toBe(call.startedAt);
    status(await api.post(`/api/calls/${call.id}/heartbeat`, a.token, { clientId: call.callerClientId }), 409);
    status(await sendSignal(call, a, ICE), 409);
    expect(await hangup(call)).toEqual(reply.body.call);
  });

  it('marks an unanswered call missed at 45 seconds and notifies both users', async () => {
    const call = await ring();
    expect(await expireCalls(new Date(call.expiresAt))).toBe(1);
    const stored = await api.get(`/api/calls/${call.id}`, a.token);
    expect(stored.body.call.state).toBe('missed');
    expect(stored.body.call.reason).toBe('ring_timeout');
    expect(stored.body.call.startedAt).toBeNull();
    expect((await api.get('/api/calls/current', b.token)).body.call).toBeNull();
    for (const who of [a, b]) await sockets.get(who.id)!.wait('call.updated', (event) => event.call.id === call.id && event.call.state === 'missed');
    expect(await expireCalls(new Date(call.expiresAt))).toBe(0);
  });

  it('fails a call that never reaches both RTC acknowledgements within 60 seconds', async () => {
    const call = await accept(await ring());
    status(await api.post(`/api/calls/${call.id}/connected`, a.token, { clientId: call.callerClientId }), 200);
    expect(await expireCalls(new Date(call.expiresAt))).toBe(1);
    const ended = (await api.get(`/api/calls/${call.id}`, b.token)).body.call;
    expect(ended.state).toBe('failed');
    expect(ended.reason).toBe('connection_timeout');
    expect(ended.startedAt).toBeNull();
  });

  it('renews only the sender lease, keeps it below 90s, and cannot revive an expired peer', async () => {
    const call = await active();
    const before = await db.one<{ caller_lease_expires_at: Date; callee_lease_expires_at: Date }>('select caller_lease_expires_at, callee_lease_expires_at from calls where id = $1', [call.id]);
    const now = Date.now();
    expect(CALL_LEASE_SECONDS).toBeLessThanOrEqual(90);
    status(await api.post(`/api/calls/${call.id}/heartbeat`, b.token, { clientId: call.calleeClientId }), 204);
    const renewed = await db.one<{ caller_lease_expires_at: Date; callee_lease_expires_at: Date; expires_at: Date }>('select caller_lease_expires_at, callee_lease_expires_at, expires_at from calls where id = $1', [call.id]);
    expect(renewed!.caller_lease_expires_at.toISOString()).toBe(before!.caller_lease_expires_at.toISOString());
    expect(renewed!.callee_lease_expires_at.getTime() >= before!.callee_lease_expires_at.getTime()).toBe(true);
    expect(renewed!.callee_lease_expires_at.getTime() - now <= 90_000).toBe(true);
    expect(renewed!.expires_at.toISOString()).toBe(call.expiresAt);
    await db.query('update calls set caller_lease_expires_at = $2 where id = $1', [call.id, new Date(Date.now() - 1)]);
    status(await api.post(`/api/calls/${call.id}/heartbeat`, b.token, { clientId: call.calleeClientId }), 409);
    const ended = (await api.get(`/api/calls/${call.id}`, b.token)).body.call;
    expect(ended.state).toBe('ended');
    expect(ended.reason).toBe('lease_expired');
    expect((await api.get('/api/calls/current', a.token)).body.call).toBeNull();
  });

  it('enforces the configured maximum duration regardless of fresh participant leases', async () => {
    const previous = config.calling.maxSeconds;
    config.calling.maxSeconds = 60;
    try {
      const call = await active();
      expect(Date.parse(call.expiresAt) - Date.parse(call.startedAt!)).toBe(60_000);
      expect(await expireCalls(new Date(call.expiresAt))).toBe(1);
      const ended = (await api.get(`/api/calls/${call.id}`, a.token)).body.call;
      expect(ended.state).toBe('ended');
      expect(ended.reason).toBe('max_duration');
      expect(ended.startedAt).toBe(call.startedAt);
    } finally { config.calling.maxSeconds = previous; }
  });

  it('expires stale rows under the creation locks even when the new request is then rejected as unavailable', async () => {
    const old = await ring();
    await db.query('update calls set expires_at = $2 where id = $1', [old.id, new Date(Date.now() - 1)]);
    await db.query("update users set availability = 'dnd' where id = $1", [b.id]);
    try {
      status(await api.post('/api/calls', a.token, { channelId: ab, kind: 'voice', clientId: randomUUID() }), 409);
      expect((await db.one<{ state: string }>('select state from calls where id = $1', [old.id]))!.state).toBe('missed');
    } finally { await db.query("update users set availability = 'available' where id = $1", [b.id]); }
    const next = await ring(b, ab);
    expect(next.id === old.id).toBe(false);
    expect((await api.get('/api/calls/current', a.token)).body.call.id).toBe(next.id);
  });

  it.each(['session', 'account', 'verification'] as const)('rechecks a revoked %s after tab assignment and blocks signaling to it', async (mode) => {
    const target = await person();
    const targetSocket = await extraSocket(target);
    const channelId = await dm(a, target);
    const call = await active(a, channelId);
    status(await api.get('/api/calls/config', target.token), 200);
    if (mode === 'session') await db.query('update sessions set revoked_at = now() where id = $1', [target.auth.sessionId]);
    else await db.query(`update users set ${mode === 'account' ? 'is_active = false' : 'email_verified_at = null'} where id = $1`, [target.id]);
    status(await api.post(`/api/calls/${call.id}/heartbeat`, target.token, { clientId: call.calleeClientId }), 401);
    status(await sendSignal(call, a, ICE), mode === 'session' ? 409 : 403);
    const stored = await db.one<{ state: string; reason: string }>('select state, reason from calls where id = $1', [call.id]);
    expect(stored).toEqual({ state: 'ended', reason: 'access_revoked' });
    await targetSocket.sync();
    expect(targetSocket.all('call.signal').filter((event) => event.callId === call.id).length).toBe(0);
  });

  it('never grants a replacement DM member control over an existing call', async () => {
    const target = await person();
    await extraSocket(target);
    const channelId = await dm(a, target);
    const call = await active(a, channelId);
    // Change this fixture membership without deleting any account, conversation or history.
    await db.query('update channel_members set user_id = $3 where channel_id = $1 and user_id = $2', [channelId, target.id, outsider.id]);
    status(await api.post(`/api/calls/${call.id}/end`, outsider.token, { clientId: call.calleeClientId }), 404);
    status(await api.post(`/api/calls/${call.id}/heartbeat`, target.token, { clientId: call.calleeClientId }), 404);
    expect((await db.one<{ reason: string }>('select reason from calls where id = $1', [call.id]))!.reason).toBe('access_revoked');
  });
});

describe('scheduled invitations and calendar export', () => {
  it('schedules an offline peer without auto-dialing and persists the invitation for both people', async () => {
    const offline = await person();
    const channelId = await dm(a, offline);
    await db.query("update users set availability = 'dnd' where id = $1", [offline.id]);
    const before = await count('calls');
    const meeting = await invite(a, channelId);
    expect(meeting.status).toBe('scheduled');
    expect(meeting.participantIds).toEqual([a.id, offline.id].sort((x, y) => x - y));
    expect(meeting.organizerId).toBe(a.id);
    expect(await count('calls')).toBe(before);
    expect((await api.get(`/api/meetings?channelId=${channelId}`, offline.token)).body.meetings.map((item: MeetingDto) => item.id)).toEqual([meeting.id]);
    await sockets.get(a.id)!.wait('meeting.updated', (event) => event.meeting.id === meeting.id);
    const lateSocket = await extraSocket(offline);
    await lateSocket.sync();
    expect(lateSocket.all('meeting.updated').filter((event) => event.meeting.id === meeting.id).length).toBe(0); // listing, not a fake replay/email, restores an offline invitation
  });

  it('allows only the organizer to update/cancel, sends private invitation events, and soft-cancels idempotently', async () => {
    const meeting = await invite();
    await sockets.get(a.id)!.wait('meeting.updated', (event) => event.meeting.id === meeting.id);
    await sockets.get(b.id)!.wait('meeting.updated', (event) => event.meeting.id === meeting.id);
    status(await api.patch(`/api/meetings/${meeting.id}`, b.token, { title: 'Not the organizer' }), 403);
    status(await api.post(`/api/meetings/${meeting.id}/cancel`, b.token), 403);
    for (const who of [outsider, admin]) {
      status(await api.patch(`/api/meetings/${meeting.id}`, who.token, { title: 'Admin cannot override' }), 404);
      status(await api.post(`/api/meetings/${meeting.id}/cancel`, who.token), 404);
      status(await api.get(`/api/meetings/${meeting.id}/calendar`, who.token), 404);
    }
    const updated = await api.patch(`/api/meetings/${meeting.id}`, a.token, { title: 'Updated agenda', kind: 'voice', timeZone: 'UTC' });
    status(updated, 200);
    expect(updated.body.meeting.participantIds).toEqual(meeting.participantIds);
    await sockets.get(b.id)!.wait('meeting.updated', (event) => event.meeting.id === meeting.id && event.meeting.title === 'Updated agenda');
    const cancelled = await api.post(`/api/meetings/${meeting.id}/cancel`, a.token);
    status(cancelled, 200);
    expect(cancelled.body.meeting.status).toBe('cancelled');
    expect((await api.post(`/api/meetings/${meeting.id}/cancel`, a.token)).body.meeting).toEqual(cancelled.body.meeting);
    status(await api.patch(`/api/meetings/${meeting.id}`, a.token, { title: 'Cannot revive' }), 409);
    const row = await db.one<{ status: string; revision: number }>('select status, revision from meetings where id = $1', [meeting.id]);
    expect(row).toEqual({ status: 'cancelled', revision: 2 });
    for (const who of [a, b]) await sockets.get(who.id)!.wait('meeting.updated', (event) => event.meeting.id === meeting.id && event.meeting.status === 'cancelled');
    await syncSockets();
    for (const who of [outsider, admin]) expect(sockets.get(who.id)!.all('meeting.updated').filter((event) => event.meeting.id === meeting.id).length).toBe(0);
  });

  it.each([
    'short title', 'single emoji title', 'long title', 'HTML title', 'unknown time zone', 'local date', 'offset date', 'invalid calendar date',
    'past start', 'over a year away', 'zero duration', 'negative duration', 'over four hours', 'already finished',
  ])('rejects a meeting with %s', async (invalid) => {
    const now = Date.now();
    const start = now + 10 * 60_000;
    const patch: Record<string, unknown> = {};
    if (invalid === 'short title') patch.title = 'x';
    if (invalid === 'single emoji title') patch.title = '😀';
    if (invalid === 'long title') patch.title = 'x'.repeat(101);
    if (invalid === 'HTML title') patch.title = '<b>Agenda</b>';
    if (invalid === 'unknown time zone') patch.timeZone = 'Mars/Olympus';
    if (invalid === 'local date') patch.startsAt = '2027-01-01T10:00:00';
    if (invalid === 'offset date') patch.startsAt = '2027-01-01T10:00:00+05:30';
    if (invalid === 'invalid calendar date') patch.startsAt = '2027-02-30T10:00:00.000Z';
    if (invalid === 'past start') patch.startsAt = new Date(now - 5 * 60_000).toISOString();
    if (invalid === 'over a year away') { patch.startsAt = new Date(now + 367 * 86_400_000).toISOString(); patch.endsAt = new Date(now + 367 * 86_400_000 + 60_000).toISOString(); }
    if (invalid === 'zero duration') { patch.startsAt = new Date(start).toISOString(); patch.endsAt = patch.startsAt; }
    if (invalid === 'negative duration') patch.endsAt = new Date(start - 60_000).toISOString();
    if (invalid === 'over four hours') { patch.startsAt = new Date(start).toISOString(); patch.endsAt = new Date(start + 4 * 3600_000 + 1).toISOString(); }
    if (invalid === 'already finished') { patch.startsAt = new Date(now - 45_000).toISOString(); patch.endsAt = new Date(now - 15_000).toISOString(); }
    status(await api.post('/api/meetings', a.token, schedule(ab, patch)), 400);
  });

  it('validates merged patch times, immutable participants, and a small clock-skew allowance', async () => {
    const meeting = await invite();
    status(await api.patch(`/api/meetings/${meeting.id}`, a.token, { endsAt: meeting.startsAt }), 400);
    status(await api.patch(`/api/meetings/${meeting.id}`, a.token, { startsAt: new Date(Date.now() - 5 * 60_000).toISOString() }), 400);
    for (const patch of [{}, { channelId: ac }, { organizerId: b.id }, { participantIds: [a.id, outsider.id] }]) {
      status(await api.patch(`/api/meetings/${meeting.id}`, a.token, patch), 400);
    }
    const skewed = await invite(a, ab, { startsAt: new Date(Date.now() - 30_000).toISOString() });
    expect(skewed.status).toBe('scheduled');
  });

  it('lists only own invitations, filters past/cancelled records, and rejects an arbitrary channel filter', async () => {
    const upcoming = await invite();
    const past = await invite();
    const cancelled = await invite();
    await db.query("update meetings set starts_at = now() - interval '2 hours', ends_at = now() - interval '1 hour' where id = $1", [past.id]);
    status(await api.post(`/api/meetings/${cancelled.id}/cancel`, a.token), 200);
    const current = (await api.get(`/api/meetings?channelId=${ab}`, b.token)).body.meetings as MeetingDto[];
    expect(current.some((item) => item.id === upcoming.id)).toBe(true);
    expect(current.some((item) => item.id === past.id || item.id === cancelled.id)).toBe(false);
    const history = (await api.get(`/api/meetings?channelId=${ab}&includePast=true`, b.token)).body.meetings as MeetingDto[];
    expect(history.some((item) => item.id === past.id)).toBe(true);
    expect(history.some((item) => item.id === cancelled.id)).toBe(true);
    status(await api.get(`/api/meetings?channelId=${ab}`, outsider.token), 404);
    expect(((await api.get('/api/meetings?includePast=true', admin.token)).body.meetings as MeetingDto[]).some((item) => item.channelId === ab)).toBe(false);
    status(await api.get('/api/meetings?includePast=anything', a.token), 400);
  });

  it('caps the list at 100 with stable chronological ordering', async () => {
    const first = await person();
    const second = await person();
    const channelId = await dm(first, second);
    const ids = Array.from({ length: 101 }, () => randomUUID());
    await db.query(
      `insert into meetings (id, channel_id, organizer_id, participant_id, title, kind, starts_at, ends_at, time_zone)
       select seed.id, $2, $3, $4, 'List fixture', 'voice', $5::timestamptz + seed.position * interval '1 second',
              $5::timestamptz + seed.position * interval '1 second' + interval '1 hour', 'UTC'
         from unnest($1::uuid[]) with ordinality as seed(id, position)`,
      [ids, channelId, first.id, second.id, new Date(Date.now() + 3600_000)],
    );
    const page = await api.get(`/api/meetings?channelId=${channelId}`, first.token);
    status(page, 200);
    const meetings = page.body.meetings as MeetingDto[];
    expect(meetings.length).toBe(100);
    expect(meetings.map((meeting) => meeting.id)).toEqual(ids.slice(0, 100));
    expect((await api.get(`/api/meetings?channelId=${channelId}`, second.token)).body.meetings.map((meeting: MeetingDto) => meeting.id)).toEqual(ids.slice(0, 100));
  });

  it('exports authenticated RFC5545 calendars with UTC times, escaped/folded UTF-8, safe filenames, and a trusted join URL', async () => {
    const title = 'Plan, review; path\\team ' + 'தமிழ்'.repeat(12);
    const meeting = await invite(a, ab, { title });
    const download = await api.get(`/api/meetings/${meeting.id}/calendar`, b.token);
    status(download, 200);
    expect(download.headers.get('content-type')!.startsWith('text/calendar')).toBe(true);
    expect(download.headers.get('content-disposition')).toBe(`attachment; filename="teamtalk-meeting-${meeting.id}.ics"`);
    const text = (download.body as Buffer).toString('utf8');
    expect(text.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n')).toBe(true);
    expect(text.endsWith('END:VCALENDAR\r\n')).toBe(true);
    for (const line of text.split('\r\n')) expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(75);
    expect(text.includes('\r\n ')).toBe(true);
    expect(text.includes('\ufffd')).toBe(false);
    const unfolded = text.replace(/\r\n /g, '');
    expect(unfolded.includes(`SUMMARY:${escapeCalendarText(title)}\r\n`)).toBe(true);
    expect(unfolded.includes(`URL:${APP_URL}/c/${ab}?meeting=${meeting.id}\r\n`)).toBe(true);
    expect(unfolded.includes(api.base)).toBe(false);
    expect(unfolded.includes('@company.test')).toBe(false);
    expect(unfolded.includes('mailto:')).toBe(false);
    expect(unfolded.includes(`DTSTART:${meeting.startsAt.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}\r\n`)).toBe(true);
    expect(escapeCalendarText('a\\b,c;d\r\nNEXT')).toBe('a\\\\b\\,c\\;d\\nNEXT');
    const unicodeLine = 'SUMMARY:' + 'தமிழ்😀'.repeat(30);
    const folded = foldCalendarLine(unicodeLine);
    expect(folded.replace(/\r\n /g, '')).toBe(unicodeLine);
    for (const line of folded.split('\r\n')) expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(75);
    status(await api.get(`/api/meetings/${meeting.id}/calendar`), 401);
    status(await api.get(`/api/meetings/${meeting.id}/calendar`, outsider.token), 404);
    status(await api.post(`/api/meetings/${meeting.id}/cancel`, a.token), 200);
    const cancelled = ((await api.get(`/api/meetings/${meeting.id}/calendar`, a.token)).body as Buffer).toString('utf8');
    expect(cancelled.includes('STATUS:CANCELLED\r\n')).toBe(true);
    expect(cancelled.includes('SEQUENCE:1\r\n')).toBe(true);
  });

  it('checks kind, DM, participant, cancellation and the explicit 15-minute-through-end join window', async () => {
    const meeting = await invite();
    const before = await count('calls');
    status(await api.post('/api/calls', a.token, { channelId: ab, kind: 'voice', clientId: randomUUID(), meetingId: meeting.id }), 409);
    status(await api.post('/api/calls', a.token, { channelId: ac, kind: 'video', clientId: randomUUID(), meetingId: meeting.id }), 409);
    status(await api.post('/api/calls', outsider.token, { channelId: bc, kind: 'video', clientId: randomUUID(), meetingId: meeting.id }), 404);
    expect(await count('calls')).toBe(before);
    const call = await ring(a, ab, { kind: 'video', meetingId: meeting.id });
    expect(call.meetingId).toBe(meeting.id);
    expect(call.state).toBe('ringing');
    await hangup(call);
    const starts = Date.parse(meeting.startsAt);
    const ends = Date.parse(meeting.endsAt);
    for (const at of [starts - 15 * 60_000, ends]) {
      await expect(tx((t) => assertMeetingJoin(t, meeting.id, ab, a.id, b.id, 'video', new Date(at)))).resolves.toBeUndefined();
    }
    for (const at of [starts - 15 * 60_000 - 1, ends + 1]) {
      await expect(tx((t) => assertMeetingJoin(t, meeting.id, ab, a.id, b.id, 'video', new Date(at)))).rejects.toMatchObject({ status: 409 });
    }
    const later = await invite(a, ab, { startsAt: new Date(Date.now() + 60 * 60_000).toISOString(), endsAt: new Date(Date.now() + 90 * 60_000).toISOString() });
    status(await api.post('/api/calls', a.token, { channelId: ab, kind: 'video', clientId: randomUUID(), meetingId: later.id }), 409);
    await db.query("update meetings set starts_at = now() - interval '1 hour', ends_at = now() - interval '1 second' where id = $1", [later.id]);
    status(await api.post('/api/calls', a.token, { channelId: ab, kind: 'video', clientId: randomUUID(), meetingId: later.id }), 409);
    status(await api.post(`/api/meetings/${meeting.id}/cancel`, a.token), 200);
    status(await api.post('/api/calls', a.token, { channelId: ab, kind: 'video', clientId: randomUUID(), meetingId: meeting.id }), 409);
  });
});

describe('a meeting changed while its call is ringing', () => {
  it('rechecks cancellation before accepting and releases both users instead of connecting a cancelled invitation', async () => {
    const meeting = await invite();
    const call = await ring(a, ab, { kind: 'video', meetingId: meeting.id });
    status(await api.post(`/api/meetings/${meeting.id}/cancel`, a.token), 200);
    status(await api.post(`/api/calls/${call.id}/accept`, b.token, { clientId: randomUUID() }), 409);
    const saved = await api.get(`/api/calls/${call.id}`, a.token);
    status(saved, 200);
    expect(saved.body.call.state).toBe('failed');
    expect(saved.body.call.reason).toBe('meeting_unavailable');
    expect(saved.body.call.calleeClientId).toBeNull();
    expect((await api.get('/api/calls/current', b.token)).body.call).toBeNull();
  });
});

describe('maintenance and durable restart semantics', () => {
  it('contains maintenance failures, keeps calls unavailable until recovery, and logs no exception payload', async () => {
    await stopCallMaintenance();
    const sensitive = testPassword();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const failingQuery = vi.spyOn(db, 'many').mockRejectedValueOnce(new Error(sensitive));
    try {
      await expect(startCallMaintenance()).resolves.toBeUndefined();
      const reply = await api.post('/api/calls', a.token, { channelId: ab, kind: 'voice', clientId: randomUUID() });
      status(reply, 503);
      expect(reply.body.error.code).toBe('calls_starting');
      expect(JSON.stringify(warning.mock.calls).includes(sensitive)).toBe(false);
      expect(JSON.stringify(reply.body).includes(sensitive)).toBe(false);
      status(await api.get('/health'), 200);
    } finally {
      await stopCallMaintenance();
      failingQuery.mockRestore(); warning.mockRestore();
      await startCallMaintenance();
    }
    expect((await api.get('/api/calls/current', a.token)).body.call).toBeNull();
  });

  it('ends preexisting active calls with server_restart and preserves calls, invitations and memberships across a real app restart', async () => {
    const call = await active();
    const meeting = await invite();
    const callCount = await count('calls');
    const meetingCount = await count('meetings');
    const memberCount = (await db.one<{ n: number }>('select count(*) as n from channel_members'))!.n;
    await running.close();
    running = await start(config, () => undefined);
    api = makeApi(`http://127.0.0.1:${running.port}`);
    for (const who of [a, b, outsider, admin]) sockets.set(who.id, await Socket.open(running.port, who.token));
    const reply = await api.get(`/api/calls/${call.id}`, a.token);
    status(reply, 200);
    expect(reply.body.call.state).toBe('ended');
    expect(reply.body.call.reason).toBe('server_restart');
    expect(reply.body.call.endedAt !== null).toBe(true);
    expect(reply.body.call.startedAt).toBe(call.startedAt);
    expect(reply.body.call.createdAt).toBe(call.createdAt);
    expect((await api.get('/api/calls/current', a.token)).body.call).toBeNull();
    expect((await api.get('/api/calls/current', b.token)).body.call).toBeNull();
    expect(await count('calls')).toBe(callCount);
    expect(await count('meetings')).toBe(meetingCount);
    expect((await db.one<{ n: number }>('select count(*) as n from channel_members'))!.n).toBe(memberCount);
    expect(((await api.get('/api/meetings', b.token)).body.meetings as MeetingDto[]).some((item) => item.id === meeting.id)).toBe(true);
    expect((await db.one('select 1 from schema_migrations where version = $1', ['004_calls_and_meetings.sql'])) !== undefined).toBe(true);
    const next = await ring();
    expect(next.id === call.id).toBe(false);
  });
});
