// Creating messages: validation of mentions and attachments, thread bookkeeping, unread state,
// notifications and the live events that follow. Used by the REST routes, the scheduler and channel events.
import type { AckCountDto, MessageDto, NotificationKind, SystemEventDto } from '../api.ts';
import { accountMayAuthenticate } from '../auth/account-mutations.ts';
import { cfg, hub, LIMITS } from '../context.ts';
import { db, isUniqueViolation, type Db } from '../db.ts';
import { badRequest, conflict, HttpError, notFound } from '../http.ts';
import type { AuthUser, ChannelNotify, ChannelRow, MessageRow, UserRow } from '../types.ts';
import { MESSAGE_COLUMNS } from '../types.ts';
import type { Audience } from '../ws/hub.ts';
import { adminReaderIds, assertCanPost, audienceOf, lockChannel, requireRead, withContentActor, type Access, type Who } from './access.ts';
import { ackCounts, channelDtoById, hydrateOne, membershipDto, membershipDtos, notificationDto, unreadNotifications, type NotificationRow } from './dto.ts';
import { queueLinkPreviews } from './previews.ts';
import { parseMentions } from './text.ts';

class DuplicateSend extends Error {}

/** Resolves @handles to the ids of people who can actually read the channel. */
export async function resolveMentions(t: Db, body: string, channel: ChannelRow): Promise<{ ids: number[]; scope: 'channel' | 'here' | null }> {
  const parsed = parseMentions(body);
  let ids: number[] = [];
  if (parsed.handles.length) {
    const publicChannel = channel.kind === 'channel' && channel.visibility === 'public';
    const rows = await t.many<{ id: number }>(
      `select u.id from users u
        where u.handle = any($1::text[]) and u.is_active
          and ($2::boolean or exists (select 1 from channel_members cm where cm.channel_id = $3 and cm.user_id = u.id))
        order by u.id`,
      [parsed.handles, publicChannel, channel.id],
    );
    ids = rows.map((r) => r.id);
  }
  return { ids, scope: parsed.scope };
}

export type Recipient = { userId: number; kind: NotificationKind };

export type RecipientInput = {
  authorId: number;
  /** A top-level post in an announcement channel. */
  isAnnouncement: boolean;
  /** The channel's active members and their per-channel notification setting. */
  members: { userId: number; notify: ChannelNotify }[];
  /** For a reply: the thread's author and everyone who replied before. */
  threadParticipants: number[];
  /** People mentioned by name who can read the channel (they need not be members of a public channel). */
  mentionIds: number[];
  scope: 'channel' | 'here' | null;
  onlineIds: number[];
};

/**
 * Works out who gets a notification for a message, and why. At most one per person.
 * A muted channel only notifies a person when they are mentioned by name. Pure: no database access.
 */
export function pickRecipients(input: RecipientInput): Recipient[] {
  const kinds = new Map<number, NotificationKind>();
  const memberSet = new Set(input.members.map((m) => m.userId));
  // An announcement notifies every member.
  if (input.isAnnouncement) for (const id of memberSet) kinds.set(id, 'announcement');
  // A reply notifies the thread's author and everyone who replied before.
  for (const id of input.threadParticipants) if (memberSet.has(id)) kinds.set(id, 'thread_reply');
  // @channel reaches every member, @here only the members who are online right now.
  if (input.scope === 'channel') for (const id of memberSet) kinds.set(id, 'mention');
  if (input.scope === 'here') for (const id of input.onlineIds) if (memberSet.has(id)) kinds.set(id, 'mention');
  for (const m of input.members) if (m.notify === 'muted') kinds.delete(m.userId);
  // A mention by name always notifies, also in a muted channel.
  for (const id of input.mentionIds) kinds.set(id, 'mention');
  kinds.delete(input.authorId);
  return [...kinds].map(([userId, kind]) => ({ userId, kind }));
}

/**
 * Loads what `pickRecipients` needs for a message and returns who to notify.
 * `mentionsOnly` leaves out the announcement and thread reasons (used when a message is edited).
 */
export async function recipientsFor(
  t: Db,
  channel: ChannelRow,
  message: { userId: number; threadRootId: number | null; mentionIds: number[]; scope: 'channel' | 'here' | null },
  onlineIds: number[],
  options: { mentionsOnly?: boolean } = {},
): Promise<Recipient[]> {
  const members = await t.many<{ user_id: number; notify: ChannelNotify }>(
    `select cm.user_id, cm.notify from channel_members cm join users u on u.id = cm.user_id and u.is_active where cm.channel_id = $1`,
    [channel.id],
  );
  let threadParticipants: number[] = [];
  if (message.threadRootId !== null && !options.mentionsOnly) {
    const rows = await t.many<{ user_id: number }>(
      `select user_id from messages where id = $1 and deleted_at is null union select user_id from messages where thread_root_id = $1`,
      [message.threadRootId],
    );
    threadParticipants = rows.map((r) => r.user_id);
  }
  return pickRecipients({
    authorId: message.userId,
    isAnnouncement: !options.mentionsOnly && channel.is_announcement && message.threadRootId === null,
    members: members.map((m) => ({ userId: m.user_id, notify: m.notify })),
    threadParticipants,
    mentionIds: message.mentionIds,
    scope: message.scope,
    onlineIds,
  });
}

type InsertedNotification = Omit<NotificationRow, 'body'> & { user_id: number };

/** Stores notifications for a message. People already notified about it are skipped. */
export async function insertNotifications(
  t: Db,
  recipients: Recipient[],
  message: { id: number; channelId: number; threadRootId: number | null; actorId: number; body: string },
): Promise<{ userId: number; row: NotificationRow }[]> {
  if (recipients.length === 0) return [];
  const inserted = await t.many<InsertedNotification>(
    `insert into notifications (user_id, kind, message_id, channel_id, thread_root_id, actor_id)
     select r.user_id, r.kind, $3, $4, $5, $6
       from unnest($1::bigint[], $2::text[]) as r(user_id, kind)
     on conflict (user_id, message_id) do nothing
     returning id, user_id, kind, message_id, channel_id, thread_root_id, actor_id, created_at, read_at`,
    [recipients.map((r) => r.userId), recipients.map((r) => r.kind), message.id, message.channelId, message.threadRootId, message.actorId],
  );
  return inserted.map(({ user_id, ...row }) => ({ userId: user_id, row: { ...row, body: message.body } }));
}

/** Pushes freshly stored notifications to the people they belong to. */
export async function sendNotifications(notifications: { userId: number; row: NotificationRow }[]): Promise<void> {
  for (const n of notifications) {
    hub().sendToUser(n.userId, {
      t: 'notification.created',
      notification: notificationDto(n.row),
      notificationsUnread: await unreadNotifications(db, n.userId),
    });
  }
}

export type CreateInput = {
  channelId: number;
  body: string;
  threadRootId?: number | null;
  clientId?: string | null;
  fileIds?: number[];
  kind?: 'text' | 'poll' | 'system';
  system?: SystemEventDto | null;
  poll?: { multiple: boolean; anonymous: boolean; options: string[] };
  /** Skips the "may this person post here" check (channel events written by the server). */
  skipPostCheck?: boolean;
};

export type Created = {
  row: MessageRow;
  channel: ChannelRow;
  audience: Audience;
  notifications: { userId: number; row: NotificationRow }[];
  /** People whose closed direct message was reopened by this message. */
  unhidden: number[];
  thread: { rootId: number; replyCount: number; lastReplyAt: Date | null } | null;
};

/**
 * Inserts a message and its dependents. HTTP callers use withContentActor first; the scheduler
 * deliberately has no live-session requirement. Channel events already hold the caller's ACL lock.
 * Does not send live events (see `announceCreated`).
 */
export async function insertMessage(t: Db, access: Access, actor: Who, input: CreateInput): Promise<Created> {
  if (!input.skipPostCheck) {
    // Includes the worker: never use an Access snapshot taken before waiting for this lock.
    await lockChannel(t, input.channelId);
    access = await requireRead(t, input.channelId, actor);
  }
  const { channel } = access;
  const kind = input.kind ?? 'text';
  const rootId = input.threadRootId ?? null;
  const fileIds = [...new Set(input.fileIds ?? [])];

  if (kind === 'text' && !input.body && fileIds.length === 0) throw badRequest('Write a message or attach a file.');
  if (fileIds.length > LIMITS.filesPerMessage) throw badRequest(`A message can have at most ${LIMITS.filesPerMessage} files.`);

  if (rootId !== null) {
    // Locking the parent keeps the reply count right and stops it being deleted while the reply is stored.
    const root = await t.one<{ channel_id: number; thread_root_id: number | null; kind: string }>(
      'select channel_id, thread_root_id, kind from messages where id = $1 and channel_id = $2 for update',
      [rootId, channel.id],
    );
    if (!root || root.channel_id !== channel.id) throw notFound('The message you are replying to no longer exists.');
    if (root.thread_root_id !== null) throw badRequest('Reply in the original thread instead of replying to a reply.');
    if (root.kind === 'system') throw badRequest('You cannot reply to this message.');
  }

  if (!input.skipPostCheck) {
    // Re-read worker eligibility/role after ACL/root waits, without inventing an HTTP session.
    // Do NOT acquire an actor lock here: scheduler.ts already holds a scheduled row, while account
    // deactivation locks user -> scheduled rows. Full worker/account serialization needs that caller
    // to acquire the actor guard BEFORE its scheduled-row lock, not an inverted lock here.
    const current = await t.one<Pick<UserRow, 'id' | 'role' | 'is_active' | 'email' | 'is_demo' | 'email_verified_at'>>(
      'select id, role, is_active, email, is_demo, email_verified_at from users where id = $1', [actor.id],
    );
    if (!current || !current.is_active) throw new HttpError(403, 'inactive', 'Your account was deactivated before this message could be sent.');
    if (!accountMayAuthenticate(current)) throw new HttpError(403, 'employee_verification_required', 'Your company email must be verified before this message can be sent.');
    actor = { ...actor, role: current.role };
    await assertCanPost(t, access, actor, rootId !== null);
  }

  const mentions = kind === 'system' ? { ids: [] as number[], scope: null } : await resolveMentions(t, input.body, channel);

  let row: MessageRow | undefined;
  try {
    row = await t.one<MessageRow>(
      `insert into messages as m (channel_id, user_id, thread_root_id, kind, body, system, mentions, mention_scope, client_id)
       values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)
       returning ${MESSAGE_COLUMNS}`,
      [channel.id, actor.id, rootId, kind, input.body, input.system ? JSON.stringify(input.system) : null, JSON.stringify(mentions.ids), mentions.scope, input.clientId ?? null],
    );
  } catch (err) {
    if (isUniqueViolation(err, 'messages_client_key')) throw new DuplicateSend();
    throw err;
  }
  if (!row) throw new Error('Message insert returned no row');

  if (fileIds.length) {
    // Only this person's own, not yet attached uploads to this same channel can be attached.
    const attached = await t.query(
      'update files set message_id = $1 where id = any($2::bigint[]) and uploader_id = $3 and channel_id = $4 and message_id is null',
      [row.id, fileIds, actor.id, channel.id],
    );
    if (attached.rowCount !== fileIds.length) throw badRequest('One of the attached files is no longer available. Remove it and upload it again.');
  }

  if (input.poll) {
    await t.query('insert into polls (message_id, question, multiple, anonymous) values ($1, $2, $3, $4)', [row.id, input.body, input.poll.multiple, input.poll.anonymous]);
    await t.query(
      `insert into poll_options (message_id, position, text)
       select $1, ord - 1, txt from unnest($2::text[]) with ordinality as o(txt, ord)`,
      [row.id, input.poll.options],
    );
  }

  let thread: Created['thread'] = null;
  if (rootId !== null) {
    const updated = await t.one<{ reply_count: number; last_reply_at: Date | null }>(
      'update messages set reply_count = reply_count + 1, last_reply_at = $2 where id = $1 returning reply_count, last_reply_at',
      [rootId, row.created_at],
    );
    if (updated) thread = { rootId, replyCount: updated.reply_count, lastReplyAt: updated.last_reply_at };
  }

  let unhidden: number[] = [];
  let notifications: Created['notifications'] = [];
  if (kind !== 'system') {
    await t.query('update channels set last_message_at = $2 where id = $1', [channel.id, row.created_at]);
    if (rootId === null) {
      // Posting also means you have read everything up to here.
      await t.query('update channel_members set last_read_id = greatest(last_read_id, $3) where channel_id = $1 and user_id = $2', [channel.id, actor.id, row.id]);
    }
    if (channel.kind !== 'channel') {
      // A new message brings a closed direct message back into the sidebar.
      const rows = await t.many<{ user_id: number }>('update channel_members set hidden = false where channel_id = $1 and hidden returning user_id', [channel.id]);
      unhidden = rows.map((r) => r.user_id);
    }
    const recipients = await recipientsFor(t, channel, { userId: actor.id, threadRootId: rootId, mentionIds: mentions.ids, scope: mentions.scope }, hub().onlineUserIds());
    notifications = await insertNotifications(t, recipients, { id: row.id, channelId: channel.id, threadRootId: rootId, actorId: actor.id, body: input.body });
  }

  return { row, channel, audience: await audienceOf(t, channel), notifications, unhidden, thread };
}

/** The first few people who replied in a thread, in the order they first replied. */
export async function replyUserIds(t: Db, rootId: number): Promise<number[]> {
  const rows = await t.many<{ user_id: number }>(
    'select user_id from (select user_id, min(id) as first_id from messages where thread_root_id = $1 group by user_id) r order by first_id limit 4',
    [rootId],
  );
  return rows.map((r) => r.user_id);
}

/** Sends the live events for a message that was just committed. Returns what was broadcast. */
export async function announceCreated(created: Created): Promise<{ message: MessageDto; ack: AckCountDto | undefined }> {
  const { row, channel, audience } = created;
  const message = await hydrateOne(db, row, null);
  const h = hub();

  // People whose closed direct message reopened need the conversation back before the message arrives.
  if (created.unhidden.length) {
    const dto = await channelDtoById(db, channel.id);
    for (const userId of created.unhidden) {
      h.sendToUser(userId, { t: 'channel.joined', channel: dto, membership: await membershipDto(db, userId, channel.id) });
    }
  }

  h.toAudience(audience, { t: 'message.created', message });

  if (created.thread) {
    h.toAudience(audience, {
      t: 'thread.updated',
      channelId: channel.id,
      rootId: created.thread.rootId,
      replyCount: created.thread.replyCount,
      lastReplyAt: created.thread.lastReplyAt ? created.thread.lastReplyAt.toISOString() : null,
      replyUserIds: await replyUserIds(db, created.thread.rootId),
    });
  }

  await sendNotifications(created.notifications);

  // Admins watching an announcement see its read count start at zero.
  let ack: AckCountDto | undefined;
  if (message.announcement) {
    ack = (await ackCounts(db, [row])).get(row.id);
    if (ack) h.sendToUsers(await adminReaderIds(db, channel.id), { t: 'ack.count', messageId: row.id, channelId: channel.id, ack });
  }

  if (row.kind !== 'system' && cfg().linkPreviews) queueLinkPreviews(row.id, row.body);
  return { message, ack };
}

/**
 * Creates a message as `user` and sends the live events.
 * A retry with the same `clientId` returns the message that was already stored, so nothing is posted twice.
 */
export async function createMessage(user: AuthUser, input: CreateInput): Promise<{ message: MessageDto; duplicate: boolean }> {
  // Both duplicate paths run under fresh actor/session and channel locks. Dedupe is a READ, not a
  // new post: an archived channel/public nonmember may still read, but a removed private member may not.
  const alreadySent = async (t: Db, viewer: AuthUser): Promise<MessageDto | null> => {
    if (!input.clientId) return null;
    const row = await t.one<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.user_id = $1 and m.client_id = $2`, [viewer.id, input.clientId]);
    if (!row) return null;
    await requireRead(t, input.channelId, viewer);
    if (row.channel_id !== input.channelId) throw conflict('This message id was already used in another conversation.');
    return hydrateOne(t, row, viewer);
  };

  let result: { created: Created; viewer: AuthUser } | { duplicate: MessageDto };
  try {
    result = await withContentActor(user, async (t, viewer) => {
      await lockChannel(t, input.channelId);
      const before = await alreadySent(t, viewer);
      if (before) return { duplicate: before };
      const access = await requireRead(t, input.channelId, viewer);
      return { created: await insertMessage(t, access, viewer, input), viewer };
    });
  } catch (err) {
    if (err instanceof DuplicateSend) {
      // The failed insert transaction has rolled back. Access may have been revoked in between.
      const existing = await withContentActor(user, async (t, viewer) => {
        await lockChannel(t, input.channelId);
        return alreadySent(t, viewer);
      });
      if (existing) return { message: existing, duplicate: true };
      throw conflict('This message was already sent.');
    }
    throw err;
  }

  if ('duplicate' in result) return { message: result.duplicate, duplicate: true };
  const { message, ack } = await announceCreated(result.created);
  // The sender's copy carries their own view of the new message; nobody has reacted or voted yet.
  const mine: MessageDto = { ...message };
  if (message.announcement || message.poll) {
    mine.viewer = {};
    if (message.announcement) mine.viewer.acked = false;
    if (message.poll) mine.viewer.pollVotes = [];
  }
  if (ack && result.viewer.role === 'admin') mine.ack = ack;
  return { message: mine, duplicate: false };
}

/** Records a channel event ("Maya joined", "topic changed") inside the caller's transaction. */
export function insertSystemMessage(t: Db, access: Access, actor: Who, event: SystemEventDto): Promise<Created> {
  return insertMessage(t, access, actor, { channelId: access.channel.id, body: '', kind: 'system', system: event, skipPostCheck: true });
}

/** Sends a person their fresh unread state for one channel (all their tabs), if they are a member. */
export async function pushMembership(userId: number, channelId: number): Promise<void> {
  const [membership] = await membershipDtos(db, userId, channelId);
  if (membership) hub().sendToUser(userId, { t: 'membership.updated', membership, notificationsUnread: await unreadNotifications(db, userId) });
}

/** Tells people that notifications of theirs are gone (the message was deleted or no longer mentions them). */
export async function announceRemoved(removed: { id: number; user_id: number }[], channelId: number): Promise<void> {
  const byUser = new Map<number, number[]>();
  for (const r of removed) byUser.set(r.user_id, [...(byUser.get(r.user_id) ?? []), r.id]);
  for (const [userId, ids] of byUser) {
    hub().sendToUser(userId, { t: 'notifications.removed', ids, notificationsUnread: await unreadNotifications(db, userId) });
    await pushMembership(userId, channelId);
  }
}
