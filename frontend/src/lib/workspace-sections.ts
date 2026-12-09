// Reuse-existing workspace sections. These display guards are not a replacement for server ACLs.
import type { CallHistoryDto, CallState, ChannelDto, MeDto, MembershipDto, ServerEvent, UserDto } from '../types.ts';
import { SEARCH_MAX_OFFSET } from '../../../shared/search-limits.ts';

export const META_AI_URL = 'https://www.meta.ai/';
export const CALL_HISTORY_PAGE_SIZE = 25;

export type WorkspaceAccess = {
  me: MeDto | null;
  channels: Record<number, ChannelDto>;
  memberships: Record<number, MembershipDto>;
  users: Record<number, UserDto>;
};
type ReadAccess = WorkspaceAccess & { token: string | null; phase: string; conn: string; rev: { sync: number } };

/** Changes only for identity/access/reconnect changes, not typing, unread counts or presence. */
export function workspaceReadScope(state: ReadAccess): string | null {
  if (state.phase !== 'ready' || !state.token || !state.me?.isActive || state.conn !== 'online') return null;
  const channels = Object.values(state.channels).sort((a, b) => a.id - b.id).map((channel) => [
    channel.id, channel.kind, channel.visibility, channel.archivedAt, channel.memberCount,
    [...(channel.memberIds ?? [])].sort((a, b) => a - b), state.memberships[channel.id]?.joinedAt ?? null,
  ]);
  const people = Object.values(state.users).sort((a, b) => a.id - b.id).map((user) => [user.id, user.isActive]);
  // Memory-only ownership key. Never render, persist or send it as a query parameter.
  return JSON.stringify([state.token, state.me.id, state.me.role, state.rev.sync, channels, people]);
}

export function canReadWorkspaceChannel(channel: ChannelDto, memberships: WorkspaceAccess['memberships']): boolean {
  return (channel.kind === 'channel' && channel.visibility === 'public') || memberships[channel.id] !== undefined;
}

/** An already-open picture must also disappear as soon as its known channel access is lost. */
export function canViewWorkspaceFile(channelId: number, state: Pick<WorkspaceAccess, 'me' | 'channels' | 'memberships'> & { phase: string; token: string | null }): boolean {
  const channel = state.channels[channelId];
  return state.phase === 'ready' && Boolean(state.token && state.me?.isActive && channel && canReadWorkspaceChannel(channel, state.memberships));
}

/** Preserve loaded results at the server's offset ceiling; never offer an invalid next request. */
export function searchContinuation(shown: number, total: number, hasMore: boolean): 'more' | 'limited' | 'complete' {
  if (shown > SEARCH_MAX_OFFSET && total > shown) return 'limited';
  return hasMore && shown <= SEARCH_MAX_OFFSET ? 'more' : 'complete';
}

/** Updates means the real announcement channels, not disappearing status posts. */
export function announcementChannels(state: Pick<WorkspaceAccess, 'channels' | 'memberships'>, includeArchived = false): ChannelDto[] {
  return Object.values(state.channels)
    .filter((channel) => channel.kind === 'channel' && channel.isAnnouncement && (includeArchived || !channel.archivedAt) && canReadWorkspaceChannel(channel, state.memberships))
    .sort((a, b) => Number(Boolean(a.archivedAt)) - Number(Boolean(b.archivedAt)) || (a.name ?? '').localeCompare(b.name ?? '') || a.id - b.id);
}

export function callDirection(call: CallHistoryDto, meId: number): 'Incoming' | 'Outgoing' | null {
  if (call.callerId === meId) return 'Outgoing';
  return call.calleeId === meId ? 'Incoming' : null;
}

/** For a freshly authorized history response, apply known local revocations as an extra guard. */
export function canShowCallHistory(call: CallHistoryDto, state: WorkspaceAccess): boolean {
  const me = state.me, channel = state.channels[call.channelId];
  const peerId = call.callerId === me?.id ? call.calleeId : call.callerId;
  if (!me?.isActive || !callDirection(call, me.id) || call.callerId === call.calleeId || state.users[peerId]?.isActive !== true) return false;
  // A recipient's empty DM can be absent from this tab until its first message. The history API
  // is authoritative; a missing local index entry is not a denial. Access events revalidate even
  // these unknown DMs, rather than depending only on changed locally cached channel objects.
  if (!channel) return true;
  if (channel.kind !== 'dm' || channel.archivedAt || !state.memberships[channel.id]) return false;
  const ids = channel.memberIds ?? [];
  // memberCount counts active accounts at the last channel snapshot; reactivation can leave it
  // stale. Structural member IDs plus current account states are the relevant local guard.
  return ids.length === 2 && new Set(ids).size === 2 && call.callerId !== call.calleeId
    && ids.includes(call.callerId) && ids.includes(call.calleeId)
    && ids.every((id) => id === me.id ? me.isActive : state.users[id]?.isActive === true);
}

const CALL_STATUS: Record<CallState, string> = {
  ringing: 'Ringing', connecting: 'Connecting', active: 'In progress', ended: 'Ended',
  declined: 'Declined', missed: 'Missed call', failed: 'Failed',
};
export function callHistoryStatus(call: CallHistoryDto, meId: number): string {
  if (call.state === 'missed' && callDirection(call, meId) === 'Outgoing') return 'No answer';
  return Object.hasOwn(CALL_STATUS, call.state) ? CALL_STATUS[call.state] : 'Unknown status';
}

const CALL_REASONS: Record<string, string> = {
  hangup: 'Hung up', declined: 'Invitation declined', ring_timeout: 'Ringing timed out',
  connection_timeout: 'Connection timed out', media_failed: 'Media connection failed',
  page_closed: 'Call window closed', max_duration: 'Time limit reached', lease_expired: 'Connection lost',
  access_revoked: 'Access changed', calling_disabled: 'Calling disabled',
  meeting_unavailable: 'Meeting unavailable', server_restart: 'Server restarted',
};
/** Do not echo arbitrary server strings (or whole call/signaling objects) into the history. */
export function callHistoryReason(reason: string | null): string | null {
  return reason && Object.hasOwn(CALL_REASONS, reason) ? CALL_REASONS[reason]! : null;
}

/** A duration exists only when BOTH stored media-start and end times exist in order. */
export function recordedCallSeconds(call: CallHistoryDto): number | null {
  if (!call.startedAt || !call.endedAt) return null;
  const start = Date.parse(call.startedAt), end = Date.parse(call.endedAt);
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? Math.floor((end - start) / 1000) : null;
}
export function recordedCallDuration(call: CallHistoryDto): string {
  const seconds = recordedCallSeconds(call);
  if (seconds === null) return 'Not recorded';
  const hours = Math.floor(seconds / 3600), minutes = Math.floor((seconds % 3600) / 60);
  return hours > 0 ? `${hours}h ${minutes}m ${seconds % 60}s` : minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

/** Newest first, stable for tied creation times, and no duplicates across cursor pages. */
export function mergeCallHistory(previous: CallHistoryDto[], next: CallHistoryDto[]): CallHistoryDto[] {
  const calls = new Map(previous.map((call) => [call.id, call]));
  for (const call of next) calls.set(call.id, call);
  return [...calls.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

/** Events only invalidate a server read. Never retain a live CallDto with client/signaling fields. */
export function refreshesCallHistory(event: ServerEvent, meId: number): boolean {
  return event.t === 'call.updated' && (event.call.callerId === meId || event.call.calleeId === meId);
}
