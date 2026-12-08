// Authorization for account writes must be checked under locks, not from the middleware cache.
import { cfg } from '../context.ts';
import type { Db } from '../db.ts';
import { forbidden, unauthorized } from '../http.ts';
import { USER_COLUMNS } from '../services/dto.ts';
import type { AuthUser, UserRow } from '../types.ts';
import { employeeMayAuthenticate } from './employee-policy.ts';
import { mayAdminister } from './role-policy.ts';

const ACCOUNT_MUTATION_LOCK = 727_408;
type Eligibility = Pick<UserRow, 'is_active' | 'is_demo' | 'email' | 'email_verified_at'>;

export function accountMayAuthenticate(user: Eligibility): boolean {
  return user.is_active && (!cfg().employeeAuth.enabled || employeeMayAuthenticate(user, cfg().employeeAuth.allowedDomains));
}

/** Lock the user before its session, matching login, password changes and admin resets. */
export async function lockSessionUser(t: Db, actor: AuthUser): Promise<UserRow> {
  const user = await t.one<UserRow>(`select ${USER_COLUMNS}, password_hash from users where id = $1 for update`, [actor.id]);
  if (!user || !accountMayAuthenticate(user)) throw unauthorized('Your session has ended. Please sign in again.');
  // A separate, uncached statement sees revocations committed while the user lock was awaited.
  const session = await t.one<{ expires_at: Date }>(
    'select expires_at from sessions where id = $1 and user_id = $2 and revoked_at is null for update',
    [actor.sessionId, actor.id],
  );
  if (!session || session.expires_at.getTime() <= Date.now()) throw unauthorized('Your session has ended. Please sign in again.');
  return user;
}

/** Must be the FIRST operation in an admin account transaction, before any actor/target row lock. */
export async function lockAdminMutation(t: Db, actor: AuthUser): Promise<Pick<UserRow, 'id' | 'name'>> {
  // Each statement needs a fresh snapshot after an advisory-lock wait, even with a stronger DB default.
  await t.query('set transaction isolation level read committed');
  await t.query('select pg_advisory_xact_lock($1)', [ACCOUNT_MUTATION_LOCK]);
  const current = await lockSessionUser(t, actor);
  if (!mayAdminister(current.role)) throw forbidden('Only workspace admins can do that.');
  // Audit identity comes from this locked row, never the middleware's cached name or request body.
  return { id: current.id, name: current.name };
}
