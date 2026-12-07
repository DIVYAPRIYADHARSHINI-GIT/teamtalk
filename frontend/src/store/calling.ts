// One real RTCPeerConnection per tab. SDP/ICE and media streams are memory-only; never persisted.
// Browser media permission is requested only by explicit Start/Accept actions, never by an invite.
import { create } from 'zustand';
import { api, errorMessage } from '../lib/api.ts';
import { API_URL } from '../lib/config.ts';
import { onCollaborationEvent, type CollaborationEvent } from '../lib/collaboration-events.ts';
import { playPing } from '../lib/notify.ts';
import { useApp } from './store.ts';
import type { CallConfigResponse, CallDto, CallKind, CallResponse, CallSignalDto, CurrentCallResponse } from '../types.ts';

export const callClientId = crypto.randomUUID(); // This document only; does not change shared auth behavior.
const liveStates = new Set(['ringing', 'connecting', 'active']);
export const isLiveCall = (call: CallDto | null) => Boolean(call && liveStates.has(call.state));
export const ownCallTab = (call: CallDto, userId: number) => userId === call.callerId ? call.callerClientId === callClientId : userId === call.calleeId && call.calleeClientId === callClientId;

type CallingState = {
  config: CallConfigResponse | null;
  call: CallDto | null;
  local: MediaStream | null;
  remote: MediaStream | null;
  preparing: boolean;
  muted: boolean;
  cameraOff: boolean;
  mediaConnected: boolean;
  error: string | null;
};
export const useCalling = create<CallingState>()(() => ({ config: null, call: null, local: null, remote: null,
  preparing: false, muted: false, cameraOff: false, mediaConnected: false, error: null }));
const get = useCalling.getState;
const set = useCalling.setState;
let account = 0;
let sessionToken: string | null = null;
let generation = 0;
let operation = 0;
// A call id is unknown until create returns. Socket metadata may arrive first, but must not
// associate an older cancelled create with a newer permission request in this same document.
type Attempt = { gen: number; op: number; userId: number; token: string; callId: string | null; updates: Map<string, CallDto> };
let attempt: Attempt | null = null;
let peerStarting: Attempt | null = null;
let unwatchCapture: (() => void) | null = null;
let disconnectCalling: (() => void) | null = null;
let pc: RTCPeerConnection | null = null;
let pcCall = '';
let offered = false;
let connectedPosted = false;
let processingSignals = false;
let signals: CallSignalDto[] = [];
let candidates: RTCIceCandidateInit[] = [];
let heartbeat: ReturnType<typeof setInterval> | undefined;
let disconnected: ReturnType<typeof setTimeout> | undefined;
let connectDeadline: ReturnType<typeof setTimeout> | undefined;
let dismissTimer: ReturnType<typeof setTimeout> | undefined;
let finishing: { gen: number; callId: string; promise: Promise<void> } | null = null;
let outbound: Promise<unknown> = Promise.resolve();
const ended = new Set<string>();
const owns = (call: CallDto) => ownCallTab(call, account);
const activeAttempt = (owner: Attempt) => attempt === owner && generation === owner.gen && operation === owner.op;
const current = (id: string, gen: number) => generation === gen && !ended.has(id) && get().call?.id === id && isLiveCall(get().call);
const currentPeer = (peer: RTCPeerConnection, id: string, gen: number) => pc === peer && current(id, gen) && Boolean(attempt && activeAttempt(attempt) && attempt.callId === id && owns(get().call!));
const version = (call: CallDto) => Math.max(...[call.createdAt, call.answeredAt, call.startedAt, call.endedAt].map((s) => s ? Date.parse(s) : 0));
const phaseOrder = (call: CallDto) => call.state === 'ringing' ? 0 : call.state === 'connecting' ? 1 : call.state === 'active' ? 2 : 3;
const older = (next: CallDto, previous: CallDto) => version(next) < version(previous) || phaseOrder(next) < phaseOrder(previous);
function rememberEnded(id: string): void {
  ended.add(id);
  if (ended.size > 50) ended.delete(ended.values().next().value!);
}
function beginAttempt(callId: string | null): Attempt {
  const owner = { gen: generation, op: ++operation, userId: account, token: sessionToken!, callId, updates: new Map<string, CallDto>() };
  attempt = owner;
  return owner;
}

function mediaProblem(error: unknown): string {
  const name = (error as { name?: string })?.name;
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return 'Microphone or camera permission was denied. Allow access in your browser settings and try again.';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'No suitable microphone or camera was found. Connect the device and try again.';
  if (name === 'NotReadableError' || name === 'TrackStartError') return 'Your microphone or camera is being used elsewhere or could not start.';
  return 'The call could not connect. Check your devices and network. Restrictive networks may need a configured TURN relay.';
}
function stopStream(stream: MediaStream | null): void { stream?.getTracks().forEach((track) => track.stop()); }
function releaseMedia(): void {
  // Invalidate every await/callback before stopping tracks or closing the native peer.
  ++operation; attempt = null; peerStarting = null;
  unwatchCapture?.(); unwatchCapture = null;
  clearInterval(heartbeat); heartbeat = undefined;
  clearTimeout(disconnected); clearTimeout(connectDeadline);
  const old = pc;
  pc = null; pcCall = ''; offered = false; connectedPosted = false;
  signals = []; candidates = []; processingSignals = false; outbound = Promise.resolve();
  if (old) {
    old.ontrack = old.onicecandidate = old.onconnectionstatechange = null;
    old.close();
  }
  stopStream(get().local); stopStream(get().remote);
  set({ local: null, remote: null, preparing: false, mediaConnected: false, muted: false, cameraOff: false });
}
function keepaliveEnd(call: CallDto, reason: 'hangup' | 'media_failed' | 'page_closed', identity = { userId: account, token: sessionToken }): void {
  if (!identity.token || !ownCallTab(call, identity.userId) || !isLiveCall(call)) return;
  void fetch(`${API_URL}/api/calls/${call.id}/end`, { method: 'POST', keepalive: true,
    headers: { Authorization: `Bearer ${identity.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId: callClientId, reason }) }).catch(() => undefined);
}
function abandonCall(call: CallDto, identity = { userId: account, token: sessionToken }): void {
  if (!ownCallTab(call, identity.userId) || !isLiveCall(call)) return;
  rememberEnded(call.id);
  keepaliveEnd(call, 'page_closed', identity);
}
function failCall(message: string): void {
  set({ error: message });
  void finishCall('media_failed');
}
function adoptCapture(stream: MediaStream, owner: Attempt, cameraOff = false): void {
  const lost = () => {
    if (activeAttempt(owner) && get().local === stream) failCall('Your microphone or camera stopped. Reconnect the device and start a new call.');
  };
  const check = () => { if (stream.getTracks().some((track) => track.readyState === 'ended')) lost(); };
  for (const track of stream.getTracks()) track.addEventListener('ended', lost);
  // A generic devicechange is not loss (e.g. plugging in a headset); only ended capture is.
  navigator.mediaDevices.addEventListener('devicechange', check);
  unwatchCapture = () => {
    for (const track of stream.getTracks()) track.removeEventListener('ended', lost);
    navigator.mediaDevices.removeEventListener('devicechange', check);
  };
  set({ local: stream, cameraOff });
  check();
}

async function sendSignal(callId: string, payload: CallSignalDto): Promise<void> {
  const gen = generation, peer = pc;
  if (!peer) return;
  const valid = () => currentPeer(peer, callId, gen);
  const signalId = crypto.randomUUID();
  outbound = outbound.catch(() => undefined).then(async () => {
    if (!valid()) return;
    await api.post(`/api/calls/${callId}/signal`, { clientId: callClientId, signalId, payload }, { idempotent: true, patienceMs: 15_000 });
  });
  try { await outbound; }
  catch { if (valid()) failCall('Call signaling was interrupted. Please reconnect and try again.'); }
}
async function flushSignals(): Promise<void> {
  if (processingSignals || !pc || !currentPeer(pc, pcCall, generation)) return;
  processingSignals = true;
  const peer = pc, id = pcCall, gen = generation;
  const valid = () => currentPeer(peer, id, gen);
  // These queues belong to this peer, even if releaseMedia replaces the module's queues.
  const queued = signals, pendingCandidates = candidates;
  try {
    while (queued.length && valid()) {
      const signal = queued.shift()!;
      if (signal.type === 'candidate') {
        if (!peer.remoteDescription) pendingCandidates.push(signal.candidate);
        else await peer.addIceCandidate(signal.candidate);
      } else {
        const answering = signal.type === 'offer';
        if (account !== (answering ? get().call?.calleeId : get().call?.callerId) || peer.remoteDescription?.sdp === signal.sdp) continue;
        await peer.setRemoteDescription({ type: signal.type, sdp: signal.sdp });
        if (!valid()) return;
        for (const candidate of pendingCandidates.splice(0)) {
          if (!valid()) return;
          await peer.addIceCandidate(candidate);
        }
        if (!valid()) return;
        if (answering) {
          const answer = await peer.createAnswer();
          if (!valid()) return;
          await peer.setLocalDescription(answer);
          if (valid()) await sendSignal(id, { type: 'answer', sdp: answer.sdp ?? '' });
        }
      }
    }
  } catch { if (valid()) failCall(mediaProblem(null)); }
  finally { if (pc === peer) processingSignals = false; }
}
async function offer(call: CallDto): Promise<void> {
  if (!pc || offered || account !== call.callerId) return;
  offered = true;
  const peer = pc, gen = generation;
  const valid = () => currentPeer(peer, call.id, gen);
  try {
    const description = await peer.createOffer();
    if (!valid()) return;
    await peer.setLocalDescription(description);
    if (valid()) await sendSignal(call.id, { type: 'offer', sdp: description.sdp ?? '' });
  } catch { if (valid()) failCall(mediaProblem(null)); }
}
async function ensurePeer(call: CallDto): Promise<void> {
  const owner = attempt;
  if (!owner || !activeAttempt(owner) || owner.callId !== call.id || !current(call.id, owner.gen) || !owns(call) || !get().local || !['connecting', 'active'].includes(call.state)) return;
  if (pc && pcCall === call.id) { void flushSignals(); return; }
  if (pc) { failCall('Another call is still closing. Please try again.'); return; }
  if (peerStarting === owner) return;
  peerStarting = owner;
  const stillStarting = () => activeAttempt(owner) && current(call.id, owner.gen) && owns(get().call!);
  let config: CallConfigResponse;
  try {
    // Login-time TURN REST credentials may have expired. Never silently use stale credentials
    // or drop a configured relay. This refresh does not renew an already-running TURN allocation.
    config = await api.get<CallConfigResponse>('/api/calls/config', undefined, { patienceMs: 5000 });
  } catch {
    if (stillStarting()) failCall('Calling setup could not be refreshed. Please try the call again.');
    return;
  }
  if (!stillStarting()) return;
  peerStarting = null;
  set({ config });
  if (!config.enabled) { failCall('Calling is disabled for this workspace.'); return; }
  const gen = owner.gen, local = get().local!;
  let peer: RTCPeerConnection;
  try { peer = new RTCPeerConnection({ iceServers: config.iceServers, bundlePolicy: 'max-bundle' }); }
  catch { failCall('Calling configuration is unavailable in this browser.'); return; }
  pc = peer; pcCall = call.id; offered = false; connectedPosted = false;
  const valid = () => currentPeer(peer, call.id, gen);
  let remote: MediaStream;
  try {
    remote = new MediaStream();
    for (const track of local.getTracks()) peer.addTrack(track, local);
    // Audio-only acceptance of a video invitation still receives the caller's camera.
    if (call.kind === 'video' && local.getVideoTracks().length === 0) peer.addTransceiver('video', { direction: 'recvonly' });
  } catch { failCall(mediaProblem(null)); return; }
  set({ remote });
  peer.ontrack = (event) => {
    if (!valid()) return;
    if (!remote.getTracks().some((track) => track.id === event.track.id)) remote.addTrack(event.track);
    set({ remote: new MediaStream(remote.getTracks()) });
  };
  peer.onicecandidate = (event) => {
    if (!valid() || !event.candidate) return;
    const candidate = event.candidate.toJSON();
    void sendSignal(call.id, { type: 'candidate', candidate: { candidate: candidate.candidate ?? '',
      sdpMid: candidate.sdpMid ?? null, sdpMLineIndex: candidate.sdpMLineIndex ?? null,
      ...(candidate.usernameFragment ? { usernameFragment: candidate.usernameFragment } : {}) } });
  };
  peer.onconnectionstatechange = () => {
    if (!valid()) return;
    if (peer.connectionState === 'connected') {
      clearTimeout(disconnected); clearTimeout(connectDeadline);
      set({ mediaConnected: true });
      if (!connectedPosted) {
        connectedPosted = true;
        void api.post<CallResponse>(`/api/calls/${call.id}/connected`, { clientId: callClientId }, { idempotent: true, patienceMs: 15_000 })
          .then((res) => { if (valid()) updateCall(res.call); })
          .catch(() => { if (valid()) failCall('The call connection could not be confirmed by the server.'); });
      }
    } else if (peer.connectionState === 'failed') failCall(mediaProblem(null));
    else if (peer.connectionState === 'disconnected') {
      set({ mediaConnected: false });
      clearTimeout(disconnected);
      disconnected = setTimeout(() => { if (valid() && peer.connectionState !== 'connected') failCall('The call connection was lost.'); }, 15_000);
    }
  };
  heartbeat = setInterval(() => {
    if (!valid()) return;
    void api.post(`/api/calls/${call.id}/heartbeat`, { clientId: callClientId }, { idempotent: true, patienceMs: 10_000 })
      .catch(() => { if (valid()) void refreshCurrentCall(); });
  }, 15_000);
  connectDeadline = setTimeout(() => { if (valid() && peer.connectionState !== 'connected') failCall(mediaProblem(null)); }, 55_000);
  void flushSignals();
  if (account === call.callerId) void offer(call);
}

function updateCall(next: CallDto): void {
  if (account !== next.callerId && account !== next.calleeId) return;
  if (ended.has(next.id) && isLiveCall(next)) return;
  const previous = get().call;
  if (previous?.id === next.id && older(next, previous)) return;
  if (previous && previous.id !== next.id && isLiveCall(previous)) return;
  if (attempt?.callId === null && next.callerId === account && owns(next)) {
    const pending = attempt.updates.get(next.id);
    if (!pending || !older(next, pending)) attempt.updates.set(next.id, next);
    if (attempt.updates.size > 50) attempt.updates.delete(attempt.updates.keys().next().value!);
    return;
  }
  if (!isLiveCall(next) && previous?.id !== next.id && attempt?.callId !== next.id) return;
  // No automatic capture/adoption after cancellation or a BFCache return. An accepted call
  // belongs to a live explicit attempt, not merely to a matching document UUID.
  if (isLiveCall(next) && owns(next) && attempt?.callId !== next.id) { abandonCall(next); return; }
  if (attempt && (attempt.callId !== next.id || (!owns(next) && (next.callerId === account || next.calleeClientId !== null)))) releaseMedia();
  const newlyIncoming = next.state === 'ringing' && next.calleeId === account && previous?.id !== next.id;
  clearTimeout(dismissTimer);
  set({ call: next });
  if (!isLiveCall(next)) {
    rememberEnded(next.id);
    releaseMedia();
    const gen = generation;
    dismissTimer = setTimeout(() => { if (generation === gen && get().call?.id === next.id) set({ call: null, error: null }); }, 8000);
    return;
  }
  if (newlyIncoming) {
    const app = useApp.getState();
    if (app.prefs.sound && app.me?.availability !== 'dnd') playPing();
  }
  void ensurePeer(next);
}
async function media(kind: CallKind): Promise<MediaStream> {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) throw new Error('MEDIA_UNAVAILABLE');
  return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true },
    video: kind === 'video' ? { width: { ideal: 640, max: 1280 }, height: { ideal: 360, max: 720 }, frameRate: { ideal: 24, max: 30 }, facingMode: 'user' } : false });
}

export async function refreshCurrentCall(): Promise<void> {
  if (!account) return;
  const gen = generation, op = operation, before = get().call;
  const valid = () => gen === generation && op === operation && before === get().call && Boolean(account);
  try {
    const response = await api.get<CurrentCallResponse>('/api/calls/current');
    if (!valid()) return;
    if (response.call) updateCall(response.call);
    else if (isLiveCall(get().call)) {
      rememberEnded(get().call!.id);
      releaseMedia(); set({ call: null });
    }
  } catch { if (valid()) set({ error: 'Calling could not reach the server. Try again when the connection is back.' }); }
}
export async function startCall(channelId: number, kind: CallKind, meetingId?: string): Promise<void> {
  const app = useApp.getState();
  if (!account || !sessionToken || app.conn !== 'online' || !get().config?.enabled) { set({ error: 'Connect to TeamTalk before placing a call.' }); return; }
  if (isLiveCall(get().call) || get().preparing) { set({ error: 'Finish or answer the current call first.' }); return; }
  const owner = beginAttempt(null);
  clearTimeout(dismissTimer);
  set({ call: null, error: null, preparing: true });
  let captured: MediaStream | null = null;
  let posted = false;
  try {
    captured = await media(kind);
    if (!activeAttempt(owner)) { stopStream(captured); return; }
    adoptCapture(captured, owner);
    if (!activeAttempt(owner)) return;
    posted = true;
    const response = await api.post<CallResponse>('/api/calls', { channelId, kind, clientId: callClientId, ...(meetingId ? { meetingId } : {}) }, { patienceMs: 0 });
    if (!activeAttempt(owner)) { abandonCall(response.call, owner); stopStream(captured); return; }
    owner.callId = response.call.id;
    const observed = owner.updates.get(response.call.id);
    owner.updates.clear();
    set({ preparing: false });
    updateCall(observed && older(response.call, observed) ? observed : response.call);
  } catch (error) {
    stopStream(captured);
    if (!activeAttempt(owner)) return;
    releaseMedia(); set({ error: errorMessage(error, mediaProblem(error)) });
    if (!posted) return;
    // A lost create response may have committed. A recovery snapshot must not cancel a
    // subsequent attempt, and it must never claim another tab's accepted call.
    const recoveryOp = operation, before = get().call;
    try {
      const response = await api.get<CurrentCallResponse>('/api/calls/current', undefined, { patienceMs: 3000 });
      if (owner.gen !== generation || recoveryOp !== operation || before !== get().call || !response.call) return;
      if (owns(response.call)) { set({ call: response.call }); await finishCall('media_failed'); }
      else updateCall(response.call);
    } catch { /* the server's ring/lease timeout still bounds an abandoned attempt */ }
  }
}
export async function acceptCall(audioOnly = false): Promise<void> {
  const call = get().call;
  if (!account || !sessionToken || !call || call.calleeId !== account || call.state !== 'ringing' || get().preparing || ended.has(call.id)) return;
  const owner = beginAttempt(call.id);
  set({ preparing: true, error: null });
  let captured: MediaStream | null = null;
  try {
    captured = await media(audioOnly ? 'voice' : call.kind);
    if (!activeAttempt(owner) || !current(call.id, owner.gen)) { stopStream(captured); return; }
    adoptCapture(captured, owner, audioOnly);
    if (!activeAttempt(owner)) return;
    const response = await api.post<CallResponse>(`/api/calls/${call.id}/accept`, { clientId: callClientId }, { patienceMs: 0 });
    if (!activeAttempt(owner) || !current(call.id, owner.gen)) { abandonCall(response.call, owner); stopStream(captured); return; }
    set({ preparing: false }); updateCall(response.call);
  } catch (error) {
    stopStream(captured);
    if (!activeAttempt(owner)) return;
    releaseMedia(); set({ error: errorMessage(error, mediaProblem(error)) });
    await refreshCurrentCall();
  }
}
export async function declineCall(): Promise<void> {
  const call = get().call;
  if (!call || call.calleeId !== account || call.state !== 'ringing') return;
  const gen = generation;
  releaseMedia();
  const op = operation;
  const valid = () => gen === generation && op === operation && get().call?.id === call.id;
  try {
    const response = await api.post<CallResponse>(`/api/calls/${call.id}/decline`, { clientId: callClientId }, { patienceMs: 5000 });
    if (valid()) updateCall(response.call);
  } catch (error) { if (valid() && get().call?.state === 'ringing') set({ error: errorMessage(error, 'The call could not be declined. It will time out shortly.') }); }
}
export function finishCall(reason: 'hangup' | 'media_failed' | 'page_closed' = 'hangup'): Promise<void> {
  const call = get().call, gen = generation;
  // Always release now, even when another call/session still has an HTTP end in flight.
  releaseMedia();
  if (!call || !isLiveCall(call) || !owns(call)) return Promise.resolve();
  if (finishing?.gen === gen && finishing.callId === call.id) return finishing.promise;
  rememberEnded(call.id);
  const valid = () => gen === generation && get().call?.id === call.id;
  const promise: Promise<void> = api.post<CallResponse>(`/api/calls/${call.id}/end`, { clientId: callClientId, reason }, { idempotent: true, patienceMs: 5000 })
    .then((res) => { if (valid()) updateCall(res.call); })
    .catch(() => { if (valid() && isLiveCall(get().call)) set({ call: null, error: 'Media stopped. The server could not confirm hang-up; its call lease will expire automatically.' }); })
    .finally(() => { if (finishing?.promise === promise) finishing = null; });
  finishing = { gen, callId: call.id, promise };
  return promise;
}
export function toggleMicrophone(): void {
  const muted = !get().muted;
  get().local?.getAudioTracks().forEach((track) => { track.enabled = !muted; });
  set({ muted });
}
export function toggleCamera(): void {
  const tracks = get().local?.getVideoTracks() ?? [];
  if (!tracks.length) return;
  const cameraOff = !get().cameraOff;
  tracks.forEach((track) => { track.enabled = !cameraOff; });
  set({ cameraOff });
}
export function dismissCallNotice(): void { if (!isLiveCall(get().call)) set({ call: null, error: null }); else set({ error: null }); }

/** Mounted once per authenticated session. Stops all media on sign-out, identity change or page exit. */
export function connectCalling(userId: number, token: string): () => void {
  const matchesSession = () => { const app = useApp.getState(); return app.phase === 'ready' && app.me?.id === userId && app.token === token; };
  if (!matchesSession()) return () => undefined;
  disconnectCalling?.();
  account = userId; sessionToken = token;
  const gen = ++generation;
  const event = (e: CollaborationEvent) => {
    if (gen !== generation) return;
    if (e.t === 'ready') { void refreshCurrentCall(); return; }
    if (e.t === 'call.updated') { updateCall(e.call); return; }
    if (e.t === 'call.signal') {
      if (e.toClientId !== callClientId || e.callId !== get().call?.id || !current(e.callId, gen) || !owns(get().call!) || attempt?.callId !== e.callId) return;
      if (signals.length >= 300) { failCall('Too much call signaling was received. Please start a new call.'); return; }
      signals.push(e.payload); void flushSignals();
    }
  };
  const unsubscribe = onCollaborationEvent(event);
  void api.get<CallConfigResponse>('/api/calls/config').then((config) => {
    if (gen !== generation) return;
    set({ config }); return refreshCurrentCall();
  }).catch(() => { if (gen === generation) set({ config: null, error: 'Calling setup is unavailable. Messages remain available.' }); });
  const pagehide = () => {
    if (gen !== generation) return;
    const call = get().call; if (call) abandonCall(call);
    releaseMedia(); set({ call: null });
  };
  window.addEventListener('pagehide', pagehide);
  const cleanup = () => {
    unsubscribe(); unsubscribeSession(); window.removeEventListener('pagehide', pagehide);
    if (gen !== generation) return;
    const call = get().call; if (call) abandonCall(call);
    ++generation; releaseMedia(); clearTimeout(dismissTimer);
    account = 0; sessionToken = null; finishing = null; disconnectCalling = null;
    set({ call: null, config: null, error: null });
  };
  // React's passive effect cleanup may run later. The existing shared-token/auth store is
  // authoritative; subscribe only for synchronous media teardown, not a second auth model.
  const unsubscribeSession = useApp.subscribe(() => { if (!matchesSession()) cleanup(); });
  disconnectCalling = cleanup;
  return cleanup;
}
