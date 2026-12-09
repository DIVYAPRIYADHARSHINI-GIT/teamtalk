// Channels and direct conversations: create, browse, join, leave, members, read state and per-channel notifications.
import { Router } from 'express';
import { z } from 'zod';
import type { ChannelDetailResponse, ChannelMembersResponse, ChannelResponse, MembersAddedResponse, MembershipResponse, ReadResponse } from '../api.ts';
import { me, requireAuth } from '../auth/middleware.ts';
import { hub } from '../context.ts';
import { db } from '../db.ts';
import { h, paramId, parse, zId, zLine } from '../http.ts';
import { lockChannel, requireMember, requireRead, withContentActor } from '../services/access.ts';
import { addMembers, createChannel, hideDm, joinChannel, leaveChannel, openDm, removeMember, setArchived, updateChannel } from '../services/channels.ts';
import { channelDtoById, membershipDto, membershipDtos, unreadNotifications } from '../services/dto.ts';
import { CHANNEL_NAME_RE, normaliseChannelName } from '../services/text.ts';

const zChannelName = z
  .string({ error: 'Channel name is required' })
  .max(80, 'Channel name is too long')
  .transform(normaliseChannelName)
  .pipe(z.string().regex(CHANNEL_NAME_RE, 'Use 2 to 40 letters, numbers, dashes or underscores'));

const createSchema = z.object({
  name: zChannelName,
  visibility: z.enum(['public', 'private'], { error: 'Choose public or private' }),
  description: zLine('Description', 0, 250).optional(),
  isAnnouncement: z.boolean().optional(),
  memberIds: z.array(zId).max(50, 'Add at most 50 people at once').optional(),
});
const updateSchema = z.object({ name: zChannelName.optional(), description: zLine('Description', 0, 250).optional(), topic: zLine('Topic', 0, 120).optional() });
const peopleSchema = z.object({ userIds: z.array(zId).min(1, 'Choose at least one person').max(50, 'Add at most 50 people at once') });
const notifySchema = z.object({ notify: z.enum(['default', 'all', 'mentions', 'muted'], { error: 'Unknown notification setting' }) });

/** Post-commit only: other tabs follow along, but delivery failure cannot undo a saved change. */
function announceMembership(userId: number, state: ReadResponse, readIds: number[] = []): void {
  try {
    const h = hub();
    h.sendToUser(userId, { t: 'membership.updated', membership: state.membership, notificationsUnread: state.notificationsUnread });
    if (readIds.length) h.sendToUser(userId, { t: 'notifications.read', ids: readIds, notificationsUnread: state.notificationsUnread });
  } catch {
    // Fixed warning: delivery errors may contain private payloads or connection details.
    console.warn('[membership] Change committed; live update unavailable.');
  }
}

export function channelRoutes(): Router {
  const r = Router();
  r.use(requireAuth);

  r.post(
    '/channels',
    h(async (req, res) => {
      const input = parse(createSchema, req.body);
      const opened = await createChannel(me(req), {
        name: input.name,
        visibility: input.visibility,
        description: input.description ?? '',
        isAnnouncement: input.isAnnouncement ?? false,
        memberIds: input.memberIds ?? [],
      });
      res.status(201).json(opened);
    }),
  );

  /** Opens the direct conversation with one person, or a small group conversation with several. */
  r.post(
    '/dms',
    h(async (req, res) => {
      const input = parse(peopleSchema, req.body);
      res.json(await openDm(me(req), input.userIds));
    }),
  );

  r.get(
    '/channels/:id',
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      await requireRead(db, id, user);
      const [membership] = await membershipDtos(db, user.id, id);
      const body: ChannelDetailResponse = { channel: await channelDtoById(db, id), membership: membership ?? null };
      res.json(body);
    }),
  );

  r.patch(
    '/channels/:id',
    h(async (req, res) => {
      const body: ChannelResponse = { channel: await updateChannel(me(req), paramId(req, 'id'), parse(updateSchema, req.body)) };
      res.json(body);
    }),
  );

  r.post(
    '/channels/:id/join',
    h(async (req, res) => {
      res.json(await joinChannel(me(req), paramId(req, 'id')));
    }),
  );

  r.post(
    '/channels/:id/leave',
    h(async (req, res) => {
      await leaveChannel(me(req), paramId(req, 'id'));
      res.status(204).end();
    }),
  );

  r.post(
    '/channels/:id/archive',
    h(async (req, res) => {
      const body: ChannelResponse = { channel: await setArchived(me(req), paramId(req, 'id'), true) };
      res.json(body);
    }),
  );

  r.post(
    '/channels/:id/unarchive',
    h(async (req, res) => {
      const body: ChannelResponse = { channel: await setArchived(me(req), paramId(req, 'id'), false) };
      res.json(body);
    }),
  );

  /** Closes a direct conversation in the sidebar (it returns with the next message). */
  r.post(
    '/channels/:id/hide',
    h(async (req, res) => {
      const body: MembershipResponse = { membership: await hideDm(me(req), paramId(req, 'id')) };
      res.json(body);
    }),
  );

  r.get(
    '/channels/:id/members',
    h(async (req, res) => {
      const id = paramId(req, 'id');
      await requireRead(db, id, me(req));
      const rows = await db.many<{ user_id: number; joined_at: Date }>(
        `select cm.user_id, cm.joined_at from channel_members cm join users u on u.id = cm.user_id and u.is_active
          where cm.channel_id = $1 order by lower(u.name), u.id`,
        [id],
      );
      const body: ChannelMembersResponse = { members: rows.map((m) => ({ userId: m.user_id, joinedAt: m.joined_at.toISOString() })) };
      res.json(body);
    }),
  );

  r.post(
    '/channels/:id/members',
    h(async (req, res) => {
      const input = parse(peopleSchema, req.body);
      const body: MembersAddedResponse = { added: await addMembers(me(req), paramId(req, 'id'), input.userIds) };
      res.json(body);
    }),
  );

  r.delete(
    '/channels/:id/members/:userId',
    h(async (req, res) => {
      await removeMember(me(req), paramId(req, 'id'), paramId(req, 'userId'));
      res.status(204).end();
    }),
  );

  /** Marks a channel as read up to a message (or up to its newest message). */
  r.post(
    '/channels/:id/read',
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      const input = parse(z.object({ lastReadId: zId.optional() }), req.body ?? {});
      const { body, readIds } = await withContentActor(user, async (t, actor) => {
        // Match ACL writers: actor -> channel lock -> fresh membership, held through DTO reads.
        await lockChannel(t, id);
        await requireMember(t, id, actor);
        const newest = await t.one<{ id: number | null }>('select max(id) as id from messages where channel_id = $1 and thread_root_id is null', [id]);
        const upTo = Math.min(input.lastReadId ?? Number.MAX_SAFE_INTEGER, newest?.id ?? 0);
        await t.query('update channel_members set last_read_id = greatest(last_read_id, $3) where channel_id = $1 and user_id = $2', [id, actor.id, upTo]);
        const read = await t.many<{ id: number }>(
          `update notifications set read_at = now()
            where user_id = $1 and channel_id = $2 and read_at is null and thread_root_id is null and message_id <= $3 returning id`,
          [actor.id, id, upTo],
        );
        const body: ReadResponse = { membership: await membershipDto(t, actor.id, id), notificationsUnread: await unreadNotifications(t, actor.id) };
        return { body, readIds: read.map((n) => n.id) };
      });
      announceMembership(user.id, body, readIds);
      res.json(body);
    }),
  );

  /** "Mark as unread from here": the given message and everything after it become unread again. */
  r.post(
    '/channels/:id/unread',
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      const input = parse(z.object({ messageId: zId }), req.body);
      const body: ReadResponse = await withContentActor(user, async (t, actor) => {
        await lockChannel(t, id);
        await requireMember(t, id, actor);
        await t.query('update channel_members set last_read_id = least(last_read_id, $3) where channel_id = $1 and user_id = $2', [id, actor.id, input.messageId - 1]);
        return { membership: await membershipDto(t, actor.id, id), notificationsUnread: await unreadNotifications(t, actor.id) };
      });
      announceMembership(user.id, body);
      res.json(body);
    }),
  );

  /** Per-channel notifications: follow the global setting, everything, mentions only, or muted. */
  r.put(
    '/channels/:id/notify',
    h(async (req, res) => {
      const user = me(req);
      const id = paramId(req, 'id');
      const input = parse(notifySchema, req.body);
      const state = await withContentActor(user, async (t, actor) => {
        await lockChannel(t, id);
        await requireMember(t, id, actor);
        await t.query('update channel_members set notify = $3 where channel_id = $1 and user_id = $2', [id, actor.id, input.notify]);
        return { membership: await membershipDto(t, actor.id, id), notificationsUnread: await unreadNotifications(t, actor.id) };
      });
      const body: MembershipResponse = { membership: state.membership };
      announceMembership(user.id, state);
      res.json(body);
    }),
  );

  return r;
}
