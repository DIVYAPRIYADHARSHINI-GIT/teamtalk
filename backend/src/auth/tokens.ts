// JWT sessions. Each sign-in creates a row in `sessions`; the token carries that row's id.
// Short-lived cached reads are invalidated after local account/session mutations commit.
import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { cfg } from '../context.ts';
import { employeeMayAuthenticate } from './employee-policy.ts';
import { db, one, query, type Db } from '../db.ts';
import type { AuthUser, Role } from '../types.ts';

const ISSUER = 'teamtalk';
const AUDIENCE = 'teamtalk-web';
const CACHE_MS = 15_000;
const TOUCH_MS = 10 * 60_000;
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let key: Uint8Array | null = null;
let sessionDays = 7;

export function initTokens(secret: string, days: number): void {
  key = new TextEncoder().encode(secret);
  sessionDays = days;
  forgetAllSessions();
}

function secretKey(): Uint8Array {
  if (!key) throw new Error('Tokens are not initialised');
  return key;
}

/** Pass the account transaction so session insertion commits with its credential/eligibility check. */
export async function createSession(userId: number, userAgent: string, t: Db = db): Promise<{ token: string; expiresAt: Date }> {
  const sid = randomUUID();
  const expiresAt = new Date(Date.now() + sessionDays * 86_400_000);
  await t.query('insert into sessions (id, user_id, expires_at, user_agent) values ($1, $2, $3, $4)', [sid, userId, expiresAt, userAgent.slice(0, 200)]);
  const token = await new SignJWT({ sid })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(String(userId))
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .sign(secretKey());
  return { token, expiresAt };
}

type SessionRow = {
  id: number;
  email: string;
  handle: string;
  name: string;
  role: Role;
  is_demo: boolean;
  email_verified_at: Date | null;
  expires_at: Date;
  last_used_at: Date;
};

// Short-lived cache so a burst of requests does not repeat the same session query.
const cache = new Map<string, { user: AuthUser; at: number }>();
// Track only active misses, not historical user/session epochs. Always released in finally.
const pendingReads = new Set<{ sessionId: string; userId: number; invalidated: boolean }>();

function invalidateSessions(matches: (sessionId: string, userId: number) => boolean): void {
  for (const [sid, entry] of cache) if (matches(sid, entry.user.id)) cache.delete(sid);
  for (const read of pendingReads) if (matches(read.sessionId, read.userId)) read.invalidated = true;
}

/**
 * Loads the user of a live session, or null when the session was revoked, has expired or belongs to a
 * deactivated account. A database failure is thrown (HTTP 503), never treated as "signed out".
 */
export async function sessionUser(sessionId: string, userId: number): Promise<AuthUser | null> {
  if (!SESSION_ID_RE.test(sessionId) || !Number.isSafeInteger(userId) || userId <= 0) return null;
  const hit = cache.get(sessionId);
  if (hit && hit.user.id === userId) {
    const now = Date.now();
    if (hit.user.sessionExpiresAt <= now) {
      cache.delete(sessionId);
      return null;
    }
    if (now - hit.at < CACHE_MS) return hit.user;
  }

  const read = { sessionId, userId, invalidated: false };
  pendingReads.add(read);
  try {
    for (;;) {
      read.invalidated = false;
      const row = await one<SessionRow>(
        `select u.id, u.email, u.handle, u.name, u.role, u.is_demo, u.email_verified_at, s.expires_at, s.last_used_at
           from sessions s join users u on u.id = s.user_id
          where s.id = $1 and s.user_id = $2 and s.revoked_at is null and s.expires_at > now() and u.is_active`,
        [sessionId, userId],
      );
      // A committed mutation overtook this query. Retry even an old null: invalidation is not logout.
      if (read.invalidated) continue;
      const now = Date.now();
      if (!row || row.expires_at.getTime() <= now || (cfg().employeeAuth.enabled && !employeeMayAuthenticate(row, cfg().employeeAuth.allowedDomains))) {
        if (cache.get(sessionId)?.user.id === userId) cache.delete(sessionId);
        return null;
      }
      if (now - row.last_used_at.getTime() > TOUCH_MS) {
        query('update sessions set last_used_at = now() where id = $1', [sessionId]).catch(() => undefined);
      }
      const user: AuthUser = {
        id: row.id,
        email: row.email,
        handle: row.handle,
        name: row.name,
        role: row.role,
        isDemo: row.is_demo,
        sessionId,
        sessionExpiresAt: row.expires_at.getTime(),
      };
      if (cache.size >= 5000) cache.clear(); // Capacity eviction is not an authorization change.
      cache.set(sessionId, { user, at: now });
      return user;
    }
  } finally {
    pendingReads.delete(read);
  }
}

/** Returns the signed-in user for a token, or null when the token is invalid, expired or revoked. */
export async function authenticate(token: string): Promise<AuthUser | null> {
  if (!token || token.length > 2048) return null;
  let userId: number;
  let sid: string;
  let verifiedKey: Uint8Array;
  try {
    verifiedKey = secretKey();
    const { payload } = await jwtVerify(token, verifiedKey, { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE });
    userId = Number(payload.sub);
    sid = typeof payload.sid === 'string' ? payload.sid : '';
  } catch {
    return null; // bad signature, wrong issuer or expired
  }
  const user = await sessionUser(sid, userId);
  // initTokens may have changed the signing key during either await; verify against the current key.
  return key === verifiedKey ? user : authenticate(token);
}

/** Forget cached sessions for a user (after a role change, deactivation, rename or sign-out). */
export function forgetUser(userId: number): void {
  invalidateSessions((_sid, id) => id === userId);
}

export function forgetAllSessions(): void {
  invalidateSessions(() => true);
}

export async function revokeSession(sessionId: string): Promise<void> {
  await query('update sessions set revoked_at = now() where id = $1 and revoked_at is null', [sessionId]);
  invalidateSessions((sid) => sid === sessionId);
}

/**
 * Revokes every session, optionally keeping the session that changed the password.
 * When using a transaction, hold the user's row lock and call forgetUser AFTER the commit.
 */
export async function revokeUserSessions(userId: number, exceptSessionId?: string, t: Db = db): Promise<void> {
  await t.query('update sessions set revoked_at = now() where user_id = $1 and revoked_at is null and ($2::uuid is null or id <> $2::uuid)', [
    userId,
    exceptSessionId ?? null,
  ]);
  if (t === db) forgetUser(userId);
}
