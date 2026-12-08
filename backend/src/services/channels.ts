// Channel operations: create, join, leave, add and remove members, edit, archive, and direct messages.
// Each function changes the database in one transaction and then sends the live events.
import type { ChannelDto, MembershipDto } from '../api.ts';
import { hub, LIMITS } from '../context.ts';
import { db, isUniqueViolation, type Db } from '../db.ts';
import { badRequest, conflict, forbidden, notFound } from '../http.ts';
import type { AuthUser, ChannelRow } from '../types.ts';
import { assertNotArchived, audienceOf, canManage, channelById, isPublic, lockChannel, requireMember, requireRead, withContentActor, type Access } from './access.ts';
import { channelDtoById, memberCount, membershipDto, unreadNotifications } from './dto.ts';
import { announceCreated, insertSystemMessage, type Created } from './messages.ts';

const CHANNEL_RETURNING =
  'id, kind, name, visibility, is_announcement, is_default, description, topic, dm_key, created_by, created_at, archived_at, archived_by, last_message_at';

export type Opened = { channel: ChannelDto; membership: MembershipDto };

async function opened(userId: number, channelId: number): Promise<Opened> {
  return { channel: await channelDtoById(db, channelId), membership: await membershipDto(db, userId, channelId) };
}

/** Adds people to a channel with the existing history marked as read. Returns the ids actually added. */
async function insertMembers(t: Db, channelId: number, userIds: number[], hidden = false): Promise<number[]> {
  if (userIds.length === 0) return [];
  const rows = await t.many<{ user_id: number }>(
    `insert into channel_members (channel_id, user_id, hidden, last_read_id)
     select $1, u.id, $3, coalesce((select max(m.id) from messages m where m.channel_id = $1 and m.thread_root_id is null), 0)
       from unnest($2::bigint[]) as u(id)
     on conflict (channel_id, user_id) do nothing
     returning user_id`,
    [channelId, userIds, hidden],
  );
  return rows.map((r) => r.user_id);
}

/** Tells new members they joined, and tells everyone who can see the channel that they did. */
async function announceJoined(channel: ChannelRow, userIds: number[]): Promise<void> {
  if (userIds.length === 0) return;
  const h = hub();
  const dto = await channelDtoById(db, channel.id);
  for (const id of userIds) h.sendToUser(id, { t: 'channel.joined', channel: dto, membership: await membershipDto(db, id, channel.id) });
  const audience = await audienceOf(db, channel);
  for (const id of userIds) h.toAudience(audience, { t: 'member.joined', channelId: channel.id, userId: id, memberCount: dto.memberCount });
}

async function announceLeft(channel: ChannelRow, userId: number): Promise<void> {
  const h = hub();
  h.sendToUser(userId, { t: 'channel.left', channelId: channel.id });
  h.toAudience(await audienceOf(db, channel), { t: 'member.left', channelId: channel.id, userId, memberCount: await memberCount(db, channel.id) });
}

async function announceUpdated(channel: ChannelRow): Promise<ChannelDto> {
  const dto = await channelDtoById(db, channel.id);
  hub().toAudience(await audienceOf(db, channel), { t: 'channel.updated', channel: dto });
  return dto;
}

function assertChannel(channel: ChannelRow): void {
  if (channel.kind !== 'channel') throw badRequest('This is a direct conversation, not a channel.');
}

// ---- create ---------------------------------------------------------------------

export type NewChannel = { name: string; visibility: 'public' | 'private'; description: string; isAnnouncement: boolean; memberIds: number[] };

export async function createChannel(user: AuthUser, input: NewChannel): Promise<Opened> {
  const extra = [...new Set(input.memberIds)].filter((id) => id !== user.id);

  const result = await withContentActor(user, async (t, actor) => {
    if (input.isAnnouncement && actor.role !== 'admin') throw forbidden('Only admins can create announcement channels.');
    const taken = await t.one<{ archived_at: Date | null }>(`select archived_at from channels where kind = 'channel' and name = $1`, [input.name]);
    if (taken) {
      const why = taken.archived_at ? `An archived channel is already named #${input.name}. Choose another name.` : `A channel named #${input.name} already exists.`;
      throw conflict(why, { name: 'This name is already taken' });
    }
    let channel: ChannelRow | undefined;
    try {
      channel = await t.one<ChannelRow>(
        `insert into channels (kind, name, visibility, is_announcement, description, created_by)
         values ('channel', $1, $2, $3, $4, $5)
         returning ${CHANNEL_RETURNING}`,
        [input.name, input.visibility, input.isAnnouncement, input.description, user.id],
      );
    } catch (err) {
      // Two people creating the same name at the same moment.
      if (isUniqueViolation(err, 'channels_name_key')) throw conflict(`A channel named #${input.name} already exists.`, { name: 'This name is already taken' });
      throw err;
    }
    if (!channel) throw new Error('Channel insert returned no row');

    const valid = extra.length ? (await t.many<{ id: number }>('select id from users where id = any($1::bigint[]) and is_active', [extra])).map((r) => r.id) : [];
    if (valid.length !== extra.length) throw badRequest('One of the selected people is no longer available.');
    const members = [user.id, ...valid];
    await insertMembers(t, channel.id, members);

    const access: Access = { channel, member: null };
    const events: Created[] = [await insertSystemMessage(t, access, user, { type: 'created' })];
    if (valid.length) events.push(await insertSystemMessage(t, access, user, { type: 'add', userIds: valid }));
    return { channel, members, events };
  });

  const h = hub();
  const dto = await channelDtoById(db, result.channel.id);
  if (isPublic(result.channel)) h.broadcast({ t: 'channel.created', channel: dto });
  for (const id of result.members) h.sendToUser(id, { t: 'channel.joined', channel: dto, membership: await membershipDto(db, id, dto.id) });
  for (const event of result.events) await announceCreated(event);
  return opened(user.id, dto.id);
}

/** Makes sure a brand-new workspace has #general and #announcements. */
export async function ensureDefaultChannels(t: Db): Promise<void> {
  const any = await t.one(`select 1 from channels where kind = 'channel' limit 1`);
  if (any) return;
  await t.query(
    `insert into channels (kind, name, visibility, is_announcement, is_default, description) values
       ('channel', 'general', 'public', false, true, 'Company-wide conversation. Everyone is here.'),
       ('channel', 'announcements', 'public', true, true, 'Important updates from admins. Please mark each one as read.')`,
  );
}

// ---- join and leave ---------------------------------------------------------------

export async function joinChannel(user: AuthUser, channelId: number): Promise<Opened> {
  const result = await withContentActor(user, async (t) => {
    await lockChannel(t, channelId);
    // Reading is only possible for members and for public channels, so only public channels can be joined.
    const access = await requireRead(t, channelId, user);
    assertChannel(access.channel);
    if (access.member) return null; // already a member
    assertNotArchived(access.channel);
    const added = await insertMembers(t, channelId, [user.id]);
    if (added.length === 0) return null;
    return { channel: access.channel, event: await insertSystemMessage(t, access, user, { type: 'join' }) };
  });
  if (result) {
    await announceJoined(result.channel, [user.id]);
    await announceCreated(result.event);
  }
  return opened(user.id, channelId);
}

export async function leaveChannel(user: AuthUser, channelId: number): Promise<void> {
  const result = await withContentActor(user, async (t) => {
    await lockChannel(t, channelId);
    const access = await requireMember(t, channelId, user);
    const { channel } = access;
    assertChannel(channel);
    if (channel.is_default) throw forbidden(`Everyone stays in #${channel.name}, so you cannot leave it. You can mute it instead.`);
    await t.query('delete from channel_members where channel_id = $1 and user_id = $2', [channelId, user.id]);
    // After leaving a private channel its messages are no longer readable, so their notifications go too.
    if (!isPublic(channel)) await t.query('delete from notifications where user_id = $1 and channel_id = $2', [user.id, channelId]);
    const event = channel.archived_at ? null : await insertSystemMessage(t, access, user, { type: 'leave' });
    // A channel nobody is in can no longer be managed by its members, so it is archived.
    const left = await t.one<{ n: number }>('select count(*) as n from channel_members where channel_id = $1', [channelId]);
    let archived = false;
    if (left?.n === 0 && !channel.archived_at) {
      await t.query('update channels set archived_at = now(), archived_by = $2 where id = $1', [channelId, user.id]);
      archived = true;
    }
    return { channel, event, archived };
  });
  await announceLeft(result.channel, user.id);
  if (result.event) await announceCreated(result.event);
  if (result.archived) await announceUpdated(result.channel);
  hub().sendToUser(user.id, { t: 'notifications.read', ids: [], notificationsUnread: await unreadNotifications(db, user.id) });
}

// ---- members ----------------------------------------------------------------------

export async function addMembers(user: AuthUser, channelId: number, userIds: number[]): Promise<number[]> {
  const wanted = [...new Set(userIds)].filter((id) => id !== user.id);
  if (wanted.length === 0) throw badRequest('Choose at least one person to add.');
  const result = await withContentActor(user, async (t) => {
    await lockChannel(t, channelId);
    const access = await requireMember(t, channelId, user);
    assertChannel(access.channel);
    assertNotArchived(access.channel);
    const valid = (await t.many<{ id: number }>('select id from users where id = any($1::bigint[]) and is_active', [wanted])).map((r) => r.id);
    if (valid.length !== wanted.length) throw badRequest('One of the selected people is no longer available.');
    const added = await insertMembers(t, channelId, valid);
    if (added.length === 0) return { channel: access.channel, added, event: null };
    return { channel: access.channel, added, event: await insertSystemMessage(t, access, user, { type: 'add', userIds: added }) };
  });
  await announceJoined(result.channel, result.added);
  if (result.event) await announceCreated(result.event);
  return result.added;
}

export async function removeMember(user: AuthUser, channelId: number, targetId: number): Promise<void> {
  if (targetId === user.id) throw badRequest('To remove yourself, leave the channel instead.');
  const result = await withContentActor(user, async (t, actor) => {
    await lockChannel(t, channelId);
    const access = await requireRead(t, channelId, user);
    const { channel } = access;
    assertChannel(channel);
    if (!canManage(access, actor)) throw forbidden('Only the channel creator or an admin can remove people.');
    if (channel.is_default) throw forbidden(`Everyone stays in #${channel.name}, so people cannot be removed from it.`);
    const removed = await t.query('delete from channel_members where channel_id = $1 and user_id = $2', [channelId, targetId]);
    if (removed.rowCount === 0) throw notFound('That person is not in this channel.');
    if (!isPublic(channel)) await t.query('delete from notifications where user_id = $1 and channel_id = $2', [targetId, channelId]);
    const event = channel.archived_at ? null : await insertSystemMessage(t, access, user, { type: 'remove', userIds: [targetId] });
    return { channel, event };
  });
  await announceLeft(result.channel, targetId);
  if (result.event) await announceCreated(result.event);
  hub().sendToUser(targetId, { t: 'notifications.read', ids: [], notificationsUnread: await unreadNotifications(db, targetId) });
}

// ---- edit and archive ---------------------------------------------------------------

export type ChannelPatch = { name?: string; description?: string; topic?: string };

export async function updateChannel(user: AuthUser, channelId: number, patch: ChannelPatch): Promise<ChannelDto> {
  const result = await withContentActor(user, async (t, actor) => {
    await lockChannel(t, channelId);
    const access = await requireMember(t, channelId, user);
    const { channel } = access;
    assertChannel(channel);
    assertNotArchived(channel);
    const manager = canManage(access, actor);
    const events: Created[] = [];

    if (patch.name !== undefined && patch.name !== channel.name) {
      if (!manager) throw forbidden('Only the channel creator or an admin can rename this channel.');
      const taken = await t.one(`select 1 from channels where kind = 'channel' and name = $1 and id <> $2`, [patch.name, channelId]);
      if (taken) throw conflict(`A channel named #${patch.name} already exists.`, { name: 'This name is already taken' });
      try {
        await t.query('update channels set name = $2 where id = $1', [channelId, patch.name]);
      } catch (err) {
        if (isUniqueViolation(err, 'channels_name_key')) throw conflict(`A channel named #${patch.name} already exists.`, { name: 'This name is already taken' });
        throw err;
      }
      events.push(await insertSystemMessage(t, access, user, { type: 'rename', from: channel.name ?? '', to: patch.name }));
    }
    if (patch.description !== undefined && patch.description !== channel.description) {
      if (!manager) throw forbidden('Only the channel creator or an admin can change the description.');
      await t.query('update channels set description = $2 where id = $1', [channelId, patch.description]);
      events.push(await insertSystemMessage(t, access, user, { type: 'description' }));
    }
    if (patch.topic !== undefined && patch.topic !== channel.topic) {
      // Any member can set the topic, except in announcement channels.
      if (channel.is_announcement && !manager) throw forbidden('Only admins can change the topic of an announcement channel.');
      await t.query('update channels set topic = $2 where id = $1', [channelId, patch.topic]);
      events.push(await insertSystemMessage(t, access, user, { type: 'topic', topic: patch.topic }));
    }
    return { channel, events };
  });
  const dto = result.events.length ? await announceUpdated(result.channel) : await channelDtoById(db, channelId);
  for (const event of result.events) await announceCreated(event);
  return dto;
}

/**
 * Archives or restores a channel. `asAdmin` lets a workspace admin act on a private channel
 * they are not a member of (from the admin panel) without being able to read it.
 */
export async function setArchived(user: AuthUser, channelId: number, archived: boolean, asAdmin = false): Promise<ChannelDto> {
  const result = await withContentActor(user, async (t, actor) => {
    await lockChannel(t, channelId);
    let access: Access;
    if (asAdmin) {
      if (actor.role !== 'admin') throw forbidden('Only workspace admins can do that.');
      const channel = await channelById(t, channelId);
      if (!channel) throw notFound('That channel does not exist.');
      access = { channel, member: null };
    } else {
      access = await requireRead(t, channelId, user);
      if (!canManage(access, actor)) throw forbidden('Only the channel creator or an admin can archive this channel.');
    }
    const { channel } = access;
    assertChannel(channel);
    if (channel.is_default) throw forbidden(`#${channel.name} is a default channel and cannot be archived.`);
    if (Boolean(channel.archived_at) === archived) return { channel, event: null };
    if (archived) await t.query('update channels set archived_at = now(), archived_by = $2 where id = $1', [channelId, user.id]);
    else await t.query('update channels set archived_at = null, archived_by = null where id = $1', [channelId]);
    return { channel, event: await insertSystemMessage(t, access, user, { type: archived ? 'archive' : 'unarchive' }) };
  });
  if (!result.event) return channelDtoById(db, channelId);
  const dto = await announceUpdated(result.channel);
  await announceCreated(result.event);
  return dto;
}

// ---- direct messages -----------------------------------------------------------------

/** Opens the direct conversation with these people, creating it the first time. */
export async function openDm(user: AuthUser, otherIds: number[]): Promise<Opened> {
  const others = [...new Set(otherIds)].filter((id) => id !== user.id);
  if (others.length === 0) throw badRequest('Choose at least one other person.');
  if (others.length + 1 > LIMITS.groupDmMaxMembers) throw badRequest(`A group conversation can have at most ${LIMITS.groupDmMaxMembers} people.`);
  const all = [user.id, ...others].sort((a, b) => a - b);
  const key = all.join('-');

  const channelId = await withContentActor(user, async (t) => {
    const existing = await t.one<{ id: number }>('select id from channels where dm_key = $1', [key]);
    if (existing) {
      await lockChannel(t, existing.id);
      await requireMember(t, existing.id, user);
      await t.query('update channel_members set hidden = false where channel_id = $1 and user_id = $2', [existing.id, user.id]);
      return existing.id;
    }
    const people = await t.many<{ id: number; name: string; is_active: boolean }>('select id, name, is_active from users where id = any($1::bigint[])', [others]);
    if (people.length !== others.length) throw badRequest('One of the selected people does not exist.');
    const inactive = people.find((p) => !p.is_active);
    if (inactive) throw badRequest(`${inactive.name}'s account is deactivated, so you cannot start a conversation with them.`);

    const created = await t.one<{ id: number }>(
      `insert into channels (kind, visibility, dm_key, created_by) values ($1, 'private', $2, $3)
       on conflict (dm_key) do nothing returning id`,
      [all.length === 2 ? 'dm' : 'group', key, user.id],
    );
    if (!created) {
      // Someone else opened the same conversation at the same moment.
      const raced = await t.one<{ id: number }>('select id from channels where dm_key = $1', [key]);
      if (!raced) throw new Error('Direct conversation could not be created');
      await lockChannel(t, raced.id);
      await requireMember(t, raced.id, user);
      await t.query('update channel_members set hidden = false where channel_id = $1 and user_id = $2', [raced.id, user.id]);
      return raced.id;
    }
    // The other people only see the conversation once it has a message.
    await insertMembers(t, created.id, [user.id]);
    await insertMembers(t, created.id, others, true);
    return created.id;
  });

  const result = await opened(user.id, channelId);
  hub().sendToUser(user.id, { t: 'channel.joined', channel: result.channel, membership: result.membership });
  return result;
}

/** Closes a direct conversation in the sidebar. It comes back when a new message arrives. */
export async function hideDm(user: AuthUser, channelId: number): Promise<MembershipDto> {
  const membership = await withContentActor(user, async (t) => {
    await lockChannel(t, channelId);
    const access = await requireMember(t, channelId, user);
    if (access.channel.kind === 'channel') throw badRequest('Only direct conversations can be closed. To stop following a channel, leave it.');
    await t.query('update channel_members set hidden = true where channel_id = $1 and user_id = $2', [channelId, user.id]);
    return membershipDto(t, user.id, channelId);
  });
  hub().sendToUser(user.id, { t: 'membership.updated', membership, notificationsUnread: await unreadNotifications(db, user.id) });
  return membership;
}
