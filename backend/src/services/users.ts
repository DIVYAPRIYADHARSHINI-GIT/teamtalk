// Creating accounts: unique @handles and membership of the default channels.
import { hashPassword } from '../auth/password.ts';
import { hub } from '../context.ts';
import { db, isUniqueViolation, type Db } from '../db.ts';
import { conflict } from '../http.ts';
import type { Role } from '../types.ts';
import { memberCount, USER_COLUMNS, userDto, type PublicUserRow } from './dto.ts';
import { HANDLE_RE, RESERVED_HANDLES, handleCandidates } from './text.ts';

export const AVATAR_COLORS = 12;

function colorFor(handle: string): number {
  let hash = 0;
  for (const ch of handle) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return hash % AVATAR_COLORS;
}

/** Picks a free @handle from the person's name, falling back to the email name and then to numbers. */
export async function uniqueHandle(t: Db, name: string, email: string): Promise<string> {
  const local = email.split('@')[0] ?? '';
  const candidates = [...handleCandidates(name), ...handleCandidates(local.replace(/[._+-]+/g, ' '))];
  if (candidates.length === 0) candidates.push('member');
  const taken = new Set((await t.many<{ handle: string }>('select handle from users where handle like any($1::text[])', [candidates.map((c) => `${c}%`)])).map((r) => r.handle));
  for (const c of candidates) if (!taken.has(c)) return c;
  const base = (candidates[0] ?? 'member').slice(0, 24);
  for (let n = 2; n < 10_000; n++) {
    const handle = `${base}${n}`;
    if (!taken.has(handle) && HANDLE_RE.test(handle) && !RESERVED_HANDLES.has(handle)) return handle;
  }
  throw new Error('Could not find a free handle');
}

export type NewUser = {
  name: string;
  email: string;
  password: string;
  role: Role;
  title?: string;
  isDemo?: boolean;
  /** A ready-made password hash (used by the demo seed so it hashes each demo password once). */
  passwordHash?: string;
};

/**
 * Creates an account and adds it to every default channel, marked as read so a new person
 * does not start with hundreds of unread messages. Returns the ids of the channels joined.
 */
export async function createUser(t: Db, input: NewUser): Promise<{ user: PublicUserRow; joined: number[] }> {
  const email = input.email.trim().toLowerCase();
  const exists = await t.one('select 1 from users where email = $1', [email]);
  if (exists) throw conflict('An account with this email already exists.', { email: 'An account with this email already exists' });

  const passwordHash = input.passwordHash ?? (await hashPassword(input.password));
  const handle = await uniqueHandle(t, input.name, email);
  let user: PublicUserRow | undefined;
  try {
    user = await t.one<PublicUserRow>(
      `insert into users (email, handle, name, title, role, password_hash, avatar_color, is_demo)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       returning ${USER_COLUMNS}`,
      [email, handle, input.name, input.title ?? '', input.role, passwordHash, colorFor(handle), input.isDemo ?? false],
    );
  } catch (err) {
    // Two sign-ups with the same email (or the same generated handle) at the same moment.
    if (isUniqueViolation(err, 'users_email_key')) throw conflict('An account with this email already exists.', { email: 'An account with this email already exists' });
    if (isUniqueViolation(err, 'users_handle_key')) throw conflict('Please try again.');
    throw err;
  }
  if (!user) throw new Error('User insert returned no row');

  const joined = await t.many<{ channel_id: number }>(
    `insert into channel_members (channel_id, user_id, last_read_id)
     select c.id, $1, coalesce((select max(m.id) from messages m where m.channel_id = c.id and m.thread_root_id is null), 0)
       from channels c
      where c.is_default and c.kind = 'channel' and c.archived_at is null
     returning channel_id`,
    [user.id],
  );
  return { user, joined: joined.map((j) => j.channel_id) };
}

/** Tells everyone about a new account and its place in the default channels. */
export async function announceUser(created: { user: PublicUserRow; joined: number[] }): Promise<void> {
  const h = hub();
  h.broadcast({ t: 'user.created', user: userDto(created.user) });
  for (const channelId of created.joined) {
    h.broadcast({ t: 'member.joined', channelId, userId: created.user.id, memberCount: await memberCount(db, channelId) });
  }
}

/** Hides most of an email address: "maya.fernandes@example.com" -> "m•••@e•••.com". */
export function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@');
  const dot = domain.lastIndexOf('.');
  const host = dot > 0 ? domain.slice(0, dot) : domain;
  const tld = dot > 0 ? domain.slice(dot) : '';
  return `${local.slice(0, 1)}•••@${host.slice(0, 1)}•••${tld}`;
}

/** A random password that satisfies the password rules (used when an admin creates or resets an account). */
export function temporaryPassword(random: (n: number) => Buffer): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = random(14);
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  // Guarantee a letter and a digit, whatever the random bytes were.
  return `${out.slice(0, 12)}a7`;
}
