// End-to-end API tests: a real server, a real PostgreSQL and real WebSocket clients.
// The tests in this file run in order and build on each other.
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { start, type Running } from '../src/app.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { hashPassword } from '../src/auth/password.ts';
import { db } from '../src/db.ts';
import { runDue } from '../src/services/scheduler.ts';
import { makePng } from '../src/services/seed.ts';
import { DATABASE_URL, makeApi, Socket, testPassword, type Api } from './helpers.ts';

let running: Running;
let config: Config;
let api: Api;
const ZOE_PASSWORD = testPassword();
const ZOE_NEXT = testPassword();
const P: Record<string, string> = {}; // runtime demo credentials, never printed
const T: Record<string, string> = {}; // tokens by first name
const U: Record<string, number> = {}; // user ids by first name
const C: Record<string, number> = {}; // channel ids by name
const S: Record<string, Socket> = {}; // sockets by first name
let fileToken = '';

async function login(key: string, email: string, password: string): Promise<void> {
  const r = await api.post('/api/auth/login', null, { email, password });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  T[key] = r.body.token;
  U[key] = r.body.user.id;
  P[key] = password;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function say(who: string, channel: number, body: string, extra: Record<string, unknown> = {}): Promise<any> {
  const r = await api.post(`/api/channels/${channel}/messages`, T[who], { body, ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.message;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function upload(who: string, channel: number, name: string, data: Buffer, type = 'application/octet-stream'): Promise<{ status: number; body: any }> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(data)], { type }), name);
  return api.post(`/api/channels/${channel}/files`, T[who], form);
}

async function unreadNotifications(who: string): Promise<number> {
  return (await api.get('/api/notifications?limit=1', T[who])).body.notificationsUnread;
}

const future = (ms: number) => new Date(Date.now() + ms).toISOString();
const png = makePng(64, 40, (rect) => {
  rect(0, 0, 64, 40, [30, 64, 175]);
  rect(8, 8, 20, 20, [250, 204, 21]);
});

beforeAll(async () => {
  config = loadConfig({
    NODE_ENV: 'test',
    PORT: '0',
    DATABASE_URL,
    JWT_SECRET: testPassword(),
    DEMO_MODE: 'true',
    RATE_LIMITS: 'false',
    FAST_PASSWORD_HASH: 'true',
    LINK_PREVIEWS: 'false',
    LOG_REQUESTS: 'false',
  });
  running = await start(config, () => undefined);
  api = makeApi(`http://127.0.0.1:${running.port}`);
});

afterAll(async () => {
  for (const socket of Object.values(S)) socket.close();
  await running?.close();
});

describe('start-up and demo data', () => {
  it('listens on this computer only, not on the network', () => {
    expect((running.server.address() as AddressInfo).address).toBe('127.0.0.1');
  });

  it('answers the health check with a real database query', async () => {
    const r = await api.get('/health');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, db: 'ok' });
  });

  it('lists the demo logins and lets each of them sign in', async () => {
    const r = await api.get('/api/config');
    expect(r.body.workspace).toMatchObject({ demoMode: true, allowSignup: true });
    expect(r.body.demoLogins.map((d: { role: string }) => d.role)).toEqual(['admin', 'member', 'member']);
    for (const d of r.body.demoLogins as { name: string; email: string; password: string }[]) await login(d.name.split(' ')[0]!.toLowerCase(), d.email, d.password);
    expect(Object.keys(T)).toEqual(['priya', 'maya', 'arjun']);
    for (const who of ['priya', 'maya', 'arjun']) S[who] = await Socket.open(running.port, T[who]!);
  });

  it('seeds general, announcements, tech and random with people, messages and unread counts', async () => {
    const boot = (await api.get('/api/bootstrap', T.maya)).body;
    for (const c of boot.channels) if (c.name) C[c.name] = c.id;
    expect(Object.keys(C)).toEqual(expect.arrayContaining(['general', 'announcements', 'tech', 'random', 'design-crit', 'office-move']));
    expect(boot.channels.find((c: { id: number }) => c.id === C.announcements)).toMatchObject({ isAnnouncement: true, isDefault: true });
    expect(boot.channels.find((c: { id: number }) => c.id === C['office-move']).archivedAt).not.toBeNull();
    expect(boot.users).toHaveLength(8);
    expect(boot.me).toMatchObject({ handle: 'maya', role: 'member', isDemo: true, email: 'maya@teamtalk.example' });
    const membership = (name: string) => boot.memberships.find((m: { channelId: number }) => m.channelId === C[name]);
    expect(membership('tech')).toMatchObject({ unread: 3, mentions: 1 });
    expect(membership('random')).toMatchObject({ unread: 2, mentions: 0 });
    expect(membership('announcements')).toMatchObject({ unread: 1, mentions: 1 });
    expect(membership('general')).toMatchObject({ unread: 0 });
    expect(boot.notificationsUnread).toBe(2);
    expect(boot.savedIds).toHaveLength(3);
    expect(boot.scheduledPending).toBe(1);
    expect(boot.online).toEqual(expect.arrayContaining([U.priya, U.maya, U.arjun]));
    fileToken = boot.fileToken.token;

    // A private channel is invisible to people who are not in it.
    const arjun = (await api.get('/api/bootstrap', T.arjun)).body;
    expect(arjun.channels.some((c: { name: string }) => c.name === 'design-crit')).toBe(false);
    expect(arjun.notificationsUnread).toBe(3);

    // Message ids rise with time in every conversation (unread counts rely on this).
    const outOfOrder = await db.one<{ n: number }>('select count(*) as n from messages a join messages b on a.channel_id = b.channel_id and a.id < b.id and a.created_at > b.created_at');
    expect(outOfOrder?.n).toBe(0);
  });

  it('pages through history without gaps or repeats', async () => {
    const first = (await api.get(`/api/channels/${C.general}/messages?limit=10`, T.maya)).body;
    expect(first.messages).toHaveLength(10);
    expect(first.hasMoreBefore).toBe(true);
    expect(first.hasMoreAfter).toBe(false);
    const ids = first.messages.map((m: { id: number }) => m.id);
    expect([...ids].sort((a, b) => a - b)).toEqual(ids);
    const older = (await api.get(`/api/channels/${C.general}/messages?limit=10&before=${ids[0]}`, T.maya)).body;
    expect(Math.max(...older.messages.map((m: { id: number }) => m.id))).toBeLessThan(ids[0]);
    const around = (await api.get(`/api/channels/${C.general}/messages?limit=6&around=${ids[0]}`, T.maya)).body;
    expect(around.messages.map((m: { id: number }) => m.id)).toContain(ids[0]);
    expect(around.hasMoreAfter).toBe(true);

    const all = (await api.get(`/api/channels/${C.general}/messages?limit=100`, T.maya)).body.messages;
    const poll = all.find((m: { kind: string }) => m.kind === 'poll');
    expect(poll.poll.options.map((o: { text: string }) => o.text)).toEqual(['Tuesday', 'Wednesday', 'Thursday']);
    expect(poll.viewer.pollVotes).toHaveLength(2);
    expect(all.some((m: { files: { name: string }[] }) => m.files[0]?.name === 'weekly-active-users.png')).toBe(true);
    expect(all.find((m: { system: unknown }) => m.system)).toMatchObject({ kind: 'system', system: { type: 'created' } });
  });
});

describe('accounts', () => {
  it('rejects wrong passwords and missing tokens', async () => {
    const wrong = await api.post('/api/auth/login', null, { email: 'maya@teamtalk.example', password: testPassword() });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('invalid_credentials');
    const unknown = await api.post('/api/auth/login', null, { email: 'nobody@teamtalk.example', password: testPassword() });
    expect(unknown.body).toEqual(wrong.body); // the same answer, so it does not reveal who has an account
    expect((await api.get('/api/bootstrap')).status).toBe(401);
    expect((await api.get('/api/bootstrap', testPassword())).status).toBe(401);
  });

  it('signs a new person up as a member of the default channels', async () => {
    const weak = await api.post('/api/auth/signup', null, { name: 'Zoe Tester', email: 'zoe@example.com', password: testPassword().slice(0, 4) });
    expect(weak.status).toBe(400);
    expect(weak.body.error.fields.password).toMatch(/at least 8/);
    const bad = await api.post('/api/auth/signup', null, { name: 'Z', email: 'not-an-email', password: ZOE_PASSWORD });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.fields)).toEqual(expect.arrayContaining(['name', 'email']));

    const ok = await api.post('/api/auth/signup', null, { name: '  Zoe   Tester ', email: 'Zoe@Example.com', password: ZOE_PASSWORD });
    expect(ok.status).toBe(201);
    expect(ok.body.user).toMatchObject({ name: 'Zoe Tester', email: 'zoe@example.com', handle: 'zoe', role: 'member', isDemo: false });
    T.zoe = ok.body.token;
    U.zoe = ok.body.user.id;
    await S.maya!.wait('user.created', (e) => e.user.id === U.zoe);
    const boot = (await api.get('/api/bootstrap', T.zoe)).body;
    expect(boot.memberships.map((m: { channelId: number }) => m.channelId).sort()).toEqual([C.general, C.announcements].sort());
    expect(boot.memberships.every((m: { unread: number }) => m.unread === 0)).toBe(true);

    const again = await api.post('/api/auth/signup', null, { name: 'Zoe Again', email: 'zoe@example.com', password: ZOE_PASSWORD });
    expect(again.status).toBe(409);
  });

  it('shows who is online and offline', async () => {
    S.zoe = await Socket.open(running.port, T.zoe!);
    await S.maya!.wait('presence', (e) => e.userId === U.zoe && e.online);
    S.zoe.close();
    const offline = await S.maya!.wait('presence', (e) => e.userId === U.zoe && !e.online, 8000);
    expect(offline.lastSeenAt).toBeTruthy();
    S.zoe = await Socket.open(running.port, T.zoe!);
  });

  it('changes a password, signs other devices out and protects the demo logins', async () => {
    expect((await api.post('/api/auth/password', T.maya, { currentPassword: P.maya, newPassword: ZOE_NEXT })).status).toBe(403);
    expect((await api.patch('/api/me', T.maya, { name: 'Changed' })).status).toBe(403);

    const second = await api.post('/api/auth/login', null, { email: 'zoe@example.com', password: ZOE_PASSWORD });
    const wrong = await api.post('/api/auth/password', T.zoe, { currentPassword: testPassword(), newPassword: ZOE_NEXT });
    expect(wrong.status).toBe(400);
    expect((await api.post('/api/auth/password', T.zoe, { currentPassword: ZOE_PASSWORD, newPassword: ZOE_NEXT })).status).toBe(204);
    expect((await api.get('/api/auth/me', second.body.token)).status).toBe(401); // the other device was signed out
    expect((await api.get('/api/auth/me', T.zoe)).status).toBe(200); // this one stays signed in
    expect((await api.post('/api/auth/login', null, { email: 'zoe@example.com', password: ZOE_PASSWORD })).status).toBe(401);
    expect((await api.post('/api/auth/login', null, { email: 'zoe@example.com', password: ZOE_NEXT })).status).toBe(200);

    const profile = await api.patch('/api/me', T.zoe, { title: 'Tester' });
    expect(profile.body.user.title).toBe('Tester');
    await S.maya!.wait('user.updated', (e) => e.user.id === U.zoe && e.user.title === 'Tester');
  });
});

describe('channels', () => {
  it('creates a public channel that others can see, join and post in', async () => {
    const created = await api.post('/api/channels', T.maya, { name: ' #Project Apollo ', visibility: 'public', description: 'Launch planning' });
    expect(created.status).toBe(201);
    expect(created.body.channel).toMatchObject({ name: 'project-apollo', visibility: 'public', memberCount: 1, createdBy: U.maya });
    C.apollo = created.body.channel.id;
    await S.arjun!.wait('channel.created', (e) => e.channel.id === C.apollo);
    expect((await api.post('/api/channels', T.arjun, { name: 'project-apollo', visibility: 'public' })).status).toBe(409);
    expect((await api.post('/api/channels', T.arjun, { name: 'x', visibility: 'public' })).status).toBe(400);
    expect((await api.post('/api/channels', T.arjun, { name: 'news', visibility: 'public', isAnnouncement: true })).status).toBe(403);

    // Reading a public channel works without joining; posting does not.
    expect((await api.get(`/api/channels/${C.apollo}/messages`, T.arjun)).status).toBe(200);
    expect((await api.post(`/api/channels/${C.apollo}/messages`, T.arjun, { body: 'hello' })).status).toBe(403);
    const joined = await api.post(`/api/channels/${C.apollo}/join`, T.arjun);
    expect(joined.body.channel.memberCount).toBe(2);
    await S.maya!.wait('member.joined', (e) => e.channelId === C.apollo && e.userId === U.arjun && e.memberCount === 2);
    await S.maya!.wait('message.created', (e) => e.message.channelId === C.apollo && e.message.system?.type === 'join' && e.message.userId === U.arjun);
    await say('arjun', C.apollo, 'Glad to be here');
    const members = (await api.get(`/api/channels/${C.apollo}/members`, T.zoe)).body.members;
    expect(members.map((m: { userId: number }) => m.userId).sort()).toEqual([U.maya, U.arjun].sort());
  });

  it('keeps a private channel hidden from everyone outside it', async () => {
    const created = await api.post('/api/channels', T.maya, { name: 'secret-plans', visibility: 'private', memberIds: [U.zoe] });
    expect(created.status).toBe(201);
    C.secret = created.body.channel.id;
    await S.zoe!.wait('channel.joined', (e) => e.channel.id === C.secret);
    const hidden = await say('maya', C.secret, 'The surprise party is on Friday');
    await S.zoe!.wait('message.created', (e) => e.message.id === hidden.id);

    for (const path of [`/api/channels/${C.secret}`, `/api/channels/${C.secret}/messages`, `/api/channels/${C.secret}/members`, `/api/messages/${hidden.id}`]) {
      expect((await api.get(path, T.arjun)).status, path).toBe(404);
    }
    expect((await api.post(`/api/channels/${C.secret}/join`, T.arjun)).status).toBe(404);
    expect((await api.post(`/api/channels/${C.secret}/messages`, T.arjun, { body: 'let me in' })).status).toBe(404);
    await S.arjun!.sync();
    expect(S.arjun!.all('channel.created').some((e) => e.channel.id === C.secret)).toBe(false);
    expect(S.arjun!.all('message.created').some((e) => e.message.channelId === C.secret)).toBe(false);

    // Being added makes it visible; being removed hides it again.
    expect((await api.post(`/api/channels/${C.secret}/members`, T.zoe, { userIds: [U.arjun] })).body.added).toEqual([U.arjun]);
    await S.arjun!.wait('channel.joined', (e) => e.channel.id === C.secret);
    expect((await api.get(`/api/channels/${C.secret}/messages`, T.arjun)).status).toBe(200);
    expect((await api.del(`/api/channels/${C.secret}/members/${U.arjun}`, T.zoe)).status).toBe(403); // only the creator or an admin
    expect((await api.del(`/api/channels/${C.secret}/members/${U.arjun}`, T.maya)).status).toBe(204);
    await S.arjun!.wait('channel.left', (e) => e.channelId === C.secret);
    expect((await api.get(`/api/channels/${C.secret}/messages`, T.arjun)).status).toBe(404);
  });

  it('edits the topic, renames, leaves and archives', async () => {
    const topic = await api.patch(`/api/channels/${C.apollo}`, T.arjun, { topic: 'Launch in March' });
    expect(topic.body.channel.topic).toBe('Launch in March');
    await S.maya!.wait('channel.updated', (e) => e.channel.id === C.apollo && e.channel.topic === 'Launch in March');
    expect((await api.patch(`/api/channels/${C.apollo}`, T.arjun, { name: 'apollo' })).status).toBe(403); // not the creator
    expect((await api.patch(`/api/channels/${C.apollo}`, T.maya, { name: 'Apollo Launch' })).body.channel.name).toBe('apollo-launch');

    expect((await api.post(`/api/channels/${C.general}/leave`, T.arjun)).status).toBe(403); // default channel
    expect((await api.post(`/api/channels/${C.apollo}/leave`, T.arjun)).status).toBe(204);
    await S.maya!.wait('member.left', (e) => e.channelId === C.apollo && e.userId === U.arjun);
    await api.post(`/api/channels/${C.apollo}/join`, T.arjun);

    expect((await api.post(`/api/channels/${C.apollo}/archive`, T.arjun)).status).toBe(403);
    expect((await api.post(`/api/channels/${C.general}/archive`, T.priya)).status).toBe(403); // default channels stay
    const archived = await api.post(`/api/channels/${C.apollo}/archive`, T.maya);
    expect(archived.body.channel.archivedAt).not.toBeNull();
    await S.arjun!.wait('channel.updated', (e) => e.channel.id === C.apollo && e.channel.archivedAt !== null);
    expect((await api.post(`/api/channels/${C.apollo}/messages`, T.maya, { body: 'anyone?' })).status).toBe(403);
    expect((await api.get(`/api/channels/${C.apollo}/messages`, T.maya)).status).toBe(200); // still readable
    expect((await api.post(`/api/channels/${C.apollo}/unarchive`, T.maya)).body.channel.archivedAt).toBeNull();
  });

  it('opens direct messages and small group conversations', async () => {
    const dm = await api.post('/api/dms', T.zoe, { userIds: [U.arjun] });
    expect(dm.body.channel).toMatchObject({ kind: 'dm', name: null, memberIds: [U.arjun, U.zoe].sort((a, b) => a - b) });
    C.dm = dm.body.channel.id;
    expect((await api.post('/api/dms', T.arjun, { userIds: [U.zoe] })).body.channel.id).toBe(C.dm); // the same conversation from the other side
    const hello = await say('zoe', C.dm, 'Hi Arjun, quick question');
    await S.arjun!.wait('message.created', (e) => e.message.id === hello.id);
    await S.maya!.sync();
    expect(S.maya!.all('message.created').some((e) => e.message.id === hello.id)).toBe(false);
    expect((await api.get(`/api/channels/${C.dm}/messages`, T.maya)).status).toBe(404);

    const group = await api.post('/api/dms', T.zoe, { userIds: [U.arjun, U.maya] });
    expect(group.body.channel.kind).toBe('group');
    // The other people only get the conversation in their sidebar once it has a message.
    const groupId = group.body.channel.id;
    await S.maya!.sync();
    expect(S.maya!.all('channel.joined').some((e) => e.channel.id === groupId)).toBe(false);
    const first = await say('zoe', groupId, 'Shall we plan the offsite here?');
    expect((await S.maya!.wait('channel.joined', (e) => e.channel.id === groupId)).membership.hidden).toBe(false);
    await S.maya!.wait('message.created', (e) => e.message.id === first.id);
    await S.arjun!.wait('message.created', (e) => e.message.id === first.id);
    // Closing a conversation hides it until the next message arrives.
    expect((await api.post(`/api/channels/${groupId}/hide`, T.maya)).body.membership.hidden).toBe(true);
    await say('zoe', groupId, 'One more thing');
    await S.maya!.wait('channel.joined', (e) => e.channel.id === groupId && e.membership.unread === 2);
    expect((await api.post(`/api/channels/${C.general}/hide`, T.maya)).status).toBe(400); // only direct conversations can be closed
    expect((await api.post('/api/dms', T.zoe, { userIds: [U.zoe] })).status).toBe(400);
    expect((await api.post(`/api/channels/${C.dm}/leave`, T.zoe)).status).toBe(400);
  });
});

describe('messages in real time', () => {
  let rootId = 0;
  let replyId = 0;

  it('delivers a message instantly and never posts a retry twice', async () => {
    const clientId = 'client-0001-abcdef';
    const sent = await say('maya', C.general, 'Lunch at **1 pm** today?', { clientId });
    const live = await S.arjun!.wait('message.created', (e) => e.message.id === sent.id);
    expect(live.message).toMatchObject({ body: 'Lunch at **1 pm** today?', userId: U.maya, clientId });
    expect(live.message.viewer).toBeUndefined(); // broadcasts never carry one person's private view
    const retry = await api.post(`/api/channels/${C.general}/messages`, T.maya, { body: 'Lunch at **1 pm** today?', clientId });
    expect(retry.status).toBe(200);
    expect(retry.body.message.id).toBe(sent.id);
    rootId = sent.id;

    expect((await api.post(`/api/channels/${C.general}/messages`, T.maya, { body: '   ' })).status).toBe(400);
    expect((await api.post(`/api/channels/${C.general}/messages`, T.maya, { body: 'x'.repeat(4001) })).status).toBe(400);
    expect((await say('maya', C.general, 'x'.repeat(4000))).body).toHaveLength(4000);
  });

  it('shows who is typing, to the people in the conversation only', async () => {
    S.maya!.send({ t: 'typing', channelId: C.general });
    expect(await S.arjun!.wait('typing', (e) => e.channelId === C.general && e.userId === U.maya)).toMatchObject({ threadRootId: null });
    S.maya!.send({ t: 'typing', channelId: C.secret });
    await S.zoe!.wait('typing', (e) => e.channelId === C.secret && e.userId === U.maya);
    await S.arjun!.sync();
    expect(S.arjun!.all('typing').some((e) => e.channelId === C.secret)).toBe(false);
  });

  it('keeps replies in a thread and notifies the people in it', async () => {
    const reply = await say('arjun', C.general, 'Yes, count me in', { threadRootId: rootId });
    replyId = reply.id;
    expect(reply.threadRootId).toBe(rootId);
    expect(await S.maya!.wait('thread.updated', (e) => e.rootId === rootId)).toMatchObject({ replyCount: 1, replyUserIds: [U.arjun] });
    const note = await S.maya!.wait('notification.created', (e) => e.notification.messageId === replyId);
    expect(note.notification).toMatchObject({ kind: 'thread_reply', threadRootId: rootId, actorId: U.arjun });
    // Opening the thread marks its notifications as read.
    const opened = await api.post('/api/notifications/read', T.maya, { threadRootId: rootId });
    expect(opened.body.ids).toEqual([note.notification.id]);
    const thread = (await api.get(`/api/messages/${rootId}/thread`, T.priya)).body;
    expect(thread.root).toMatchObject({ id: rootId, replyCount: 1 });
    expect(thread.replies.map((m: { id: number }) => m.id)).toEqual([replyId]);
    expect((await api.post(`/api/channels/${C.general}/messages`, T.maya, { body: 'nested', threadRootId: replyId })).status).toBe(400);
    // A reply does not show up in the channel itself.
    const history = (await api.get(`/api/channels/${C.general}/messages?limit=5`, T.priya)).body.messages;
    expect(history.some((m: { id: number }) => m.id === replyId)).toBe(false);
  });

  it('notifies on @mentions and clears the badge when the channel is read', async () => {
    await api.post(`/api/channels/${C.general}/read`, T.arjun, {});
    const before = await unreadNotifications('arjun');
    const ping = await say('maya', C.general, 'Hey @arjun can you review this? Not `@priya`.');
    expect(ping.mentions).toEqual([U.arjun]);
    const note = await S.arjun!.wait('notification.created', (e) => e.notification.messageId === ping.id);
    expect(note.notification.kind).toBe('mention');
    expect(note.notificationsUnread).toBe(before + 1);
    const membership = (await api.get(`/api/channels/${C.general}`, T.arjun)).body.membership;
    expect(membership).toMatchObject({ unread: 1, mentions: 1 });
    const read = await api.post(`/api/channels/${C.general}/read`, T.arjun, {});
    expect(read.body.membership).toMatchObject({ unread: 0, mentions: 0 });
    expect(read.body.notificationsUnread).toBe(before);

    // Editing the mention away removes the notification; adding one creates it.
    const edited = await api.patch(`/api/messages/${ping.id}`, T.maya, { body: 'Never mind, sorted.' });
    expect(edited.body.message.editedAt).not.toBeNull();
    await S.arjun!.wait('message.updated', (e) => e.message.id === ping.id && e.message.body === 'Never mind, sorted.');
    await S.arjun!.wait('notifications.removed', (e) => e.ids.includes(note.notification.id));
    await api.patch(`/api/messages/${ping.id}`, T.maya, { body: 'Actually @priya, could you?' });
    const added = await S.priya!.wait('notification.created', (e) => e.notification.messageId === ping.id && e.notification.kind === 'mention');
    const one = await api.post('/api/notifications/read', T.priya, { ids: [added.notification.id] });
    expect(one.body.ids).toEqual([added.notification.id]);
    expect((await api.patch(`/api/messages/${ping.id}`, T.arjun, { body: 'hijacked' })).status).toBe(403);
  });

  it('adds and removes emoji reactions', async () => {
    const on = await api.post(`/api/messages/${rootId}/reactions`, T.arjun, { emoji: '👍' });
    expect(on.body.reactions).toEqual([{ emoji: '👍', userIds: [U.arjun] }]);
    await S.maya!.wait('reaction.updated', (e) => e.messageId === rootId && e.reactions.length === 1);
    await api.post(`/api/messages/${rootId}/reactions`, T.priya, { emoji: '👍' });
    const off = await api.post(`/api/messages/${rootId}/reactions`, T.arjun, { emoji: '👍' });
    expect(off.body.reactions).toEqual([{ emoji: '👍', userIds: [U.priya] }]);
    expect((await api.post(`/api/messages/${rootId}/reactions`, T.arjun, { emoji: 'ok' })).status).toBe(400);
    expect((await api.post(`/api/messages/${rootId}/reactions`, T.arjun, { emoji: '👍👍' })).status).toBe(400);
  });

  it('pins and saves messages', async () => {
    const pinned = await api.post(`/api/messages/${rootId}/pin`, T.arjun);
    expect(pinned.body.message.pinned.by).toBe(U.arjun);
    await S.maya!.wait('message.updated', (e) => e.message.id === rootId && e.message.pinned !== null);
    const pins = (await api.get(`/api/channels/${C.general}/pins`, T.maya)).body.messages;
    expect(pins[0].id).toBe(rootId);
    expect((await api.post(`/api/messages/${replyId}/pin`, T.arjun)).status).toBe(400);
    expect((await api.del(`/api/messages/${rootId}/pin`, T.maya)).body.message.pinned).toBeNull();

    expect((await api.post(`/api/messages/${rootId}/save`, T.arjun)).body.saved).toBe(true);
    await S.arjun!.wait('saved.updated', (e) => e.messageId === rootId && e.saved);
    const saved = (await api.get('/api/saved', T.arjun)).body.items;
    expect(saved[0].message.id).toBe(rootId);
    expect((await api.del(`/api/messages/${rootId}/save`, T.arjun)).body.saved).toBe(false);
    expect((await api.post(`/api/messages/${rootId}/save`, T.zoe)).status).toBe(200);
  });

  it('deletes own messages and keeps a thread readable', async () => {
    expect((await api.del(`/api/messages/${rootId}`, T.arjun)).status).toBe(403);
    const gone = await api.del(`/api/messages/${rootId}`, T.maya);
    expect(gone.body.tombstone).toMatchObject({ id: rootId, deleted: true, body: '', replyCount: 1, reactions: [] });
    await S.arjun!.wait('message.deleted', (e) => e.id === rootId && e.tombstone !== null);
    expect((await api.get('/api/saved', T.zoe)).body.items).toHaveLength(0);
    // Deleting the last reply removes the placeholder too.
    expect((await api.del(`/api/messages/${replyId}`, T.arjun)).body.tombstone).toBeNull();
    await S.maya!.wait('message.deleted', (e) => e.id === replyId);
    await S.maya!.wait('message.deleted', (e) => e.id === rootId && e.tombstone === null);
    expect((await api.get(`/api/messages/${rootId}`, T.maya)).status).toBe(404);

    const theirs = await say('arjun', C.general, 'Oops, wrong channel');
    expect((await api.del(`/api/messages/${theirs.id}`, T.maya)).status).toBe(403);
    expect((await api.del(`/api/messages/${theirs.id}`, T.priya)).status).toBe(200); // admins can remove any message
  });

  it('marks a conversation as unread from a chosen message', async () => {
    const a = await say('maya', C.general, 'First of two');
    await say('maya', C.general, 'Second of two');
    expect((await api.post(`/api/channels/${C.general}/read`, T.arjun, {})).body.membership.unread).toBe(0);
    const unread = await api.post(`/api/channels/${C.general}/unread`, T.arjun, { messageId: a.id });
    expect(unread.body.membership).toMatchObject({ unread: 2, lastReadId: a.id - 1 });
    await S.arjun!.wait('membership.updated', (e) => e.membership.channelId === C.general && e.membership.unread === 2);
    expect((await api.post(`/api/channels/${C.general}/read`, T.arjun, { lastReadId: a.id })).body.membership.unread).toBe(1);
    expect((await api.post(`/api/channels/${C.general}/read`, T.arjun, {})).body.membership.unread).toBe(0);
    expect((await api.post(`/api/channels/${C.tech}/unread`, T.zoe, { messageId: a.id })).status).toBe(403); // not a member
  });
});

describe('files', () => {
  let imageId = 0;
  let secretFileId = 0;

  it('accepts allowed files and rejects unsafe or fake ones', async () => {
    const ok = await upload('maya', C.general!, 'résumé diagram.png', png, 'image/png');
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.file).toMatchObject({ name: 'résumé diagram.png', kind: 'image', mime: 'image/png', width: 64, height: 40, messageId: null, size: png.length });
    imageId = ok.body.file.id;
    expect(ok.body.file.hasThumb).toBe(false);

    // The browser can send a small preview picture with an image. It is stored and served as the thumbnail.
    const small = makePng(32, 20, (rect) => rect(0, 0, 32, 20, [30, 64, 175]));
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'with-preview.png');
    form.append('thumb', new Blob([new Uint8Array(small)], { type: 'image/png' }), 'thumb.png');
    const withThumb = await api.post(`/api/channels/${C.general}/files`, T.maya, form);
    expect(withThumb.status, JSON.stringify(withThumb.body)).toBe(201);
    expect(withThumb.body.file.hasThumb).toBe(true);
    const pendingId = withThumb.body.file.id;
    expect(Buffer.compare((await api.get(`/api/files/${pendingId}/thumb`, T.maya)).body, small)).toBe(0);
    expect(Buffer.compare((await api.get(`/api/files/${pendingId}`, T.maya)).body, png)).toBe(0);
    // An upload that was never sent can be removed again, but only by the person who uploaded it.
    expect((await api.del(`/api/files/${pendingId}`, T.arjun)).status).toBe(404);
    expect((await api.del(`/api/files/${pendingId}`, T.maya)).status).toBe(204);
    expect((await api.get(`/api/files/${pendingId}`, T.maya)).status).toBe(404);

    const exe = await upload('maya', C.general!, 'setup.exe', Buffer.from('MZ fake program'));
    expect(exe.status).toBe(415);
    const fake = await upload('maya', C.general!, 'holiday.png', Buffer.from('<script>alert(1)</script>'), 'image/png');
    expect(fake.status).toBe(415);
    expect(fake.body.error.code).toBe('type_mismatch');
    expect((await upload('maya', C.general!, 'page.html', Buffer.from('<h1>hi</h1>'), 'text/html')).status).toBe(415);
    expect((await upload('maya', C.general!, 'huge.txt', Buffer.alloc(5 * 1024 * 1024 + 1, 97), 'text/plain')).status).toBe(413);
    expect((await upload('zoe', C.tech!, 'note.txt', Buffer.from('hi'))).status).toBe(403); // not a member of #tech
    expect((await upload('arjun', C.secret!, 'note.txt', Buffer.from('hi'))).status).toBe(404);
  });

  it('attaches uploads to a message and lists them in the files tab', async () => {
    expect((await api.post(`/api/channels/${C.general}/messages`, T.arjun, { body: 'stolen', fileIds: [imageId] })).status).toBe(400); // someone else's upload
    const message = await say('maya', C.general, '', { fileIds: [imageId] });
    expect(message.files.map((f: { id: number }) => f.id)).toEqual([imageId]);
    const notes = await upload('maya', C.general!, 'meeting-notes.txt', Buffer.from('Agenda: quarterly zeppelin budget review'), 'text/plain');
    await say('maya', C.general, 'Notes from today', { fileIds: [notes.body.file.id] });
    const tab = (await api.get(`/api/channels/${C.general}/files`, T.arjun)).body.files;
    expect(tab.slice(0, 2).map((f: { name: string }) => f.name)).toEqual(['meeting-notes.txt', 'résumé diagram.png']);
    const images = (await api.get(`/api/channels/${C.general}/files?kind=image`, T.arjun)).body.files;
    expect(images.every((f: { kind: string }) => f.kind === 'image')).toBe(true);

    const found = (await api.get('/api/search?type=files&q=zeppelin', T.arjun)).body;
    expect(found.files).toHaveLength(1);
    expect(found.files[0].file.name).toBe('meeting-notes.txt');
    expect(found.files[0].snippet).toContain('\u0002zeppelin\u0003');
    expect((await api.get('/api/search?type=files&q=diagram', T.arjun)).body.files[0].file.id).toBe(imageId);
  });

  it('serves files only to people who may read them, with safe headers', async () => {
    expect((await api.get(`/api/files/${imageId}`)).status).toBe(401);
    expect((await api.get(`/api/files/${imageId}?token=${testPassword()}`)).status).toBe(401);
    const viaToken = await api.get(`/api/files/${imageId}?token=${encodeURIComponent(fileToken)}`);
    expect(viaToken.status).toBe(200);
    expect(Buffer.compare(viaToken.body, png)).toBe(0);
    expect(viaToken.headers.get('content-type')).toBe('image/png');
    expect(viaToken.headers.get('x-content-type-options')).toBe('nosniff');
    expect(viaToken.headers.get('content-security-policy')).toContain('sandbox');
    expect(viaToken.headers.get('content-disposition')).toMatch(/^inline; filename="r_sum_ diagram.png"; filename\*=UTF-8''r%C3%A9sum%C3%A9%20diagram\.png$/);
    expect((await api.get(`/api/files/${imageId}/thumb`, T.arjun)).status).toBe(200);
    const unchanged = await fetch(`${api.base}/api/files/${imageId}`, { headers: { authorization: `Bearer ${T.arjun}`, 'if-none-match': viaToken.headers.get('etag') ?? '' } });
    expect(unchanged.status).toBe(304); // the browser's saved copy is still good, so nothing is sent again

    const doc = await upload('maya', C.secret!, 'party-plan.txt', Buffer.from('Cake at four'), 'text/plain');
    secretFileId = doc.body.file.id;
    expect((await api.get(`/api/files/${secretFileId}`, T.zoe)).status).toBe(404); // not sent yet: only the uploader sees it
    await say('maya', C.secret, 'Plan attached', { fileIds: [secretFileId] });
    const text = await api.get(`/api/files/${secretFileId}`, T.zoe);
    expect(text.status).toBe(200);
    expect(text.headers.get('content-disposition')).toMatch(/^attachment/); // documents are downloaded, never shown in the page
    expect((await api.get(`/api/files/${secretFileId}`, T.arjun)).status).toBe(404);
    expect((await api.get(`/api/channels/${C.secret}/files`, T.arjun)).status).toBe(404);
    expect((await api.get('/api/search?type=files&q=party', T.arjun)).body.files).toHaveLength(0);
  });
});

describe('search', () => {
  it('finds messages by text with channel, person and date filters', async () => {
    const mango = (await api.get('/api/search?q=mango%20pickle', T.maya)).body;
    expect(mango.total).toBe(1);
    expect(mango.messages[0].message.channelId).toBe(C.random);
    expect(mango.messages[0].snippet).toMatch(/\u0002mango\u0003 \u0002pickle\u0003/);

    const deploy = (await api.get('/api/search?q=deploy&limit=50', T.maya)).body;
    expect(deploy.total).toBeGreaterThan(2); // the prefix also matches "deployment" and "deploying"
    const inTech = (await api.get(`/api/search?q=deploy&channelId=${C.tech}&limit=50`, T.maya)).body;
    expect(inTech.total).toBeGreaterThan(0);
    expect(inTech.total).toBeLessThan(deploy.total);
    expect(inTech.messages.every((m: { message: { channelId: number } }) => m.message.channelId === C.tech)).toBe(true);
    const author = inTech.messages[0].message.userId;
    const byPerson = (await api.get(`/api/search?q=deploy&userId=${author}&limit=50`, T.maya)).body;
    expect(byPerson.messages.every((m: { message: { userId: number } }) => m.message.userId === author)).toBe(true);

    const recent = (await api.get(`/api/search?q=mango&from=${encodeURIComponent(future(-3600_000))}`, T.maya)).body;
    expect(recent.total).toBe(0);
    const old = (await api.get(`/api/search?q=mango&to=${encodeURIComponent(future(-3600_000))}`, T.maya)).body;
    expect(old.total).toBe(1);
    expect((await api.get('/api/search?q=', T.maya)).status).toBe(400);
    expect((await api.get(`/api/search?q=&userId=${U.maya}&limit=5`, T.maya)).body.messages).toHaveLength(5); // filters alone are enough
    expect((await api.get('/api/search?q=%27%29%3B%20drop%20table%20users%3B--', T.maya)).status).toBe(200);
  });

  it('never returns messages from conversations the person cannot read', async () => {
    const mine = (await api.get('/api/search?q=surprise%20party', T.maya)).body;
    expect(mine.total).toBe(1);
    expect((await api.get('/api/search?q=surprise%20party', T.arjun)).body.total).toBe(0);
    expect((await api.get(`/api/search?q=party&channelId=${C.secret}`, T.arjun)).status).toBe(404);
    expect((await api.get('/api/search?q=onboarding', T.arjun)).body.total).toBe(0); // only in a private channel and a DM
    expect((await api.get('/api/search?q=onboarding', T.maya)).body.total).toBe(2);
  });
});

describe('announcements', () => {
  it('lets only admins post, and counts who marked it as read', async () => {
    const refused = await api.post(`/api/channels/${C.announcements}/messages`, T.maya, { body: 'Can I post here?' });
    expect(refused.status).toBe(403);
    const posted = await api.post(`/api/channels/${C.announcements}/messages`, T.priya, { body: '**Fire drill** on Monday at 11 am.' });
    expect(posted.status).toBe(201);
    const id = posted.body.message.id;
    expect(posted.body.message).toMatchObject({ announcement: true, ack: { count: 0 } });
    const total = posted.body.message.ack.total;
    expect(total).toBeGreaterThanOrEqual(8); // every member except the author

    const live = await S.maya!.wait('message.created', (e) => e.message.id === id);
    expect(live.message.ack).toBeUndefined(); // the read count is for admins only
    expect((await S.maya!.wait('notification.created', (e) => e.notification.messageId === id)).notification.kind).toBe('announcement');
    expect((await api.get(`/api/messages/${id}`, T.maya)).body.message.viewer).toEqual({ acked: false });

    const acked = await api.post(`/api/messages/${id}/ack`, T.maya);
    expect(acked.body).toEqual({ acked: true });
    await S.maya!.wait('ack.mine', (e) => e.messageId === id);
    expect((await S.priya!.wait('ack.count', (e) => e.messageId === id && e.ack.count === 1)).ack.total).toBe(total);
    await api.post(`/api/messages/${id}/ack`, T.maya); // pressing twice does not count twice
    await api.post(`/api/messages/${id}/ack`, T.arjun);
    await S.priya!.wait('ack.count', (e) => e.messageId === id && e.ack.count === 2);
    await S.maya!.sync();
    expect(S.maya!.all('ack.count')).toHaveLength(0);

    const detail = await api.get(`/api/messages/${id}/acks`, T.priya);
    expect(detail.body.read.map((r: { userId: number }) => r.userId)).toEqual([U.maya, U.arjun]);
    expect(detail.body.unread).toContain(U.zoe);
    expect(detail.body.unread).toHaveLength(total - 2);
    expect((await api.get(`/api/messages/${id}/acks`, T.maya)).status).toBe(403);
    expect((await api.get(`/api/messages/${id}`, T.priya)).body.message.ack).toEqual({ count: 2, total });

    // Members can still reply in a thread and react.
    expect((await api.post(`/api/channels/${C.announcements}/messages`, T.maya, { body: 'Which exit do we use?', threadRootId: id })).status).toBe(201);
    expect((await api.post(`/api/messages/${id}/reactions`, T.maya, { emoji: '👍' })).status).toBe(200);
    const normal = await say('maya', C.general, 'Not an announcement');
    expect((await api.post(`/api/messages/${normal.id}/ack`, T.arjun)).status).toBe(400);
  });
});

describe('polls', () => {
  it('runs a single-choice poll with live results', async () => {
    const created = await api.post(`/api/channels/${C.general}/polls`, T.maya, { question: 'Where for the offsite?', options: ['Goa', 'Coorg', 'Pondicherry'], multiple: false, anonymous: false });
    expect(created.status).toBe(201);
    const { id, poll } = created.body.message;
    const [goa, coorg] = poll.options.map((o: { id: number }) => o.id);
    expect(created.body.message).toMatchObject({ kind: 'poll', body: 'Where for the offsite?', viewer: { pollVotes: [] } });
    await S.arjun!.wait('message.created', (e) => e.message.id === id && e.message.poll?.options.length === 3);

    const vote = await api.post(`/api/messages/${id}/poll/vote`, T.arjun, { optionIds: [goa] });
    expect(vote.body.votes).toEqual([goa]);
    expect(vote.body.poll.options[0]).toMatchObject({ count: 1, voterIds: [U.arjun] });
    await S.maya!.wait('poll.updated', (e) => e.messageId === id && e.poll.totalVoters === 1);
    expect((await api.post(`/api/messages/${id}/poll/vote`, T.arjun, { optionIds: [goa, coorg] })).status).toBe(400);
    expect((await api.post(`/api/messages/${id}/poll/vote`, T.arjun, { optionIds: [999999] })).status).toBe(400);
    const changed = await api.post(`/api/messages/${id}/poll/vote`, T.arjun, { optionIds: [coorg] });
    expect(changed.body.poll.options.map((o: { count: number }) => o.count)).toEqual([0, 1, 0]);
    await api.post(`/api/messages/${id}/poll/vote`, T.priya, { optionIds: [coorg] });
    expect((await api.get(`/api/messages/${id}`, T.arjun)).body.message).toMatchObject({ viewer: { pollVotes: [coorg] }, poll: { totalVoters: 2 } });
    const cleared = await api.post(`/api/messages/${id}/poll/vote`, T.priya, { optionIds: [] });
    expect(cleared.body.poll.totalVoters).toBe(1);

    expect((await api.post(`/api/messages/${id}/poll/close`, T.arjun)).status).toBe(403);
    const closed = await api.post(`/api/messages/${id}/poll/close`, T.maya);
    expect(closed.body.poll.closedAt).not.toBeNull();
    await S.arjun!.wait('poll.updated', (e) => e.messageId === id && e.poll.closedAt !== null);
    expect((await api.post(`/api/messages/${id}/poll/vote`, T.priya, { optionIds: [goa] })).status).toBe(403);
    expect((await api.patch(`/api/messages/${id}`, T.maya, { body: 'edited question' })).status).toBe(400);
  });

  it('supports multiple choice and anonymous polls', async () => {
    const created = await api.post(`/api/channels/${C.general}/polls`, T.maya, { question: 'Snacks?', options: ['Samosa', 'Fruit', 'Cake'], multiple: true, anonymous: true });
    const { id, poll } = created.body.message;
    const ids = poll.options.map((o: { id: number }) => o.id);
    const vote = await api.post(`/api/messages/${id}/poll/vote`, T.arjun, { optionIds: [ids[0], ids[2]] });
    expect(vote.body.poll.options.map((o: { count: number }) => o.count)).toEqual([1, 0, 1]);
    expect(vote.body.poll.options[0].voterIds).toBeUndefined(); // anonymous: nobody can see who voted
    expect(vote.body.poll.totalVoters).toBe(1);
    expect((await api.post(`/api/channels/${C.general}/polls`, T.maya, { question: 'One option?', options: ['Only'] })).status).toBe(400);
    expect((await api.post(`/api/channels/${C.general}/polls`, T.maya, { question: 'Same?', options: ['A', 'a'] })).status).toBe(400);
  });
});

describe('scheduled messages', () => {
  it('sends a message at its time, and reports one that can no longer be sent', async () => {
    expect((await api.post('/api/scheduled', T.maya, { channelId: C.general, body: 'too late', sendAt: future(-60_000) })).status).toBe(400);
    expect((await api.post('/api/scheduled', T.zoe, { channelId: C.tech, body: 'not a member', sendAt: future(3600_000) })).status).toBe(403);
    const first = await api.post('/api/scheduled', T.maya, { channelId: C.general, body: 'Standup starts in five minutes', sendAt: future(3600_000) });
    expect(first.status).toBe(201);
    expect(first.body.item.status).toBe('pending');
    await S.maya!.wait('scheduled.updated', (e) => e.pending === 2);
    const doomed = await api.post('/api/scheduled', T.arjun, { channelId: C.apollo, body: 'Launch checklist', sendAt: future(3600_000) });
    await api.post(`/api/channels/${C.apollo}/leave`, T.arjun);

    // Nothing is due yet; two hours later both are handled.
    expect(await runDue()).toBe(0);
    expect(await runDue(new Date(Date.now() + 2 * 3600_000))).toBe(2);
    const live = await S.arjun!.wait('message.created', (e) => e.message.body === 'Standup starts in five minutes');
    expect(live.message.userId).toBe(U.maya);
    const mine = (await api.get('/api/scheduled', T.maya)).body.items;
    expect(mine.find((s: { id: number }) => s.id === first.body.item.id)).toMatchObject({ status: 'sent', sentMessageId: live.message.id });
    const failed = (await api.get('/api/scheduled', T.arjun)).body.items.find((s: { id: number }) => s.id === doomed.body.item.id);
    expect(failed).toMatchObject({ status: 'failed', sentMessageId: null });
    expect(failed.error).toMatch(/Join this channel/);
    expect(await runDue(new Date(Date.now() + 2 * 3600_000))).toBe(0); // never sent twice
  });

  it('can be edited, sent now or cancelled', async () => {
    const item = (await api.post('/api/scheduled', T.maya, { channelId: C.general, body: 'Draft', sendAt: future(7200_000) })).body.item;
    const edited = await api.patch(`/api/scheduled/${item.id}`, T.maya, { body: 'Final wording' });
    expect(edited.body.item.body).toBe('Final wording');
    expect((await api.patch(`/api/scheduled/${item.id}`, T.arjun, { body: 'not mine' })).status).toBe(404);
    expect((await api.post(`/api/scheduled/${item.id}/send`, T.maya)).status).toBe(200);
    await S.arjun!.wait('message.created', (e) => e.message.body === 'Final wording'); // sent by the timer, not by the test

    const other = (await api.post('/api/scheduled', T.maya, { channelId: C.general, body: 'Cancel me', sendAt: future(7200_000) })).body.item;
    expect((await api.del(`/api/scheduled/${other.id}`, T.maya)).status).toBe(204);
    expect((await api.get('/api/scheduled', T.maya)).body.items.some((s: { id: number }) => s.id === other.id)).toBe(false);
  });
});

describe('notification settings', () => {
  it('stores do-not-disturb hours and mention-only mode', async () => {
    const saved = await api.put('/api/me/settings', T.arjun, { notifyMode: 'mentions', dndEnabled: true, dndStart: 1320, dndEnd: 420 });
    expect(saved.body.settings).toEqual({ notifyMode: 'mentions', dndEnabled: true, dndStart: 1320, dndEnd: 420 });
    await S.arjun!.wait('settings.updated', (e) => e.settings.dndEnabled && e.settings.notifyMode === 'mentions');
    expect((await api.put('/api/me/settings', T.arjun, { dndStart: 2000 })).status).toBe(400);
    expect((await api.put('/api/me/settings', T.arjun, { notifyMode: 'loud' })).status).toBe(400);
    expect((await api.get('/api/auth/me', T.arjun)).body.user.settings.dndEnd).toBe(420);
  });

  it('mutes a channel except for mentions by name', async () => {
    const muted = await api.put(`/api/channels/${C.general}/notify`, T.arjun, { notify: 'muted' });
    expect(muted.body.membership.notify).toBe('muted');
    const before = await unreadNotifications('arjun');
    const zoeBefore = await unreadNotifications('zoe');
    await say('priya', C.general, '@channel the kitchen is being cleaned at 3 pm');
    expect(await unreadNotifications('zoe')).toBe(zoeBefore + 1);
    expect(await unreadNotifications('arjun')).toBe(before); // muted
    await say('priya', C.general, '@arjun please bring the projector');
    expect(await unreadNotifications('arjun')).toBe(before + 1);
    await api.put(`/api/channels/${C.general}/notify`, T.arjun, { notify: 'default' });

    const read = await api.post('/api/notifications/read', T.arjun, { all: true });
    expect(read.body).toEqual({ ids: 'all', notificationsUnread: 0 });
    const list = (await api.get('/api/notifications?limit=5', T.arjun)).body;
    expect(list.items).toHaveLength(5);
    expect(list.hasMore).toBe(true);
    expect(list.items[0].excerpt).toContain('projector');
  });
});

describe('admin panel', () => {
  let newUserId = 0;

  it('is closed to members', async () => {
    for (const path of ['/api/admin/overview', '/api/admin/users', '/api/admin/channels', `/api/admin/channels/${C.general}/export?format=csv`]) {
      expect((await api.get(path, T.maya)).status, path).toBe(403);
    }
    expect((await api.post('/api/admin/users', T.maya, { name: 'Sneaky Admin', email: 'sneaky@example.com', role: 'admin' })).status).toBe(403);
    expect((await api.post('/api/admin/demo/reset', T.maya)).status).toBe(403);
  });

  it('shows the workspace overview and hides real email addresses in demo mode', async () => {
    const overview = (await api.get('/api/admin/overview', T.priya)).body;
    expect(overview.users).toEqual({ total: 9, active: 9, admins: 1 });
    expect(overview.files.bytes).toBeGreaterThan(0);
    expect(overview.online).toBeGreaterThanOrEqual(4);
    const users = (await api.get('/api/admin/users', T.priya)).body.users;
    expect(users.find((u: { id: number }) => u.id === U.zoe).email).toBe('z•••@e•••.com');
    expect(users.find((u: { id: number }) => u.id === U.priya).email).toBe('admin@teamtalk.example');
    expect(users.find((u: { id: number }) => u.id === U.maya).messageCount).toBeGreaterThan(10);
  });

  it('creates members, changes roles and deactivates accounts', async () => {
    const created = await api.post('/api/admin/users', T.priya, { name: 'Noah Kim', email: 'noah@example.com', role: 'member', title: 'Intern' });
    expect(created.status).toBe(201);
    newUserId = created.body.user.id;
    await S.maya!.wait('user.created', (e) => e.user.id === newUserId);
    await login('noah', 'noah@example.com', created.body.temporaryPassword);
    S.noah = await Socket.open(running.port, T.noah!);
    expect((await api.get('/api/admin/users', T.noah)).status).toBe(403);

    const promoted = await api.patch(`/api/admin/users/${newUserId}`, T.priya, { role: 'admin' });
    expect(promoted.body.user.role).toBe('admin');
    await S.maya!.wait('user.updated', (e) => e.user.id === newUserId && e.user.role === 'admin');
    expect((await api.get('/api/admin/users', T.noah)).status).toBe(200); // takes effect at once, without signing in again
    await api.patch(`/api/admin/users/${newUserId}`, T.priya, { role: 'member' });
    expect((await api.get('/api/admin/users', T.noah)).status).toBe(403);

    expect((await api.patch(`/api/admin/users/${U.maya}`, T.priya, { role: 'admin' })).status).toBe(403); // shared demo login
    expect((await api.patch(`/api/admin/users/${U.priya}`, T.priya, { isActive: false })).status).toBe(403);
    expect((await api.post(`/api/admin/users/${U.maya}/reset-password`, T.priya)).status).toBe(403);

    const reset = await api.post(`/api/admin/users/${newUserId}/reset-password`, T.priya);
    expect(await S.noah.waitClosed()).toBe(4401);
    expect((await api.get('/api/auth/me', T.noah)).status).toBe(401);
    await login('noah', 'noah@example.com', reset.body.temporaryPassword);
    S.noah = await Socket.open(running.port, T.noah!);

    const off = await api.patch(`/api/admin/users/${newUserId}`, T.priya, { isActive: false });
    expect(off.body.user.isActive).toBe(false);
    expect(await S.noah.waitClosed()).toBe(4401);
    expect((await api.get('/api/auth/me', T.noah)).status).toBe(401);
    const blocked = await api.post('/api/auth/login', null, { email: 'noah@example.com', password: reset.body.temporaryPassword });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('deactivated');
    await S.maya!.wait('user.updated', (e) => e.user.id === newUserId && !e.user.isActive);
  });

  it('manages channels without reading private ones', async () => {
    const channels = (await api.get('/api/admin/channels', T.priya)).body.channels;
    expect(channels.find((c: { id: number }) => c.id === C.secret)).toEqual({
      id: C.secret, kind: 'channel', name: 'secret-plans', visibility: 'private', isDefault: false, archivedAt: null, canRead: false,
    }); // No private descriptions, activity, participants or counts, not even placeholders.
    const joinedPrivate = channels.find((c: { id: number }) => c.id === C['design-crit']);
    expect(joinedPrivate).toMatchObject({ canRead: true, visibility: 'private', createdBy: U.maya });
    expect(joinedPrivate.messageCount).toBeGreaterThan(0);
    expect(joinedPrivate.memberCount).toBeGreaterThan(0);
    expect(channels.find((c: { id: number }) => c.id === C.general).canRead).toBe(true);
    expect(channels.every((c: { kind: string }) => c.kind === 'channel')).toBe(true); // direct messages are never listed
    expect((await api.get(`/api/channels/${C.secret}/messages`, T.priya)).status).toBe(404);
    expect((await api.get(`/api/admin/channels/${C.secret}/export?format=csv`, T.priya)).status).toBe(403);
    expect((await api.post(`/api/admin/channels/${C.secret}/archive`, T.priya)).body.channel.archivedAt).not.toBeNull();
    await S.maya!.wait('channel.updated', (e) => e.channel.id === C.secret && e.channel.archivedAt !== null);
    expect((await api.post(`/api/admin/channels/${C.secret}/unarchive`, T.priya)).body.channel.archivedAt).toBeNull();
  });

  it('exports channel history as CSV and PDF', async () => {
    await say('maya', C.general, '=HYPERLINK("http://evil.example","click")');
    const csv = await api.get(`/api/admin/channels/${C.general}/export?format=csv&tz=Asia/Kolkata`, T.priya);
    expect(csv.status).toBe(200);
    expect(csv.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(csv.headers.get('content-disposition')).toMatch(/^attachment; filename="teamtalk-general-\d{4}-\d{2}-\d{2}\.csv"/);
    const text = (csv.body as Buffer).toString('utf8');
    expect(text.charCodeAt(0)).toBe(0xfeff);
    const lines = text.split('\r\n');
    expect(lines[0]).toContain('"Date (Asia/Kolkata)"');
    expect(Number(csv.headers.get('x-teamtalk-messages'))).toBeGreaterThan(30);
    expect(text).toContain('Welcome to the Sunbird Studio workspace');
    expect(text).toContain('"Priya Raman created this channel"');
    expect(text).toContain('weekly-active-users.png');
    expect(text).toContain(`"'=HYPERLINK(""http://evil.example"",""click"")"`); // shown as text, never run as a formula
    expect(text).toContain('- Thursday: 5 votes');

    const pdf = await api.get(`/api/admin/channels/${C.general}/export?format=pdf&tz=Asia/Kolkata`, T.priya);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    expect((pdf.body as Buffer).subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect((pdf.body as Buffer).subarray(-6).toString('latin1')).toContain('%%EOF');
    expect((pdf.body as Buffer).length).toBeGreaterThan(20_000);

    const ranged = await api.get(`/api/admin/channels/${C.general}/export?format=csv&from=${encodeURIComponent(future(-3600_000))}`, T.priya);
    expect(Number(ranged.headers.get('x-teamtalk-messages'))).toBeLessThan(Number(csv.headers.get('x-teamtalk-messages')));
    expect((await api.get(`/api/admin/channels/${C.general}/export?format=docx`, T.priya)).status).toBe(400);
    expect((await api.get(`/api/admin/channels/999999/export?format=csv`, T.priya)).status).toBe(404);
  });
});

describe('safety', () => {
  it('answers bad requests with clear JSON errors', async () => {
    const res = await fetch(`${api.base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email": ' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('bad_json');
    const missing = await api.get('/api/nothing-here', T.maya);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('not_found');
    expect((await api.get('/api/messages/abc', T.maya)).status).toBe(404);
    expect((await api.get('/api/channels/-1/messages', T.maya)).status).toBe(404);
    const headers = (await api.get('/health')).headers;
    expect(headers.get('x-powered-by')).toBeNull();
    expect(headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('allows only the configured web app origin', async () => {
    const good = await fetch(`${api.base}/api/config`, { headers: { origin: 'http://localhost:5310' } });
    expect(good.headers.get('access-control-allow-origin')).toBe('http://localhost:5310');
    const bad = await fetch(`${api.base}/api/config`, { headers: { origin: 'https://evil.example' } });
    expect(bad.headers.get('access-control-allow-origin')).toBeNull();

    const rejected = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${running.port}/ws`, { origin: 'https://evil.example' });
      ws.on('open', () => resolve('opened'));
      ws.on('error', (err) => resolve(err.message));
    });
    expect(rejected).toContain('403');
  });

  it('closes sockets that do not sign in correctly', async () => {
    const socket = new Socket(running.port);
    await socket.opened;
    socket.send({ t: 'auth', token: testPassword() });
    expect(await socket.waitClosed()).toBe(4401);
    const early = new Socket(running.port);
    await early.opened;
    early.send({ t: 'typing', channelId: C.general }); // anything before signing in
    expect(await early.waitClosed()).toBe(4401);
  });

  it('ends the session everywhere on sign-out', async () => {
    const session = await api.post('/api/auth/login', null, { email: 'zoe@example.com', password: ZOE_NEXT });
    const token = session.body.token;
    const boot = (await api.get('/api/bootstrap', token)).body;
    const socket = await Socket.open(running.port, token);
    const link = `/api/files/${(await api.get(`/api/channels/${C.general}/files?limit=1`, token)).body.files[0].id}?token=${encodeURIComponent(boot.fileToken.token)}`;
    expect((await api.get(link)).status).toBe(200);
    expect((await api.post('/api/auth/logout', token)).status).toBe(204);
    expect(await socket.waitClosed()).toBe(4401);
    expect((await api.get('/api/bootstrap', token)).status).toBe(401);
    expect((await api.get(link)).status).toBe(401); // file links die with the session
    expect((await api.get('/api/auth/me', T.zoe)).status).toBe(200); // other sessions are untouched
  });
});

describe('demo reset', () => {
  it('puts the demo workspace back to its starting state', async () => {
    expect((await api.post('/api/admin/demo/reset', T.priya)).status).toBe(204);
    await S.maya!.wait('demo.reset');
    expect(await S.maya!.waitClosed()).toBe(4401);
    expect((await api.get('/api/bootstrap', T.maya)).status).toBe(401);
    expect((await api.post('/api/auth/login', null, { email: 'zoe@example.com', password: ZOE_NEXT })).status).toBe(401);
    await login('maya', 'maya@teamtalk.example', P.maya!);
    const boot = (await api.get('/api/bootstrap', T.maya)).body;
    expect(boot.users).toHaveLength(8);
    expect(boot.channels.some((c: { name: string }) => c.name === 'secret-plans')).toBe(false);
    expect(boot.notificationsUnread).toBe(2);
    expect((await api.get('/health')).body.ok).toBe(true);
  });

  it('keeps demo credentials across restarts and upgrades only demo hashes', async () => {
    const before = (await api.get('/api/config')).body.demoLogins;
    const password = testPassword();
    const real = await api.post('/api/auth/signup', null, { name: 'Restart Tester', email: 'restart@example.com', password });
    expect(real.status).toBe(201);
    const original = await db.one<{ password_hash: string }>('select password_hash from users where id = $1', [real.body.user.id]);
    // Simulate an older demo database without storing its old credentials in this test.
    await db.query('update users set password_hash = $1 where email = $2 and is_demo', [await hashPassword(testPassword()), 'maya@teamtalk.example']);
    await running.close();
    running = await start(config, () => undefined);
    api = makeApi(`http://127.0.0.1:${running.port}`);
    const after = (await api.get('/api/config')).body.demoLogins;
    expect(JSON.stringify(before) === JSON.stringify(after)).toBe(true);
    for (const person of after) expect((await api.post('/api/auth/login', null, person)).status).toBe(200);
    const unchanged = await db.one<{ password_hash: string }>('select password_hash from users where id = $1', [real.body.user.id]);
    expect(original?.password_hash === unchanged?.password_hash).toBe(true);
    expect((await api.post('/api/auth/login', null, { email: 'restart@example.com', password })).status).toBe(200);
  });
});
