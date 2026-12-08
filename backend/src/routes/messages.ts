// Messages: history, threads, send, edit, delete, reactions, pins, saved, announcement confirmations and polls.
import { Router } from 'express';
import { z } from 'zod';
import type {
  AckDetailDto,
  AckResponse,
  DeleteMessageResponse,
  MessageDto,
  MessagePage,
  MessageResponse,
  MessagesResponse,
  PollVoteResponse,
  ReactionsResponse,
  SavedToggleResponse,
  ThreadResponse,
} from '../api.ts';
import { me, requireAuth } from '../auth/middleware.ts';
import { cfg, hub, LIMITS } from '../context.ts';
import { db } from '../db.ts';
import { badRequest, forbidden, h, notFound, paramId, parse, zId, zLine } from '../http.ts';
import { limiter } from '../limits.ts';
import { adminReaderIds, assertNotArchived, audienceOf, messageAccess, requireRead, withContentActor, type Access } from '../services/access.ts';
import { ackCounts, hydrateMessages, hydrateOne, messageRowById, pollsFor, reactionsFor, unreadNotifications } from '../services/dto.ts';
import { announceRemoved, createMessage, insertNotifications, pushMembership, recipientsFor, replyUserIds, resolveMentions, sendNotifications } from '../services/messages.ts';
import { previewsStillInBody, queueLinkPreviews } from '../services/previews.ts';
import { isSingleEmoji } from '../services/text.ts';
import type { AuthUser, MessageRow } from '../types.ts';
import { MESSAGE_COLUMNS } from '../types.ts';
import { zBody, zClientId, zLimit } from './shared.ts';

const historySchema = z.object({ before: zId.optional(), after: zId.optional(), around: zId.optional(), limit: zLimit(40, 100) });
const sendSchema = z.object({
  body: zBody.default(''),
  clientId: zClientId.optional(),
  threadRootId: zId.nullish(),
  fileIds: z.array(zId).max(LIMITS.filesPerMessage, `A message can have at most ${LIMITS.filesPerMessage} files`).optional(),
});
const pollSchema = z
  .object({
    question: zLine('Question', 1, 300),
    options: z.array(zLine('Option', 1, 80)).min(2, 'Add at least two options').max(LIMITS.pollMaxOptions, `A poll can have at most ${LIMITS.pollMaxOptions} options`),
    multiple: z.boolean().default(false),
    anonymous: z.boolean().default(false),
    clientId: zClientId.optional(),
  })
  .refine((p) => new Set(p.options.map((o) => o.toLowerCase())).size === p.options.length, { path: ['options'], message: 'Each option must be different' });

/** Reacting, pinning and voting need membership of a channel that is not archived. */
function assertCanInteract(access: Access): void {
  if (!access.member) throw forbidden('Join this channel first.');
  assertNotArchived(access.channel);
}

async function topLevel(channelId: number, where: string, params: unknown[], order: 'asc' | 'desc', limit: number): Promise<MessageRow[]> {
  return db.many<MessageRow>(
    `select ${MESSAGE_COLUMNS} from messages m where m.channel_id = $1 and m.thread_root_id is null ${where} order by m.id ${order} limit ${Math.trunc(limit)}`,
    [channelId, ...params],
  );
}

async function setPinned(user: AuthUser, id: number, pinned: boolean): Promise<MessageDto> {
  const result = await withContentActor(user, async (t, actor) => {
    const access = await messageAccess(t, id, actor, true);
    const { row, channel } = access;
    if (row.deleted_at || row.kind === 'system') throw badRequest('This message cannot be pinned.');
    if (row.thread_root_id !== null) throw badRequest('Only messages in the channel itself can be pinned, not thread replies.');
    assertCanInteract(access);
    if (channel.is_announcement && actor.role !== 'admin') throw forbidden('Only admins can pin messages in this channel.');
    if (Boolean(row.pinned_at) === pinned) return { row, audience: null, mine: await hydrateOne(t, row, actor) };
    if (pinned) {
      const count = await t.one<{ n: number }>('select count(*) as n from messages where channel_id = $1 and pinned_at is not null', [channel.id]);
      if ((count?.n ?? 0) >= LIMITS.pinsPerChannel) throw badRequest(`A channel can have at most ${LIMITS.pinsPerChannel} pinned messages. Unpin one first.`);
    }
    const updated = await t.one<MessageRow>(
      `update messages m set pinned_at = $2, pinned_by = $3 where m.id = $1 returning ${MESSAGE_COLUMNS}`,
      [id, pinned ? new Date() : null, pinned ? user.id : null],
    );
    return { row: updated ?? row, audience: await audienceOf(t, channel), mine: await hydrateOne(t, updated ?? row, actor) };
  });
  if (result.audience) hub().toAudience(result.audience, { t: 'message.updated', message: await hydrateOne(db, result.row, null) });
  return result.mine;
}

export function messageRoutes(): Router {
  const r = Router();
  r.use(requireAuth);
  const sendLimit = limiter({ windowMs: 60_000, max: 90, by: 'user', message: 'You are sending messages very quickly. Please wait a moment and try again.' });
  const actionLimit = limiter({ windowMs: 60_000, max: 240, by: 'user', message: 'That was a lot of actions in a short time. Please wait a moment and try again.' });

  /** Channel history, newest page first. `before` and `after` page through it; `around` opens it at one message. */
  r.get(
    '/channels/:id/messages',
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      const q = parse(historySchema, req.query);
      await requireRead(db, id, user);
      let rows: MessageRow[];
      let hasMoreBefore = false;
      let hasMoreAfter = false;
      if (q.around !== undefined) {
        const half = Math.ceil(q.limit / 2);
        const older = await topLevel(id, 'and m.id <= $2', [q.around], 'desc', half + 1);
        const newer = await topLevel(id, 'and m.id > $2', [q.around], 'asc', half + 1);
        hasMoreBefore = older.length > half;
        hasMoreAfter = newer.length > half;
        rows = [...older.slice(0, half).reverse(), ...newer.slice(0, half)];
      } else if (q.after !== undefined) {
        const newer = await topLevel(id, 'and m.id > $2', [q.after], 'asc', q.limit + 1);
        hasMoreAfter = newer.length > q.limit;
        rows = newer.slice(0, q.limit);
        hasMoreBefore = (await topLevel(id, 'and m.id <= $2', [q.after], 'desc', 1)).length > 0;
      } else {
        const older = await topLevel(id, q.before !== undefined ? 'and m.id < $2' : '', q.before !== undefined ? [q.before] : [], 'desc', q.limit + 1);
        hasMoreBefore = older.length > q.limit;
        rows = older.slice(0, q.limit).reverse();
        hasMoreAfter = q.before !== undefined && (await topLevel(id, 'and m.id >= $2', [q.before], 'asc', 1)).length > 0;
      }
      const body: MessagePage = { messages: await hydrateMessages(db, rows, user), hasMoreBefore, hasMoreAfter };
      res.json(body);
    }),
  );

  r.post(
    '/channels/:id/messages',
    sendLimit,
    h(async (req, res) => {
      const input = parse(sendSchema, req.body);
      const result = await createMessage(me(req), { channelId: paramId(req, 'id'), body: input.body, clientId: input.clientId, threadRootId: input.threadRootId ?? null, fileIds: input.fileIds });
      const body: MessageResponse = { message: result.message };
      res.status(result.duplicate ? 200 : 201).json(body);
    }),
  );

  r.post(
    '/channels/:id/polls',
    sendLimit,
    h(async (req, res) => {
      const input = parse(pollSchema, req.body);
      const result = await createMessage(me(req), {
        channelId: paramId(req, 'id'),
        body: input.question,
        kind: 'poll',
        clientId: input.clientId,
        poll: { multiple: input.multiple, anonymous: input.anonymous, options: input.options },
      });
      const body: MessageResponse = { message: result.message };
      res.status(result.duplicate ? 200 : 201).json(body);
    }),
  );

  r.get(
    '/channels/:id/pins',
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      await requireRead(db, id, user);
      const rows = await db.many<MessageRow>(
        `select ${MESSAGE_COLUMNS} from messages m where m.channel_id = $1 and m.pinned_at is not null and m.deleted_at is null order by m.pinned_at desc limit ${LIMITS.pinsPerChannel}`,
        [id],
      );
      const body: MessagesResponse = { messages: await hydrateMessages(db, rows, user) };
      res.json(body);
    }),
  );

  r.get(
    '/messages/:id',
    h(async (req, res) => {
      const user = me(req);
      const access = await messageAccess(db, paramId(req, 'id'), user);
      const body: MessageResponse = { message: await hydrateOne(db, access.row, user) };
      res.json(body);
    }),
  );

  /** A thread: the first message plus its replies, newest page first. */
  r.get(
    '/messages/:id/thread',
    h(async (req, res) => {
      const user = me(req);
      const q = parse(z.object({ before: zId.optional(), limit: zLimit(50, 100) }), req.query);
      const access = await messageAccess(db, paramId(req, 'id'), user);
      const rootRow = access.row.thread_root_id === null ? access.row : await messageRowById(db, access.row.thread_root_id);
      if (!rootRow) throw notFound('That message no longer exists.');
      if (rootRow.kind === 'system') throw badRequest('This message has no thread.');
      const replies = await db.many<MessageRow>(
        `select ${MESSAGE_COLUMNS} from messages m where m.thread_root_id = $1 and ($2::bigint is null or m.id < $2) order by m.id desc limit $3`,
        [rootRow.id, q.before ?? null, q.limit + 1],
      );
      const page = replies.slice(0, q.limit).reverse();
      const [root, ...rest] = await hydrateMessages(db, [rootRow, ...page], user);
      if (!root) throw notFound('That message no longer exists.');
      const body: ThreadResponse = { root, replies: rest, hasMoreBefore: replies.length > q.limit };
      res.json(body);
    }),
  );

  /** Edit your own message. */
  r.patch(
    '/messages/:id',
    actionLimit,
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      const { body: text } = parse(z.object({ body: zBody }), req.body);
      const result = await withContentActor(user, async (t, actor) => {
        const access = await messageAccess(t, id, actor, true);
        const { row, channel } = access;
        if (row.deleted_at) throw notFound('That message no longer exists.');
        if (row.user_id !== user.id) throw forbidden('You can only edit your own messages.');
        if (row.kind === 'poll') throw badRequest('A poll cannot be edited. Close it and create a new one instead.');
        if (row.kind !== 'text') throw badRequest('This message cannot be edited.');
        assertCanInteract(access);
        if (text === row.body) return { changed: false as const, mine: await hydrateOne(t, row, actor) };
        if (!text) {
          const files = await t.one<{ n: number }>('select count(*) as n from files where message_id = $1', [id]);
          if ((files?.n ?? 0) === 0) throw badRequest('A message cannot be empty. Delete it instead.');
        }
        const mentions = await resolveMentions(t, text, channel);
        const updated = await t.one<MessageRow>(
          `update messages m set body = $2, mentions = $3::jsonb, mention_scope = $4, previews = $5::jsonb, edited_at = now()
            where m.id = $1 returning ${MESSAGE_COLUMNS}`,
          [id, text, JSON.stringify(mentions.ids), mentions.scope, JSON.stringify(previewsStillInBody(row.previews, text))],
        );
        if (!updated) throw notFound('That message no longer exists.');
        const online = hub().onlineUserIds();
        const about = { userId: row.user_id, threadRootId: row.thread_root_id, mentionIds: mentions.ids };
        // People newly mentioned are notified. A scope (@channel, @here) only notifies again when it was added by this edit.
        const recipients = await recipientsFor(t, channel, { ...about, scope: mentions.scope !== row.mention_scope ? mentions.scope : null }, online, { mentionsOnly: true });
        const notifications = await insertNotifications(t, recipients, { id, channelId: channel.id, threadRootId: row.thread_root_id, actorId: row.user_id, body: text });
        // A notification goes away when the edited message no longer gives its owner any reason for one
        // (they are no longer mentioned, and it is not an announcement or a reply in a thread they are part of).
        let removed: { id: number; user_id: number }[] = [];
        if (mentions.scope === null) {
          const still = await recipientsFor(t, channel, { ...about, scope: null }, online);
          removed = await t.many<{ id: number; user_id: number }>('delete from notifications where message_id = $1 and user_id <> all($2::bigint[]) returning id, user_id', [id, still.map((s) => s.userId)]);
        }
        return { changed: true as const, row: updated, channel, notifications, removed, audience: await audienceOf(t, channel), mine: await hydrateOne(t, updated, actor) };
      });
      if (!result.changed) {
        const same: MessageResponse = { message: result.mine };
        res.json(same);
        return;
      }
      hub().toAudience(result.audience, { t: 'message.updated', message: await hydrateOne(db, result.row, null) });
      await sendNotifications(result.notifications);
      await announceRemoved(result.removed, result.channel.id);
      if (cfg().linkPreviews && !result.row.previews_hidden) queueLinkPreviews(id, result.row.body);
      const body: MessageResponse = { message: result.mine };
      res.json(body);
    }),
  );

  /** Delete your own message (admins can delete any message). */
  r.delete(
    '/messages/:id',
    actionLimit,
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      const result = await withContentActor(user, async (t, actor) => {
        // messageAccess locks channel -> root -> reply, matching posting and other message mutations.
        const access = await messageAccess(t, id, actor, true);
        const { row, channel } = access;
        const rootId = row.thread_root_id;
        if (row.kind === 'system') throw forbidden('This message cannot be deleted.');
        if (row.deleted_at) throw notFound('That message no longer exists.');
        if (row.user_id !== actor.id && actor.role !== 'admin') throw forbidden('You can only delete your own messages.');
        assertNotArchived(channel);

        const removed = await t.many<{ id: number; user_id: number }>('delete from notifications where message_id = $1 returning id, user_id', [id]);
        let tombstone: MessageRow | null = null;
        let thread: { rootId: number; replyCount: number; lastReplyAt: Date | null } | null = null;
        let rootGone: { id: number; userId: number } | null = null;

        if (rootId === null && row.reply_count > 0) {
          // The thread stays readable: the message becomes an empty placeholder.
          for (const table of ['files', 'reactions', 'polls', 'message_acks', 'saved_messages']) await t.query(`delete from ${table} where message_id = $1`, [id]);
          tombstone =
            (await t.one<MessageRow>(
              `update messages m set deleted_at = now(), body = '', kind = 'text', mentions = '[]'::jsonb, mention_scope = null, previews = '[]'::jsonb,
                      pinned_at = null, pinned_by = null, edited_at = null, client_id = null
                where m.id = $1 returning ${MESSAGE_COLUMNS}`,
              [id],
            )) ?? null;
        } else {
          await t.query('delete from messages where id = $1', [id]);
          if (rootId !== null) {
            const root = await t.one<{ user_id: number; reply_count: number; last_reply_at: Date | null; deleted_at: Date | null }>(
              `update messages set reply_count = (select count(*) from messages r where r.thread_root_id = $1),
                      last_reply_at = (select max(r.created_at) from messages r where r.thread_root_id = $1)
                where id = $1 returning user_id, reply_count, last_reply_at, deleted_at`,
              [rootId],
            );
            if (root && root.deleted_at && root.reply_count === 0) {
              // The placeholder of a deleted message goes away with its last reply.
              await t.query('delete from messages where id = $1', [rootId]);
              rootGone = { id: rootId, userId: root.user_id };
            } else if (root) {
              thread = { rootId, replyCount: root.reply_count, lastReplyAt: root.last_reply_at };
            }
          }
        }
        if (channel.last_message_at && row.created_at >= channel.last_message_at) {
          await t.query(`update channels set last_message_at = (select max(m.created_at) from messages m where m.channel_id = $1 and m.kind <> 'system' and m.deleted_at is null) where id = $1`, [channel.id]);
        }
        return { row, channel, removed, tombstone, thread, rootGone, audience: await audienceOf(t, channel) };
      });

      const { row, channel, audience } = result;
      const tombstone = result.tombstone ? await hydrateOne(db, result.tombstone, null) : null;
      const send = hub();
      send.toAudience(audience, { t: 'message.deleted', id, channelId: channel.id, threadRootId: row.thread_root_id, userId: row.user_id, tombstone });
      if (result.rootGone) send.toAudience(audience, { t: 'message.deleted', id: result.rootGone.id, channelId: channel.id, threadRootId: null, userId: result.rootGone.userId, tombstone: null });
      if (result.thread) {
        send.toAudience(audience, {
          t: 'thread.updated',
          channelId: channel.id,
          rootId: result.thread.rootId,
          replyCount: result.thread.replyCount,
          lastReplyAt: result.thread.lastReplyAt ? result.thread.lastReplyAt.toISOString() : null,
          replyUserIds: await replyUserIds(db, result.thread.rootId),
        });
      }
      await announceRemoved(result.removed, channel.id);
      const body: DeleteMessageResponse = { tombstone };
      res.json(body);
    }),
  );

  /** Adds or removes the signed-in user's reaction. Without `on` it toggles. */
  r.post(
    '/messages/:id/reactions',
    actionLimit,
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      const input = parse(z.object({ emoji: z.string({ error: 'Choose an emoji' }).min(1).max(32), on: z.boolean().optional() }), req.body);
      if (!isSingleEmoji(input.emoji)) throw badRequest('A reaction must be a single emoji.');
      const result = await withContentActor(user, async (t, actor) => {
        const access = await messageAccess(t, id, actor, true); // the row lock makes the limit check below exact
        const { row, channel } = access;
        if (row.deleted_at || row.kind === 'system') throw badRequest('You cannot react to this message.');
        assertCanInteract(access);
        const mine = Boolean(await t.one('select 1 from reactions where message_id = $1 and user_id = $2 and emoji = $3', [id, user.id, input.emoji]));
        const on = input.on ?? !mine;
        if (on && !mine) {
          const used = await t.one<{ n: number; has: boolean | null }>('select count(distinct emoji) as n, bool_or(emoji = $2) as has from reactions where message_id = $1', [id, input.emoji]);
          if (!used?.has && (used?.n ?? 0) >= LIMITS.reactionsPerMessage) throw badRequest(`A message can have at most ${LIMITS.reactionsPerMessage} different reactions.`);
          await t.query('insert into reactions (message_id, user_id, emoji) values ($1, $2, $3) on conflict do nothing', [id, user.id, input.emoji]);
        } else if (!on && mine) {
          await t.query('delete from reactions where message_id = $1 and user_id = $2 and emoji = $3', [id, user.id, input.emoji]);
        }
        return { channel, reactions: (await reactionsFor(t, [id])).get(id) ?? [], audience: await audienceOf(t, channel) };
      });
      hub().toAudience(result.audience, { t: 'reaction.updated', channelId: result.channel.id, messageId: id, reactions: result.reactions });
      const body: ReactionsResponse = { reactions: result.reactions };
      res.json(body);
    }),
  );

  r.post(
    '/messages/:id/pin',
    actionLimit,
    h(async (req, res) => {
      const body: MessageResponse = { message: await setPinned(me(req), paramId(req, 'id'), true) };
      res.json(body);
    }),
  );

  r.delete(
    '/messages/:id/pin',
    actionLimit,
    h(async (req, res) => {
      const body: MessageResponse = { message: await setPinned(me(req), paramId(req, 'id'), false) };
      res.json(body);
    }),
  );

  /** Save (bookmark) a message for yourself. */
  r.post(
    '/messages/:id/save',
    actionLimit,
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      await withContentActor(user, async (t, actor) => {
        const access = await messageAccess(t, id, actor, true);
        if (access.row.deleted_at || access.row.kind === 'system') throw badRequest('This message cannot be saved.');
        await t.query('insert into saved_messages (user_id, message_id) values ($1, $2) on conflict do nothing', [actor.id, id]);
      });
      hub().sendToUser(user.id, { t: 'saved.updated', messageId: id, saved: true });
      const body: SavedToggleResponse = { saved: true };
      res.json(body);
    }),
  );

  r.delete(
    '/messages/:id/save',
    actionLimit,
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      // Removing one's bookmark is still allowed after losing read access; it exposes no message data.
      await withContentActor(user, (t) => t.query('delete from saved_messages where user_id = $1 and message_id = $2', [user.id, id]));
      hub().sendToUser(user.id, { t: 'saved.updated', messageId: id, saved: false });
      const body: SavedToggleResponse = { saved: false };
      res.json(body);
    }),
  );

  /** "Mark as read" on an announcement. */
  r.post(
    '/messages/:id/ack',
    actionLimit,
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      const { channel, read, ack, isAdmin } = await withContentActor(user, async (t, actor) => {
        const access = await messageAccess(t, id, actor, true);
        const { row, channel } = access;
        if (!channel.is_announcement || row.thread_root_id !== null || row.kind === 'system' || row.deleted_at) throw badRequest('Only announcements can be marked as read.');
        assertCanInteract(access);
        await t.query('insert into message_acks (message_id, user_id) values ($1, $2) on conflict do nothing', [id, actor.id]);
        const read = await t.many<{ id: number }>('update notifications set read_at = now() where user_id = $1 and message_id = $2 and read_at is null returning id', [actor.id, id]);
        return { channel, read, ack: (await ackCounts(t, [row])).get(id), isAdmin: actor.role === 'admin' };
      });
      const send = hub();
      send.sendToUser(user.id, { t: 'ack.mine', messageId: id });
      if (ack) send.sendToUsers(await adminReaderIds(db, channel.id), { t: 'ack.count', messageId: id, channelId: channel.id, ack });
      if (read.length) {
        send.sendToUser(user.id, { t: 'notifications.read', ids: read.map((n) => n.id), notificationsUnread: await unreadNotifications(db, user.id) });
        await pushMembership(user.id, channel.id);
      }
      const body: AckResponse = { acked: true };
      if (ack && isAdmin) body.ack = ack;
      res.json(body);
    }),
  );

  /** Who has and has not confirmed an announcement (admins only). */
  r.get(
    '/messages/:id/acks',
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      const rows = await withContentActor(user, async (t, actor) => {
        if (actor.role !== 'admin') throw forbidden('Only workspace admins can see who has read an announcement.');
        const { row, channel } = await messageAccess(t, id, actor, true);
        if (!channel.is_announcement || row.thread_root_id !== null || row.kind === 'system' || row.deleted_at) throw badRequest('Only announcements have read confirmations.');
        return t.many<{ user_id: number; acked_at: Date | null }>(
          `select cm.user_id, a.acked_at
             from channel_members cm
             join users u on u.id = cm.user_id and u.is_active
             left join message_acks a on a.message_id = $1 and a.user_id = cm.user_id
            where cm.channel_id = $2 and cm.user_id <> $3
            order by a.acked_at nulls last, lower(u.name), u.id`,
          [id, channel.id, row.user_id],
        );
      });
      const body: AckDetailDto = {
        messageId: id,
        read: rows.filter((r) => r.acked_at).map((r) => ({ userId: r.user_id, ackedAt: (r.acked_at as Date).toISOString() })),
        unread: rows.filter((r) => !r.acked_at).map((r) => r.user_id),
      };
      res.json(body);
    }),
  );

  /** Sets the signed-in user's votes in a poll. An empty list takes the vote back. */
  r.post(
    '/messages/:id/poll/vote',
    actionLimit,
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      const input = parse(z.object({ optionIds: z.array(zId).max(LIMITS.pollMaxOptions) }), req.body);
      const picks = [...new Set(input.optionIds)];
      const result = await withContentActor(user, async (t, actor) => {
        const access = await messageAccess(t, id, actor, true);
        if (access.row.kind !== 'poll' || access.row.deleted_at) throw notFound('That poll no longer exists.');
        assertCanInteract(access);
        // Locking the poll makes votes and closing happen one after the other.
        const poll = await t.one<{ multiple: boolean; closed_at: Date | null }>('select multiple, closed_at from polls where message_id = $1 for update', [id]);
        if (!poll) throw notFound('That poll no longer exists.');
        if (poll.closed_at) throw forbidden('This poll is closed.');
        if (!poll.multiple && picks.length > 1) throw badRequest('This poll allows only one choice.');
        const valid = await t.many<{ id: number }>('select id from poll_options where message_id = $1 and id = any($2::bigint[])', [id, picks]);
        if (valid.length !== picks.length) throw badRequest('That option does not belong to this poll.');
        await t.query('delete from poll_votes where message_id = $1 and user_id = $2 and option_id <> all($3::bigint[])', [id, user.id, picks]);
        if (picks.length) {
          await t.query('insert into poll_votes (option_id, user_id, message_id) select o, $2, $1 from unnest($3::bigint[]) as o on conflict do nothing', [id, user.id, picks]);
        }
        const state = (await pollsFor(t, [id])).get(id);
        if (!state) throw notFound('That poll no longer exists.');
        return { channel: access.channel, poll: state.poll, audience: await audienceOf(t, access.channel) };
      });
      hub().toAudience(result.audience, { t: 'poll.updated', channelId: result.channel.id, messageId: id, poll: result.poll });
      hub().sendToUser(user.id, { t: 'poll.votes', messageId: id, optionIds: picks });
      const body: PollVoteResponse = { poll: result.poll, votes: picks };
      res.json(body);
    }),
  );

  /** Closes a poll (its author or an admin). */
  r.post(
    '/messages/:id/poll/close',
    actionLimit,
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      const result = await withContentActor(user, async (t, actor) => {
        const access = await messageAccess(t, id, actor, true);
        if (access.row.kind !== 'poll' || access.row.deleted_at) throw notFound('That poll no longer exists.');
        if (access.row.user_id !== actor.id && actor.role !== 'admin') throw forbidden('Only the person who created the poll or an admin can close it.');
        assertNotArchived(access.channel);
        await t.query('update polls set closed_at = now(), closed_by = $2 where message_id = $1 and closed_at is null', [id, user.id]);
        const state = (await pollsFor(t, [id])).get(id);
        if (!state) throw notFound('That poll no longer exists.');
        return { channel: access.channel, poll: state.poll, votes: state.votes.get(user.id) ?? [], audience: await audienceOf(t, access.channel) };
      });
      hub().toAudience(result.audience, { t: 'poll.updated', channelId: result.channel.id, messageId: id, poll: result.poll });
      const body: PollVoteResponse = { poll: result.poll, votes: result.votes };
      res.json(body);
    }),
  );

  /** Removes the link previews from a message (its author or an admin). */
  r.delete(
    '/messages/:id/previews',
    actionLimit,
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      const result = await withContentActor(user, async (t, actor) => {
        const access = await messageAccess(t, id, actor, true);
        if (access.row.deleted_at) throw notFound('That message no longer exists.');
        if (access.row.user_id !== actor.id && actor.role !== 'admin') throw forbidden('Only the author can remove the link preview.');
        assertNotArchived(access.channel);
        const row = await t.one<MessageRow>(`update messages m set previews_hidden = true, previews = '[]'::jsonb where m.id = $1 returning ${MESSAGE_COLUMNS}`, [id]);
        if (!row) throw notFound('That message no longer exists.');
        return { row, mine: await hydrateOne(t, row, actor), audience: await audienceOf(t, access.channel) };
      });
      hub().toAudience(result.audience, { t: 'message.updated', message: await hydrateOne(db, result.row, null) });
      const body: MessageResponse = { message: result.mine };
      res.json(body);
    }),
  );

  return r;
}
