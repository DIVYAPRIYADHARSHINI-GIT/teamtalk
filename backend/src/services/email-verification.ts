// Company-email registration. No usable session/account is issued before mailbox proof.
// Password selection happens AFTER the email link is received, preventing an attacker from
// pre-registering somebody else's mailbox with an attacker-chosen password.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { EmailVerificationResponse, EmailVerifiedResponse } from '../api.ts';
import { isCompanyEmail } from '../auth/employee-policy.ts';
import { hashPassword } from '../auth/password.ts';
import { forgetUser } from '../auth/tokens.ts';
import { cfg, hub } from '../context.ts';
import { db, tx, type Db } from '../db.ts';
import { forbidden, HttpError } from '../http.ts';
import { USER_COLUMNS, userDto, type PublicUserRow } from './dto.ts';
import { announceUser, createUser } from './users.ts';
import { sendVerificationMail } from './verification-mail.ts';

const LOCK = 727_405;
const DELIVERY_LOCK = 727_406;
const BOOTSTRAP_LOCK = 727_407;
const EXPIRES_MINUTES = 30;
const RESPONSE: EmailVerificationResponse = {
  verificationRequired: true,
  message: 'If this work email is eligible, a verification link will arrive shortly. If you already verified your account, sign in instead. Check your inbox and spam folder. New requests are limited to protect your mailbox.',
};
const normalize = (email: string) => email.trim().toLowerCase();
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const invalidLink = () => new HttpError(400, 'invalid_verification', 'This verification link is invalid, expired, or already used. Request a new link.');
async function lockEmail(t: Db, email: string): Promise<void> {
  await t.query('select pg_advisory_xact_lock($1, hashtext($2))', [LOCK, email]);
}
function requireEmployeeMode(): void {
  if (!cfg().employeeAuth.enabled) throw new HttpError(404, 'not_found', 'Email verification is not enabled for this workspace.');
}
export function assertCompanyEmail(email: string): void {
  if (!isCompanyEmail(email, cfg().employeeAuth.allowedDomains)) {
    throw new HttpError(400, 'company_email_required', 'Use an approved company email address.', { email: 'Use an email address in an approved company domain.' });
  }
}

type VerificationRow = {
  id: string; email: string; name: string; token_hash: string; expires_at: Date; used_at: Date | null; sent_at: Date | null;
};

export async function requestEmailVerification(rawEmail: string, suppliedName?: string): Promise<EmailVerificationResponse> {
  requireEmployeeMode();
  const email = normalize(rawEmail);
  assertCompanyEmail(email);
  const prepared = await tx(async (t) => {
    // A durable global reservation keeps simultaneous requests under the free email budget.
    await t.query('select pg_advisory_xact_lock($1)', [DELIVERY_LOCK]);
    await lockEmail(t, email);
    const existing = await t.one<PublicUserRow>(`select ${USER_COLUMNS} from users where email = $1`, [email]);
    if (existing && (existing.is_demo || !existing.is_active || existing.email_verified_at)) return null;
    if (!existing && !cfg().allowSignup) return null;
    const last = await t.one<{ name: string; recent: boolean }>(
      `select name, created_at > now() - interval '60 seconds' as recent from email_verifications where email = $1 order by created_at desc limit 1`, [email]);
    if (last?.recent) return null; // Same generic answer: no account/enrollment oracle.
    const name = existing?.name ?? suppliedName?.trim() ?? last?.name;
    if (!name || name.length < 2 || name.length > 60) return null;
    const counts = await t.one<{ global_count: number; email_count: number }>(
      `select count(*)::int as global_count, count(*) filter (where email = $1 and created_at > now() - interval '1 hour')::int as email_count
         from email_verifications where created_at > now() - interval '24 hours'`, [email]);
    if ((counts?.email_count ?? 0) >= 5) return null;
    if ((counts?.global_count ?? 0) >= cfg().employeeAuth.emailsPerDay) throw new HttpError(429, 'email_quota', 'Verification email is temporarily at its daily limit. Please try again later; no account has been activated.');
    const token = randomBytes(32).toString('base64url');
    const id = randomUUID();
    await t.query(`insert into email_verifications(id, email, name, token_hash, expires_at) values($1, $2, $3, $4, now() + interval '30 minutes')`, [id, email, name, digest(token)]);
    return { id, token, name };
  });
  if (!prepared) return { ...RESPONSE };
  const link = new URL('/verify-email', cfg().employeeAuth.publicAppUrl);
  link.hash = `token=${prepared.token}`; // Fragment is not sent to the static host or Referer header.
  try {
    await sendVerificationMail({ to: email, name: prepared.name, link: link.href, expiresMinutes: EXPIRES_MINUTES, requestId: prepared.id });
    await db.query('update email_verifications set sent_at = now() where id = $1', [prepared.id]);
  } catch {
    // Keep the reservation to enforce the quota/cooldown, but a delivery not confirmed is unusable.
    await db.query('update email_verifications set used_at = now() where id = $1 and used_at is null', [prepared.id]).catch(() => undefined);
    throw new HttpError(503, 'verification_email_unavailable', 'The verification email could not be sent. Please try again later. No account has been activated.');
  }
  return { ...RESPONSE };
}

export async function completeEmailVerification(token: string, password: string): Promise<EmailVerifiedResponse> {
  requireEmployeeMode();
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw invalidLink();
  const hash = digest(token);
  const candidate = await db.one<VerificationRow>('select * from email_verifications where token_hash = $1', [hash]);
  if (!candidate || !candidate.sent_at || candidate.used_at || candidate.expires_at.getTime() <= Date.now()) throw invalidLink();
  if (!isCompanyEmail(candidate.email, cfg().employeeAuth.allowedDomains)) throw invalidLink();
  const passwordHash = await hashPassword(password);
  const activated = await tx(async (t) => {
    await lockEmail(t, candidate.email);
    const entry = await t.one<VerificationRow>('select * from email_verifications where token_hash = $1 and used_at is null and sent_at is not null and expires_at > now() for update', [hash]);
    if (!entry || entry.email !== candidate.email || !isCompanyEmail(entry.email, cfg().employeeAuth.allowedDomains)) throw invalidLink();
    const existing = await t.one<PublicUserRow>(`select ${USER_COLUMNS} from users where email = $1 for update`, [entry.email]);
    if (existing && (existing.is_demo || !existing.is_active || existing.email_verified_at)) throw invalidLink();
    if (!existing && !cfg().allowSignup) throw forbidden('New account registration is currently closed.');
    const created = existing ? { user: existing, joined: [] as number[] } : await createUser(t, { name: entry.name, email: entry.email, password: '', passwordHash, role: 'member' });
    // Never trust an old unverified account's pre-existing role: only this explicit mailbox may
    // claim initial admin, once. Later promotions are made by an authenticated admin.
    let role: 'admin' | 'member' = 'member';
    if (entry.email === cfg().employeeAuth.initialAdminEmail) {
      await t.query('select pg_advisory_xact_lock($1)', [BOOTSTRAP_LOCK]);
      const claim = await t.one<{ user_id: number }>(`insert into employee_auth_bootstrap(singleton,email,user_id) values(true,$1,$2) on conflict(singleton) do nothing returning user_id`, [entry.email, created.user.id]);
      if (claim) role = 'admin';
    }
    const user = await t.one<PublicUserRow>(`update users set email_verified_at = now(), password_hash = $2, role = $3 where id = $1 returning ${USER_COLUMNS}`, [created.user.id, passwordHash, role]);
    if (!user) throw invalidLink();
    await t.query('update email_verifications set used_at = now() where email = $1 and used_at is null', [entry.email]);
    // A session acquired before mailbox ownership was checked must NEVER become valid afterwards.
    await t.query('update sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [user.id]);
    return { user, joined: created.joined, isNew: !existing };
  });
  forgetUser(activated.user.id);
  hub().disconnectUser(activated.user.id);
  if (activated.isNew) await announceUser(activated);
  else hub().broadcast({ t: 'user.updated', user: userDto(activated.user) });
  // No automatic session: the mailbox owner explicitly signs in with the password they just chose.
  return { verified: true, message: 'Your work email is verified. Sign in with your email and the password you just chose.' };
}

/** Enabling employee mode removes PUBLIC/demo access without removing any stored conversations. */
export async function enforceEmployeeAccess(): Promise<void> {
  if (!cfg().employeeAuth.enabled) {
    if (await db.one('select 1 from employee_auth_policy where singleton')) throw new Error('Employee authentication was already enabled for this database. Configure EMPLOYEE_AUTH=true; reopening it as a public demo is refused.');
    return;
  }
  await tx(async (t) => {
    await t.query('insert into employee_auth_policy(singleton) values(true) on conflict(singleton) do nothing');
    await t.query(`update users set is_active = false where is_active and (is_demo or not (split_part(email, '@', 2) = any($1::text[])))`, [cfg().employeeAuth.allowedDomains]);
    await t.query(`update sessions s set revoked_at = now() from users u where s.user_id = u.id and s.revoked_at is null and (not u.is_active or u.is_demo or u.email_verified_at is null)`);
  });
}
