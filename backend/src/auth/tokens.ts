// JWT sessions. Each sign-in creates a row in `sessions`; the token carries that row's id.
// Every request checks the row, so sign-out, deactivation and password changes take effect at once.
import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { cfg } from '../context.ts';
import { employeeMayAuthenticate } from './employee-policy.ts';
import { one, query } from '../db.ts';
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
  cache.clear();
}

function secretKey(): Uint8Array {
  if (!key) throw new Error('Tokens are not initialised');
  return key;
}

export async function createSession(userId: number, userAgent: string): Promise<{ token: string; expiresAt: Date }> {
  const sid = randomUUID();
  const expiresAt = new Date(Date.now() + sessionDays * 86_400_000);
  await query('insert into sessions (id, user_id, expires_at, user_agent) values ($1, $2, $3, $4)', [sid, userId, expiresAt, userAgent.slice(0, 200)]);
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

/**
 * Loads the user of a live session, or null when the session was revoked, has expired or belongs to a
 * deactivated account. A database failure is thrown (HTTP 503), never treated as "signed out".
 */
export async function sessionUser(sessionId: string, userId: number): Promise<AuthUser | null> {
  if (!SESSION_ID_RE.test(sessionId) || !Number.isSafeInteger(userId) || userId <= 0) return null;
  const hit = cache.get(sessionId);
  if (hit && Date.now() - hit.at < CACHE_MS && hit.user.id === userId) return hit.user;

  const row = await one<SessionRow>(
    `select u.id, u.email, u.handle, u.name, u.role, u.is_demo, u.email_verified_at, s.expires_at, s.last_used_at
       from sessions s join users u on u.id = s.user_id
      where s.id = $1 and s.user_id = $2 and s.revoked_at is null and s.expires_at > now() and u.is_active`,
    [sessionId, userId],
  );
  if (!row || (cfg().employeeAuth.enabled && !employeeMayAuthenticate(row, cfg().employeeAuth.allowedDomains))) {
    cache.delete(sessionId);
    return null;
  }
  if (Date.now() - row.last_used_at.getTime() > TOUCH_MS) {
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
  if (cache.size > 5000) cache.clear();
  cache.set(sessionId, { user, at: Date.now() });
  return user;
}

/** Returns the signed-in user for a token, or null when the token is invalid, expired or revoked. */
export async function authenticate(token: string): Promise<AuthUser | null> {
  if (!token || token.length > 2048) return null;
  let userId: number;
  let sid: string;
  try {
    const { payload } = await jwtVerify(token, secretKey(), { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE });
    userId = Number(payload.sub);
    sid = typeof payload.sid === 'string' ? payload.sid : '';
  } catch {
    return null; // bad signature, wrong issuer or expired
  }
  return sessionUser(sid, userId);
}

/** Forget cached sessions for a user (after a role change, deactivation, rename or sign-out). */
export function forgetUser(userId: number): void {
  for (const [sid, entry] of cache) if (entry.user.id === userId) cache.delete(sid);
}

export function forgetAllSessions(): void {
  cache.clear();
}

export async function revokeSession(sessionId: string): Promise<void> {
  cache.delete(sessionId);
  await query('update sessions set revoked_at = now() where id = $1 and revoked_at is null', [sessionId]);
}

/** Revokes every session of a user, optionally keeping one (the session that changed the password). */
export async function revokeUserSessions(userId: number, exceptSessionId?: string): Promise<void> {
  forgetUser(userId);
  await query('update sessions set revoked_at = now() where user_id = $1 and revoked_at is null and ($2::uuid is null or id <> $2::uuid)', [
    userId,
    exceptSessionId ?? null,
  ]);
}
