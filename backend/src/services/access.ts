// Who may read, post in and manage a channel. Every route goes through these checks.
import type { Db } from '../db.ts';
import { forbidden, HttpError, notFound } from '../http.ts';
import type { AuthUser, ChannelRow, MemberRow, MessageRow } from '../types.ts';
import { MESSAGE_COLUMNS } from '../types.ts';
import type { Audience } from '../ws/hub.ts';

export type Access = { channel: ChannelRow; member: MemberRow | null };
/** The parts of the signed-in user that permission checks need. */
export type Who = Pick<AuthUser, 'id' | 'role'>;

const CHANNEL_COLUMNS =
  'c.id, c.kind, c.name, c.visibility, c.is_announcement, c.is_default, c.description, c.topic, c.dm_key, c.created_by, c.created_at, c.archived_at, c.archived_by, c.last_message_at';

export const isPublic = (c: ChannelRow) => c.kind === 'channel' && c.visibility === 'public';

export async function channelById(db: Db, id: number): Promise<ChannelRow | undefined> {
  return db.one<ChannelRow>(`select ${CHANNEL_COLUMNS} from channels c where c.id = $1`, [id]);
}

/**
 * Loads a channel the user may read: one they belong to, or any public channel.
 * Anything else is reported as "not found", so the existence of private channels is not revealed.
 */
export async function requireRead(db: Db, channelId: number, user: Who): Promise<Access> {
  const row = await db.one<ChannelRow & { m_user_id: number | null; m_notify: MemberRow['notify']; m_hidden: boolean; m_last_read_id: number; m_joined_at: Date }>(
    `select ${CHANNEL_COLUMNS},
            cm.user_id as m_user_id, cm.notify as m_notify, cm.hidden as m_hidden, cm.last_read_id as m_last_read_id, cm.joined_at as m_joined_at
       from channels c
       left join channel_members cm on cm.channel_id = c.id and cm.user_id = $2
      where c.id = $1`,
    [channelId, user.id],
  );
  if (!row) throw notFound('That channel does not exist.');
  const { m_user_id, m_notify, m_hidden, m_last_read_id, m_joined_at, ...channel } = row;
  const member: MemberRow | null =
    m_user_id === null ? null : { channel_id: channel.id, user_id: m_user_id, notify: m_notify, hidden: m_hidden, last_read_id: m_last_read_id, joined_at: m_joined_at };
  if (!member && !isPublic(channel)) throw notFound('That channel does not exist.');
  return { channel, member };
}

/** Like `requireRead`, but the user must also be a member (needed for anything that changes the channel). */
export async function requireMember(db: Db, channelId: number, user: Who): Promise<Access & { member: MemberRow }> {
  const access = await requireRead(db, channelId, user);
  if (!access.member) throw forbidden('Join this channel first.');
  return access as Access & { member: MemberRow };
}

export function assertNotArchived(channel: ChannelRow): void {
  if (channel.archived_at) throw forbidden('This channel is archived, so it is read-only.');
}

export type MessageAccess = Access & { row: MessageRow };

/**
 * Loads a message the user may read. A message that does not exist and a message in a channel the user
 * cannot read give the same "not found" answer. `lock` holds the row for the rest of the transaction.
 */
export async function messageAccess(db: Db, messageId: number, user: Who, lock = false): Promise<MessageAccess> {
  const gone = () => notFound('That message no longer exists.');
  const row = await db.one<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.id = $1${lock ? ' for update' : ''}`, [messageId]);
  if (!row) throw gone();
  try {
    const access = await requireRead(db, row.channel_id, user);
    return { ...access, row };
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) throw gone();
    throw err;
  }
}

/** Checks that the user may post. `reply` is true for a thread reply. */
export async function assertCanPost(db: Db, access: Access, user: Who, reply: boolean): Promise<void> {
  const { channel, member } = access;
  if (!member) throw forbidden('Join this channel to post in it.');
  assertNotArchived(channel);
  if (channel.is_announcement && !reply && user.role !== 'admin') {
    throw forbidden('Only admins can post in this channel. You can still react or reply in a thread.');
  }
  if (channel.kind === 'dm') {
    const other = await db.one<{ name: string; is_active: boolean }>(
      `select u.name, u.is_active from channel_members cm join users u on u.id = cm.user_id where cm.channel_id = $1 and cm.user_id <> $2`,
      [channel.id, user.id],
    );
    if (other && !other.is_active) throw forbidden(`${other.name}'s account is deactivated, so they cannot receive messages.`);
  }
}

/** True when the user may rename, archive or remove members: the creator (while a member) or an admin. */
export function canManage(access: Access, user: Who): boolean {
  if (access.channel.kind !== 'channel') return false;
  if (user.role === 'admin') return true;
  return access.member !== null && access.channel.created_by === user.id;
}

export async function memberIds(db: Db, channelId: number): Promise<number[]> {
  const rows = await db.many<{ user_id: number }>('select user_id from channel_members where channel_id = $1', [channelId]);
  return rows.map((r) => r.user_id);
}

/** Who receives live events for a channel: everyone for public channels, otherwise only its members. */
export async function audienceOf(db: Db, channel: ChannelRow): Promise<Audience> {
  return isPublic(channel) ? 'all' : memberIds(db, channel.id);
}

/** SQL condition for "channels this user may read". `alias` is the channels table alias, `param` the user id placeholder. */
export function readableSql(alias: string, param: string): string {
  return `((${alias}.kind = 'channel' and ${alias}.visibility = 'public') or exists (select 1 from channel_members rcm where rcm.channel_id = ${alias}.id and rcm.user_id = ${param}))`;
}

export async function adminIds(db: Db): Promise<number[]> {
  const rows = await db.many<{ id: number }>(`select id from users where role = 'admin' and is_active`);
  return rows.map((r) => r.id);
}
