// Who may read, post in and manage a channel. Every route goes through these checks.
import { accountMayAuthenticate } from '../auth/account-mutations.ts';
import { tx, type Db } from '../db.ts';
import { forbidden, HttpError, notFound, unauthorized } from '../http.ts';
import type { AuthUser, ChannelRow, MemberRow, MessageRow, UserRow } from '../types.ts';
import { MESSAGE_COLUMNS } from '../types.ts';
import type { Audience } from '../ws/hub.ts';

export type Access = { channel: ChannelRow; member: MemberRow | null };
/** Read checks and server-written events need only identity/role; HTTP writes must retain AuthUser. */
export type Who = Pick<AuthUser, 'id' | 'role'>;

// Shared side of auth/account-mutations.ts's exclusive lock. Acquire BEFORE actor/resource locks:
// an admin holds its own user row before a target row, while content may FK-reference both users.
const ACCOUNT_MUTATION_LOCK = 727_408;

/** HTTP-only transaction: use current eligibility/role/session, never a delayed middleware snapshot. */
export function withContentActor<R>(user: AuthUser, action: (t: Db, actor: AuthUser) => Promise<R>): Promise<R> {
  return tx(async (t) => {
    await t.query('set transaction isolation level read committed');
    await t.query('select pg_advisory_xact_lock_shared($1)', [ACCOUNT_MUTATION_LOCK]);
    // SHARE blocks account changes but permits KEY SHARE from notifications, calls and meetings.
    // FOR UPDATE here could deadlock two users posting notifications to each other.
    const current = await t.one<Pick<UserRow, 'id' | 'role' | 'is_active' | 'email' | 'is_demo' | 'email_verified_at'>>(
      'select id, role, is_active, email, is_demo, email_verified_at from users where id = $1 for share', [user.id],
    );
    if (!current || !accountMayAuthenticate(current)) throw unauthorized('Your session has ended. Please sign in again.');
    // User before session, matching login/password/account mutations. Re-read after either wait.
    const session = await t.one<{ expires_at: Date }>(
      'select expires_at from sessions where id = $1 and user_id = $2 and revoked_at is null for share', [user.sessionId, user.id],
    );
    if (!session || session.expires_at.getTime() <= Date.now()) throw unauthorized('Your session has ended. Please sign in again.');
    const actor: AuthUser = { ...user, role: current.role, sessionExpiresAt: session.expires_at.getTime() };
    const result = await action(t, actor);
    // Locks prevent revocation, not passage of time during a channel/thread/FK wait. Roll back on expiry.
    if (actor.sessionExpiresAt <= Date.now()) throw unauthorized('Your session has ended. Please sign in again.');
    return result;
  });
}

export type ScheduledAuthor = Pick<UserRow, 'id' | 'role' | 'is_active' | 'email' | 'is_demo' | 'email_verified_at'>;

/**
 * Sessionless worker entry, NOT an HTTP authentication bypass. Call first in a transaction, before
 * channel/queue locks. The caller checks eligibility inside its sending savepoint so a rejection
 * can still record a failed schedule; the account guard and user lock survive that rollback.
 */
export async function lockScheduledAuthor(t: Db, userId: number): Promise<ScheduledAuthor | undefined> {
  await t.query('set transaction isolation level read committed');
  await t.query('select pg_advisory_xact_lock_shared($1)', [ACCOUNT_MUTATION_LOCK]);
  return t.one<ScheduledAuthor>(
    'select id, role, is_active, email, is_demo, email_verified_at from users where id = $1 for share', [userId],
  );
}

/**
 * Content/ACL write order: HTTP actor -> channel -> thread root -> message -> dependents.
 * Membership changes and archive use this same channel lock, then read access in a NEW statement.
 * NO KEY UPDATE serializes those writers without blocking channel FK KEY SHARE (calls/meetings).
 * Caller must be in a transaction; this is not a replacement for the access check after it.
 */
export async function lockChannel(t: Db, channelId: number): Promise<void> {
  const row = await t.one('select 1 from channels where id = $1 for no key update', [channelId]);
  if (!row) throw notFound('That channel does not exist.');
}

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
 * cannot read give the same "not found" answer. With `lock`, call inside withContentActor: lock the
 * channel before reading its ACL, then the root before a reply. The initial peek only locates locks.
 */
export async function messageAccess(db: Db, messageId: number, user: Who, lock = false): Promise<MessageAccess> {
  const gone = () => notFound('That message no longer exists.');
  let row = await db.one<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.id = $1`, [messageId]);
  if (!row) throw gone();
  try {
    if (lock) await lockChannel(db, row.channel_id);
    const access = await requireRead(db, row.channel_id, user);
    if (lock) {
      if (row.thread_root_id !== null) await db.query('select 1 from messages where id = $1 for update', [row.thread_root_id]);
      row = await db.one<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.id = $1 for update`, [messageId]);
      if (!row) throw gone();
    }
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

/** Admin-only activity still follows channel visibility; an outsider admin is not a private reader. */
export async function adminReaderIds(db: Db, channelId: number): Promise<number[]> {
  const rows = await db.many<{ id: number }>(
    `select u.id from users u join channels c on c.id = $1
      where u.role = 'admin' and u.is_active and ${readableSql('c', 'u.id')}`, [channelId],
  );
  return rows.map((r) => r.id);
}
