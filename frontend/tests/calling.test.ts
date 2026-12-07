// Deterministic controller/race tests, NOT a WebRTC, microphone, camera, NAT or TURN integration test.
// Real Zustand/auth/collaboration-event code; only HTTP, media devices and native RTC boundaries are mocked.
// All identities, descriptions and relay values are synthetic. Assertions avoid dumping bearer/SDP/ICE data.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallConfigResponse, CallDto, CallResponse, CallSignalDto, CurrentCallResponse, MeDto } from '../src/types.ts';

const boundary = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), fetch: vi.fn(), capture: vi.fn(), ping: vi.fn() }));
vi.mock('../src/lib/api.ts', async (original) => {
  const actual = await original<typeof import('../src/lib/api.ts')>();
  return { ...actual, api: { ...actual.api, get: boundary.get, post: boundary.post } };
});
vi.mock('../src/lib/config.ts', () => ({ API_URL: 'https://api.example.test', WS_URL: 'wss://api.example.test/ws', API_CONFIGURED: true }));
vi.mock('../src/lib/notify.ts', () => ({ playPing: boundary.ping, showDesktopNotification: vi.fn() }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
// Drain bounded promise chains without wall-clock waits or advancing the call's deadlines.
async function flush(): Promise<void> { for (let i = 0; i < 40; i += 1) await Promise.resolve(); }

let trackId = 0;
class Track extends EventTarget {
  id = `unit-track-${++trackId}`;
  readyState: MediaStreamTrackState = 'live';
  enabled = true;
  constructor(readonly kind: 'audio' | 'video') { super(); }
  stop = vi.fn(() => { this.readyState = 'ended'; });
  end(): void { this.readyState = 'ended'; this.dispatchEvent(new Event('ended')); }
}
class Stream {
  constructor(private tracks: Track[] = []) {}
  getTracks(): Track[] { return [...this.tracks]; }
  getAudioTracks(): Track[] { return this.tracks.filter((track) => track.kind === 'audio'); }
  getVideoTracks(): Track[] { return this.tracks.filter((track) => track.kind === 'video'); }
  addTrack(track: Track): void { this.tracks.push(track); }
}
class Peer {
  static all: Peer[] = [];
  connectionState: RTCPeerConnectionState = 'new';
  remoteDescription: RTCSessionDescriptionInit | null = null;
  localDescription: RTCSessionDescriptionInit | null = null;
  ontrack: ((event: { track: Track }) => void) | null = null;
  onicecandidate: ((event: { candidate: { toJSON(): RTCIceCandidateInit } | null }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  constructor(readonly configuration: RTCConfiguration) { Peer.all.push(this); }
  addTrack = vi.fn();
  addTransceiver = vi.fn();
  addIceCandidate = vi.fn(async (_candidate: RTCIceCandidateInit) => undefined);
  createOffer = vi.fn(async (): Promise<RTCSessionDescriptionInit> => ({ type: 'offer', sdp: 'synthetic-offer' }));
  createAnswer = vi.fn(async (): Promise<RTCSessionDescriptionInit> => ({ type: 'answer', sdp: 'synthetic-answer' }));
  setLocalDescription = vi.fn(async (description: RTCSessionDescriptionInit) => { this.localDescription = description; });
  setRemoteDescription = vi.fn(async (description: RTCSessionDescriptionInit) => { this.remoteDescription = description; });
  close = vi.fn(() => { this.connectionState = 'closed'; });
  state(value: RTCPeerConnectionState): void { this.connectionState = value; this.onconnectionstatechange?.(); }
}
class MemoryStorage {
  values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}

type GetRoute = () => Promise<unknown>;
type PostRoute = (body: unknown) => Promise<unknown>;
let calling: typeof import('../src/store/calling.ts');
let app: typeof import('../src/store/store.ts');
let events: typeof import('../src/lib/collaboration-events.ts');
let config: CallConfigResponse;
let serverCall: CallDto | null;
let getRoutes: Map<string, GetRoute>;
let postRoutes: Map<string, PostRoute>;
let disposers: (() => void)[];
let storage: MemoryStorage;
let tabStorage: MemoryStorage;
let browser: EventTarget;
let devices: EventTarget;
const SESSION_A = 'synthetic-session-a';
const SESSION_B = 'synthetic-session-b';
const OTHER_TAB = '00000000-0000-4000-8000-000000000002';
const CALL_A = '00000000-0000-4000-8000-000000000101';
const CALL_B = '00000000-0000-4000-8000-000000000102';
const createdAt = '2026-12-07T06:00:00.000Z';
const answeredAt = '2026-12-07T06:00:01.000Z';
const startedAt = '2026-12-07T06:00:02.000Z';
const endedAt = '2026-12-07T06:00:03.000Z';
function person(id = 1): MeDto {
  return { id, name: 'Unit caller', handle: 'unit-caller', title: '', email: 'caller@example.test', role: 'member',
    avatarColor: 0, isActive: true, isDemo: false, lastSeenAt: null,
    settings: { notifyMode: 'all', dndEnabled: false, dndStart: 1320, dndEnd: 480 } };
}
function call(patch: Partial<CallDto> = {}): CallDto {
  return { id: CALL_A, channelId: 1, callerId: 1, calleeId: 2, callerClientId: calling.callClientId,
    calleeClientId: null, kind: 'voice', state: 'ringing', meetingId: null, createdAt,
    answeredAt: null, startedAt: null, endedAt: null, expiresAt: '2026-12-07T06:00:45.000Z', reason: null, ...patch };
}
function connecting(value: CallDto, patch: Partial<CallDto> = {}): CallDto {
  return { ...value, state: 'connecting', answeredAt, calleeClientId: value.calleeId === 1 ? calling.callClientId : OTHER_TAB, ...patch };
}
function terminal(value: CallDto, state: 'ended' | 'failed' | 'declined' = 'ended'): CallDto {
  return { ...value, state, endedAt, reason: state === 'failed' ? 'media_failed' : 'hangup' };
}
function publish(value: CallDto): void { serverCall = value; events.emitCollaborationEvent({ t: 'call.updated', call: value }); }
function signal(value: CallDto, payload: CallSignalDto): void {
  events.emitCollaborationEvent({ t: 'call.signal', callId: value.id, fromUserId: value.callerId === 1 ? 2 : 1,
    fromClientId: OTHER_TAB, toClientId: calling.callClientId, payload });
}
function captures(video = false): Stream { return new Stream([new Track('audio'), ...(video ? [new Track('video')] : [])]); }
function postCount(path: string): number { return boundary.post.mock.calls.filter(([url]) => url === path).length; }
function getCount(path: string): number { return boundary.get.mock.calls.filter(([url]) => url === path).length; }
function fetchCount(path: string): number { return boundary.fetch.mock.calls.filter(([url]) => String(url).endsWith(path)).length; }
function stopped(stream: Stream): boolean { return stream.getTracks().every((track) => track.readyState === 'ended'); }
function localIs(stream: Stream): boolean { return calling.useCalling.getState().local === stream as unknown as MediaStream; }
async function mount(token = SESSION_A): Promise<() => void> {
  app.useApp.setState({ phase: 'ready', me: person(), token, conn: 'online', prefs: { theme: 'light', sound: false, desktop: false, enterSends: true } });
  storage.setItem('teamtalk.token', token);
  const dispose = calling.connectCalling(1, token);
  disposers.push(dispose);
  await flush();
  return dispose;
}
async function outgoing(id = CALL_A, video = false): Promise<{ stream: Stream; value: CallDto }> {
  const stream = captures(video);
  const value = call({ id, kind: video ? 'video' : 'voice' });
  boundary.capture.mockResolvedValueOnce(stream);
  postRoutes.set('/api/calls', async () => { serverCall = value; return { call: value }; });
  await calling.startCall(1, value.kind);
  await flush();
  return { stream, value };
}
async function peerFor(value: CallDto): Promise<Peer> {
  publish(connecting(value)); await flush();
  const peer = Peer.all.at(-1);
  if (!peer) throw new Error('Expected the native peer boundary to have been constructed');
  return peer;
}
function invite(video = false, id = CALL_A): CallDto {
  const value = call({ id, callerId: 2, calleeId: 1, callerClientId: OTHER_TAB, kind: video ? 'video' : 'voice' });
  publish(value);
  return value;
}
function storageEvent(value: string | null): void {
  const event = Object.assign(new Event('storage'), { key: 'teamtalk.token', newValue: value });
  browser.dispatchEvent(event);
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(createdAt));
  vi.resetModules();
  vi.clearAllMocks();
  Peer.all = []; trackId = 0; serverCall = null; disposers = [];
  getRoutes = new Map(); postRoutes = new Map(); storage = new MemoryStorage(); tabStorage = new MemoryStorage();
  browser = Object.assign(new EventTarget(), { isSecureContext: true,
    matchMedia: () => Object.assign(new EventTarget(), { matches: false }) });
  devices = Object.assign(new EventTarget(), { getUserMedia: boundary.capture });
  vi.stubGlobal('window', browser);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { title: 'TeamTalk', visibilityState: 'visible', hasFocus: () => true }));
  vi.stubGlobal('navigator', { mediaDevices: devices, onLine: true });
  vi.stubGlobal('localStorage', storage); vi.stubGlobal('sessionStorage', tabStorage);
  vi.stubGlobal('MediaStream', Stream); vi.stubGlobal('RTCPeerConnection', Peer); vi.stubGlobal('fetch', boundary.fetch);
  boundary.fetch.mockImplementation(async () => new Response(null, { status: 204 }));
  boundary.capture.mockImplementation(async () => captures());
  config = { enabled: true, iceServers: [{ urls: ['stun:stun.example.test'] }], relayConfigured: false, ringSeconds: 45, maxCallSeconds: 3600 };
  boundary.get.mockImplementation(async (path: string) => {
    const route = getRoutes.get(path); if (route) return route();
    if (path === '/api/calls/config') return config;
    if (path === '/api/calls/current') return { call: serverCall };
    throw new Error('Unexpected GET boundary');
  });
  boundary.post.mockImplementation(async (path: string, body: unknown) => {
    const route = postRoutes.get(path); if (route) return route(body);
    if (path.endsWith('/signal') || path.endsWith('/heartbeat') || path === '/api/auth/logout') return undefined;
    if (!serverCall) throw new Error('Expected a server call fixture');
    if (path.endsWith('/accept')) serverCall = connecting(serverCall);
    else if (path.endsWith('/decline')) serverCall = terminal(serverCall, 'declined');
    else if (path.endsWith('/end')) serverCall = terminal(serverCall, (body as { reason: string }).reason === 'media_failed' ? 'failed' : 'ended');
    else if (path.endsWith('/connected')) serverCall = { ...serverCall, state: 'active', startedAt };
    else throw new Error('Unexpected POST boundary');
    return { call: serverCall };
  });
  app = await import('../src/store/store.ts');
  events = await import('../src/lib/collaboration-events.ts');
  calling = await import('../src/store/calling.ts');
});
afterEach(async () => {
  for (const dispose of disposers) dispose();
  await flush();
  vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals();
});

describe('explicit consent and real signaling state', () => {
  it('does not capture or construct a peer for an invitation or session setup', async () => {
    await mount(); invite(true);
    expect(boundary.capture.mock.calls.length).toBe(0);
    expect(Peer.all.length).toBe(0);
    expect(calling.useCalling.getState().mediaConnected).toBe(false);
  });
  it('keeps media unconnected until a native connection event; emits a real offer through the signaling boundary', async () => {
    await mount(); const { value } = await outgoing();
    expect(Peer.all.length).toBe(0);
    const peer = await peerFor(value);
    expect(peer.createOffer.mock.calls.length).toBe(1);
    expect(postCount(`/api/calls/${value.id}/signal`)).toBe(1);
    expect(calling.useCalling.getState().mediaConnected).toBe(false);
    const connected = deferred<CallResponse>(); postRoutes.set(`/api/calls/${value.id}/connected`, () => connected.promise);
    peer.state('connected');
    expect(calling.useCalling.getState().mediaConnected).toBe(true);
    expect(calling.useCalling.getState().call?.state).toBe('connecting');
    connected.resolve({ call: { ...connecting(value), state: 'active', startedAt } }); await flush();
    expect(calling.useCalling.getState().call?.state).toBe('active');
  });
  it('answers video with audio-only capture while retaining a recvonly video transceiver', async () => {
    await mount(); invite(true); const stream = captures(); boundary.capture.mockResolvedValueOnce(stream);
    await calling.acceptCall(true); await flush();
    const peer = Peer.all.at(-1)!;
    expect((boundary.capture.mock.calls[0]?.[0] as MediaStreamConstraints).video).toBe(false);
    expect(stream.getVideoTracks().length).toBe(0);
    expect(peer.addTransceiver.mock.calls.some(([kind, options]) => kind === 'video' && options.direction === 'recvonly')).toBe(true);
    expect(calling.useCalling.getState().cameraOff).toBe(true);
    calling.toggleCamera();
    expect(stream.getVideoTracks().length).toBe(0);
    expect(postCount(`/api/calls/${CALL_A}/accept`)).toBe(1);
  });
  it('does not interpret mute/camera-off or an unrelated device change as capture loss', async () => {
    await mount(); const { stream, value } = await outgoing(CALL_A, true); await peerFor(value);
    calling.toggleMicrophone(); calling.toggleCamera(); devices.dispatchEvent(new Event('devicechange'));
    expect(stream.getTracks().every((track) => !track.enabled)).toBe(true);
    expect(stopped(stream)).toBe(false);
    expect(postCount(`/api/calls/${value.id}/end`)).toBe(0);
  });
  it('keeps the shared token unchanged and never persists the per-document media UUID', async () => {
    const dispose = await mount(); const id = calling.callClientId;
    await outgoing(); dispose(); await mount();
    expect(calling.callClientId === id).toBe(true);
    expect(storage.getItem('teamtalk.token') === SESSION_A).toBe(true);
    expect([...storage.values.values()].includes(id)).toBe(false);
    expect(tabStorage.values.size).toBe(0);
  });
});

describe('attempt cancellation and ownership', () => {
  it('stops late getUserMedia after cancellation without creating a server call', async () => {
    await mount(); const capture = deferred<Stream>(); boundary.capture.mockReturnValueOnce(capture.promise);
    const start = calling.startCall(1, 'voice'); await calling.finishCall();
    const stream = captures(); capture.resolve(stream); await start;
    expect(stopped(stream)).toBe(true);
    expect(postCount('/api/calls')).toBe(0);
    expect(calling.useCalling.getState().local).toBeNull();
  });
  it('releases already-captured media immediately on unmount and ignores later native callbacks', async () => {
    const dispose = await mount(); const { stream, value } = await outgoing(); const peer = await peerFor(value);
    const ontrack = peer.ontrack, onstate = peer.onconnectionstatechange;
    dispose();
    expect(stopped(stream)).toBe(true); expect(peer.close.mock.calls.length).toBe(1);
    ontrack?.({ track: new Track('audio') }); peer.connectionState = 'connected'; onstate?.();
    expect(calling.useCalling.getState().local).toBeNull(); expect(calling.useCalling.getState().remote).toBeNull();
    expect(calling.useCalling.getState().mediaConnected).toBe(false);
  });
  it('ends a create response arriving after unmount using the originating identity, without adopting it', async () => {
    const dispose = await mount(); const create = deferred<CallResponse>(); postRoutes.set('/api/calls', () => create.promise);
    const stream = captures(); boundary.capture.mockResolvedValueOnce(stream);
    const start = calling.startCall(1, 'voice'); await flush(); dispose();
    create.resolve({ call: call() }); await start;
    expect(stopped(stream)).toBe(true); expect(calling.useCalling.getState().call).toBeNull();
    expect(fetchCount(`/api/calls/${CALL_A}/end`)).toBe(1);
    const options = boundary.fetch.mock.calls.find(([url]) => String(url).endsWith(`/api/calls/${CALL_A}/end`))?.[1] as RequestInit | undefined;
    expect((options?.headers as Record<string, string> | undefined)?.Authorization === `Bearer ${SESSION_A}`).toBe(true);
  });
  it('does not resurrect an outbound call from a socket event after cancelling its pending create', async () => {
    await mount(); const create = deferred<CallResponse>(); postRoutes.set('/api/calls', () => create.promise);
    const start = calling.startCall(1, 'voice'); await flush(); await calling.finishCall();
    publish(call());
    const resurrected = calling.useCalling.getState().call !== null;
    create.resolve({ call: call() }); await start;
    expect(resurrected).toBe(false);
    expect(calling.useCalling.getState().call).toBeNull();
  });
  it('does not attach outgoing capture to an invitation that arrived while permission was pending', async () => {
    await mount(); const capture = deferred<Stream>(); boundary.capture.mockReturnValueOnce(capture.promise);
    const start = calling.startCall(1, 'voice'); const incoming = invite();
    const stream = captures(); capture.resolve(stream); await start;
    expect(stopped(stream)).toBe(true); expect(postCount('/api/calls')).toBe(0);
    expect(calling.useCalling.getState().call?.id).toBe(incoming.id);
    expect(calling.useCalling.getState().local).toBeNull();
  });
  it('first accepted tab wins while this tab is still waiting for capture', async () => {
    await mount(); const value = invite(); const capture = deferred<Stream>(); boundary.capture.mockReturnValueOnce(capture.promise);
    postRoutes.set(`/api/calls/${value.id}/accept`, async () => { throw new Error('Synthetic first-tab-wins conflict'); });
    const accept = calling.acceptCall(); publish(connecting(value, { calleeClientId: OTHER_TAB }));
    const stream = captures(); capture.resolve(stream); await accept;
    expect(stopped(stream)).toBe(true); expect(postCount(`/api/calls/${value.id}/accept`)).toBe(0);
    expect(calling.useCalling.getState().local).toBeNull(); expect(Peer.all.length).toBe(0);
  });
  it('releases losing-tab capture before the competing accept HTTP response settles', async () => {
    await mount(); const value = invite(); const acceptResponse = deferred<CallResponse>();
    postRoutes.set(`/api/calls/${value.id}/accept`, () => acceptResponse.promise);
    const stream = captures(); boundary.capture.mockResolvedValueOnce(stream);
    const accept = calling.acceptCall(); await flush();
    publish(connecting(value, { calleeClientId: OTHER_TAB }));
    const releasedBeforeResponse = stopped(stream) && calling.useCalling.getState().local === null;
    acceptResponse.reject(new Error('Synthetic competing acceptance')); await accept;
    expect(releasedBeforeResponse).toBe(true); expect(Peer.all.length).toBe(0);
    expect(fetchCount(`/api/calls/${value.id}/end`)).toBe(0);
  });
  it('does not let a previous call terminal event cancel a new permission request', async () => {
    await mount(); const capture = deferred<Stream>(); boundary.capture.mockReturnValueOnce(capture.promise);
    postRoutes.set('/api/calls', async () => ({ call: call({ id: CALL_B }) }));
    const start = calling.startCall(1, 'voice'); publish(terminal(call()));
    const stillPreparing = calling.useCalling.getState().preparing;
    const stream = captures(); capture.resolve(stream); await start;
    expect(stillPreparing).toBe(true);
    expect(calling.useCalling.getState().call?.id).toBe(CALL_B);
    expect(localIs(stream)).toBe(true); expect(stopped(stream)).toBe(false);
  });
  it('does not revive a cancelled call after an unconfirmed hang-up and a later live snapshot', async () => {
    await mount(); const { value } = await outgoing();
    postRoutes.set(`/api/calls/${value.id}/end`, async () => { throw new Error('Synthetic offline hang-up'); });
    await calling.finishCall(); publish(connecting(value));
    expect(calling.useCalling.getState().call).toBeNull(); expect(calling.useCalling.getState().local).toBeNull();
  });
  it('does not let a failed create recovery query end a newer attempt', async () => {
    await mount(); const recovery = deferred<CurrentCallResponse>(); getRoutes.set('/api/calls/current', () => recovery.promise);
    postRoutes.set('/api/calls', async () => { throw new Error('Synthetic lost create response'); });
    const old = calling.startCall(1, 'voice'); await flush();
    const next = await outgoing(CALL_B);
    recovery.resolve({ call: next.value }); await old;
    expect(localIs(next.stream)).toBe(true); expect(stopped(next.stream)).toBe(false);
    expect(postCount(`/api/calls/${CALL_B}/end`)).toBe(0);
  });
  it('keeps the freshest same-call socket update when it precedes the create response', async () => {
    await mount(); const create = deferred<CallResponse>(); postRoutes.set('/api/calls', () => create.promise);
    const start = calling.startCall(1, 'voice'); await flush();
    const value = call(); publish(connecting(value));
    create.resolve({ call: value }); await start; await flush();
    expect(calling.useCalling.getState().call?.state).toBe('connecting'); expect(Peer.all.length).toBe(1);
  });
});

describe('session teardown, page exit and shared-tab signout', () => {
  it('stops capture synchronously on forced signout without waiting for a React effect', async () => {
    await mount(); const { stream, value } = await outgoing(); const peer = await peerFor(value);
    app.forceSignOut('Synthetic session ended');
    expect(stopped(stream)).toBe(true); expect(peer.close.mock.calls.length).toBe(1);
    expect(calling.useCalling.getState().call).toBeNull(); expect(app.useApp.getState().phase).toBe('signedOut');
  });
  it('clears shared auth and media immediately while logout HTTP is still pending', async () => {
    await mount(); const { stream } = await outgoing(); const response = deferred<Response>();
    postRoutes.set('/api/auth/logout', () => response.promise); boundary.fetch.mockImplementation((url: string) => url.endsWith('/api/auth/logout') ? response.promise : Promise.resolve(new Response(null, { status: 204 })));
    const logout = app.signOut();
    const immediate = stopped(stream) && app.useApp.getState().phase === 'signedOut';
    expect(storage.getItem('teamtalk.token')).toBeNull();
    response.resolve(new Response(null, { status: 204 })); await logout;
    expect(immediate).toBe(true);
  });
  it('does not clear a newer sign-in when an old logout response arrives', async () => {
    await mount(); const response = deferred<Response>(); postRoutes.set('/api/auth/logout', () => response.promise);
    boundary.fetch.mockImplementation((url: string) => url.endsWith('/api/auth/logout') ? response.promise : Promise.resolve(new Response(null, { status: 204 })));
    const logout = app.signOut(); await flush(); await mount(SESSION_B);
    response.resolve(new Response(null, { status: 401 })); await logout;
    expect(app.useApp.getState().phase).toBe('ready');
    expect(app.useApp.getState().token === SESSION_B).toBe(true); expect(storage.getItem('teamtalk.token') === SESSION_B).toBe(true);
  });
  it('preserves cross-tab shared-token removal and stops capture in the receiving tab immediately', async () => {
    await mount(); app.startBackground(); const { stream } = await outgoing();
    storage.removeItem('teamtalk.token'); storageEvent(null);
    expect(app.useApp.getState().phase).toBe('signedOut'); expect(storage.getItem('teamtalk.token')).toBeNull();
    expect(stopped(stream)).toBe(true); expect(calling.useCalling.getState().call).toBeNull();
  });
  it('stops the old document media when a shared-token replacement begins loading another identity', async () => {
    await mount(); app.startBackground(); const { stream } = await outgoing();
    getRoutes.set('/api/bootstrap', () => new Promise(() => undefined));
    storage.setItem('teamtalk.token', SESSION_B); storageEvent(SESSION_B);
    expect(app.useApp.getState().phase).toBe('loading'); expect(app.useApp.getState().token === SESSION_B).toBe(true);
    expect(stopped(stream)).toBe(true); expect(calling.useCalling.getState().local).toBeNull();
  });
  it('cancels pending capture on pagehide and does not adopt its late stream', async () => {
    await mount(); const capture = deferred<Stream>(); boundary.capture.mockReturnValueOnce(capture.promise);
    const start = calling.startCall(1, 'voice'); browser.dispatchEvent(new Event('pagehide'));
    const stream = captures(); capture.resolve(stream); await start;
    expect(stopped(stream)).toBe(true); expect(calling.useCalling.getState().preparing).toBe(false); expect(postCount('/api/calls')).toBe(0);
  });
  it('does not reuse an old session token to adopt media after cleanup and reconnect', async () => {
    const dispose = await mount(); const capture = deferred<Stream>(); boundary.capture.mockReturnValueOnce(capture.promise);
    const old = calling.startCall(1, 'voice'); dispose(); await mount(SESSION_B);
    const next = await outgoing(CALL_B); const oldStream = captures(); capture.resolve(oldStream); await old;
    expect(stopped(oldStream)).toBe(true); expect(localIs(next.stream)).toBe(true); expect(stopped(next.stream)).toBe(false);
  });
});

describe('stale HTTP and native continuations', () => {
  it('does not clear a newly-created call with an older null current-call response', async () => {
    await mount(); const snapshot = deferred<CurrentCallResponse>(); getRoutes.set('/api/calls/current', () => snapshot.promise);
    const refresh = calling.refreshCurrentCall(); const next = await outgoing(); snapshot.resolve({ call: null }); await refresh;
    expect(calling.useCalling.getState().call?.id).toBe(next.value.id); expect(localIs(next.stream)).toBe(true);
  });
  it('does not let a previous session hang-up promise block immediate cleanup of a new call', async () => {
    const dispose = await mount(); const first = await outgoing(); const end = deferred<CallResponse>();
    postRoutes.set(`/api/calls/${first.value.id}/end`, () => end.promise);
    const finish = calling.finishCall(); dispose(); serverCall = null; await mount(SESSION_B);
    const next = await outgoing(CALL_B); const nextFinish = calling.finishCall();
    const released = stopped(next.stream); const requested = postCount(`/api/calls/${CALL_B}/end`);
    end.resolve({ call: terminal(first.value) }); await Promise.all([finish, nextFinish]);
    expect(released).toBe(true); expect(requested).toBe(1);
  });
  it('does not let an old hang-up failure erase a newer call in the same session', async () => {
    await mount(); const first = await outgoing(); const end = deferred<CallResponse>(); postRoutes.set(`/api/calls/${CALL_A}/end`, () => end.promise);
    const finish = calling.finishCall(); publish(terminal(first.value)); const next = await outgoing(CALL_B);
    end.reject(new Error('Synthetic late hang-up failure')); await finish;
    expect(calling.useCalling.getState().call?.id).toBe(CALL_B); expect(localIs(next.stream)).toBe(true);
  });
  it('ignores a connected acknowledgment after the native peer was retired', async () => {
    await mount(); const { value } = await outgoing(); const peer = await peerFor(value); const connected = deferred<CallResponse>();
    postRoutes.set(`/api/calls/${value.id}/connected`, () => connected.promise); peer.state('connected');
    const end = deferred<CallResponse>(); postRoutes.set(`/api/calls/${value.id}/end`, () => end.promise);
    const finish = calling.finishCall(); const before = calling.useCalling.getState().call;
    connected.resolve({ call: { ...connecting(value), state: 'active', startedAt } }); await flush();
    const unchanged = calling.useCalling.getState().call === before;
    end.resolve({ call: terminal(value) }); await finish;
    expect(unchanged).toBe(true); expect(calling.useCalling.getState().mediaConnected).toBe(false);
  });
  it('does not send queued ICE after the call is cancelled while a prior signal is pending', async () => {
    await mount(); const { value } = await outgoing(); const signalResponse = deferred<void>(); postRoutes.set(`/api/calls/${value.id}/signal`, () => signalResponse.promise);
    const peer = await peerFor(value);
    peer.onicecandidate?.({ candidate: { toJSON: () => ({ candidate: 'synthetic-candidate', sdpMid: '0', sdpMLineIndex: 0 }) } });
    const end = deferred<CallResponse>(); postRoutes.set(`/api/calls/${value.id}/end`, () => end.promise);
    const finish = calling.finishCall(); signalResponse.resolve(); await flush();
    const sent = postCount(`/api/calls/${value.id}/signal`); end.resolve({ call: terminal(value) }); await finish;
    expect(sent).toBe(1);
  });
  it('does not set a local description when createAnswer finishes after teardown', async () => {
    await mount(); const value = invite(); await calling.acceptCall(); await flush(); const peer = Peer.all.at(-1)!;
    const answer = deferred<RTCSessionDescriptionInit>(); peer.createAnswer.mockReturnValueOnce(answer.promise);
    signal(value, { type: 'offer', sdp: 'synthetic-offer' }); await flush(); await calling.finishCall();
    answer.resolve({ type: 'answer', sdp: 'synthetic-late-answer' }); await flush();
    expect(peer.setLocalDescription.mock.calls.length).toBe(0);
  });
  it('does not drain a newer peer ICE queue when an old setRemoteDescription finishes', async () => {
    await mount(); const first = invite(); await calling.acceptCall(); await flush(); const oldPeer = Peer.all.at(-1)!;
    const remote = deferred<void>(); oldPeer.setRemoteDescription.mockReturnValueOnce(remote.promise);
    signal(first, { type: 'offer', sdp: 'synthetic-old-offer' }); await flush(); await calling.finishCall();
    const next = invite(false, CALL_B); await calling.acceptCall(); await flush(); const newPeer = Peer.all.at(-1)!;
    signal(next, { type: 'candidate', candidate: { candidate: 'synthetic-new-candidate', sdpMid: '0', sdpMLineIndex: 0 } }); await flush();
    remote.resolve(); await flush(); signal(next, { type: 'offer', sdp: 'synthetic-new-offer' }); await flush();
    expect(oldPeer.addIceCandidate.mock.calls.length).toBe(0); expect(newPeer.addIceCandidate.mock.calls.length).toBe(1);
  });
  it('ignores saved callbacks from a closed peer after another call takes ownership', async () => {
    await mount(); const first = await outgoing(); const oldPeer = await peerFor(first.value);
    const oldTrack = oldPeer.ontrack, oldIce = oldPeer.onicecandidate, oldState = oldPeer.onconnectionstatechange;
    await calling.finishCall(); const next = await outgoing(CALL_B); const newPeer = await peerFor(next.value);
    const remote = calling.useCalling.getState().remote;
    oldTrack?.({ track: new Track('audio') }); oldIce?.({ candidate: { toJSON: () => ({ candidate: 'synthetic-old-candidate' }) } });
    oldPeer.connectionState = 'failed'; oldState?.(); await flush();
    expect(calling.useCalling.getState().remote === remote).toBe(true); expect(localIs(next.stream)).toBe(true);
    expect(newPeer.close.mock.calls.length).toBe(0); expect(postCount(`/api/calls/${CALL_B}/end`)).toBe(0);
  });
});

describe('capture loss and fresh connection config', () => {
  it.each(['audio', 'video'] as const)('terminates on local %s capture ending and releases every track', async (kind) => {
    await mount(); const { value, stream } = await outgoing(CALL_A, true); const peer = await peerFor(value);
    stream.getTracks().find((track) => track.kind === kind)!.end();
    expect(stopped(stream)).toBe(true); expect(peer.close.mock.calls.length).toBe(1);
    expect(postCount(`/api/calls/${value.id}/end`)).toBe(1);
    const body = boundary.post.mock.calls.find(([path]) => path === `/api/calls/${value.id}/end`)?.[1] as { reason?: string } | undefined;
    expect(body?.reason).toBe('media_failed'); expect(Boolean(calling.useCalling.getState().error)).toBe(true);
  });
  it('terminates if devicechange exposes an ended capture track', async () => {
    await mount(); const { value, stream } = await outgoing(); await peerFor(value);
    stream.getAudioTracks()[0]!.readyState = 'ended'; devices.dispatchEvent(new Event('devicechange'));
    expect(calling.useCalling.getState().local).toBeNull(); expect(postCount(`/api/calls/${value.id}/end`)).toBe(1);
  });
  it('refreshes ICE configuration for each new peer instead of reusing login-time credentials', async () => {
    await mount(); config = { ...config, relayConfigured: true, iceServers: [{ urls: ['turn:relay.example.test'], username: 'synthetic-expiry-1', credential: 'synthetic-credential-1' }] };
    const first = await outgoing(); const firstPeer = await peerFor(first.value);
    const firstFresh = firstPeer.configuration.iceServers === config.iceServers;
    publish({ ...connecting(first.value), state: 'active', startedAt }); await flush();
    const readsAfterUpdate = getCount('/api/calls/config'); await calling.finishCall();
    config = { ...config, iceServers: [{ urls: ['turn:relay.example.test'], username: 'synthetic-expiry-2', credential: 'synthetic-credential-2' }] };
    const next = await outgoing(CALL_B); const nextPeer = await peerFor(next.value);
    expect(firstFresh).toBe(true); expect(nextPeer.configuration.iceServers === config.iceServers).toBe(true);
    expect(readsAfterUpdate).toBe(2); expect(getCount('/api/calls/config')).toBe(3);
  });
  it('does not build a peer if cancelled while fresh connection configuration is loading', async () => {
    await mount(); const settings = deferred<CallConfigResponse>(); getRoutes.set('/api/calls/config', () => settings.promise);
    const { value, stream } = await outgoing(); publish(connecting(value)); await flush();
    const before = Peer.all.length; await calling.finishCall(); settings.resolve(config); await flush();
    expect(before).toBe(0); expect(Peer.all.length).toBe(0); expect(stopped(stream)).toBe(true);
  });
  it.each(['unavailable', 'disabled'] as const)('does not silently fall back to old configuration when refresh is %s', async (result) => {
    await mount(); getRoutes.set('/api/calls/config', async () => {
      if (result === 'unavailable') throw new Error('Synthetic config failure');
      return { ...config, enabled: false };
    });
    const { value, stream } = await outgoing(); publish(connecting(value)); await flush();
    expect(Peer.all.length).toBe(0); expect(stopped(stream)).toBe(true);
    expect(postCount(`/api/calls/${value.id}/end`)).toBe(1); expect(Boolean(calling.useCalling.getState().error)).toBe(true);
  });
});

describe('additional completion and failure boundaries', () => {
  it('keeps native permission denial explicit and never posts a call', async () => {
    await mount(); boundary.capture.mockRejectedValueOnce(Object.assign(new Error('Synthetic permission denial'), { name: 'NotAllowedError' }));
    await calling.startCall(1, 'video');
    expect(calling.useCalling.getState().error?.includes('permission was denied')).toBe(true);
    expect(calling.useCalling.getState().preparing).toBe(false); expect(postCount('/api/calls')).toBe(0); expect(Peer.all.length).toBe(0);
  });
  it('ignores a late capture rejection after another attempt has acquired media', async () => {
    await mount(); const capture = deferred<Stream>(); boundary.capture.mockReturnValueOnce(capture.promise);
    const old = calling.startCall(1, 'voice'); await calling.finishCall(); const next = await outgoing(CALL_B);
    capture.reject(new Error('Synthetic late capture failure')); await old;
    expect(localIs(next.stream)).toBe(true); expect(stopped(next.stream)).toBe(false); expect(calling.useCalling.getState().error).toBeNull();
  });
  it('ends late acceptance with the original token after cleanup without stopping a newer call', async () => {
    const dispose = await mount(); const value = invite(); const response = deferred<CallResponse>();
    postRoutes.set(`/api/calls/${value.id}/accept`, () => response.promise);
    const old = calling.acceptCall(true); await flush(); dispose(); serverCall = null; await mount(SESSION_B);
    const next = await outgoing(CALL_B); response.resolve({ call: connecting(value) }); await old;
    const request = boundary.fetch.mock.calls.find(([url]) => String(url).endsWith(`/api/calls/${value.id}/end`));
    expect(Boolean(request)).toBe(true);
    expect((request?.[1] as RequestInit | undefined)?.headers && ((request![1] as RequestInit).headers as Record<string, string>).Authorization === `Bearer ${SESSION_A}`).toBe(true);
    expect(localIs(next.stream)).toBe(true); expect(stopped(next.stream)).toBe(false);
  });
  it('does not adopt a late create under a replacement session or end it with that replacement token', async () => {
    const dispose = await mount(); const response = deferred<CallResponse>(); postRoutes.set('/api/calls', () => response.promise);
    const old = calling.startCall(1, 'voice'); await flush(); dispose(); await mount(SESSION_B);
    const next = await outgoing(CALL_B); response.resolve({ call: call() }); await old;
    const request = boundary.fetch.mock.calls.find(([url]) => String(url).endsWith(`/api/calls/${CALL_A}/end`));
    expect(Boolean(request)).toBe(true);
    expect(((request?.[1] as RequestInit | undefined)?.headers as Record<string, string> | undefined)?.Authorization === `Bearer ${SESSION_A}`).toBe(true);
    expect(calling.useCalling.getState().call?.id).toBe(CALL_B); expect(localIs(next.stream)).toBe(true);
  });
  it('does not overwrite a newer session configuration with an old login-time response', async () => {
    const initial = deferred<CallConfigResponse>(); getRoutes.set('/api/calls/config', () => initial.promise);
    const dispose = await mount(); dispose(); const oldConfig = config;
    config = { ...config, ringSeconds: 40 }; getRoutes.set('/api/calls/config', async () => config); await mount(SESSION_B);
    initial.resolve(oldConfig); await flush();
    expect(calling.useCalling.getState().config === config).toBe(true); expect(boundary.capture.mock.calls.length).toBe(0);
  });
  it('buffers offer and ICE while fresh callee configuration is pending, then answers exactly once', async () => {
    await mount(); const settings = deferred<CallConfigResponse>(); getRoutes.set('/api/calls/config', () => settings.promise);
    const value = invite(true); await calling.acceptCall(true); await flush();
    signal(value, { type: 'candidate', candidate: { candidate: 'synthetic-early-candidate', sdpMid: '0', sdpMLineIndex: 0 } });
    signal(value, { type: 'offer', sdp: 'synthetic-early-offer' });
    expect(Peer.all.length).toBe(0); settings.resolve(config); await flush();
    const peer = Peer.all.at(-1)!;
    signal(value, { type: 'offer', sdp: 'synthetic-early-offer' }); await flush();
    expect(peer.addIceCandidate.mock.calls.length).toBe(1); expect(peer.createAnswer.mock.calls.length).toBe(1);
    expect(postCount(`/api/calls/${value.id}/signal`)).toBe(1); expect(calling.useCalling.getState().mediaConnected).toBe(false);
  });
  it('ignores an old configuration failure after another call starts', async () => {
    await mount(); const settings = deferred<CallConfigResponse>(); getRoutes.set('/api/calls/config', () => settings.promise);
    const first = await outgoing(); publish(connecting(first.value)); await flush(); await calling.finishCall();
    getRoutes.set('/api/calls/config', async () => config); const next = await outgoing(CALL_B); await peerFor(next.value);
    settings.reject(new Error('Synthetic old config failure')); await flush();
    expect(localIs(next.stream)).toBe(true); expect(calling.useCalling.getState().error).toBeNull(); expect(postCount(`/api/calls/${CALL_B}/end`)).toBe(0);
  });
  it('does not confuse a cancelled create socket update with the next create to the same teammate', async () => {
    await mount(); const oldResponse = deferred<CallResponse>(); postRoutes.set('/api/calls', () => oldResponse.promise);
    const old = calling.startCall(1, 'voice'); await flush(); await calling.finishCall();
    const capture = deferred<Stream>(); boundary.capture.mockReturnValueOnce(capture.promise);
    postRoutes.set('/api/calls', async () => ({ call: call({ id: CALL_B }) }));
    const next = calling.startCall(1, 'voice'); publish(connecting(call()));
    oldResponse.resolve({ call: call() }); await old;
    const stream = captures(); capture.resolve(stream); await next; await flush();
    expect(calling.useCalling.getState().call?.id).toBe(CALL_B); expect(localIs(stream)).toBe(true); expect(Peer.all.length).toBe(0);
  });
  it('does not set a local description when createOffer resolves after cancellation', async () => {
    await mount(); const description = deferred<RTCSessionDescriptionInit>();
    vi.stubGlobal('RTCPeerConnection', class extends Peer {
      constructor(configuration: RTCConfiguration) { super(configuration); this.createOffer.mockReturnValueOnce(description.promise); }
    });
    const { value } = await outgoing(); const peer = await peerFor(value); await calling.finishCall();
    description.resolve({ type: 'offer', sdp: 'synthetic-late-offer' }); await flush();
    expect(peer.setLocalDescription.mock.calls.length).toBe(0); expect(postCount(`/api/calls/${value.id}/signal`)).toBe(0);
  });
  it('stops remote receiver tracks as well as local capture on teardown', async () => {
    const dispose = await mount(); const { value, stream } = await outgoing(); const peer = await peerFor(value);
    const remote = new Track('audio'); peer.ontrack?.({ track: remote });
    expect(calling.useCalling.getState().remote?.getTracks().length).toBe(1); dispose();
    expect(remote.readyState).toBe('ended'); expect(stopped(stream)).toBe(true); expect(calling.useCalling.getState().remote).toBeNull();
  });
  it('does not regress same-millisecond signaling state from active to connecting or ringing', async () => {
    await mount(); const { value } = await outgoing();
    publish({ ...connecting(value), answeredAt: createdAt, startedAt: createdAt, state: 'active' }); await flush();
    publish({ ...connecting(value), answeredAt: createdAt }); publish(value);
    expect(calling.useCalling.getState().call?.state).toBe('active'); expect(calling.useCalling.getState().mediaConnected).toBe(false);
  });
  it('fails honestly at the native connection deadline without manufacturing a connected state', async () => {
    await mount(); const { value, stream } = await outgoing(); await peerFor(value);
    await vi.advanceTimersByTimeAsync(54_999); expect(stopped(stream)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(stopped(stream)).toBe(true); expect(calling.useCalling.getState().mediaConnected).toBe(false);
    expect(postCount(`/api/calls/${value.id}/connected`)).toBe(0); expect(postCount(`/api/calls/${value.id}/end`)).toBe(1);
  });
  it('allows native recovery within the disconnect grace period, then terminates sustained loss', async () => {
    await mount(); const { value, stream } = await outgoing(); const peer = await peerFor(value);
    peer.state('connected'); await flush(); peer.state('disconnected');
    await vi.advanceTimersByTimeAsync(14_999); expect(stopped(stream)).toBe(false);
    peer.state('connected'); await vi.advanceTimersByTimeAsync(15_001);
    expect(stopped(stream)).toBe(false); expect(calling.useCalling.getState().mediaConnected).toBe(true);
    peer.state('disconnected'); await vi.advanceTimersByTimeAsync(15_000);
    expect(stopped(stream)).toBe(true); expect(calling.useCalling.getState().mediaConnected).toBe(false);
  });
  it('does not send heartbeats after teardown', async () => {
    await mount(); const { value } = await outgoing(); await peerFor(value);
    await vi.advanceTimersByTimeAsync(15_000); const before = postCount(`/api/calls/${value.id}/heartbeat`);
    expect(before).toBe(1); await calling.finishCall(); await vi.advanceTimersByTimeAsync(60_000);
    expect(postCount(`/api/calls/${value.id}/heartbeat`)).toBe(before);
  });
  it('logs out a saved public-page session without booting it or changing the shared-token mechanism', async () => {
    storage.setItem('teamtalk.token', SESSION_A); await app.signOut();
    expect(storage.getItem('teamtalk.token')).toBeNull(); expect(app.useApp.getState().phase).toBe('signedOut');
    expect(getCount('/api/bootstrap')).toBe(0); expect(fetchCount('/api/auth/logout')).toBe(1);
    const options = boundary.fetch.mock.calls.find(([url]) => String(url).endsWith('/api/auth/logout'))?.[1] as RequestInit | undefined;
    expect((options?.headers as Record<string, string> | undefined)?.Authorization === `Bearer ${SESSION_A}`).toBe(true);
  });
  it('bounds a stalled logout request without disturbing a subsequent sign-in', async () => {
    await mount(); let logoutSignal: AbortSignal | undefined;
    boundary.fetch.mockImplementation((_url: string, options: RequestInit) => new Promise((_resolve, reject) => {
      logoutSignal = options.signal ?? undefined;
      logoutSignal?.addEventListener('abort', () => reject(new Error('Synthetic abort')), { once: true });
    }));
    const logout = app.signOut(); await flush(); await mount(SESSION_B);
    await vi.advanceTimersByTimeAsync(3000); await logout;
    expect(logoutSignal?.aborted).toBe(true); expect(app.useApp.getState().token === SESSION_B).toBe(true);
    expect(app.useApp.getState().phase).toBe('ready');
  });
  it('does not clear the newer end-flight deduplication when an older end response settles', async () => {
    await mount(); const first = await outgoing(); const oldResponse = deferred<CallResponse>(); postRoutes.set(`/api/calls/${CALL_A}/end`, () => oldResponse.promise);
    const old = calling.finishCall(); publish(terminal(first.value)); const next = await outgoing(CALL_B);
    const newResponse = deferred<CallResponse>(); postRoutes.set(`/api/calls/${CALL_B}/end`, () => newResponse.promise);
    const ending = calling.finishCall(); oldResponse.resolve({ call: terminal(first.value) }); await old;
    const repeated = calling.finishCall();
    expect(repeated === ending).toBe(true); expect(postCount(`/api/calls/${CALL_B}/end`)).toBe(1);
    newResponse.resolve({ call: terminal(next.value) }); await ending;
  });
  it('does not post a create if the captured track is already ended on resolution', async () => {
    await mount(); const stream = captures(); stream.getAudioTracks()[0]!.readyState = 'ended'; boundary.capture.mockResolvedValueOnce(stream);
    await calling.startCall(1, 'voice');
    expect(calling.useCalling.getState().local).toBeNull(); expect(calling.useCalling.getState().preparing).toBe(false);
    expect(postCount('/api/calls')).toBe(0); expect(Boolean(calling.useCalling.getState().error)).toBe(true);
  });
  it('never grants media ownership to someone outside the two call participants', async () => {
    await mount(); const value = connecting(invite());
    expect(calling.ownCallTab(value, 1)).toBe(true); expect(calling.ownCallTab(value, 999)).toBe(false);
  });
  it('does not start a second capture or acceptance for repeated Accept actions', async () => {
    await mount(); const value = invite(); const capture = deferred<Stream>(); boundary.capture.mockReturnValueOnce(capture.promise);
    const first = calling.acceptCall(); await calling.acceptCall();
    expect(boundary.capture.mock.calls.length).toBe(1); capture.resolve(captures()); await first;
    expect(postCount(`/api/calls/${value.id}/accept`)).toBe(1);
  });
});
