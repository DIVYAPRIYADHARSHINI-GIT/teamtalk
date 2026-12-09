// How live events from the server change what the app knows. Pure functions: they take the current
// data and an event, and return only the parts that changed. No network or DOM access, so the rules
// can be unit-tested.
import type { ChannelDto, FileDto, MeDto, MembershipDto, MessageDto, ServerEvent, UserDto } from '../types.ts';

export type ChannelView = {
  /** Ids of the top-level messages on screen, oldest first. */
  ids: number[];
  loaded: boolean;
  loading: boolean;
  error: string | null;
  hasMoreBefore: boolean;
  /** True when the list shows an older part of the history and newer messages exist. */
  hasMoreAfter: boolean;
  loadingOlder: boolean;
  loadingNewer: boolean;
  /** Messages that arrived while the first page was still loading. */
  queued: number[];
};

export type ThreadView = {
  ids: number[];
  loaded: boolean;
  loading: boolean;
  error: string | null;
  hasMoreBefore: boolean;
  loadingOlder: boolean;
  queued: number[];
};

/** A message this person is sending that the server has not confirmed yet. */
export type Pending = {
  clientId: string;
  channelId: number;
  threadRootId: number | null;
  body: string;
  files: FileDto[];
  createdAt: string;
  status: 'sending' | 'failed';
  error: string | null;
};

export type Live = {
  me: MeDto | null;
  users: Record<number, UserDto>;
  channels: Record<number, ChannelDto>;
  memberships: Record<number, MembershipDto>;
  online: Record<number, true>;
  savedIds: Record<number, true>;
  notificationsUnread: number;
  scheduledPending: number;
  messages: Record<number, MessageDto>;
  views: Record<number, ChannelView>;
  threads: Record<number, ThreadView>;
  /** Pinned message ids per channel, newest pin first (only for channels whose pins were loaded). */
  pins: Record<number, number[]>;
  /** Member ids per channel (only for channels whose member list was loaded). */
  members: Record<number, number[]>;
  pending: Pending[];
  /** Who is typing: conversation key, then user id, then the time the indicator expires. */
  typing: Record<string, Record<number, number>>;
  /** The channel whose newest messages the person is looking at right now, if any. */
  reading: number | null;
  /** Counters that tell open side panels to load their list again. */
  rev: { activity: number; saved: number; scheduled: number; files: number; sync: number };
};

export const emptyView: ChannelView = { ids: [], loaded: false, loading: false, error: null, hasMoreBefore: false, hasMoreAfter: false, loadingOlder: false, loadingNewer: false, queued: [] };
export const emptyThread: ThreadView = { ids: [], loaded: false, loading: false, error: null, hasMoreBefore: false, loadingOlder: false, queued: [] };

export function emptyLive(): Live {
  return {
    me: null,
    users: {},
    channels: {},
    memberships: {},
    online: {},
    savedIds: {},
    notificationsUnread: 0,
    scheduledPending: 0,
    messages: {},
    views: {},
    threads: {},
    pins: {},
    members: {},
    pending: [],
    typing: {},
    reading: null,
    rev: { activity: 0, saved: 0, scheduled: 0, files: 0, sync: 0 },
  };
}

export const TYPING_MS = 5_000;
export const UNREAD_CAP = 100;

export const typingKey = (channelId: number, threadRootId: number | null) => `${channelId}:${threadRootId ?? 0}`;

/** Adds an id to an ascending list, keeping it sorted and free of duplicates. */
export function insertSorted(ids: number[], id: number): number[] {
  if (ids.includes(id)) return ids;
  const last = ids[ids.length - 1];
  if (last === undefined || id > last) return [...ids, id];
  return [...ids, id].sort((a, b) => a - b);
}

export function mergeIds(a: number[], b: number[]): number[] {
  return [...new Set([...a, ...b])].sort((x, y) => x - y);
}

/**
 * After a reconnect the newest page is fetched again and put into the list that is on screen.
 * `shown` is the list now, `page` the fetched page (oldest first).
 *
 * The request takes a moment, and live messages keep arriving meanwhile (this person's own message
 * that was waiting to be sent goes out the instant the connection is back). Such a message is newer
 * than everything in the page, and it must stay.
 */
export function mergeLatestPage(shown: number[], page: number[]): { ids: number[]; restarted: boolean } {
  const oldest = page[0];
  const newest = page[page.length - 1];
  if (oldest === undefined || newest === undefined) return { ids: [], restarted: true };
  const arrivedSince = shown.filter((id) => id > newest);
  const newestBefore = shown.filter((id) => id <= newest).pop() ?? 0;
  // More than one page was missed: start again from the newest page rather than leave a hole.
  if (oldest > newestBefore) return { ids: [...page, ...arrivedSince], restarted: true };
  // Otherwise the older part is kept and the page is taken for the rest (this also drops deleted messages).
  return { ids: [...shown.filter((id) => id < oldest), ...page, ...arrivedSince], restarted: false };
}

function without<T>(record: Record<number, T>, id: number): Record<number, T> {
  if (!(id in record)) return record;
  const next = { ...record };
  delete next[id];
  return next;
}

/**
 * Live events never carry the viewer's own data (their poll votes, their read confirmation) or the
 * admin-only read count, so what is already known is kept.
 */
export function mergeLive(old: MessageDto | undefined, incoming: MessageDto): MessageDto {
  if (!old) return incoming;
  const merged: MessageDto = { ...incoming };
  if (merged.viewer === undefined && old.viewer !== undefined && !incoming.deleted) merged.viewer = old.viewer;
  if (merged.ack === undefined && old.ack !== undefined && !incoming.deleted) merged.ack = old.ack;
  return merged;
}

/**
 * The answer to this person's own send arrives beside the live events about the same message, in
 * either order, and it was built when the message was created. So when the message is already known,
 * what the server may have added since is kept (a link preview is fetched right after posting), and
 * the answer adds only what live events never carry. The same goes for a page of messages fetched
 * after a reconnect, for a message that arrived live while that page was on its way.
 */
export function mergeOwn(known: MessageDto | undefined, answer: MessageDto): MessageDto {
  if (!known) return answer;
  const merged: MessageDto = { ...known };
  if (answer.viewer !== undefined) merged.viewer = { ...answer.viewer, ...known.viewer };
  if (merged.ack === undefined && answer.ack !== undefined) merged.ack = answer.ack;
  return merged;
}

function patchMessage(state: Live, id: number, change: (message: MessageDto) => MessageDto): Partial<Live> | null {
  const message = state.messages[id];
  if (!message) return null;
  return { messages: { ...state.messages, [id]: change(message) } };
}

const isPublic = (channel: ChannelDto) => channel.kind === 'channel' && channel.visibility === 'public';

/** Applies one live event. Returns the changed parts of the data, or null when nothing changes. */
export function applyEvent(state: Live, event: ServerEvent, now: number): Partial<Live> | null {
  const meId = state.me?.id ?? 0;
  switch (event.t) {
    case 'ready': {
      const online: Record<number, true> = {};
      for (const id of event.online) online[id] = true;
      return { online };
    }

    case 'presence': {
      const patch: Partial<Live> = { online: event.online ? { ...state.online, [event.userId]: true } : without(state.online, event.userId) };
      const user = state.users[event.userId];
      if (user && event.lastSeenAt) patch.users = { ...state.users, [event.userId]: { ...user, lastSeenAt: event.lastSeenAt } };
      return patch;
    }

    case 'typing': {
      if (event.userId === meId) return null;
      const key = typingKey(event.channelId, event.threadRootId);
      return { typing: { ...state.typing, [key]: { ...state.typing[key], [event.userId]: now + TYPING_MS } } };
    }

    case 'message.created': {
      const m = event.message;
      const patch: Partial<Live> = { messages: { ...state.messages, [m.id]: mergeLive(state.messages[m.id], m) } };

      if (m.userId === meId && m.clientId) {
        const pending = state.pending.filter((p) => p.clientId !== m.clientId);
        if (pending.length !== state.pending.length) patch.pending = pending;
      }

      if (m.threadRootId === null) {
        const view = state.views[m.channelId];
        if (view?.loaded && !view.hasMoreAfter) patch.views = { ...state.views, [m.channelId]: { ...view, ids: insertSorted(view.ids, m.id) } };
        // Still loading, or showing an older part of the history: kept aside and added when the newest page is reached.
        else if (view && (view.loading || view.hasMoreAfter)) patch.views = { ...state.views, [m.channelId]: { ...view, queued: insertSorted(view.queued, m.id) } };
      } else {
        const thread = state.threads[m.threadRootId];
        if (thread?.loaded) patch.threads = { ...state.threads, [m.threadRootId]: { ...thread, ids: insertSorted(thread.ids, m.id) } };
        else if (thread?.loading) patch.threads = { ...state.threads, [m.threadRootId]: { ...thread, queued: insertSorted(thread.queued, m.id) } };
      }

      if (m.kind === 'system') return patch;

      const channel = state.channels[m.channelId];
      if (channel) patch.channels = { ...state.channels, [m.channelId]: { ...channel, lastMessageAt: m.createdAt } };

      // Whoever just posted is no longer typing.
      const key = typingKey(m.channelId, m.threadRootId);
      const typers = state.typing[key];
      if (typers && m.userId in typers) {
        const rest = { ...typers };
        delete rest[m.userId];
        patch.typing = { ...state.typing, [key]: rest };
      }

      if (m.threadRootId === null) {
        const membership = state.memberships[m.channelId];
        if (membership) {
          if (m.userId === meId) {
            // Posting also means you have read everything up to here (the server records the same).
            patch.memberships = { ...state.memberships, [m.channelId]: { ...membership, lastReadId: Math.max(membership.lastReadId, m.id), unread: 0 } };
          } else if (state.reading !== m.channelId) {
            patch.memberships = { ...state.memberships, [m.channelId]: { ...membership, unread: Math.min(UNREAD_CAP, membership.unread + 1) } };
          }
        }
      }
      if (m.files.length > 0) patch.rev = { ...state.rev, files: state.rev.files + 1 };
      return patch;
    }

    case 'message.updated': {
      const m = event.message;
      const old = state.messages[m.id];
      const patch: Partial<Live> = { messages: { ...state.messages, [m.id]: mergeLive(old, m) } };
      const pins = state.pins[m.channelId];
      if (pins) {
        const has = pins.includes(m.id);
        if (m.pinned && !has) patch.pins = { ...state.pins, [m.channelId]: [m.id, ...pins] };
        if (!m.pinned && has) patch.pins = { ...state.pins, [m.channelId]: pins.filter((id) => id !== m.id) };
      }
      return patch;
    }

    case 'message.deleted': {
      const { id, channelId, threadRootId } = event;
      const patch: Partial<Live> = {};
      if (event.tombstone) {
        // The message had replies, so an empty placeholder stays where it was.
        patch.messages = { ...state.messages, [id]: event.tombstone };
      } else {
        patch.messages = without(state.messages, id);
        if (threadRootId === null) {
          const view = state.views[channelId];
          if (view && (view.ids.includes(id) || view.queued.includes(id))) {
            patch.views = { ...state.views, [channelId]: { ...view, ids: view.ids.filter((x) => x !== id), queued: view.queued.filter((x) => x !== id) } };
          }
          if (state.threads[id]) patch.threads = without(state.threads, id);
        } else {
          const thread = state.threads[threadRootId];
          if (thread && (thread.ids.includes(id) || thread.queued.includes(id))) {
            patch.threads = { ...state.threads, [threadRootId]: { ...thread, ids: thread.ids.filter((x) => x !== id), queued: thread.queued.filter((x) => x !== id) } };
          }
        }
      }
      const pins = state.pins[channelId];
      if (pins?.includes(id)) patch.pins = { ...state.pins, [channelId]: pins.filter((x) => x !== id) };
      if (state.savedIds[id]) patch.savedIds = without(state.savedIds, id);
      const pending = state.pending.filter((p) => p.threadRootId !== id || event.tombstone !== null);
      if (pending.length !== state.pending.length) patch.pending = pending;

      // A deleted message that this person had not read yet no longer counts as unread.
      const membership = state.memberships[channelId];
      if (threadRootId === null && event.userId !== meId && membership && id > membership.lastReadId && membership.unread > 0 && membership.unread < UNREAD_CAP) {
        patch.memberships = { ...state.memberships, [channelId]: { ...membership, unread: membership.unread - 1 } };
      }
      patch.rev = { ...state.rev, files: state.rev.files + 1, saved: state.rev.saved + 1 };
      return patch;
    }

    case 'thread.updated':
      return patchMessage(state, event.rootId, (m) => ({ ...m, replyCount: event.replyCount, lastReplyAt: event.lastReplyAt, replyUserIds: event.replyUserIds }));

    case 'reaction.updated':
      return patchMessage(state, event.messageId, (m) => ({ ...m, reactions: event.reactions }));

    case 'poll.updated':
      return patchMessage(state, event.messageId, (m) => ({ ...m, poll: event.poll }));

    case 'poll.votes':
      return patchMessage(state, event.messageId, (m) => ({ ...m, viewer: { ...m.viewer, pollVotes: event.optionIds } }));

    case 'ack.mine':
      return patchMessage(state, event.messageId, (m) => ({ ...m, viewer: { ...m.viewer, acked: true } }));

    case 'ack.count':
      return patchMessage(state, event.messageId, (m) => ({ ...m, ack: event.ack }));

    case 'channel.created':
    case 'channel.updated':
      return { channels: { ...state.channels, [event.channel.id]: event.channel } };

    case 'channel.joined': {
      const id = event.channel.id;
      const patch: Partial<Live> = {
        channels: { ...state.channels, [id]: event.channel },
        memberships: { ...state.memberships, [id]: event.membership },
      };
      const members = state.members[id];
      if (members && meId && !members.includes(meId)) patch.members = { ...state.members, [id]: [...members, meId] };
      return patch;
    }

    case 'channel.left': {
      const id = event.channelId;
      const channel = state.channels[id];
      const patch: Partial<Live> = { memberships: without(state.memberships, id) };
      if (channel && !isPublic(channel)) {
        // A private conversation can no longer be read at all, so everything about it goes.
        patch.channels = without(state.channels, id);
        patch.views = without(state.views, id);
        patch.pins = without(state.pins, id);
        patch.members = without(state.members, id);
        patch.pending = state.pending.filter((p) => p.channelId !== id);
        if (state.reading === id) patch.reading = null;
      } else {
        const members = state.members[id];
        if (members?.includes(meId)) patch.members = { ...state.members, [id]: members.filter((x) => x !== meId) };
      }
      return patch;
    }

    case 'member.joined':
    case 'member.left': {
      const patch: Partial<Live> = {};
      const channel = state.channels[event.channelId];
      if (channel) patch.channels = { ...state.channels, [event.channelId]: { ...channel, memberCount: event.memberCount } };
      const members = state.members[event.channelId];
      if (members) {
        const has = members.includes(event.userId);
        if (event.t === 'member.joined' && !has) patch.members = { ...state.members, [event.channelId]: [...members, event.userId] };
        if (event.t === 'member.left' && has) patch.members = { ...state.members, [event.channelId]: members.filter((x) => x !== event.userId) };
      }
      return patch;
    }

    case 'membership.updated':
      return {
        memberships: { ...state.memberships, [event.membership.channelId]: event.membership },
        notificationsUnread: event.notificationsUnread,
      };

    case 'user.created':
      return { users: { ...state.users, [event.user.id]: event.user } };

    case 'user.updated': {
      const patch: Partial<Live> = { users: { ...state.users, [event.user.id]: event.user } };
      if (state.me && event.user.id === state.me.id) patch.me = { ...state.me, ...event.user };
      return patch;
    }

    case 'settings.updated':
      return state.me ? { me: { ...state.me, settings: event.settings } } : null;

    case 'notification.created': {
      const n = event.notification;
      const patch: Partial<Live> = { notificationsUnread: event.notificationsUnread, rev: { ...state.rev, activity: state.rev.activity + 1 } };
      // The red badge on a channel counts unread mentions and announcements in the channel itself.
      const membership = state.memberships[n.channelId];
      if (membership && n.threadRootId === null && (n.kind === 'mention' || n.kind === 'announcement')) {
        patch.memberships = { ...state.memberships, [n.channelId]: { ...membership, mentions: membership.mentions + 1 } };
      }
      return patch;
    }

    case 'notifications.read':
    case 'notifications.removed':
      return { notificationsUnread: event.notificationsUnread, rev: { ...state.rev, activity: state.rev.activity + 1 } };

    case 'saved.updated': {
      const savedIds = event.saved ? { ...state.savedIds, [event.messageId]: true as const } : without(state.savedIds, event.messageId);
      return { savedIds, rev: { ...state.rev, saved: state.rev.saved + 1 } };
    }

    case 'scheduled.updated':
      return { scheduledPending: event.pending, rev: { ...state.rev, scheduled: state.rev.scheduled + 1 } };

    // 'demo.reset' is handled by the store (it signs the person out); 'pong' and 'error' by the socket.
    case 'demo.reset':
    // Call SDP/ICE is handled by the ephemeral collaboration controller, never chat history.
    case 'call.updated':
    case 'call.signal':
    case 'meeting.updated':
    case 'tasks.changed':
    case 'pong':
    case 'error':
      return null;
  }
}

/** Removes typing indicators that have run out. Returns null when nothing changed. */
export function sweepTyping(typing: Live['typing'], now: number): Live['typing'] | null {
  let changed = false;
  const next: Live['typing'] = {};
  for (const [key, typers] of Object.entries(typing)) {
    const alive: Record<number, number> = {};
    for (const [userId, until] of Object.entries(typers)) {
      if (until > now) alive[Number(userId)] = until;
      else changed = true;
    }
    if (Object.keys(alive).length > 0) next[key] = alive;
    else changed = true;
  }
  return changed ? next : null;
}

/** The names to show under a conversation: who is typing right now, oldest signal first. */
export function typingUserIds(typing: Live['typing'], channelId: number, threadRootId: number | null, now: number): number[] {
  const typers = typing[typingKey(channelId, threadRootId)];
  if (!typers) return [];
  return Object.entries(typers)
    .filter(([, until]) => until > now)
    .sort((a, b) => a[1] - b[1])
    .map(([id]) => Number(id));
}

/** How many conversations need attention: unread mentions plus unread direct messages (muted ones only count mentions). */
export function attentionCount(state: Pick<Live, 'channels' | 'memberships'>): number {
  let total = 0;
  for (const membership of Object.values(state.memberships)) {
    const channel = state.channels[membership.channelId];
    if (!channel || channel.archivedAt) continue;
    total += membership.mentions;
    if (channel.kind !== 'channel' && membership.notify !== 'muted') total += membership.unread;
  }
  return total;
}
