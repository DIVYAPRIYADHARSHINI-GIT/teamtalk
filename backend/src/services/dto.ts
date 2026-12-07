// Builds the API responses (DTOs) from database rows.
import type { AckCountDto, ChannelDto, FileDto, MembershipDto, MessageDto, MeDto, NotificationDto, PollDto, ReactionDto, ScheduledDto, SettingsDto, UserDto } from '../api.ts';
import type { Db } from '../db.ts';
import type { ChannelKind, ChannelNotify, MessageRow, Role, UserRow } from '../types.ts';
import { MESSAGE_COLUMNS } from '../types.ts';
import { excerpt } from './text.ts';

const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);

// ---- users -------------------------------------------------------------------

export type PublicUserRow = Omit<UserRow, 'password_hash'>;
export const USER_COLUMNS =
  'id, email, handle, name, title, role, avatar_color, is_active, is_demo, email_verified_at, availability, notify_mode, dnd_enabled, dnd_start, dnd_end, last_seen_at, created_at';

export function userDto(u: PublicUserRow): UserDto {
  return {
    id: u.id,
    name: u.name,
    handle: u.handle,
    title: u.title,
    role: u.role,
    avatarColor: u.avatar_color,
    isActive: u.is_active,
    isDemo: u.is_demo,
    availability: u.availability ?? 'available',
    lastSeenAt: isoOrNull(u.last_seen_at),
  };
}

export function settingsDto(u: PublicUserRow): SettingsDto {
  return { notifyMode: u.notify_mode, dndEnabled: u.dnd_enabled, dndStart: u.dnd_start, dndEnd: u.dnd_end };
}

export function meDto(u: PublicUserRow): MeDto {
  return { ...userDto(u), email: u.email, settings: settingsDto(u) };
}

export async function userById(db: Db, id: number): Promise<PublicUserRow | undefined> {
  return db.one<PublicUserRow>(`select ${USER_COLUMNS} from users where id = $1`, [id]);
}

// ---- channels ----------------------------------------------------------------

export type ChannelDtoRow = {
  id: number;
  kind: ChannelKind;
  name: string | null;
  visibility: 'public' | 'private';
  is_announcement: boolean;
  is_default: boolean;
  description: string;
  topic: string;
  created_by: number | null;
  created_at: Date;
  archived_at: Date | null;
  last_message_at: Date | null;
  member_count: number;
  member_ids: number[] | null;
};

/** The columns a ChannelDto needs (expects the alias `c`). Member counts only include active accounts. */
export const CHANNEL_DTO_COLUMNS = `c.id, c.kind, c.name, c.visibility, c.is_announcement, c.is_default, c.description, c.topic,
         c.created_by, c.created_at, c.archived_at, c.last_message_at,
         (select count(*) from channel_members cm join users u on u.id = cm.user_id
           where cm.channel_id = c.id and u.is_active) as member_count,
         case when c.kind <> 'channel'
              then (select array_agg(cm.user_id order by cm.user_id) from channel_members cm where cm.channel_id = c.id)
         end as member_ids`;

export const CHANNEL_DTO_SELECT = `select ${CHANNEL_DTO_COLUMNS} from channels c`;

export function channelDto(c: ChannelDtoRow): ChannelDto {
  return {
    id: c.id,
    kind: c.kind,
    name: c.name,
    visibility: c.visibility,
    isAnnouncement: c.is_announcement,
    isDefault: c.is_default,
    description: c.description,
    topic: c.topic,
    createdBy: c.created_by,
    createdAt: iso(c.created_at),
    archivedAt: isoOrNull(c.archived_at),
    memberCount: c.member_count,
    memberIds: c.member_ids,
    lastMessageAt: isoOrNull(c.last_message_at),
  };
}

export async function channelDtoById(db: Db, id: number): Promise<ChannelDto> {
  const row = await db.one<ChannelDtoRow>(`${CHANNEL_DTO_SELECT} where c.id = $1`, [id]);
  if (!row) throw new Error(`Channel ${id} not found`);
  return channelDto(row);
}

/** Every channel a user can see: the ones they belong to plus all public channels. */
export async function channelDtosFor(db: Db, userId: number): Promise<ChannelDto[]> {
  const rows = await db.many<ChannelDtoRow>(
    `${CHANNEL_DTO_SELECT}
      where (c.kind = 'channel' and c.visibility = 'public')
         or exists (select 1 from channel_members me where me.channel_id = c.id and me.user_id = $1)
      order by c.id`,
    [userId],
  );
  return rows.map(channelDto);
}

export async function memberCount(db: Db, channelId: number): Promise<number> {
  const row = await db.one<{ n: number }>(
    `select count(*) as n from channel_members cm join users u on u.id = cm.user_id where cm.channel_id = $1 and u.is_active`,
    [channelId],
  );
  return row?.n ?? 0;
}

// ---- memberships -------------------------------------------------------------

type MembershipRow = { channel_id: number; notify: ChannelNotify; hidden: boolean; last_read_id: number; joined_at: Date; unread: number; mentions: number };

/** A user's memberships with unread counts. Pass `channelId` for a single channel. */
export async function membershipDtos(db: Db, userId: number, channelId?: number): Promise<MembershipDto[]> {
  const rows = await db.many<MembershipRow>(
    `select cm.channel_id, cm.notify, cm.hidden, cm.last_read_id, cm.joined_at,
            (select count(*) from (
               select 1 from messages m
                where m.channel_id = cm.channel_id and m.thread_root_id is null and m.id > cm.last_read_id
                  and m.user_id <> cm.user_id and m.kind <> 'system' and m.deleted_at is null
                limit 100) recent) as unread,
            (select count(*) from notifications n
              where n.user_id = cm.user_id and n.channel_id = cm.channel_id and n.read_at is null
                and n.thread_root_id is null and n.kind in ('mention', 'announcement')) as mentions
       from channel_members cm
      where cm.user_id = $1 and ($2::bigint is null or cm.channel_id = $2)`,
    [userId, channelId ?? null],
  );
  return rows.map((r) => ({
    channelId: r.channel_id,
    notify: r.notify,
    lastReadId: r.last_read_id,
    unread: r.unread,
    mentions: r.mentions,
    hidden: r.hidden,
    joinedAt: iso(r.joined_at),
  }));
}

export async function membershipDto(db: Db, userId: number, channelId: number): Promise<MembershipDto> {
  const [dto] = await membershipDtos(db, userId, channelId);
  if (!dto) throw new Error(`User ${userId} is not a member of channel ${channelId}`);
  return dto;
}

export async function unreadNotifications(db: Db, userId: number): Promise<number> {
  const row = await db.one<{ n: number }>('select count(*) as n from notifications where user_id = $1 and read_at is null', [userId]);
  return row?.n ?? 0;
}

// ---- files -------------------------------------------------------------------

export type FileMetaRow = {
  id: number;
  channel_id: number;
  message_id: number | null;
  uploader_id: number;
  name: string;
  ext: string;
  mime: string;
  kind: 'image' | 'document';
  size: number;
  width: number | null;
  height: number | null;
  has_thumb: boolean;
  created_at: Date;
};

/** File columns without the binary data. Expects the alias `f`. */
export const FILE_COLUMNS =
  'f.id, f.channel_id, f.message_id, f.uploader_id, f.name, f.ext, f.mime, f.kind, f.size, f.width, f.height, (f.thumb is not null) as has_thumb, f.created_at';

export function fileDto(f: FileMetaRow): FileDto {
  return {
    id: f.id,
    channelId: f.channel_id,
    messageId: f.message_id,
    uploaderId: f.uploader_id,
    name: f.name,
    ext: f.ext,
    mime: f.mime,
    kind: f.kind,
    size: f.size,
    width: f.width,
    height: f.height,
    hasThumb: f.has_thumb,
    createdAt: iso(f.created_at),
  };
}

// ---- messages ----------------------------------------------------------------

export type Viewer = { id: number; role: Role };

function group<T, K>(rows: T[], key: (row: T) => K): Map<K, T[]> {
  const map = new Map<K, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = map.get(k);
    if (list) list.push(row);
    else map.set(k, [row]);
  }
  return map;
}

export async function reactionsFor(db: Db, messageIds: number[]): Promise<Map<number, ReactionDto[]>> {
  const out = new Map<number, ReactionDto[]>();
  if (messageIds.length === 0) return out;
  const rows = await db.many<{ message_id: number; emoji: string; user_ids: number[] }>(
    `select message_id, emoji, array_agg(user_id order by created_at, user_id) as user_ids
       from reactions where message_id = any($1::bigint[])
      group by message_id, emoji
      order by min(created_at), emoji`,
    [messageIds],
  );
  for (const r of rows) {
    const list = out.get(r.message_id) ?? [];
    list.push({ emoji: r.emoji, userIds: r.user_ids });
    out.set(r.message_id, list);
  }
  return out;
}

export async function pollsFor(db: Db, messageIds: number[]): Promise<Map<number, { poll: PollDto; votes: Map<number, number[]> }>> {
  const out = new Map<number, { poll: PollDto; votes: Map<number, number[]> }>();
  if (messageIds.length === 0) return out;
  const polls = await db.many<{ message_id: number; question: string; multiple: boolean; anonymous: boolean; closed_at: Date | null }>(
    'select message_id, question, multiple, anonymous, closed_at from polls where message_id = any($1::bigint[])',
    [messageIds],
  );
  if (polls.length === 0) return out;
  const ids = polls.map((p) => p.message_id);
  const options = await db.many<{ id: number; message_id: number; text: string }>(
    'select id, message_id, text from poll_options where message_id = any($1::bigint[]) order by message_id, position',
    [ids],
  );
  const votes = await db.many<{ option_id: number; user_id: number; message_id: number }>(
    'select option_id, user_id, message_id from poll_votes where message_id = any($1::bigint[]) order by created_at, user_id',
    [ids],
  );
  const optionsByPoll = group(options, (o) => o.message_id);
  const votesByPoll = group(votes, (v) => v.message_id);
  for (const p of polls) {
    const pollVotes = votesByPoll.get(p.message_id) ?? [];
    const byOption = group(pollVotes, (v) => v.option_id);
    const byUser = new Map<number, number[]>();
    for (const v of pollVotes) byUser.set(v.user_id, [...(byUser.get(v.user_id) ?? []), v.option_id]);
    out.set(p.message_id, {
      poll: {
        question: p.question,
        multiple: p.multiple,
        anonymous: p.anonymous,
        closedAt: isoOrNull(p.closed_at),
        options: (optionsByPoll.get(p.message_id) ?? []).map((o) => {
          const voters = (byOption.get(o.id) ?? []).map((v) => v.user_id);
          // Anonymous polls never expose who voted for what.
          return p.anonymous ? { id: o.id, text: o.text, count: voters.length } : { id: o.id, text: o.text, count: voters.length, voterIds: voters };
        }),
        totalVoters: byUser.size,
      },
      votes: byUser,
    });
  }
  return out;
}

/**
 * Read-confirmation counts for announcement messages: how many of the channel's current, active members
 * (other than the author) confirmed, out of how many. Both numbers count the same group of people.
 */
export async function ackCounts(db: Db, messages: { id: number; channel_id: number; user_id: number }[]): Promise<Map<number, AckCountDto>> {
  const out = new Map<number, AckCountDto>();
  if (messages.length === 0) return out;
  const rows = await db.many<{ id: number; count: number; total: number }>(
    `select m.id,
            (select count(*) from message_acks a
               join channel_members cm on cm.channel_id = m.channel_id and cm.user_id = a.user_id
               join users u on u.id = a.user_id and u.is_active
              where a.message_id = m.id and a.user_id <> m.user_id) as count,
            (select count(*) from channel_members cm join users u on u.id = cm.user_id and u.is_active
              where cm.channel_id = m.channel_id and cm.user_id <> m.user_id) as total
       from messages m where m.id = any($1::bigint[])`,
    [messages.map((m) => m.id)],
  );
  for (const r of rows) out.set(r.id, { count: r.count, total: r.total });
  return out;
}

/**
 * Turns message rows into full DTOs (files, reactions, polls, thread summary).
 * With a `viewer`, adds that person's own data; without one the result is safe to broadcast to everyone.
 */
export async function hydrateMessages(db: Db, rows: MessageRow[], viewer: Viewer | null): Promise<MessageDto[]> {
  if (rows.length === 0) return [];
  const live = rows.filter((r) => !r.deleted_at);
  const liveIds = live.map((r) => r.id);
  const threadIds = rows.filter((r) => r.reply_count > 0).map((r) => r.id);
  const pollIds = live.filter((r) => r.kind === 'poll').map((r) => r.id);

  const channelIds = [...new Set(rows.map((r) => r.channel_id))];
  const announcementChannels = new Set(
    (await db.many<{ id: number }>('select id from channels where id = any($1::bigint[]) and is_announcement', [channelIds])).map((c) => c.id),
  );
  const announcements = live.filter((r) => announcementChannels.has(r.channel_id) && r.thread_root_id === null && r.kind !== 'system');

  const files = liveIds.length
    ? await db.many<FileMetaRow>(`select ${FILE_COLUMNS} from files f where f.message_id = any($1::bigint[]) order by f.id`, [liveIds])
    : [];
  const filesByMessage = group(files, (f) => f.message_id as number);
  const reactions = await reactionsFor(db, liveIds);
  const polls = await pollsFor(db, pollIds);

  const repliers = new Map<number, number[]>();
  if (threadIds.length) {
    const replyRows = await db.many<{ thread_root_id: number; user_ids: number[] }>(
      `select thread_root_id, array_agg(user_id order by first_id) as user_ids
         from (select thread_root_id, user_id, min(id) as first_id from messages
                where thread_root_id = any($1::bigint[]) group by thread_root_id, user_id) t
        group by thread_root_id`,
      [threadIds],
    );
    for (const r of replyRows) repliers.set(r.thread_root_id, r.user_ids.slice(0, 4));
  }

  const acked = new Set<number>();
  let counts = new Map<number, AckCountDto>();
  if (viewer && announcements.length) {
    const annIds = announcements.map((a) => a.id);
    for (const a of await db.many<{ message_id: number }>('select message_id from message_acks where user_id = $1 and message_id = any($2::bigint[])', [viewer.id, annIds])) {
      acked.add(a.message_id);
    }
    if (viewer.role === 'admin') counts = await ackCounts(db, announcements);
  }
  const announcementIds = new Set(announcements.map((a) => a.id));

  return rows.map((r): MessageDto => {
    const deleted = r.deleted_at !== null;
    const poll = deleted ? undefined : polls.get(r.id);
    const isAnnouncement = announcementIds.has(r.id);
    const dto: MessageDto = {
      id: r.id,
      channelId: r.channel_id,
      userId: r.user_id,
      threadRootId: r.thread_root_id,
      kind: deleted ? 'text' : r.kind,
      body: deleted ? '' : r.body,
      createdAt: iso(r.created_at),
      editedAt: deleted ? null : isoOrNull(r.edited_at),
      deleted,
      clientId: r.client_id,
      mentions: deleted ? [] : r.mentions,
      mentionScope: deleted ? null : r.mention_scope,
      files: (filesByMessage.get(r.id) ?? []).map(fileDto),
      reactions: reactions.get(r.id) ?? [],
      previews: deleted || r.previews_hidden ? [] : r.previews,
      replyCount: r.reply_count,
      lastReplyAt: isoOrNull(r.last_reply_at),
      replyUserIds: repliers.get(r.id) ?? [],
      pinned: !deleted && r.pinned_at && r.pinned_by ? { at: iso(r.pinned_at), by: r.pinned_by } : null,
      poll: poll?.poll ?? null,
      system: deleted ? null : r.system,
      announcement: isAnnouncement,
    };
    if (viewer) {
      const view: NonNullable<MessageDto['viewer']> = {};
      if (isAnnouncement) view.acked = acked.has(r.id);
      if (poll) view.pollVotes = poll.votes.get(viewer.id) ?? [];
      if (view.acked !== undefined || view.pollVotes !== undefined) dto.viewer = view;
      const count = counts.get(r.id);
      if (count) dto.ack = count;
    }
    return dto;
  });
}

export async function messageRowById(db: Db, id: number): Promise<MessageRow | undefined> {
  return db.one<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.id = $1`, [id]);
}

export async function hydrateOne(db: Db, row: MessageRow, viewer: Viewer | null): Promise<MessageDto> {
  const [dto] = await hydrateMessages(db, [row], viewer);
  return dto as MessageDto;
}

// ---- notifications and scheduled messages ---------------------------------------

export type NotificationRow = {
  id: number;
  kind: 'mention' | 'thread_reply' | 'announcement';
  message_id: number;
  channel_id: number;
  thread_root_id: number | null;
  actor_id: number;
  created_at: Date;
  read_at: Date | null;
  body: string;
};

export function notificationDto(n: NotificationRow): NotificationDto {
  return {
    id: n.id,
    kind: n.kind,
    messageId: n.message_id,
    channelId: n.channel_id,
    threadRootId: n.thread_root_id,
    actorId: n.actor_id,
    createdAt: iso(n.created_at),
    readAt: isoOrNull(n.read_at),
    excerpt: excerpt(n.body),
  };
}

export type ScheduledRow = {
  id: number;
  user_id: number;
  channel_id: number;
  body: string;
  send_at: Date;
  status: 'pending' | 'sent' | 'failed';
  error: string | null;
  sent_message_id: number | null;
  sent_at: Date | null;
  created_at: Date;
};

export const SCHEDULED_COLUMNS = 'id, user_id, channel_id, body, send_at, status, error, sent_message_id, sent_at, created_at';

export function scheduledDto(s: ScheduledRow): ScheduledDto {
  return {
    id: s.id,
    channelId: s.channel_id,
    body: s.body,
    sendAt: iso(s.send_at),
    status: s.status,
    error: s.error,
    sentMessageId: s.sent_message_id,
    sentAt: isoOrNull(s.sent_at),
    createdAt: iso(s.created_at),
  };
}
