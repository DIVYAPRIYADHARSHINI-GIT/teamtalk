// The signed-in user's own lists: notifications, saved messages, scheduled messages, and search.
import { Router } from 'express';
import { z } from 'zod';
import { SEARCH_MAX_OFFSET } from '../../../shared/search-limits.ts';
import type { NotificationsPage, NotificationsReadResponse, SavedResponse, ScheduledListResponse, ScheduledResponse } from '../api.ts';
import { me, requireAuth } from '../auth/middleware.ts';
import { hub, LIMITS } from '../context.ts';
import { db, safeDbMessage, type Db } from '../db.ts';
import { badRequest, h, notFound, paramId, parse, zDate, zId, zText } from '../http.ts';
import { limiter } from '../limits.ts';
import { assertCanPost, lockChannel, readableSql, requireRead, withContentActor } from '../services/access.ts';
import { hydrateMessages, notificationDto, SCHEDULED_COLUMNS, scheduledDto, unreadNotifications, type NotificationRow, type ScheduledRow } from '../services/dto.ts';
import { pushMembership } from '../services/messages.ts';
import { pendingCount, rearmScheduler } from '../services/scheduler.ts';
import { search } from '../services/search.ts';
import type { MessageRow } from '../types.ts';
import { MESSAGE_COLUMNS } from '../types.ts';
import { zLimit } from './shared.ts';

const MIN_LEAD_MS = 20_000;
const MAX_LEAD_MS = 366 * 86_400_000;

function checkSendAt(sendAt: Date): void {
  const lead = sendAt.getTime() - Date.now();
  if (lead < MIN_LEAD_MS) throw badRequest('Choose a time in the future.', { sendAt: 'Choose a time in the future' });
  if (lead > MAX_LEAD_MS) throw badRequest('Choose a time within the next year.', { sendAt: 'Choose a time within the next year' });
}

const readSchema = z.union([
  z.object({ ids: z.array(zId).min(1).max(200) }),
  z.object({ all: z.literal(true) }),
  z.object({ threadRootId: zId }),
]);
const searchSchema = z.object({
  q: z.string().max(200, 'Search text is too long').default(''),
  type: z.enum(['messages', 'files']).default('messages'),
  channelId: zId.optional(),
  userId: zId.optional(),
  from: zDate.optional(),
  to: zDate.optional(),
  sort: z.enum(['newest', 'relevance']).optional(),
  offset: z.coerce.number().int().min(0).max(SEARCH_MAX_OFFSET).default(0),
  limit: zLimit(20, 50),
});
const scheduleSchema = z.object({ channelId: zId, body: zText('Message', 1, LIMITS.messageMaxLength), sendAt: zDate });
const rescheduleSchema = z.object({ body: zText('Message', 1, LIMITS.messageMaxLength).optional(), sendAt: zDate.optional() });

/** Inside withContentActor: locate only our own row, then channel BEFORE scheduled, like the worker. */
async function lockOwnScheduled(t: Db, id: number, userId: number): Promise<ScheduledRow | undefined> {
  const location = await t.one<{ channel_id: number }>('select channel_id from scheduled_messages where id = $1 and user_id = $2', [id, userId]);
  if (!location) return undefined;
  await lockChannel(t, location.channel_id);
  return t.one<ScheduledRow>(
    `select ${SCHEDULED_COLUMNS} from scheduled_messages where id = $1 and user_id = $2 and channel_id = $3 for update`,
    [id, userId, location.channel_id],
  );
}

export function inboxRoutes(): Router {
  const r = Router();
  r.use(requireAuth);
  const searchLimit = limiter({ windowMs: 60_000, max: 60, by: 'user', message: 'Too many searches in a short time. Please wait a moment and try again.' });

  // ---- notifications -------------------------------------------------------------

  r.get(
    '/notifications',
    h(async (req, res) => {
      const user = me(req);
      const q = parse(z.object({ before: zId.optional(), limit: zLimit(30, 100), unread: z.enum(['0', '1']).optional() }), req.query);
      const rows = await db.many<NotificationRow>(
        `select n.id, n.kind, n.message_id, n.channel_id, n.thread_root_id, n.actor_id, n.created_at, n.read_at, m.body
           from notifications n
           join messages m on m.id = n.message_id
           join channels c on c.id = n.channel_id
          where n.user_id = $1 and ($2::bigint is null or n.id < $2) and ($3::boolean is false or n.read_at is null)
            and ${readableSql('c', '$1')}
          order by n.id desc limit $4`,
        [user.id, q.before ?? null, q.unread === '1', q.limit + 1],
      );
      const body: NotificationsPage = { items: rows.slice(0, q.limit).map(notificationDto), hasMore: rows.length > q.limit, notificationsUnread: await unreadNotifications(db, user.id) };
      res.json(body);
    }),
  );

  /** Marks notifications as read: some of them, all of them, or those of one thread. */
  r.post(
    '/notifications/read',
    h(async (req, res) => {
      const user = me(req);
      const input = parse(readSchema, req.body);
      let updated: { id: number; channel_id: number }[];
      if ('ids' in input) {
        updated = await db.many('update notifications set read_at = now() where user_id = $1 and id = any($2::bigint[]) and read_at is null returning id, channel_id', [user.id, input.ids]);
      } else if ('threadRootId' in input) {
        updated = await db.many('update notifications set read_at = now() where user_id = $1 and thread_root_id = $2 and read_at is null returning id, channel_id', [user.id, input.threadRootId]);
      } else {
        updated = await db.many('update notifications set read_at = now() where user_id = $1 and read_at is null returning id, channel_id', [user.id]);
      }
      const body: NotificationsReadResponse = { ids: 'all' in input ? 'all' : updated.map((n) => n.id), notificationsUnread: await unreadNotifications(db, user.id) };
      hub().sendToUser(user.id, { t: 'notifications.read', ids: body.ids, notificationsUnread: body.notificationsUnread });
      // The mention badges of the channels involved change too.
      for (const channelId of [...new Set(updated.map((n) => n.channel_id))].slice(0, 100)) await pushMembership(user.id, channelId);
      res.json(body);
    }),
  );

  // ---- saved messages ------------------------------------------------------------

  r.get(
    '/saved',
    h(async (req, res) => {
      const user = me(req);
      const rows = await db.many<MessageRow & { saved_at: Date }>(
        `select ${MESSAGE_COLUMNS}, s.created_at as saved_at
           from saved_messages s
           join messages m on m.id = s.message_id
           join channels c on c.id = m.channel_id
          where s.user_id = $1 and m.deleted_at is null and ${readableSql('c', '$1')}
          order by s.created_at desc, m.id desc limit 200`,
        [user.id],
      );
      const messages = await hydrateMessages(db, rows, user);
      const body: SavedResponse = { items: messages.map((message, i) => ({ savedAt: (rows[i] as { saved_at: Date }).saved_at.toISOString(), message })) };
      res.json(body);
    }),
  );

  // ---- search ----------------------------------------------------------------------

  r.get(
    '/search',
    searchLimit,
    h(async (req, res) => {
      const q = parse(searchSchema, req.query);
      if (q.from && q.to && q.from >= q.to) throw badRequest('The start date must be before the end date.');
      res.json(
        await search(me(req), {
          q: q.q.trim(),
          type: q.type,
          channelId: q.channelId,
          userId: q.userId,
          from: q.from,
          to: q.to,
          sort: q.sort ?? (q.q.trim() ? 'relevance' : 'newest'),
          offset: q.offset,
          limit: q.limit,
        }),
      );
    }),
  );

  // ---- scheduled messages ------------------------------------------------------------

  const notifyPending = async (userId: number): Promise<void> => {
    try { hub().sendToUser(userId, { t: 'scheduled.updated', pending: await pendingCount(userId) }); }
    catch (err) {
      // Only called after commit/response. Never turn a failed badge read into a retryable create error.
      console.warn(`[scheduled] change committed; pending-count notification failed: ${safeDbMessage(err)}`);
    }
  };

  /** Waiting messages first, then the ones sent or failed in the last week. */
  r.get(
    '/scheduled',
    h(async (req, res) => {
      // These are the author's own drafts/history, including failed items they may still cancel.
      const rows = await withContentActor(me(req), (t, actor) => t.many<ScheduledRow>(
        `select ${SCHEDULED_COLUMNS} from scheduled_messages
          where user_id = $1 and (status = 'pending' or updated_at > now() - interval '7 days')
          order by (status = 'pending') desc, case when status = 'pending' then send_at end asc, updated_at desc limit 200`,
        [actor.id],
      ));
      const body: ScheduledListResponse = { items: rows.map(scheduledDto) };
      res.json(body);
    }),
  );

  r.post(
    '/scheduled',
    h(async (req, res) => {
      const user = me(req);
      const input = parse(scheduleSchema, req.body);
      checkSendAt(input.sendAt);
      const row = await withContentActor(user, async (t, actor) => {
        // The same checks run again when the message is due.
        await lockChannel(t, input.channelId);
        checkSendAt(input.sendAt); // a lock wait may have used up the requested lead time
        const access = await requireRead(t, input.channelId, actor);
        await assertCanPost(t, access, actor, false);
        const waiting = await t.one<{ n: number }>(`select count(*) as n from scheduled_messages where user_id = $1 and status = 'pending'`, [user.id]);
        if ((waiting?.n ?? 0) >= LIMITS.scheduledPerUser) throw badRequest(`You can have at most ${LIMITS.scheduledPerUser} scheduled messages waiting.`);
        const inserted = await t.one<ScheduledRow>(`insert into scheduled_messages (user_id, channel_id, body, send_at) values ($1, $2, $3, $4) returning ${SCHEDULED_COLUMNS}`, [actor.id, input.channelId, input.body, input.sendAt]);
        if (!inserted) throw new Error('Scheduled message insert returned no row');
        return inserted;
      });
      rearmScheduler();
      const body: ScheduledResponse = { item: scheduledDto(row) };
      res.status(201).json(body);
      void notifyPending(user.id);
    }),
  );

  /** Changes the text or time of a waiting message. Giving a failed message a new time queues it again. */
  r.patch(
    '/scheduled/:id',
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      const input = parse(rescheduleSchema, req.body);
      if (input.sendAt) checkSendAt(input.sendAt);
      const row = await withContentActor(user, async (t, actor) => {
        const current = await lockOwnScheduled(t, id, actor.id);
        if (!current) throw notFound('That scheduled message no longer exists.');
        if (current.status === 'sent') throw badRequest('This message has already been sent.');
        if (current.status === 'failed' && !input.sendAt) throw badRequest('Choose a new time to send this message again.', { sendAt: 'Choose a new time' });
        if (input.sendAt) checkSendAt(input.sendAt);
        const access = await requireRead(t, current.channel_id, actor);
        await assertCanPost(t, access, actor, false);
        const updated = await t.one<ScheduledRow>(
          `update scheduled_messages set body = coalesce($2, body), send_at = coalesce($3, send_at), status = 'pending', error = null, updated_at = now()
            where id = $1 returning ${SCHEDULED_COLUMNS}`,
          [id, input.body ?? null, input.sendAt ?? null],
        );
        if (!updated) throw notFound('That scheduled message no longer exists.');
        return updated;
      });
      rearmScheduler();
      const body: ScheduledResponse = { item: scheduledDto(row) };
      res.json(body);
      void notifyPending(user.id);
    }),
  );

  /** Sends a waiting message right away. */
  r.post(
    '/scheduled/:id/send',
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      const row = await withContentActor(user, async (t, actor) => {
        const current = await lockOwnScheduled(t, id, actor.id);
        if (!current || current.status !== 'pending') throw notFound('That scheduled message is no longer waiting.');
        const access = await requireRead(t, current.channel_id, actor);
        await assertCanPost(t, access, actor, false);
        const updated = await t.one<ScheduledRow>(
          `update scheduled_messages set send_at = now(), updated_at = now() where id = $1 and user_id = $2 and status = 'pending' returning ${SCHEDULED_COLUMNS}`,
          [id, actor.id],
        );
        if (!updated) throw notFound('That scheduled message is no longer waiting.');
        return updated;
      });
      rearmScheduler();
      const body: ScheduledResponse = { item: scheduledDto(row) };
      res.json(body);
    }),
  );

  /** Cancels a waiting message, or removes a sent or failed one from the list. */
  r.delete(
    '/scheduled/:id',
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      await withContentActor(user, async (t, actor) => {
        const current = await lockOwnScheduled(t, id, actor.id);
        if (!current) throw notFound('That scheduled message no longer exists.');
        // Cancellation/history dismissal is still allowed after losing channel access; never a send.
        await t.query('delete from scheduled_messages where id = $1 and user_id = $2', [id, actor.id]);
      });
      rearmScheduler();
      res.status(204).end();
      void notifyPending(user.id);
    }),
  );

  return r;
}
