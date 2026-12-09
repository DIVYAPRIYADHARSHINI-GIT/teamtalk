// Actual Zustand store, reducer and HTTP client; only fetch/socket/browser boundaries are fake.
// Deferred headers/bodies and fake timers make these races deterministic. No server, DB or browser.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyView } from '../src/store/reducer.ts';
import type { ChannelDto, MeDto, MembershipDto, MessageDto, ReadResponse, ServerEvent } from '../src/types.ts';

const socket = vi.hoisted(() => ({ event: (_event: ServerEvent) => {} }));
vi.mock('../src/lib/config.ts', () => ({ API_URL: 'https://api.example.test' }));
vi.mock('../src/lib/socket.ts', () => ({
  LiveSocket: class {
    constructor(hooks: { onEvent: (event: ServerEvent) => void }) { socket.event = hooks.onEvent; }
    start() {}
    stop() {}
    retryNow() {}
    send() { return false; }
  },
}));

const CHANNEL = 15;
const READ = `/api/channels/${CHANNEL}/read`;
const LEAVE = `/api/channels/${CHANNEL}/leave`;
const JOIN = `/api/channels/${CHANNEL}/join`;
const SESSION_A = 'synthetic-session-a';
const SESSION_B = 'synthetic-session-b';
const joinedAt = '2026-12-01T06:00:00.000Z';
const rejoinedAt = '2026-12-02T06:00:00.000Z';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const noContent = () => new Response(null, { status: 204 });
const denial = (status: number) => json({ error: { code: 'synthetic_policy', message: 'Synthetic policy denial.' } }, status);

function person(id = 1): MeDto {
  return { id, name: `Fixture ${id}`, handle: `fixture-${id}`, title: '', role: 'member', avatarColor: 0,
    isActive: true, isDemo: false, lastSeenAt: null, email: `fixture-${id}@example.test`,
    settings: { notifyMode: 'all', dndEnabled: false, dndStart: 1320, dndEnd: 480 } };
}
function channel(id = CHANNEL, visibility: ChannelDto['visibility'] = 'private'): ChannelDto {
  return { id, kind: 'channel', name: `fixture-${id}`, visibility, isAnnouncement: false, isDefault: false,
    description: '', topic: '', createdBy: 1, createdAt: joinedAt, archivedAt: null, memberCount: 3, memberIds: null, lastMessageAt: null };
}
function membership(patch: Partial<MembershipDto> = {}): MembershipDto {
  return { channelId: CHANNEL, notify: 'default', lastReadId: 10, unread: 2, mentions: 1, hidden: false, joinedAt, ...patch };
}
function readResult(patch: Partial<MembershipDto> = {}): ReadResponse {
  return { membership: membership({ lastReadId: 12, unread: 0, mentions: 0, ...patch }), notificationsUnread: 0 };
}
function message(id: number): MessageDto {
  return { id, channelId: CHANNEL, userId: 3, threadRootId: null, kind: 'text', body: 'Synthetic message', createdAt: rejoinedAt,
    editedAt: null, deleted: false, clientId: null, mentions: [], mentionScope: null, files: [], reactions: [], previews: [],
    replyCount: 0, lastReplyAt: null, replyUserIds: [], pinned: null, poll: null, system: null, announcement: false };
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const flush = async () => { for (let i = 0; i < 40; i += 1) await Promise.resolve(); };
// Never await a potentially stuck operation in a regression assertion.
function outcomeOf(promise: Promise<unknown>) {
  const outcome: { state: 'pending' | 'fulfilled' | 'rejected'; error?: unknown } = { state: 'pending' };
  void promise.then(() => { outcome.state = 'fulfilled'; }, (error) => { outcome.state = 'rejected'; outcome.error = error; });
  return outcome;
}
class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}

type Request = { path: string; method: string; authorization: string | null; signal: AbortSignal };
let app: typeof import('../src/store/store.ts');
let client: typeof import('../src/lib/api.ts');
let routes: Map<string, () => Response | Promise<Response>>;
let requests: Request[];
let unexpected: string[];
let storage: MemoryStorage;
let navigate: ReturnType<typeof vi.fn<(to: string, options?: { replace?: boolean }) => void>>;
const state = () => app.useApp.getState();
const calls = (path: string) => requests.filter((request) => request.path === path);
const paths = () => requests.map((request) => `${request.method} ${request.path}`);

function signedIn(id = 1, token = SESSION_A) {
  app.useApp.setState({ ...app.useApp.getInitialState(), token, me: person(id), phase: 'ready', conn: 'online',
    channels: { [CHANNEL]: channel() }, memberships: { [CHANNEL]: membership() },
    views: { [CHANNEL]: { ...emptyView, loaded: true, ids: [11, 12] } }, activeChannelId: CHANNEL, notificationsUnread: 8,
    prefs: { theme: 'light', sound: false, desktop: false, enterSends: true } }, true);
  storage.setItem('teamtalk.last', `${id}:${CHANNEL}`);
}
function pending(path: string) {
  const response = deferred<Response>(); routes.set(path, () => response.promise); return response;
}
async function startRead() {
  const response = pending(READ);
  app.syncReading(); await vi.advanceTimersByTimeAsync(350);
  expect(calls(READ)).toHaveLength(1);
  return response;
}
function rejoin(next = membership({ joinedAt: rejoinedAt, lastReadId: 40, unread: 5, mentions: 2, notify: 'muted' })) {
  socket.event({ t: 'channel.left', channelId: CHANNEL });
  socket.event({ t: 'channel.joined', channel: channel(), membership: next });
  app.useApp.setState({ notificationsUnread: 19 });
  return next;
}

beforeEach(async () => {
  vi.useFakeTimers(); vi.resetModules();
  storage = new MemoryStorage(); requests = []; unexpected = [];
  routes = new Map([[READ, () => json(readResult())], [LEAVE, noContent]]);
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true });
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
    const path = new URL(url).pathname;
    requests.push({ path, method: options.method ?? 'GET', authorization: new Headers(options.headers).get('authorization'), signal: options.signal! });
    const route = routes.get(path);
    if (!route) { unexpected.push(path); return denial(400); }
    return route();
  }));
  app = await import('../src/store/store.ts'); client = await import('../src/lib/api.ts');
  navigate = vi.fn(); app.setNavigator(navigate); signedIn();
});
afterEach(() => {
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  expect(unexpected).toEqual([]);
});

describe('automatic channel reads and own leave ordering', () => {
  it('retains the 350ms delay and coalesces queued automatic reads', async () => {
    app.syncReading(); app.syncReading(); app.syncReading();
    await vi.advanceTimersByTimeAsync(349); expect(requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(paths()).toEqual([`POST ${READ}`]);
    expect(state().memberships[CHANNEL]).toEqual(readResult().membership);
    expect(state().notificationsUnread).toBe(0);
  });

  it('drains dispatched headers AND body before leave, without aborting or applying the old read', async () => {
    const read = await startRead(); const leave = pending(LEAVE);
    const outcome = outcomeOf(app.leaveChannel(CHANNEL));
    expect(state().reading).toBeNull();
    app.syncReading(); await vi.advanceTimersByTimeAsync(700);
    expect(paths()).toEqual([`POST ${READ}`]);
    expect(calls(READ)[0]!.signal.aborted).toBe(false);
    const body = deferred<ReadResponse>(); const response = json({}); response.json = () => body.promise;
    read.resolve(response); await flush();
    expect(outcome.state).toBe('pending'); expect(calls(LEAVE)).toHaveLength(0);
    body.resolve(readResult()); await flush();
    expect(paths()).toEqual([`POST ${READ}`, `POST ${LEAVE}`]);
    expect(state().notificationsUnread).toBe(8);
    expect(state().memberships[CHANNEL]).toEqual(membership());
    expect(requests.every((request) => !request.signal.aborted && request.authorization === `Bearer ${SESSION_A}`)).toBe(true);
    leave.resolve(noContent()); await flush();
    expect(outcome.state).toBe('fulfilled');
    expect(state().memberships[CHANNEL]).toBeUndefined();
    expect(storage.getItem('teamtalk.last')).toBeNull();
    expect(navigate).toHaveBeenCalledWith('/', { replace: true });
    expect(state().toasts).toEqual([]);
  });

  it('cancels only queued work and blocks every new read trigger while leave is pending', async () => {
    const leave = pending(LEAVE);
    app.syncReading(); await vi.advanceTimersByTimeAsync(100);
    const outcome = outcomeOf(app.leaveChannel(CHANNEL)); await flush();
    for (let i = 0; i < 3; i += 1) {
      app.syncReading(); socket.event({ t: 'message.created', message: message(13 + i) });
      await vi.advanceTimersByTimeAsync(350);
    }
    expect(paths()).toEqual([`POST ${LEAVE}`]);
    expect(state().reading).toBeNull(); expect(calls(LEAVE)[0]!.signal.aborted).toBe(false);
    leave.resolve(noContent()); await flush();
    expect(outcome.state).toBe('fulfilled'); expect(vi.getTimerCount()).toBe(0);
  });

  it('shares duplicate leaves, including their wait on one dispatched read', async () => {
    const read = await startRead(); const leave = pending(LEAVE);
    const first = app.leaveChannel(CHANNEL), second = app.leaveChannel(CHANNEL);
    const one = outcomeOf(first), two = outcomeOf(second);
    expect(first).toBe(second);
    await flush(); expect(calls(LEAVE)).toHaveLength(0);
    read.resolve(json(readResult())); await flush();
    expect(calls(LEAVE)).toHaveLength(1);
    leave.resolve(noContent()); await flush();
    expect(one.state).toBe('fulfilled'); expect(two.state).toBe('fulfilled');
  });

  it('allows only one read flight and coalesces newer messages/focus into one follow-up', async () => {
    const read = await startRead();
    socket.event({ t: 'message.created', message: message(13) });
    app.syncReading(); app.syncReading(); await vi.advanceTimersByTimeAsync(1000);
    expect(calls(READ)).toHaveLength(1);
    routes.set(READ, () => json(readResult({ lastReadId: 13 })));
    read.resolve(json(readResult())); await flush();
    await vi.advanceTimersByTimeAsync(349); expect(calls(READ)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1); expect(calls(READ)).toHaveLength(2);
    expect(state().memberships[CHANNEL]?.lastReadId).toBe(13);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases a failed read without a blind retry and allows the next focus trigger', async () => {
    const read = await startRead(); read.resolve(denial(403)); await flush();
    await vi.advanceTimersByTimeAsync(2000); expect(calls(READ)).toHaveLength(1);
    expect(state().memberships[CHANNEL]).toEqual(membership());
    routes.set(READ, () => json(readResult()));
    app.syncReading(); await vi.advanceTimersByTimeAsync(350);
    expect(calls(READ)).toHaveLength(2); expect(state().notificationsUnread).toBe(0);
  });

  it.each([403, 500])('settles a failed read (HTTP %s) before trying the user-requested leave', async (status) => {
    const read = await startRead(); const outcome = outcomeOf(app.leaveChannel(CHANNEL));
    await flush(); expect(calls(LEAVE)).toHaveLength(0);
    read.resolve(denial(status)); await flush();
    expect(outcome.state).toBe('fulfilled');
    expect(paths()).toEqual([`POST ${READ}`, `POST ${LEAVE}`]);
    expect(requests.every((request) => !request.signal.aborted)).toBe(true);
    expect(state().memberships[CHANNEL]).toBeUndefined();
  });

  it('waits for the existing API retry/backoff as part of the same read flight', async () => {
    const read = await startRead(); const retry = deferred<Response>();
    const outcome = outcomeOf(app.leaveChannel(CHANNEL));
    routes.set(READ, () => retry.promise); read.resolve(denial(503)); await flush();
    await vi.advanceTimersByTimeAsync(1499); expect(paths()).toEqual([`POST ${READ}`]);
    await vi.advanceTimersByTimeAsync(1); expect(paths()).toEqual([`POST ${READ}`, `POST ${READ}`]);
    expect(outcome.state).toBe('pending'); expect(calls(READ)[1]!.signal.aborted).toBe(false);
    retry.resolve(json(readResult())); await flush();
    expect(outcome.state).toBe('fulfilled');
    expect(paths()).toEqual([`POST ${READ}`, `POST ${READ}`, `POST ${LEAVE}`]);
    expect(requests.every((request) => request.authorization === `Bearer ${SESSION_A}`)).toBe(true);
  });

  it('relies on the existing bounded API body timeout, not a leave-triggered abort', async () => {
    const body = deferred<ReadResponse>(); const response = json({}); response.json = () => body.promise;
    routes.set(READ, () => response); app.syncReading(); await vi.advanceTimersByTimeAsync(350);
    const outcome = outcomeOf(app.leaveChannel(CHANNEL));
    await vi.advanceTimersByTimeAsync(74_999);
    expect(calls(LEAVE)).toHaveLength(0); expect(calls(READ)[0]!.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls(READ)[0]!.signal.aborted).toBe(true); // The API's own 75s limit, unchanged.
    expect(outcome.state).toBe('fulfilled'); expect(calls(LEAVE)).toHaveLength(1);
    body.resolve(readResult()); await flush();
    expect(state().memberships[CHANNEL]).toBeUndefined(); expect(state().notificationsUnread).toBe(8);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([400, 403, 409, 500, 503])('propagates leave business/server errors unchanged (HTTP %s), without replay', async (status) => {
    app.useApp.setState({ readHold: CHANNEL }); routes.set(LEAVE, () => denial(status));
    const outcome = outcomeOf(app.leaveChannel(CHANNEL)); await flush();
    expect(outcome.state).toBe('rejected'); expect(outcome.error).toBeInstanceOf(client.ApiError);
    expect(outcome.error).toMatchObject({ status, code: 'synthetic_policy', message: 'Synthetic policy denial.' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(paths()).toEqual([`POST ${LEAVE}`]);
    expect(state().memberships[CHANNEL]).toEqual(membership()); expect(state().notificationsUnread).toBe(8);
    expect(navigate).not.toHaveBeenCalled(); expect(storage.getItem('teamtalk.last')).toBe(`1:${CHANNEL}`);
  });

  it('recovers reading after a failed leave and permits another leave attempt', async () => {
    const read = await startRead(); const leave = pending(LEAVE);
    const outcome = outcomeOf(app.leaveChannel(CHANNEL));
    read.resolve(json(readResult())); await flush();
    leave.resolve(denial(409)); await flush();
    expect(outcome.state).toBe('rejected'); expect(state().reading).toBe(CHANNEL);
    expect(state().memberships[CHANNEL]).toEqual(membership()); expect(state().notificationsUnread).toBe(8);
    routes.set(READ, () => json(readResult())); await vi.advanceTimersByTimeAsync(350);
    expect(calls(READ)).toHaveLength(2); expect(state().notificationsUnread).toBe(0);
    routes.set(LEAVE, noContent); const retry = outcomeOf(app.leaveChannel(CHANNEL)); await flush();
    expect(retry.state).toBe('fulfilled'); expect(calls(LEAVE)).toHaveLength(2);
  });

  it('duplicate failed leaves share the original failure and do not stick in leaving', async () => {
    const leave = pending(LEAVE); const one = app.leaveChannel(CHANNEL), two = app.leaveChannel(CHANNEL);
    const first = outcomeOf(one), second = outcomeOf(two);
    leave.resolve(denial(403)); await flush();
    expect(calls(LEAVE)).toHaveLength(1); expect(first.state).toBe('rejected');
    expect(second.error).toBe(first.error); expect(state().reading).toBe(CHANNEL);
    routes.set(LEAVE, noContent); const retry = outcomeOf(app.leaveChannel(CHANNEL)); await flush();
    expect(retry.state).toBe('fulfilled'); expect(calls(LEAVE)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000); expect(calls(READ)).toHaveLength(0);
  });
});

describe('membership generations and late completions', () => {
  it('does not restore membership OR notification counts after external removal', async () => {
    const read = await startRead(); socket.event({ t: 'channel.left', channelId: CHANNEL });
    app.useApp.setState({ notificationsUnread: 19 });
    read.resolve(json(readResult())); await flush();
    expect(state().memberships[CHANNEL]).toBeUndefined(); expect(state().notificationsUnread).toBe(19);
    expect(calls(READ)[0]!.signal.aborted).toBe(false);
  });

  it.each([joinedAt, rejoinedAt])('guards a real join response after removal, even with joinedAt=%s', async (stamp) => {
    const read = await startRead(); socket.event({ t: 'channel.left', channelId: CHANNEL });
    const next = membership({ joinedAt: stamp, lastReadId: 40, unread: 5, mentions: 2, notify: 'muted' });
    routes.set(JOIN, () => json({ channel: channel(), membership: next }));
    await app.joinChannel(CHANNEL); app.useApp.setState({ notificationsUnread: 19 });
    read.resolve(json(readResult())); await flush();
    expect(state().memberships[CHANNEL]).toEqual(next); expect(state().notificationsUnread).toBe(19);
    expect(calls(READ)[0]!.signal.aborted).toBe(false);
  });

  it('detects a new joinedAt even if the removal event was missed', async () => {
    const read = await startRead(); const next = membership({ joinedAt: rejoinedAt, unread: 7 });
    socket.event({ t: 'channel.joined', channel: channel(), membership: next });
    app.useApp.setState({ notificationsUnread: 19 });
    read.resolve(json(readResult())); await flush();
    expect(state().memberships[CHANNEL]).toEqual(next); expect(state().notificationsUnread).toBe(19);
  });

  it('keeps singleflight across rejoin and lets the new generation read after the old one settles', async () => {
    const read = await startRead(); const next = rejoin();
    app.useApp.setState({ views: { [CHANNEL]: { ...emptyView, loaded: true, ids: [41] } } });
    app.syncReading(); await vi.advanceTimersByTimeAsync(700); expect(calls(READ)).toHaveLength(1);
    routes.set(READ, () => json(readResult({ ...next, lastReadId: 41, unread: 0, mentions: 0 })));
    read.resolve(json(readResult())); await flush();
    expect(state().memberships[CHANNEL]).toEqual(next); expect(state().notificationsUnread).toBe(19);
    await vi.advanceTimersByTimeAsync(350);
    expect(calls(READ)).toHaveLength(2); expect(state().memberships[CHANNEL]?.lastReadId).toBe(41);
  });

  it('cancels a waiting leave rather than dispatching it against a rejoined membership', async () => {
    const read = await startRead(); const outcome = outcomeOf(app.leaveChannel(CHANNEL)); const next = rejoin();
    navigate.mockClear(); read.resolve(json(readResult())); await flush();
    expect(outcome.state).toBe('rejected'); expect(outcome.error).toMatchObject({ name: 'AbortError' });
    expect(calls(LEAVE)).toHaveLength(0); expect(state().memberships[CHANNEL]).toEqual(next);
    expect(state().notificationsUnread).toBe(19); expect(navigate).not.toHaveBeenCalled();
    const retry = outcomeOf(app.leaveChannel(CHANNEL)); await flush();
    expect(retry.state).toBe('fulfilled'); expect(calls(LEAVE)).toHaveLength(1);
  });

  it('a dispatched leave cannot remove a rejoined membership or overwrite its saved destination', async () => {
    const leave = pending(LEAVE); const outcome = outcomeOf(app.leaveChannel(CHANNEL)); await flush();
    expect(calls(LEAVE)).toHaveLength(1); const next = rejoin();
    storage.setItem('teamtalk.last', `1:${CHANNEL}`); navigate.mockClear();
    leave.resolve(noContent()); await flush();
    expect(outcome.state).toBe('rejected'); expect(outcome.error).toMatchObject({ name: 'AbortError' });
    expect(state().memberships[CHANNEL]).toEqual(next); expect(state().notificationsUnread).toBe(19);
    expect(storage.getItem('teamtalk.last')).toBe(`1:${CHANNEL}`); expect(navigate).not.toHaveBeenCalled();
  });

  it.each(['public', 'private'] as const)('accepts its own %s channel.left event arriving before the HTTP leave response', async (visibility) => {
    app.useApp.setState({ channels: { [CHANNEL]: channel(CHANNEL, visibility) } });
    const leave = pending(LEAVE); const outcome = outcomeOf(app.leaveChannel(CHANNEL)); await flush();
    socket.event({ t: 'channel.left', channelId: CHANNEL }); leave.resolve(noContent()); await flush();
    expect(outcome.state).toBe('fulfilled'); expect(state().memberships[CHANNEL]).toBeUndefined();
    expect(state().reading).toBeNull(); expect(state().toasts).toEqual([]);
    expect(storage.getItem('teamtalk.last')).toBeNull(); expect(navigate).toHaveBeenCalledWith('/', { replace: true });
  });

  it('does not mistake an ordinary membership counter/notify update for a rejoin', async () => {
    const read = await startRead(); const outcome = outcomeOf(app.leaveChannel(CHANNEL));
    socket.event({ t: 'membership.updated', membership: membership({ lastReadId: 11, notify: 'muted' }), notificationsUnread: 7 });
    read.resolve(json(readResult())); await flush();
    expect(outcome.state).toBe('fulfilled'); expect(calls(LEAVE)).toHaveLength(1);
    expect(state().notificationsUnread).toBe(7);
  });
});

const identityChanges = ['different account', 'same person with a new token', 'different person with the same token', 'away and back to the original token'] as const;
function switchIdentity(kind: typeof identityChanges[number]) {
  if (kind === 'same person with a new token') signedIn(1, SESSION_B);
  else if (kind === 'different person with the same token') signedIn(2, SESSION_A);
  else { signedIn(2, SESSION_B); if (kind === 'away and back to the original token') signedIn(); }
  app.useApp.setState({ notificationsUnread: 29 });
}

describe('session-owned timers, flights and leaves', () => {
  it.each(identityChanges)('never dispatches a queued read as %s', async (kind) => {
    app.syncReading(); await vi.advanceTimersByTimeAsync(100);
    switchIdentity(kind); app.syncReading(); await vi.advanceTimersByTimeAsync(250);
    expect(requests).toHaveLength(0); expect(state().notificationsUnread).toBe(29);
    const token = state().token; await vi.advanceTimersByTimeAsync(100);
    expect(calls(READ)).toHaveLength(1);
    expect(calls(READ)[0]!.authorization === `Bearer ${token}`).toBe(true);
  });

  it.each(identityChanges)('a late read without a leave cannot overwrite %s', async (kind) => {
    const read = await startRead(); switchIdentity(kind);
    const current = state().memberships[CHANNEL];
    read.resolve(json(readResult())); await flush();
    expect(state().memberships[CHANNEL]).toEqual(current); expect(state().notificationsUnread).toBe(29);
    expect(paths()).toEqual([`POST ${READ}`]); expect(calls(READ)[0]!.signal.aborted).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each(identityChanges)('a draining read/leave cannot resume under %s', async (kind) => {
    const read = await startRead(); const outcome = outcomeOf(app.leaveChannel(CHANNEL)); switchIdentity(kind);
    const current = state().memberships[CHANNEL]; const destination = storage.getItem('teamtalk.last');
    read.resolve(json(readResult())); await flush();
    expect(outcome.state).toBe('rejected'); expect(outcome.error).toMatchObject({ name: 'AbortError' });
    expect(paths()).toEqual([`POST ${READ}`]); expect(calls(READ)[0]!.signal.aborted).toBe(false);
    expect(state().memberships[CHANNEL]).toEqual(current); expect(state().notificationsUnread).toBe(29);
    expect(storage.getItem('teamtalk.last')).toBe(destination); expect(navigate).not.toHaveBeenCalled();
  });

  it('clears queued reads on real sign-out without dispatching them', async () => {
    app.syncReading(); app.forceSignOut('Synthetic sign-out.');
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests).toHaveLength(0); expect(state().phase).toBe('signedOut');
  });

  it('does not abort a dispatched read or send a waiting leave after real sign-out', async () => {
    const read = await startRead(); const outcome = outcomeOf(app.leaveChannel(CHANNEL));
    app.forceSignOut('Synthetic sign-out.'); navigate.mockClear();
    expect(calls(READ)[0]!.signal.aborted).toBe(false);
    read.resolve(json(readResult())); await flush();
    expect(outcome.state).toBe('rejected'); expect(calls(LEAVE)).toHaveLength(0);
    expect(state().phase).toBe('signedOut'); expect(state().memberships).toEqual({});
    expect(state().notificationsUnread).toBe(0); expect(navigate).not.toHaveBeenCalled();
  });

  it('does not let an old completion block or clear the new account\'s leave', async () => {
    const read = await startRead(); const old = outcomeOf(app.leaveChannel(CHANNEL));
    signedIn(2, SESSION_B); const leave = pending(LEAVE); const current = outcomeOf(app.leaveChannel(CHANNEL)); await flush();
    expect(paths()).toEqual([`POST ${READ}`, `POST ${LEAVE}`]);
    expect(calls(READ)[0]!.authorization === `Bearer ${SESSION_A}`).toBe(true);
    expect(calls(LEAVE)[0]!.authorization === `Bearer ${SESSION_B}`).toBe(true);
    read.resolve(json(readResult())); await flush(); expect(old.state).toBe('rejected');
    app.syncReading(); await vi.advanceTimersByTimeAsync(700);
    expect(paths()).toEqual([`POST ${READ}`, `POST ${LEAVE}`]); expect(current.state).toBe('pending');
    expect(navigate).not.toHaveBeenCalled(); expect(storage.getItem('teamtalk.last')).toBe(`2:${CHANNEL}`);
    leave.resolve(noContent()); await flush();
    expect(current.state).toBe('fulfilled'); expect(state().memberships[CHANNEL]).toBeUndefined();
  });

  it.each([204, 403])('an already-dispatched old leave response (HTTP %s) has no new-account effects', async (status) => {
    const leave = pending(LEAVE); const outcome = outcomeOf(app.leaveChannel(CHANNEL)); await flush();
    signedIn(2, SESSION_B); app.useApp.setState({ notificationsUnread: 29 });
    leave.resolve(status === 204 ? noContent() : denial(status)); await flush();
    expect(outcome.state).toBe('rejected'); expect(outcome.error).toMatchObject({ name: 'AbortError' });
    expect(state().memberships[CHANNEL]).toEqual(membership()); expect(state().notificationsUnread).toBe(29);
    expect(storage.getItem('teamtalk.last')).toBe(`2:${CHANNEL}`); expect(navigate).not.toHaveBeenCalled();
    app.syncReading(); await vi.advanceTimersByTimeAsync(350); expect(calls(READ)).toHaveLength(1);
    expect(calls(READ)[0]!.authorization === `Bearer ${SESSION_B}`).toBe(true);
  });
});

describe('unrelated channel, event and reading behavior stays intact', () => {
  it('leaving one channel does not cancel another channel\'s timer or redirect its view', async () => {
    const other = CHANNEL + 1, otherRead = `/api/channels/${other}/read`;
    app.syncReading();
    app.useApp.setState({ activeChannelId: other, channels: { ...state().channels, [other]: channel(other) },
      memberships: { ...state().memberships, [other]: membership({ channelId: other }) },
      views: { ...state().views, [other]: { ...emptyView, loaded: true, ids: [12] } } });
    storage.setItem('teamtalk.last', `1:${other}`);
    routes.set(otherRead, () => json(readResult({ channelId: other })));
    app.syncReading(); const outcome = outcomeOf(app.leaveChannel(CHANNEL));
    await vi.advanceTimersByTimeAsync(350);
    expect(outcome.state).toBe('fulfilled'); expect(calls(READ)).toHaveLength(0); expect(calls(otherRead)).toHaveLength(1);
    expect(state().memberships[other]).toEqual(readResult({ channelId: other }).membership);
    expect(state().activeChannelId).toBe(other); expect(navigate).not.toHaveBeenCalled();
    expect(storage.getItem('teamtalk.last')).toBe(`1:${other}`);
  });

  it.each(['read hold', 'scrolled up', 'older page', 'unloaded page', 'not a member', 'not ready', 'already read'] as const)('retains the %s automatic-read guard', async (condition) => {
    if (condition === 'read hold') app.useApp.setState({ readHold: CHANNEL });
    if (condition === 'scrolled up') app.useApp.setState({ scrolledUp: true });
    if (condition === 'older page') app.useApp.setState({ views: { [CHANNEL]: { ...emptyView, loaded: true, hasMoreAfter: true } } });
    if (condition === 'unloaded page') app.useApp.setState({ views: { [CHANNEL]: emptyView } });
    if (condition === 'not a member') app.useApp.setState({ memberships: {} });
    if (condition === 'not ready') app.useApp.setState({ phase: 'loading' });
    if (condition === 'already read') app.useApp.setState({ memberships: { [CHANNEL]: readResult().membership } });
    app.syncReading(); await vi.advanceTimersByTimeAsync(350); expect(requests).toHaveLength(0);
  });

  it('keeps task/collaboration dispatch and post-reducer workspace access invalidation', async () => {
    const tasks = await import('../src/lib/task-events.ts');
    const collaboration = await import('../src/lib/collaboration-events.ts');
    const workspace = await import('../src/lib/workspace-events.ts');
    const taskEvent = vi.fn(), collaborationEvent = vi.fn();
    const access = vi.fn(() => expect(state().memberships[CHANNEL]).toBeUndefined());
    const off = [tasks.onTaskEvent(taskEvent), collaboration.onCollaborationEvent(collaborationEvent), workspace.onWorkspaceAccessEvent(access)];
    try {
      const ready: ServerEvent = { t: 'ready', userId: 1, online: [1, 3], serverTime: joinedAt };
      socket.event(ready); socket.event({ t: 'channel.left', channelId: CHANNEL });
      expect(taskEvent).toHaveBeenCalledWith(ready); expect(collaborationEvent).toHaveBeenCalledWith(ready);
      expect(access).toHaveBeenCalledTimes(1); expect(state().online).toEqual({ 1: true, 3: true });
    } finally { for (const unsubscribe of off) unsubscribe(); }
  });
});
