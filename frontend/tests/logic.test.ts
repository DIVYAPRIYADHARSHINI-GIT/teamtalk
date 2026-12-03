// Unit tests for the web app's pure logic: no browser and no server needed.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ALL_EMOJI, QUICK_REACTIONS, searchEmoji } from '../src/lib/emoji.ts';
import {
  AVATAR_COLORS,
  channelLabel,
  continuesRun,
  dayLabel,
  effectiveNotify,
  fileProblem,
  formatBytes,
  formatFuture,
  initials,
  isDndActive,
  isEmojiOnly,
  mentionQuery,
  messageSummary,
  minutesToTime,
  newClientId,
  normaliseChannelName,
  postBlocker,
  relativeTime,
  scheduledNotice,
  scheduleShortcuts,
  shouldAlert,
  splitMentions,
  splitSnippet,
  startOfLocalDay,
  systemText,
  timeToMinutes,
  toLocalInput,
} from '../src/lib/format.ts';
import { reconnectDelay } from '../src/lib/socket.ts';
import { applyEvent, attentionCount, emptyLive, emptyView, insertSorted, mergeIds, mergeLatestPage, mergeLive, mergeOwn, sweepTyping, typingKey, typingUserIds, type Live } from '../src/store/reducer.ts';
import type { ChannelDto, MembershipDto, MessageDto, UserDto } from '../src/types.ts';

// ---- sample data ---------------------------------------------------------------------------

const user = (id: number, name: string, extra: Partial<UserDto> = {}): UserDto => ({ id, name, handle: name.split(' ')[0]?.toLowerCase() ?? 'x', title: '', role: 'member', avatarColor: id, isActive: true, isDemo: false, lastSeenAt: null, ...extra });
const channel = (id: number, extra: Partial<ChannelDto> = {}): ChannelDto => ({
  id,
  kind: 'channel',
  name: `channel-${id}`,
  visibility: 'public',
  isAnnouncement: false,
  isDefault: false,
  description: '',
  topic: '',
  createdBy: 1,
  createdAt: '2026-11-01T00:00:00.000Z',
  archivedAt: null,
  memberCount: 3,
  memberIds: null,
  lastMessageAt: null,
  ...extra,
});
const membership = (channelId: number, extra: Partial<MembershipDto> = {}): MembershipDto => ({ channelId, notify: 'default', lastReadId: 0, unread: 0, mentions: 0, hidden: false, joinedAt: '2026-11-01T00:00:00.000Z', ...extra });
const message = (id: number, extra: Partial<MessageDto> = {}): MessageDto => ({
  id,
  channelId: 1,
  userId: 2,
  threadRootId: null,
  kind: 'text',
  body: `message ${id}`,
  createdAt: '2026-11-27T10:00:00.000Z',
  editedAt: null,
  deleted: false,
  clientId: null,
  mentions: [],
  mentionScope: null,
  files: [],
  reactions: [],
  previews: [],
  replyCount: 0,
  lastReplyAt: null,
  replyUserIds: [],
  pinned: null,
  poll: null,
  system: null,
  announcement: false,
  ...extra,
});

const ME = { ...user(1, 'Maya Fernandes'), email: 'maya@example.org', settings: { notifyMode: 'all' as const, dndEnabled: false, dndStart: 1320, dndEnd: 480 } };

/** A workspace with Maya signed in, one public channel (1) she has joined and one direct message (2). */
function live(extra: Partial<Live> = {}): Live {
  return {
    ...emptyLive(),
    me: ME,
    users: { 1: user(1, 'Maya Fernandes'), 2: user(2, 'Arjun Mehta'), 3: user(3, 'Sana Qureshi') },
    channels: { 1: channel(1, { name: 'general' }), 2: channel(2, { kind: 'dm', name: null, visibility: 'private', memberIds: [1, 2] }) },
    memberships: { 1: membership(1), 2: membership(2) },
    views: { 1: { ...emptyView, loaded: true, ids: [10, 11] } },
    messages: { 10: message(10), 11: message(11) },
    ...extra,
  };
}
/** Applies an event and returns the whole new state. */
function after(state: Live, event: Parameters<typeof applyEvent>[1], now = 1000): Live {
  return { ...state, ...applyEvent(state, event, now) };
}

// ---- notification rules -----------------------------------------------------------------------

describe('notification rules', () => {
  const base = { channelNotify: 'default' as const, globalMode: 'all' as const, direct: false, dnd: false };

  it('alerts for everything by default', () => {
    for (const kind of ['message', 'mention', 'thread_reply', 'announcement'] as const) expect(shouldAlert({ ...base, kind }), kind).toBe(true);
  });
  it('do not disturb silences everything, even a mention', () => {
    for (const kind of ['message', 'mention', 'thread_reply', 'announcement'] as const) expect(shouldAlert({ ...base, kind, dnd: true }), kind).toBe(false);
  });
  it('mention-only mode keeps mentions, thread replies, announcements and direct messages', () => {
    const quiet = { ...base, globalMode: 'mentions' as const };
    expect(shouldAlert({ ...quiet, kind: 'message' })).toBe(false);
    expect(shouldAlert({ ...quiet, kind: 'mention' })).toBe(true);
    expect(shouldAlert({ ...quiet, kind: 'thread_reply' })).toBe(true);
    expect(shouldAlert({ ...quiet, kind: 'announcement' })).toBe(true);
    expect(shouldAlert({ ...quiet, kind: 'message', direct: true })).toBe(true);
  });
  it('a muted channel only alerts for a mention', () => {
    const muted = { ...base, channelNotify: 'muted' as const };
    expect(shouldAlert({ ...muted, kind: 'message' })).toBe(false);
    expect(shouldAlert({ ...muted, kind: 'announcement' })).toBe(false);
    expect(shouldAlert({ ...muted, kind: 'thread_reply' })).toBe(false);
    expect(shouldAlert({ ...muted, kind: 'mention' })).toBe(true);
    expect(shouldAlert({ ...muted, kind: 'message', direct: true })).toBe(false);
  });
  it('a per-channel setting wins over the general one', () => {
    expect(shouldAlert({ ...base, globalMode: 'mentions', channelNotify: 'all', kind: 'message' })).toBe(true);
    expect(shouldAlert({ ...base, globalMode: 'all', channelNotify: 'mentions', kind: 'message' })).toBe(false);
    expect(shouldAlert({ ...base, globalMode: 'all', channelNotify: 'mentions', kind: 'thread_reply' })).toBe(true);
    expect(effectiveNotify('default', 'mentions')).toBe('mentions');
    expect(effectiveNotify('muted', 'all')).toBe('muted');
  });

  it('do-not-disturb hours work within one day and across midnight', () => {
    const at = (h: number, m = 0) => new Date(2026, 10, 27, h, m);
    const night = { dndEnabled: true, dndStart: 22 * 60, dndEnd: 8 * 60 };
    expect(isDndActive(night, at(23))).toBe(true);
    expect(isDndActive(night, at(3))).toBe(true);
    expect(isDndActive(night, at(7, 59))).toBe(true);
    expect(isDndActive(night, at(8))).toBe(false);
    expect(isDndActive(night, at(21, 59))).toBe(false);
    expect(isDndActive(night, at(22))).toBe(true);
    const lunch = { dndEnabled: true, dndStart: 13 * 60, dndEnd: 14 * 60 };
    expect(isDndActive(lunch, at(13, 30))).toBe(true);
    expect(isDndActive(lunch, at(14))).toBe(false);
    expect(isDndActive(lunch, at(12, 59))).toBe(false);
    expect(isDndActive({ ...night, dndEnabled: false }, at(23))).toBe(false);
    expect(isDndActive({ dndEnabled: true, dndStart: 600, dndEnd: 600 }, at(10))).toBe(false); // an empty window
  });
});

// ---- live events ----------------------------------------------------------------------------------

describe('live events', () => {
  it('adds a new message to the open list and counts it as unread', () => {
    const next = after(live(), { t: 'message.created', message: message(12) });
    expect(next.views[1]?.ids).toEqual([10, 11, 12]);
    expect(next.memberships[1]?.unread).toBe(1);
    expect(next.channels[1]?.lastMessageAt).toBe('2026-11-27T10:00:00.000Z');
    // The same event twice (the API answer and the live event) changes nothing more.
    expect(after(next, { t: 'message.created', message: message(12) }).views[1]?.ids).toEqual([10, 11, 12]);
  });

  it('does not count a message as unread while the conversation is being read, or when it is my own', () => {
    expect(after(live({ reading: 1 }), { t: 'message.created', message: message(12) }).memberships[1]?.unread).toBe(0);
    const mine = after(live({ memberships: { 1: membership(1, { unread: 4, lastReadId: 5 }) } }), { t: 'message.created', message: message(12, { userId: 1 }) });
    expect(mine.memberships[1]).toMatchObject({ unread: 0, lastReadId: 12 });
  });

  it('never counts past 100 and ignores channel events', () => {
    const full = live({ memberships: { 1: membership(1, { unread: 100 }) } });
    expect(after(full, { t: 'message.created', message: message(12) }).memberships[1]?.unread).toBe(100);
    const system = after(live(), { t: 'message.created', message: message(12, { kind: 'system', system: { type: 'join' }, body: '' }) });
    expect(system.memberships[1]?.unread).toBe(0);
    expect(system.channels[1]?.lastMessageAt).toBeNull();
    expect(system.views[1]?.ids).toEqual([10, 11, 12]);
  });

  it('keeps messages aside while a list is loading or showing older history', () => {
    const loading = live({ views: { 1: { ...emptyView, loading: true } } });
    expect(after(loading, { t: 'message.created', message: message(12) }).views[1]).toMatchObject({ ids: [], queued: [12] });
    const older = live({ views: { 1: { ...emptyView, loaded: true, ids: [3, 4], hasMoreAfter: true } } });
    expect(after(older, { t: 'message.created', message: message(12) }).views[1]).toMatchObject({ ids: [3, 4], queued: [12] });
    // A conversation that was never opened has no list to update, only the unread count.
    const unopened = live({ views: {} });
    expect(after(unopened, { t: 'message.created', message: message(12) }).views[1]).toBeUndefined();
  });

  it('removes the "sending" copy when the server confirms my message', () => {
    const pending = { clientId: 'abc12345', channelId: 1, threadRootId: null, body: 'hi', files: [], createdAt: '', status: 'sending' as const, error: null };
    const next = after(live({ pending: [pending] }), { t: 'message.created', message: message(12, { userId: 1, clientId: 'abc12345' }) });
    expect(next.pending).toEqual([]);
    // Somebody else's message with the same client id must not remove mine.
    expect(after(live({ pending: [pending] }), { t: 'message.created', message: message(12, { userId: 2, clientId: 'abc12345' }) }).pending).toHaveLength(1);
  });

  it('adds a thread reply to an open thread without touching the channel list or its unread count', () => {
    const open = live({ threads: { 10: { ids: [20], loaded: true, loading: false, error: null, hasMoreBefore: false, loadingOlder: false, queued: [] } } });
    const next = after(open, { t: 'message.created', message: message(21, { threadRootId: 10 }) });
    expect(next.threads[10]?.ids).toEqual([20, 21]);
    expect(next.views[1]?.ids).toEqual([10, 11]);
    expect(next.memberships[1]?.unread).toBe(0);
    expect(after(next, { t: 'thread.updated', channelId: 1, rootId: 10, replyCount: 2, lastReplyAt: 'x', replyUserIds: [2] }).messages[10]).toMatchObject({ replyCount: 2, replyUserIds: [2] });
  });

  it('keeps what only I know when a live update arrives', () => {
    const mine = message(10, { viewer: { pollVotes: [5], acked: true }, ack: { count: 2, total: 6 } });
    // Live events carry neither my votes nor the admin read count.
    expect(mergeLive(mine, message(10, { body: 'edited' }))).toMatchObject({ body: 'edited', viewer: { pollVotes: [5], acked: true }, ack: { count: 2, total: 6 } });
    expect(mergeLive(undefined, message(10)).viewer).toBeUndefined();
  });

  it('keeps a link preview that arrived before the answer to my own send', () => {
    const preview = { url: 'https://example.org/notes', title: 'Release notes', description: '', siteName: 'Example', image: null };
    // The answer to the send was built when the message was created: no preview yet, but it has my own data.
    const answer = message(12, { userId: 1, viewer: { acked: false } });
    // The usual order used to lose the preview: created, preview added, then the answer arrives.
    const known = message(12, { userId: 1, previews: [preview] });
    expect(mergeOwn(known, answer)).toMatchObject({ previews: [preview], viewer: { acked: false } });
    // What I did in the meantime (marked it as read) is not undone by the answer either.
    expect(mergeOwn({ ...known, viewer: { acked: true } }, answer).viewer).toEqual({ acked: true });
    // The answer may also be first: then it is taken as it is, and the live update adds the preview.
    expect(mergeOwn(undefined, answer)).toBe(answer);
    expect(mergeLive(answer, known)).toMatchObject({ previews: [preview], viewer: { acked: false } });
  });

  it('keeps what only I know through the events about my own state', () => {
    const mine = message(10, { viewer: { pollVotes: [5], acked: true }, ack: { count: 2, total: 6 } });
    const state = live({ messages: { 10: mine } });
    expect(after(state, { t: 'poll.votes', messageId: 10, optionIds: [7] }).messages[10]?.viewer).toEqual({ pollVotes: [7], acked: true });
    expect(after(state, { t: 'ack.count', messageId: 10, channelId: 1, ack: { count: 3, total: 6 } }).messages[10]?.ack).toEqual({ count: 3, total: 6 });
    expect(after(live(), { t: 'ack.mine', messageId: 10 }).messages[10]?.viewer).toEqual({ acked: true });
    expect(applyEvent(live(), { t: 'ack.mine', messageId: 999 }, 0)).toBeNull(); // a message that is not loaded
  });

  it('removes a deleted message everywhere, or leaves a placeholder when it has replies', () => {
    const state = live({ savedIds: { 11: true }, pins: { 1: [11] }, memberships: { 1: membership(1, { unread: 2, lastReadId: 10 }) } });
    const gone = after(state, { t: 'message.deleted', id: 11, channelId: 1, threadRootId: null, userId: 2, tombstone: null });
    expect(gone.messages[11]).toBeUndefined();
    expect(gone.views[1]?.ids).toEqual([10]);
    expect(gone.savedIds[11]).toBeUndefined();
    expect(gone.pins[1]).toEqual([]);
    expect(gone.memberships[1]?.unread).toBe(1); // it was unread, so it no longer counts

    const tombstone = message(10, { deleted: true, body: '', replyCount: 2 });
    const kept = after(live(), { t: 'message.deleted', id: 10, channelId: 1, threadRootId: null, userId: 2, tombstone });
    expect(kept.messages[10]).toMatchObject({ deleted: true, replyCount: 2 });
    expect(kept.views[1]?.ids).toEqual([10, 11]);

    // A message already read does not lower the count.
    const read = live({ memberships: { 1: membership(1, { unread: 2, lastReadId: 11 }) } });
    expect(after(read, { t: 'message.deleted', id: 11, channelId: 1, threadRootId: null, userId: 2, tombstone: null }).memberships[1]?.unread).toBe(2);
  });

  it('tracks pins from message updates', () => {
    const state = live({ pins: { 1: [] } });
    const pinned = after(state, { t: 'message.updated', message: message(10, { pinned: { at: 'x', by: 2 } }) });
    expect(pinned.pins[1]).toEqual([10]);
    expect(after(pinned, { t: 'message.updated', message: message(10) }).pins[1]).toEqual([]);
  });

  it('forgets a private conversation I was removed from, but keeps a public channel I left', () => {
    const state = live({ channels: { 1: channel(1), 3: channel(3, { visibility: 'private' }) }, memberships: { 1: membership(1), 3: membership(3) }, views: { 3: { ...emptyView, loaded: true, ids: [30] } }, reading: 3 });
    const removed = after(state, { t: 'channel.left', channelId: 3 });
    expect(removed.channels[3]).toBeUndefined();
    expect(removed.memberships[3]).toBeUndefined();
    expect(removed.views[3]).toBeUndefined();
    expect(removed.reading).toBeNull();
    const left = after(state, { t: 'channel.left', channelId: 1 });
    expect(left.channels[1]).toBeDefined(); // still listed under "Browse channels"
    expect(left.memberships[1]).toBeUndefined();
  });

  it('follows people coming online, going offline and changing', () => {
    let state = after(live(), { t: 'ready', userId: 1, online: [1, 2], serverTime: '' });
    expect(state.online).toEqual({ 1: true, 2: true });
    state = after(state, { t: 'presence', userId: 2, online: false, lastSeenAt: '2026-11-27T11:00:00.000Z' });
    expect(state.online).toEqual({ 1: true });
    expect(state.users[2]?.lastSeenAt).toBe('2026-11-27T11:00:00.000Z');
    state = after(state, { t: 'presence', userId: 3, online: true });
    expect(state.online[3]).toBe(true);
    state = after(state, { t: 'user.updated', user: user(1, 'Maya F.', { role: 'admin' }) });
    expect(state.me).toMatchObject({ name: 'Maya F.', role: 'admin', email: 'maya@example.org' });
    state = after(state, { t: 'member.joined', channelId: 1, userId: 3, memberCount: 4 });
    expect(state.channels[1]?.memberCount).toBe(4);
  });

  it('shows who is typing, and stops when they send or after five seconds', () => {
    let state = after(live(), { t: 'typing', channelId: 1, threadRootId: null, userId: 2 }, 1000);
    state = after(state, { t: 'typing', channelId: 1, threadRootId: null, userId: 3 }, 2000);
    expect(typingUserIds(state.typing, 1, null, 2500)).toEqual([2, 3]);
    expect(typingUserIds(state.typing, 1, 10, 2500)).toEqual([]); // a thread is its own conversation
    expect(applyEvent(state, { t: 'typing', channelId: 1, threadRootId: null, userId: 1 }, 2000)).toBeNull(); // never myself
    const sent = after(state, { t: 'message.created', message: message(12, { userId: 2 }) }, 2500);
    expect(typingUserIds(sent.typing, 1, null, 2500)).toEqual([3]);
    expect(typingUserIds(state.typing, 1, null, 6500)).toEqual([3]);
    expect(sweepTyping(state.typing, 6500)).toEqual({ [typingKey(1, null)]: { 3: 7000 } });
    expect(sweepTyping(state.typing, 9000)).toEqual({});
    expect(sweepTyping(state.typing, 2500)).toBeNull(); // nothing ran out
  });

  it('counts mentions for the badge and tells panels to refresh', () => {
    const notification = { id: 1, kind: 'mention' as const, messageId: 12, channelId: 1, threadRootId: null, actorId: 2, createdAt: '', readAt: null, excerpt: '' };
    const next = after(live(), { t: 'notification.created', notification, notificationsUnread: 3 });
    expect(next.notificationsUnread).toBe(3);
    expect(next.memberships[1]?.mentions).toBe(1);
    expect(next.rev.activity).toBe(1);
    // A reply in a thread shows under "Mentions and replies" but not as a channel badge.
    const reply = after(live(), { t: 'notification.created', notification: { ...notification, kind: 'thread_reply', threadRootId: 10 }, notificationsUnread: 1 });
    expect(reply.memberships[1]?.mentions).toBe(0);
    expect(after(live(), { t: 'saved.updated', messageId: 10, saved: true }).savedIds).toEqual({ 10: true });
    expect(after(live({ savedIds: { 10: true } }), { t: 'saved.updated', messageId: 10, saved: false }).savedIds).toEqual({});
    expect(after(live(), { t: 'scheduled.updated', pending: 2 }).scheduledPending).toBe(2);
  });

  it('counts what needs attention for the tab title', () => {
    const state = live({ memberships: { 1: membership(1, { unread: 9, mentions: 2 }), 2: membership(2, { unread: 3 }) } });
    expect(attentionCount(state)).toBe(5); // 2 mentions + 3 direct messages; plain channel messages do not count
    expect(attentionCount(live({ memberships: { 2: membership(2, { unread: 3, notify: 'muted' }) } }))).toBe(0);
  });

  it('keeps id lists sorted and free of duplicates', () => {
    expect(insertSorted([1, 3], 2)).toEqual([1, 2, 3]);
    expect(insertSorted([1, 3], 3)).toEqual([1, 3]);
    expect(insertSorted([], 5)).toEqual([5]);
    expect(mergeIds([5, 1], [3, 1])).toEqual([1, 3, 5]);
  });

  it('keeps a message that arrives while the list is catching up after a reconnect', () => {
    // On screen: 1 to 5. Missed while disconnected: 6 and 7. The page fetched after the reconnect holds 3 to 7.
    expect(mergeLatestPage([1, 2, 3, 4, 5], [3, 4, 5, 6, 7])).toEqual({ ids: [1, 2, 3, 4, 5, 6, 7], restarted: false });
    // While that page was on its way, message 8 arrived live (my own message, sent the moment the
    // connection was back). It used to be dropped, because the page was taken as the whole truth.
    expect(mergeLatestPage([1, 2, 3, 4, 5, 8], [3, 4, 5, 6, 7])).toEqual({ ids: [1, 2, 3, 4, 5, 6, 7, 8], restarted: false });
    // A message deleted while disconnected (4) is not in the page and goes away.
    expect(mergeLatestPage([1, 2, 3, 4, 5], [3, 5, 6]).ids).toEqual([1, 2, 3, 5, 6]);
    // More than a page was missed: the list starts again at the page, and still keeps what arrived since.
    expect(mergeLatestPage([1, 2, 3], [40, 41, 42])).toEqual({ ids: [40, 41, 42], restarted: true });
    expect(mergeLatestPage([1, 2, 3, 43], [40, 41, 42])).toEqual({ ids: [40, 41, 42, 43], restarted: true });
    // Nothing was missed and nothing arrived: the list stays as it is.
    expect(mergeLatestPage([1, 2, 3], [1, 2, 3])).toEqual({ ids: [1, 2, 3], restarted: false });
    // The conversation is empty now.
    expect(mergeLatestPage([1, 2], [])).toEqual({ ids: [], restarted: true });
  });
});

// ---- text ---------------------------------------------------------------------------------------------

describe('text helpers', () => {
  it('finds mentions the same way the server does', () => {
    expect(splitMentions('hi @maya and @arjun.mehta!')).toEqual([
      { text: 'hi ', handle: null },
      { text: '@maya', handle: 'maya' },
      { text: ' and ', handle: null },
      { text: '@arjun.mehta', handle: 'arjun.mehta' },
      { text: '!', handle: null },
    ]);
    expect(splitMentions('mail me@example.org')).toEqual([{ text: 'mail me@example.org', handle: null }]); // an email address is not a mention
    expect(splitMentions('@Maya')[0]).toEqual({ text: '@Maya', handle: 'maya' });
  });

  it('suggests people while a mention is being typed', () => {
    expect(mentionQuery('hello @ar', 9)).toEqual({ start: 6, query: 'ar' });
    expect(mentionQuery('@', 1)).toEqual({ start: 0, query: '' });
    expect(mentionQuery('hello @ar jun', 13)).toBeNull(); // the word ended
    expect(mentionQuery('me@ex', 5)).toBeNull();
    expect(mentionQuery('hello @ar', 5)).toBeNull(); // the cursor is before the @
  });

  it('highlights search matches', () => {
    expect(splitSnippet('the \u0002launch\u0003 is on \u0002Friday\u0003')).toEqual([
      { text: 'the ', hit: false },
      { text: 'launch', hit: true },
      { text: ' is on ', hit: false },
      { text: 'Friday', hit: true },
    ]);
    expect(splitSnippet('plain')).toEqual([{ text: 'plain', hit: false }]);
    expect(splitSnippet('')).toEqual([]);
    expect(splitSnippet('cut \u0002off')).toEqual([
      { text: 'cut ', hit: false },
      { text: 'off', hit: true },
    ]);
  });

  it('recognises messages that are only emoji', () => {
    for (const text of ['👍', '🎉🎉', '👍🏽', '🇮🇳', '👨‍👩‍👧', ' ❤️ ']) expect(isEmojiOnly(text), text).toBe(true);
    for (const text of ['ok 👍', '', '1', '👍👍👍👍', 'hello']) expect(isEmojiOnly(text), text).toBe(false);
  });

  it('describes channel events and summarises messages', () => {
    const nameOf = (id: number) => ({ 2: 'Arjun', 3: 'Sana' })[id] ?? 'someone';
    expect(systemText({ type: 'add', userIds: [2, 3] }, 'Maya', nameOf)).toBe('Maya added Arjun and Sana');
    expect(systemText({ type: 'topic', topic: '' }, 'Maya', nameOf)).toBe('Maya cleared the topic');
    expect(systemText({ type: 'rename', from: 'a', to: 'b' }, 'Maya', nameOf)).toBe('Maya renamed the channel from #a to #b');
    expect(messageSummary(message(1, { body: 'line one\nline two' }))).toBe('line one line two');
    expect(messageSummary(message(1, { body: '', files: [{ name: 'plan.pdf' } as never] }))).toBe('Shared a file: plan.pdf');
    expect(messageSummary(message(1, { kind: 'poll', body: 'Lunch?' }))).toBe('Poll: Lunch?');
    expect(messageSummary(message(1, { deleted: true, body: '' }))).toBe('This message was deleted');
    expect(messageSummary(message(1, { body: 'x'.repeat(300) }), 20)).toHaveLength(20);
  });

  it('names conversations', () => {
    const users = { 1: user(1, 'Maya Fernandes'), 2: user(2, 'Arjun Mehta'), 3: user(3, 'Sana Qureshi') };
    expect(channelLabel(channel(1, { name: 'general' }), users, 1)).toBe('general');
    expect(channelLabel(channel(2, { kind: 'dm', name: null, memberIds: [1, 2] }), users, 1)).toBe('Arjun Mehta');
    expect(channelLabel(channel(3, { kind: 'group', name: null, memberIds: [1, 2, 3] }), users, 1)).toBe('Arjun, Sana');
    expect(initials('Maya Fernandes')).toBe('MF');
    expect(initials('priya')).toBe('P');
    expect(normaliseChannelName('  #Design Reviews. ')).toBe('design-reviews');
  });

  it('explains why somebody cannot post', () => {
    const general = channel(1);
    expect(postBlocker({ channel: general, member: true, role: 'member', reply: false })).toBeNull();
    expect(postBlocker({ channel: general, member: false, role: 'member', reply: false })).toMatch(/Join/);
    expect(postBlocker({ channel: channel(1, { archivedAt: 'x' }), member: true, role: 'admin', reply: false })).toMatch(/archived/);
    const news = channel(1, { isAnnouncement: true });
    expect(postBlocker({ channel: news, member: true, role: 'member', reply: false })).toMatch(/Only admins/);
    expect(postBlocker({ channel: news, member: true, role: 'member', reply: true })).toBeNull(); // anyone may reply in a thread
    expect(postBlocker({ channel: news, member: true, role: 'admin', reply: false })).toBeNull();
    const dm = channel(2, { kind: 'dm', memberIds: [1, 2] });
    expect(postBlocker({ channel: dm, member: true, role: 'member', reply: false, peer: user(2, 'Arjun Mehta', { isActive: false }) })).toMatch(/deactivated/);
  });
});

// ---- dates, files and other small rules --------------------------------------------------------------------

describe('dates and files', () => {
  const now = new Date(2026, 10, 27, 15, 0); // Friday 27 Nov 2026, 3:00 pm local time

  it('labels days and times relative to now', () => {
    expect(dayLabel(new Date(2026, 10, 27, 9), now)).toBe('Today');
    expect(dayLabel(new Date(2026, 10, 26, 23), now)).toBe('Yesterday');
    expect(dayLabel(new Date(2026, 10, 20, 9), now)).toMatch(/20 November/);
    expect(dayLabel(new Date(2025, 10, 20, 9), now)).toMatch(/2025/);
    expect(relativeTime(new Date(2026, 10, 27, 14, 59, 40), now)).toBe('just now');
    expect(relativeTime(new Date(2026, 10, 27, 14, 40), now)).toBe('20 min ago');
    expect(relativeTime(new Date(2026, 10, 27, 9), now)).toBe('6 h ago');
    expect(relativeTime(new Date(2026, 10, 26, 9), now)).toBe('Yesterday');
    expect(formatFuture(new Date(2026, 10, 27, 15, 25), now)).toBe('in 25 min');
    expect(formatFuture(new Date(2026, 10, 28, 9), now)).toMatch(/^tomorrow at 9:00/);
  });

  it('says when a scheduled message will be sent in a sentence that reads properly', () => {
    // It used to read "Scheduled for in 30 min."
    expect(scheduledNotice(new Date(2026, 10, 27, 15, 30), now)).toBe('Your message will be sent in 30 min.');
    expect(scheduledNotice(new Date(2026, 10, 27, 15, 0, 40), now)).toBe('Your message will be sent in about a minute.');
    expect(scheduledNotice(new Date(2026, 10, 27, 18), now)).toMatch(/^Your message will be sent today at 6:00\s?pm\.$/i);
    expect(scheduledNotice(new Date(2026, 10, 28, 9), now)).toMatch(/^Your message will be sent tomorrow at 9:00\s?am\.$/i);
    expect(scheduledNotice(new Date(2026, 10, 30, 9), now)).toMatch(/^Your message will be sent Mon, 30 Nov at 9:00\s?am\.$/i);
  });

  it('continues a run of messages by one person within five minutes', () => {
    const first = message(1, { createdAt: new Date(2026, 10, 27, 10, 0).toISOString() });
    const at = (minute: number, extra: Partial<MessageDto> = {}) => message(2, { createdAt: new Date(2026, 10, 27, 10, minute).toISOString(), ...extra });
    expect(continuesRun(first, at(4))).toBe(true);
    expect(continuesRun(first, at(6))).toBe(false);
    expect(continuesRun(first, at(1, { userId: 3 }))).toBe(false);
    expect(continuesRun(first, at(1, { kind: 'system' }))).toBe(false);
    expect(continuesRun(undefined, at(1))).toBe(false);
  });

  it('converts times for the settings and scheduling forms', () => {
    expect(minutesToTime(1320)).toBe('22:00');
    expect(minutesToTime(5)).toBe('00:05');
    expect(timeToMinutes('22:00')).toBe(1320);
    expect(timeToMinutes('24:00')).toBeNull();
    expect(timeToMinutes('nonsense')).toBeNull();
    expect(toLocalInput(new Date(2026, 0, 5, 9, 7))).toBe('2026-01-05T09:07');
    expect(startOfLocalDay('2026-11-27')).toEqual(new Date(2026, 10, 27));
    expect(startOfLocalDay('2026-11-30', 1)).toEqual(new Date(2026, 11, 1)); // the day after, across a month end
    expect(startOfLocalDay('27/11/2026')).toBeNull();
    const shortcuts = scheduleShortcuts(now);
    expect(shortcuts.map((s) => s.label)).toEqual(['In 30 minutes', 'Tomorrow at 9:00 am', 'Monday at 9:00 am']);
    for (const s of shortcuts) expect(s.at.getTime(), s.label).toBeGreaterThan(now.getTime());
    expect(shortcuts[2]?.at).toEqual(new Date(2026, 10, 30, 9)); // the Monday after Friday 27 Nov
    expect(scheduleShortcuts(new Date(2026, 10, 27, 9)).map((s) => s.label)).toContain('Today at 2:00 pm');
  });

  it('checks a file before uploading it', () => {
    const limits = { fileMaxBytes: 5 * 1024 * 1024, imageExtensions: ['png', 'jpg'], documentExtensions: ['pdf'] };
    expect(fileProblem({ name: 'photo.PNG', size: 1000 }, limits)).toBeNull();
    expect(fileProblem({ name: 'setup.exe', size: 1000 }, limits)).toMatch(/not a supported type/);
    expect(fileProblem({ name: 'noextension', size: 1000 }, limits)).toMatch(/not a supported type/);
    expect(fileProblem({ name: 'big.pdf', size: 6 * 1024 * 1024 }, limits)).toMatch(/limit is 5\.0 MB/);
    expect(fileProblem({ name: 'empty.pdf', size: 0 }, limits)).toMatch(/empty/);
    expect(formatBytes(900)).toBe('900 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
  });

  it('makes ids the server accepts for messages being sent', () => {
    const ids = new Set(Array.from({ length: 200 }, newClientId));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });

  it('waits longer between reconnect attempts, up to 15 seconds', () => {
    expect(reconnectDelay(0, 0.5)).toBe(1000);
    expect(reconnectDelay(1, 0.5)).toBe(2000);
    expect(reconnectDelay(3, 0.5)).toBe(8000);
    expect(reconnectDelay(4, 0.5)).toBe(15000);
    expect(reconnectDelay(40, 0.5)).toBe(15000);
    expect(reconnectDelay(4, 0)).toBe(11250); // some randomness, so many browsers do not all retry at once
    expect(reconnectDelay(4, 1)).toBe(18750);
  });
});

// ---- emoji and colours -----------------------------------------------------------------------------------------

describe('emoji and colours', () => {
  // The same rule the server uses to accept a reaction (backend/src/services/text.ts).
  const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
  const EMOJI_RE = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)/u;
  const isSingleEmoji = (value: string) => value.length <= 32 && [...segmenter.segment(value)].length === 1 && EMOJI_RE.test(value);

  it('only offers emoji the server accepts as a reaction', () => {
    expect(ALL_EMOJI.length).toBeGreaterThan(120);
    for (const emoji of ALL_EMOJI) expect(isSingleEmoji(emoji.char), `${emoji.char} ${emoji.name}`).toBe(true);
    for (const emoji of QUICK_REACTIONS) expect(isSingleEmoji(emoji), emoji).toBe(true);
    expect(new Set(ALL_EMOJI.map((e) => e.char)).size).toBe(ALL_EMOJI.length); // no emoji listed twice
  });

  it('finds emoji by name', () => {
    expect(searchEmoji('thumb').map((e) => e.char)).toEqual(['👍', '👎']);
    expect(searchEmoji('party').map((e) => e.char)).toContain('🎉');
    expect(searchEmoji('zzzzz')).toEqual([]);
    expect(searchEmoji('  ')).toHaveLength(ALL_EMOJI.length);
  });

  // WCAG contrast ratio between two colours given as #rrggbb.
  const luminance = (hex: string) => {
    const n = parseInt(hex.slice(1), 16);
    const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  };

  /** Reads the colour tokens of one theme from the stylesheet. */
  function tokens(css: string, selector: string): Record<string, string> {
    const start = css.indexOf(`${selector} {`);
    const block = css.slice(start, css.indexOf('}', start));
    return Object.fromEntries([...block.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6});/g)].map((m) => [m[1], m[2]]));
  }

  // Every text colour with every background it is used on.
  const TEXT_PAIRS: [text: string, background: string][] = [
    ['fg', 'bg'], ['fg', 'soft'], ['fg', 'mute'], ['fg', 'accent-soft'], ['fg', 'warn-soft'], ['fg', 'danger-soft'], ['fg', 'success-soft'], ['fg', 'code-bg'], ['fg', 'mark'], ['fg', 'flash'],
    ['fg-soft', 'bg'], ['fg-soft', 'soft'], ['fg-soft', 'mute'], ['fg-soft', 'code-bg'], ['fg-soft', 'accent-soft'], ['fg-soft', 'flash'],
    ['fg-mute', 'bg'], ['fg-mute', 'soft'], ['fg-mute', 'mute'], ['fg-mute', 'accent-soft'], ['fg-mute', 'flash'],
    ['accent-fg', 'accent'], ['accent-fg', 'accent-hover'], ['accent-fg', 'side-active'], ['accent-fg', 'badge'], ['accent-fg', 'danger-solid'],
    ['accent-text', 'bg'], ['accent-text', 'soft'], ['accent-text', 'mute'], ['accent-text', 'accent-soft'],
    ['danger', 'bg'], ['danger', 'soft'], ['danger', 'danger-soft'],
    ['success', 'bg'], ['success', 'success-soft'],
    ['warn', 'bg'], ['warn', 'soft'], ['warn', 'warn-soft'],
    ['side-fg', 'side'], ['side-fg', 'side-hover'], ['side-mute', 'side'], ['side-mute', 'side-hover'],
    ['mention-fg', 'mention-bg'], ['me-fg', 'me-bg'],
    ['hl-keyword', 'code-bg'], ['hl-string', 'code-bg'], ['hl-number', 'code-bg'], ['hl-title', 'code-bg'], ['hl-comment', 'code-bg'],
  ];
  // Parts that are not text need 3:1: input borders, the online dot, the unread line.
  // In the sidebar the presence dot always sits on its own ring in the sidebar colour ("side"),
  // also on the selected row, so "online on side-active" is not a pair that occurs (BUG-05).
  const SHAPE_PAIRS: [shape: string, background: string][] = [
    ['line-strong', 'bg'], ['line-strong', 'soft'], ['line-strong', 'side'], ['online', 'bg'], ['online', 'side'], ['badge', 'bg'], ['accent', 'bg'],
  ];

  const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');
  for (const [theme, selector] of [['light', ':root'], ['dark', '.dark']] as const) {
    it(`uses readable colours in the ${theme} theme`, () => {
      const t = tokens(css, selector);
      // A token that the parser did not find is reported by name below ("... is missing").
      const low: string[] = [];
      const check = (pairs: [string, string][], needed: number) => {
        for (const [a, b] of pairs) {
          const [x, y] = [t[a], t[b]];
          if (!x || !y) low.push(`${a} or ${b} is missing`);
          else if (contrast(x, y) < needed) low.push(`${a} on ${b}: ${contrast(x, y).toFixed(2)} (needs ${needed})`);
        }
      };
      check(TEXT_PAIRS, 4.5);
      check(SHAPE_PAIRS, 3);
      expect(low).toEqual([]);
    });
  }

  it('uses avatar colours that white initials are readable on', () => {
    expect(AVATAR_COLORS).toHaveLength(12);
    for (const colour of AVATAR_COLORS) expect(contrast('#ffffff', colour), colour).toBeGreaterThanOrEqual(4.5);
  });
});
