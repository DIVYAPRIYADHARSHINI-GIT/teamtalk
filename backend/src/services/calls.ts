// One-to-one WebRTC signaling. Only call metadata is durable; media never passes through this server.
// The hub and signal deduplication are process-local. Await startup maintenance before serving calls;
// a restarted/free host ends old calls honestly rather than claiming RTC survived its restart.
import { createHmac, randomUUID } from 'node:crypto';
import type { CallConfigResponse, CallDto, CallKind, CallSignalDto, CallState, ServerEvent } from '../api.ts';
import { cfg, hub } from '../context.ts';
import { db, tx, type Db } from '../db.ts';
import { conflict, forbidden, HttpError, notFound } from '../http.ts';
import type { AuthUser } from '../types.ts';
import { assertMeetingJoin, requireDirectParticipants, requireLiveUser } from './meetings.ts';

export const CALL_RING_SECONDS = 45;
export const CALL_CONNECT_SECONDS = 60;
export const CALL_LEASE_SECONDS = 75; // leaves room for the 5s maintenance tick while staying below 90s
const MAINTENANCE_MS = 5_000;
const LIVE_SQL = "state in ('ringing', 'connecting', 'active')";
const live = (row: CallRow) => row.state === 'ringing' || row.state === 'connecting' || row.state === 'active';

type CallRow = {
  id: string; channel_id: number; caller_id: number; callee_id: number;
  caller_client_id: string; callee_client_id: string | null;
  caller_session_id: string | null; callee_session_id: string | null;
  meeting_id: string | null; kind: CallKind; state: CallState;
  created_at: Date; answered_at: Date | null; started_at: Date | null; ended_at: Date | null; expires_at: Date;
  caller_connected_at: Date | null; callee_connected_at: Date | null;
  caller_lease_expires_at: Date | null; callee_lease_expires_at: Date | null; reason: string | null;
};

type Outcome<T> = { value: T } | { error: HttpError };
const iso = (value: Date | null) => value?.toISOString() ?? null;
function callDto(row: CallRow): CallDto {
  return {
    id: row.id, channelId: row.channel_id, callerId: row.caller_id, calleeId: row.callee_id,
    callerClientId: row.caller_client_id, calleeClientId: row.callee_client_id,
    meetingId: row.meeting_id, kind: row.kind, state: row.state,
    createdAt: row.created_at.toISOString(), answeredAt: iso(row.answered_at), startedAt: iso(row.started_at),
    endedAt: iso(row.ended_at), expiresAt: row.expires_at.toISOString(), reason: row.reason,
  };
}

let maintenanceStarted = false;
let maintenanceReady = false;
let maintenanceTimer: NodeJS.Timeout | null = null;
let maintenanceFlight: Promise<void> | null = null;
const trackedCalls = new Set<string>();

function requireReady(): void {
  if (!maintenanceReady) throw new HttpError(503, 'calls_starting', 'Calling is temporarily unavailable while the server resumes. Please try again.');
}

function trackCall(row: CallRow): void {
  if (live(row)) trackedCalls.add(row.id);
  else { trackedCalls.delete(row.id); signalCache.delete(row.id); }
  armMaintenance();
}

function announceCall(row: CallRow): void {
  trackCall(row);
  const call = callDto(row);
  for (const userId of [row.caller_id, row.callee_id]) {
    try { hub().sendToUser(userId, { t: 'call.updated', call }); }
    catch { console.warn('[calls] Call update could not be delivered.'); }
  }
}

export async function callConfig(user: AuthUser): Promise<CallConfigResponse> {
  await requireLiveUser(db, user);
  const config = cfg().calling;
  const iceServers: CallConfigResponse['iceServers'] = [];
  if (config.stunUrls.length) iceServers.push({ urls: [...config.stunUrls] });
  const relayConfigured = config.turnUrls.length > 0 && config.turnSharedSecret.length > 0;
  if (relayConfigured) {
    // Fresh credentials are fetched before each peer connection. Cover the configured maximum
    // call plus ring/setup and five minutes of clock/refresh margin; still bounded to ~4h7m.
    // This does not renew allocations or provision a relay. The shared secret never leaves here.
    const lifetime = Math.max(3600, config.maxSeconds + CALL_RING_SECONDS + CALL_CONNECT_SECONDS + 300);
    const username = `${Math.floor(Date.now() / 1000) + lifetime}:${user.id}`;
    const credential = createHmac('sha1', config.turnSharedSecret).update(username).digest('base64');
    iceServers.push({ urls: [...config.turnUrls], username, credential });
  }
  return { enabled: config.enabled, iceServers, relayConfigured, ringSeconds: CALL_RING_SECONDS, maxCallSeconds: config.maxSeconds };
}

async function finishCall(t: Db, row: CallRow, state: 'ended' | 'declined' | 'missed' | 'failed', reason: string, now: Date): Promise<CallRow> {
  return (await t.one<CallRow>('update calls set state = $2, reason = $3, ended_at = $4 where id = $1 returning *', [row.id, state, reason, now]))!;
}

/** Called only while the call row is locked. A database error is not an access revocation. */
async function expireOne(t: Db, row: CallRow, now: Date): Promise<CallRow | null> {
  if (!live(row)) return null;
  if (!cfg().calling.enabled) return finishCall(t, row, 'ended', 'calling_disabled', now);
  if (row.expires_at.getTime() <= now.getTime()) {
    if (row.state === 'ringing') return finishCall(t, row, 'missed', 'ring_timeout', now);
    if (row.state === 'connecting') return finishCall(t, row, 'failed', 'connection_timeout', now);
    return finishCall(t, row, 'ended', 'max_duration', now);
  }
  if (row.state !== 'ringing' && (!row.caller_lease_expires_at || !row.callee_lease_expires_at ||
      row.caller_lease_expires_at.getTime() <= now.getTime() || row.callee_lease_expires_at.getTime() <= now.getTime())) {
    return finishCall(t, row, row.state === 'active' ? 'ended' : 'failed', 'lease_expired', now);
  }
  try {
    await requireDirectParticipants(t, row.channel_id, row.caller_id, [row.caller_id, row.callee_id]);
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return finishCall(t, row, 'ended', 'access_revoked', now);
  }
  const sessions = await t.many<{ id: string }>(
    `select id from sessions where revoked_at is null and expires_at > $1
       and ((id = $2::uuid and user_id = $3) or (id = $4::uuid and user_id = $5))`,
    [now, row.caller_session_id, row.caller_id, row.callee_session_id, row.callee_id],
  );
  if (sessions.length !== (row.callee_client_id ? 2 : 1)) return finishCall(t, row, 'ended', 'access_revoked', now);
  return null;
}

/**
 * Mutations (including tab claims, signals and lease renewal) serialize on the call row.
 * Commit an observed expiry even when the requested action now conflicts; throwing inside the
 * transaction would roll that expiry back and leave an abandoned call blocking another caller.
 */
async function withCall<T>(
  user: AuthUser, id: string,
  action: (t: Db, row: CallRow, now: Date, changed: (row: CallRow) => void) => Promise<T>,
): Promise<T> {
  const changes: CallRow[] = [];
  const outcome: Outcome<T> = await tx(async (t) => {
    await requireLiveUser(t, user);
    let row = await t.one<CallRow>('select * from calls where id = $1 and (caller_id = $2 or callee_id = $2) for update', [id, user.id]);
    if (!row) throw notFound('That call is not available.');
    if (live(row)) requireReady();
    const now = new Date();
    const expired = await expireOne(t, row, now);
    if (expired) { row = expired; changes.push(row); }
    try {
      await requireDirectParticipants(t, row.channel_id, user.id, [row.caller_id, row.callee_id]);
      await requireLiveUser(t, user);
      return { value: await action(t, row, now, (updated) => changes.push(updated)) };
    } catch (error) {
      if (error instanceof HttpError) return { error };
      throw error;
    }
  });
  for (const row of changes) announceCall(row);
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

export async function getCall(user: AuthUser, id: string): Promise<CallDto> {
  return withCall(user, id, async (_t, row) => callDto(row));
}

export async function currentCall(user: AuthUser): Promise<CallDto | null> {
  await requireLiveUser(db, user);
  requireReady();
  const row = await db.one<{ id: string }>(
    `select id from calls where ${LIVE_SQL} and (caller_id = $1 or callee_id = $1) order by created_at desc, id limit 1`, [user.id],
  );
  if (!row) return null;
  try {
    const call = await getCall(user, row.id);
    return ['ringing', 'connecting', 'active'].includes(call.state) ? call : null;
  } catch (error) {
    // A removed DM membership is not a current call; withCall already persisted its termination.
    if (error instanceof HttpError && (error.status === 403 || error.status === 404)) return null;
    throw error;
  }
}

export type CreateCallInput = { channelId: number; kind: CallKind; clientId: string; meetingId?: string };
export async function createCall(user: AuthUser, input: CreateCallInput): Promise<CallDto> {
  requireReady();
  if (!cfg().calling.enabled) throw new HttpError(403, 'calling_disabled', 'Calling is disabled for this workspace.');
  const changes: CallRow[] = [];
  const outcome: Outcome<CallRow> = await tx(async (t) => {
    // The busy query must take a fresh snapshot after an advisory-lock wait, even if a DB role
    // was configured with a stronger default isolation level.
    await t.query('set transaction isolation level read committed');
    await requireLiveUser(t, user);
    const original = await requireDirectParticipants(t, input.channelId, user.id);
    const ids = original.map((person) => person.id).sort((a, b) => a - b);
    // Negative bigint advisory keys are the call-user namespace (existing singleton locks are positive).
    // Exact user ids, sorted before acquiring either lock: no hash collisions or caller/callee inversion.
    for (const id of ids) await t.query('select pg_advisory_xact_lock(-$1::bigint)', [id]);
    const existing = await t.many<CallRow>(
      `select * from calls where ${LIVE_SQL} and (caller_id = any($1::bigint[]) or callee_id = any($1::bigint[])) order by id for update`, [ids],
    );
    const now = new Date();
    const busy: CallRow[] = [];
    for (const row of existing) {
      const expired = await expireOne(t, row, now);
      if (expired) changes.push(expired);
      else busy.push(row);
    }
    try {
      const people = await requireDirectParticipants(t, input.channelId, user.id, ids);
      await requireLiveUser(t, user);
      let peer = people.find((person) => person.id !== user.id)!;
      if (busy.some((row) => row.channel_id === input.channelId)) {
        throw new HttpError(409, 'call_exists', 'A call already exists in this direct conversation. Check the current or incoming call; it has not been auto-accepted.');
      }
      if (busy.some((row) => row.caller_id === user.id || row.callee_id === user.id)) throw new HttpError(409, 'caller_busy', 'You already have another call in progress.');
      if (busy.length) throw new HttpError(409, 'callee_busy', 'This person is already in another call.');
      if (input.meetingId) {
        await assertMeetingJoin(t, input.meetingId, input.channelId, user.id, peer.id, input.kind);
        // A concurrent meeting edit may have held its lock: recheck access after that wait.
        const currentPeople = await requireDirectParticipants(t, input.channelId, user.id, ids);
        peer = currentPeople.find((person) => person.id !== user.id)!;
        await requireLiveUser(t, user);
      }
      if (!hub().isOnline(user.id)) throw new HttpError(409, 'caller_offline', 'Connect to TeamTalk before placing a call.');
      if (!hub().isOnline(peer.id)) throw new HttpError(409, 'callee_offline', 'This person is offline. No call was placed.');
      if (peer.availability === 'dnd' || peer.availability === 'in_meeting') throw new HttpError(409, 'callee_busy', 'This person is unavailable for calls (Do Not Disturb or in a meeting).');
      const createdAt = new Date();
      const row = (await t.one<CallRow>(
        `insert into calls (id, channel_id, caller_id, callee_id, caller_client_id, caller_session_id, kind, meeting_id, created_at, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning *`,
        [randomUUID(), input.channelId, user.id, peer.id, input.clientId, user.sessionId, input.kind, input.meetingId ?? null, createdAt, new Date(createdAt.getTime() + CALL_RING_SECONDS * 1000)],
      ))!;
      changes.push(row);
      return { value: row };
    } catch (error) {
      if (error instanceof HttpError) return { error };
      throw error;
    }
  });
  for (const row of changes) announceCall(row);
  if ('error' in outcome) throw outcome.error;
  return callDto(outcome.value);
}

/** Assigned clients also belong to an exact live session; knowing another tab's id is not enough. */
function requireOwnClient(row: CallRow, user: AuthUser, clientId: string, allowUnclaimedTerminal = false): void {
  const caller = user.id === row.caller_id;
  const assigned = caller ? row.caller_client_id : row.callee_client_id;
  const session = caller ? row.caller_session_id : row.callee_session_id;
  if (!assigned && allowUnclaimedTerminal && !live(row)) return;
  if (assigned !== clientId) throw conflict(assigned ? 'This call belongs to another tab or device.' : 'Accept or decline the incoming call before controlling it.');
  if (session !== user.sessionId) throw forbidden('This call belongs to a different sign-in.');
}

function requireConnecting(row: CallRow): void {
  if (row.state !== 'connecting' && row.state !== 'active') throw conflict('This call is not connecting or active.');
}

export async function acceptCall(user: AuthUser, id: string, clientId: string): Promise<CallDto> {
  return withCall(user, id, async (t, row, _now, changed) => {
    if (user.id !== row.callee_id) throw forbidden('Only the invited person can accept this call.');
    if (row.callee_client_id) {
      requireOwnClient(row, user, clientId);
      return callDto(row); // the first accepted tab may retry, even if the call has since ended
    }
    if (row.state !== 'ringing') throw conflict('This call is no longer ringing.');
    if (row.meeting_id) {
      try { await assertMeetingJoin(t, row.meeting_id, row.channel_id, row.caller_id, row.callee_id, row.kind); }
      catch (error) {
        if (!(error instanceof HttpError)) throw error;
        changed(await finishCall(t, row, 'failed', 'meeting_unavailable', new Date()));
        throw error;
      }
      const expired = await expireOne(t, row, new Date());
      if (expired) { changed(expired); throw conflict('This call is no longer ringing.'); }
    }
    const people = await requireDirectParticipants(t, row.channel_id, user.id, [row.caller_id, row.callee_id]);
    await requireLiveUser(t, user);
    if (!hub().isOnline(row.caller_id) || !hub().isOnline(row.callee_id)) throw new HttpError(409, 'participant_offline', 'Both people must be online to accept this call.');
    const callee = people.find((person) => person.id === user.id)!;
    if (callee.availability === 'dnd' || callee.availability === 'in_meeting') throw new HttpError(409, 'callee_busy', 'Change your availability before accepting a call.');
    const now = new Date();
    const updated = (await t.one<CallRow>(
      `update calls set state = 'connecting', callee_client_id = $2, callee_session_id = $3, answered_at = $4,
          expires_at = $5, caller_lease_expires_at = $6, callee_lease_expires_at = $6 where id = $1 returning *`,
      [id, clientId, user.sessionId, now, new Date(now.getTime() + CALL_CONNECT_SECONDS * 1000), new Date(now.getTime() + CALL_LEASE_SECONDS * 1000)],
    ))!;
    changed(updated);
    return callDto(updated);
  });
}

export async function declineCall(user: AuthUser, id: string, _clientId: string): Promise<CallDto> {
  return withCall(user, id, async (t, row, now, changed) => {
    if (user.id !== row.callee_id) throw forbidden('Only the invited person can decline this call.');
    if (row.state !== 'ringing') throw conflict('This call is no longer ringing.');
    const updated = await finishCall(t, row, 'declined', 'declined', now);
    changed(updated);
    return callDto(updated);
  });
}

export type EndCallReason = 'hangup' | 'media_failed' | 'page_closed';
export async function endCall(user: AuthUser, id: string, clientId: string, reason: EndCallReason = 'hangup'): Promise<CallDto> {
  return withCall(user, id, async (t, row, now, changed) => {
    requireOwnClient(row, user, clientId, true);
    if (!live(row)) return callDto(row);
    const updated = await finishCall(t, row, reason === 'media_failed' ? 'failed' : 'ended', reason, now);
    changed(updated);
    return callDto(updated);
  });
}

export async function connectedCall(user: AuthUser, id: string, clientId: string): Promise<CallDto> {
  return withCall(user, id, async (t, row, now, changed) => {
    requireOwnClient(row, user, clientId);
    requireConnecting(row);
    const caller = user.id === row.caller_id;
    if (row.state === 'active' || (caller ? row.caller_connected_at : row.callee_connected_at)) return callDto(row);
    const side = caller ? 'caller' : 'callee'; // fixed identifiers, never interpolated from a request
    const both = Boolean(caller ? row.callee_connected_at : row.caller_connected_at);
    const updated = (await t.one<CallRow>(
      `update calls set ${side}_connected_at = $2, ${side}_lease_expires_at = $3, state = $4,
          started_at = $5, expires_at = $6 where id = $1 returning *`,
      [id, now, new Date(now.getTime() + CALL_LEASE_SECONDS * 1000), both ? 'active' : 'connecting',
        both ? now : null, both ? new Date(now.getTime() + cfg().calling.maxSeconds * 1000) : row.expires_at],
    ))!;
    changed(updated);
    return callDto(updated);
  });
}

export async function heartbeatCall(user: AuthUser, id: string, clientId: string): Promise<void> {
  await withCall(user, id, async (t, row, now) => {
    requireOwnClient(row, user, clientId);
    requireConnecting(row); // neither a ringing nor a terminal call can acquire/extend a lease
    const side = user.id === row.caller_id ? 'caller' : 'callee';
    await t.query(`update calls set ${side}_lease_expires_at = $2 where id = $1`, [id, new Date(now.getTime() + CALL_LEASE_SECONDS * 1000)]);
  });
}

// Strictly bounded, ephemeral idempotency/rate state. No payload (or payload digest) is retained.
// Up to 120 unique signals/10s, 256 candidates and 32 descriptions per participant per call;
// signal ids are remembered for 5 minutes (at most 512 per participant). End/restart clears them.
const SIGNAL_WINDOW_MS = 10_000;
const SIGNAL_TTL_MS = 5 * 60_000;
const MAX_SIGNAL_CALLS = 512;
type SignalBudget = { ids: Map<string, number>; windowAt: number; count: number; candidates: number; descriptions: number };
type SignalMemory = { until: number; caller: SignalBudget; callee: SignalBudget };
const signalCache = new Map<string, SignalMemory>();

function pruneSignals(now: number): void {
  for (const [id, memory] of signalCache) if (memory.until <= now) signalCache.delete(id);
}

function reserveSignal(row: CallRow, userId: number, signalId: string, type: CallSignalDto['type'], now: number): { duplicate: boolean; undo?: () => void } {
  pruneSignals(now);
  let memory = signalCache.get(row.id);
  if (!memory) {
    if (signalCache.size >= MAX_SIGNAL_CALLS) throw new HttpError(429, 'signal_limit', 'Signaling is busy. Please try again shortly.');
    const budget = (): SignalBudget => ({ ids: new Map(), windowAt: now, count: 0, candidates: 0, descriptions: 0 });
    memory = { until: row.created_at.getTime() + (CALL_RING_SECONDS + CALL_CONNECT_SECONDS + cfg().calling.maxSeconds) * 1000 + SIGNAL_TTL_MS, caller: budget(), callee: budget() };
    signalCache.set(row.id, memory);
  }
  const side = userId === row.caller_id ? memory.caller : memory.callee;
  for (const [id, expiry] of side.ids) if (expiry <= now) side.ids.delete(id);
  if (side.ids.has(signalId)) return { duplicate: true };
  if (now - side.windowAt >= SIGNAL_WINDOW_MS) { side.windowAt = now; side.count = 0; }
  if (side.count >= 120 || (type === 'candidate' ? side.candidates >= 256 : side.descriptions >= 32)) {
    throw new HttpError(429, 'signal_limit', 'Too many signaling messages. Please wait or start a new call.');
  }
  if (side.ids.size >= 512) side.ids.delete(side.ids.keys().next().value!);
  side.ids.set(signalId, now + SIGNAL_TTL_MS);
  side.count += 1;
  if (type === 'candidate') side.candidates += 1;
  else side.descriptions += 1;
  return { duplicate: false, undo: () => {
    if (!side.ids.delete(signalId)) return;
    side.count -= 1;
    if (type === 'candidate') side.candidates -= 1;
    else side.descriptions -= 1;
  } };
}

type SignalEvent = Extract<ServerEvent, { t: 'call.signal' }>;
export async function signalCall(user: AuthUser, id: string, clientId: string, signalId: string, payload: CallSignalDto): Promise<void> {
  let undo: (() => void) | undefined;
  try {
    const delivery = await withCall<{ toUserId: number; event: SignalEvent } | null>(user, id, async (_t, row, now) => {
      requireOwnClient(row, user, clientId);
      requireConnecting(row);
      const caller = user.id === row.caller_id;
      if ((payload.type === 'offer' && !caller) || (payload.type === 'answer' && caller)) throw forbidden('Only the caller may offer and only the callee may answer.');
      const toClientId = caller ? row.callee_client_id : row.caller_client_id;
      if (!toClientId) throw conflict('Wait for the other person to accept before signaling.');
      const reservation = reserveSignal(row, user.id, signalId, payload.type, now.getTime());
      if (reservation.duplicate) return null;
      undo = reservation.undo;
      return { toUserId: caller ? row.callee_id : row.caller_id, event: { t: 'call.signal', callId: id, fromUserId: user.id, fromClientId: clientId, toClientId, payload } };
    });
    if (delivery) {
      // Only the known peer user receives this; their other tabs must ignore a different toClientId.
      // No channel/global broadcast, database write, server-side payload queue, or logging of SDP/ICE.
      try { hub().sendToUser(delivery.toUserId, delivery.event); }
      catch { throw new HttpError(503, 'signal_unavailable', 'The signal could not be delivered. Please try again.'); }
    }
  } catch (error) { undo?.(); throw error; }
}

/** Deterministic deadline sweep for tests; does not delete history or fabricate RTC success. */
export async function expireCalls(now = new Date()): Promise<number> {
  const previous = [...trackedCalls];
  const ids = await db.many<{ id: string }>(`select id from calls where ${LIVE_SQL} order by id`);
  const found = new Set(ids.map((row) => row.id));
  for (const id of previous) if (!found.has(id)) { trackedCalls.delete(id); signalCache.delete(id); }
  let expired = 0;
  for (const { id } of ids) {
    const result = await tx(async (t) => {
      const row = await t.one<CallRow>('select * from calls where id = $1 for update', [id]);
      if (!row) return null;
      const changed = await expireOne(t, row, now);
      return { row: changed ?? row, changed: Boolean(changed) };
    });
    if (!result) { trackedCalls.delete(id); signalCache.delete(id); continue; }
    if (result.changed) { expired += 1; announceCall(result.row); }
    else trackCall(result.row);
  }
  pruneSignals(now.getTime());
  return expired;
}

function armMaintenance(): void {
  if (!maintenanceStarted || maintenanceTimer || maintenanceFlight || (maintenanceReady && trackedCalls.size === 0)) return;
  maintenanceTimer = setTimeout(() => { maintenanceTimer = null; void runMaintenance(); }, MAINTENANCE_MS);
  maintenanceTimer.unref();
}

function runMaintenance(): Promise<void> {
  if (maintenanceFlight) return maintenanceFlight;
  maintenanceFlight = (async () => {
    try {
      if (!maintenanceReady) {
        // Before accepting new calls, end every preexisting live phase, not just 'active'.
        const rows = await db.many<CallRow>(
          `update calls set state = 'ended', ended_at = $1, reason = 'server_restart' where ${LIVE_SQL} returning *`, [new Date()],
        );
        for (const row of rows) announceCall(row);
        signalCache.clear();
        if (maintenanceStarted) maintenanceReady = true;
      } else await expireCalls();
    } catch {
      // Fixed diagnostic only: never risk logging an exception containing session/relay/signal data.
      // Startup failure keeps call creation unavailable; a later tick retries rather than crashing.
      console.warn('[calls] Maintenance is temporarily unavailable; it will retry.');
    } finally {
      maintenanceFlight = null;
      armMaintenance();
    }
  })();
  return maintenanceFlight;
}

/** Await after migrations/setCtx and BEFORE listening. Idempotent while already started. */
export async function startCallMaintenance(): Promise<void> {
  if (maintenanceStarted) { await maintenanceFlight; return; }
  maintenanceStarted = true;
  maintenanceReady = false;
  trackedCalls.clear();
  await runMaintenance();
}

/** Await before closing the hub/database, so an in-flight sweep cannot outlive them. */
export async function stopCallMaintenance(): Promise<void> {
  maintenanceStarted = false;
  maintenanceReady = false;
  if (maintenanceTimer) clearTimeout(maintenanceTimer);
  maintenanceTimer = null;
  await maintenanceFlight;
  trackedCalls.clear();
  signalCache.clear();
}
