// Sign-up, sign-in, sign-out, the signed-in user's own profile and settings, and the first page load.
import { Router } from 'express';
import { z } from 'zod';
import type { AuthResponse, BootstrapResponse, FileTokenDto, MeResponse, PublicConfigResponse, SettingsResponse } from '../api.ts';
import { lockSessionUser } from '../auth/account-mutations.ts';
import { me, requireAuth } from '../auth/middleware.ts';
import { isCompanyEmail } from '../auth/employee-policy.ts';
import { dummyHash, hashPassword, needsRehash, PASSWORD_MAX, passwordProblem, verifyPassword } from '../auth/password.ts';
import { createSession, forgetUser, revokeSession, revokeUserSessions } from '../auth/tokens.ts';
import { cfg, hub, VERSION } from '../context.ts';
import { db, tx } from '../db.ts';
import { forbidden, h, HttpError, parse, unauthorized, zEmail, zLine } from '../http.ts';
import { limiter } from '../limits.ts';
import { channelDtosFor, membershipDtos, meDto, settingsDto, unreadNotifications, USER_COLUMNS, userById, userDto, type PublicUserRow } from '../services/dto.ts';
import { pendingCount } from '../services/scheduler.ts';
import { availableDemoLogins } from '../services/seed.ts';
import { announceUser, createUser } from '../services/users.ts';
import { checkVerificationOtp, completeEmailVerification, requestEmailVerification } from '../services/email-verification.ts';
import { fileTokenFor, limitsDto, workspaceDto } from './shared.ts';

const SIGNUP_LOCK = 727_402;
const invalidCredentials = () => new HttpError(401, 'invalid_credentials', 'That email and password do not match.');
const wrongPassword = () => new HttpError(400, 'wrong_password', 'Your current password is not correct.', { currentPassword: 'Your current password is not correct' });

function assertLoginEligible(row: PublicUserRow): void {
  if (cfg().employeeAuth.enabled) {
    if (row.is_demo || !isCompanyEmail(row.email, cfg().employeeAuth.allowedDomains)) throw invalidCredentials();
    if (row.is_active && !row.email_verified_at) throw new HttpError(403, 'email_verification_required', `Verify your company email before signing in. Request a verification ${cfg().employeeAuth.verificationMethod === 'otp' ? 'code' : 'link'} to choose your password.`);
  }
  if (!row.is_active) throw new HttpError(403, 'deactivated', 'This account has been deactivated. Ask a workspace admin for help.');
}

const zPassword = z.string({ error: 'Password is required' }).min(1, 'Password is required').max(PASSWORD_MAX, `Password must be at most ${PASSWORD_MAX} characters`);
const loginSchema = z.object({ email: zEmail, password: zPassword });
const signupSchema = z.object({ name: zLine('Name', 2, 60), email: zEmail, password: zPassword });
const employeeSignupSchema = z.object({ name: zLine('Name', 2, 60), email: zEmail });
const verificationSchema = z.object({ token: z.string().min(1).max(200), password: zPassword });
const otpCheckSchema = z.object({ email: zEmail, code: z.string().regex(/^[0-9]{6}$/, 'Enter the six-digit verification code.') });
const passwordSchema = z.object({ currentPassword: zPassword, newPassword: zPassword });
const profileSchema = z.object({ name: zLine('Name', 2, 60).optional(), title: zLine('Title', 0, 60).optional() });
const minutes = z.number({ error: 'must be a time of day' }).int().min(0).max(1439);
const settingsSchema = z.object({
  notifyMode: z.enum(['all', 'mentions'], { error: 'Choose "all" or "mentions"' }).optional(),
  dndEnabled: z.boolean().optional(),
  dndStart: minutes.optional(),
  dndEnd: minutes.optional(),
});

export function authRoutes(): Router {
  const r = Router();
  const loginLimit = limiter({ windowMs: 15 * 60_000, max: 10, failedOnly: true, message: 'Too many failed sign-in attempts. Please wait 15 minutes and try again.' });
  const signupLimit = limiter({ windowMs: 60 * 60_000, max: 10, message: 'Too many accounts were created from this network. Please try again in an hour.' });
  const passwordLimit = limiter({ windowMs: 15 * 60_000, max: 10, by: 'user', message: 'Too many attempts. Please wait 15 minutes and try again.' });
  const verificationSendLimit = limiter({ windowMs: 60 * 60_000, max: 10, message: 'Too many verification requests. Please try again later.' });
  const verificationCompleteLimit = limiter({ windowMs: 15 * 60_000, max: 20, message: 'Too many verification attempts. Please try again later.' });
  const verificationOtpLimit = limiter({ windowMs: 15 * 60_000, max: 20, message: 'Too many verification attempts. Please wait 15 minutes and try again.' });

  r.get(
    '/config',
    h(async (_req, res) => {
      const body: PublicConfigResponse = { workspace: workspaceDto(), demoLogins: cfg().demoMode ? await availableDemoLogins() : [], version: VERSION };
      res.json(body);
    }),
  );

  r.post(
    '/auth/signup',
    signupLimit,
    h(async (req, res) => {
      if (!cfg().allowSignup) throw forbidden('Sign-up is turned off for this workspace. Ask an admin to create your account.');
      if (cfg().employeeAuth.enabled) {
        const input = parse(employeeSignupSchema, req.body);
        res.status(202).json(await requestEmailVerification(input.email, input.name));
        return;
      }
      const input = parse(signupSchema, req.body);
      const problem = passwordProblem(input.password);
      if (problem) throw new HttpError(400, 'validation', problem, { password: problem });
      const passwordHash = await hashPassword(input.password);
      const { created, session } = await tx(async (t) => {
        // One sign-up at a time, so "the first account becomes the admin" cannot happen twice.
        await t.query('select pg_advisory_xact_lock($1)', [SIGNUP_LOCK]);
        const first = !(await t.one('select 1 from users limit 1'));
        const created = await createUser(t, { name: input.name, email: input.email, password: '', passwordHash, role: first ? 'admin' : 'member' });
        // The inserted user is locked until commit: a reset cannot precede this session's creation.
        const session = await createSession(created.user.id, req.get('user-agent') ?? '', t);
        return { created, session };
      });
      await announceUser(created);
      const body: AuthResponse = { token: session.token, expiresAt: session.expiresAt.toISOString(), user: meDto(created.user) };
      res.status(201).json(body);
    }),
  );

  r.post('/auth/verification/resend', verificationSendLimit, h(async (req, res) => {
    const input = parse(z.object({ email: zEmail }), req.body);
    res.status(202).json(await requestEmailVerification(input.email));
  }));

  r.post('/auth/verification/otp/check', verificationOtpLimit, h(async (req, res) => {
    const input = parse(otpCheckSchema, req.body);
    res.json(await checkVerificationOtp(input.email, input.code));
  }));

  r.post('/auth/verification/complete', verificationCompleteLimit, h(async (req, res) => {
    const input = parse(verificationSchema, req.body);
    const problem = passwordProblem(input.password);
    if (problem) throw new HttpError(400, 'validation', problem, { password: problem });
    res.json(await completeEmailVerification(input.token, input.password));
  }));

  r.post(
    '/auth/login',
    loginLimit,
    h(async (req, res) => {
      const input = parse(loginSchema, req.body);
      const row = await db.one<PublicUserRow & { password_hash: string }>(`select ${USER_COLUMNS}, password_hash from users where email = $1`, [input.email]);
      // An unknown email is checked against a dummy hash so it takes as long as a wrong password.
      const ok = await verifyPassword(input.password, row?.password_hash ?? (await dummyHash()));
      if (!row || !ok) throw invalidCredentials();
      assertLoginEligible(row);
      // Scrypt stays outside locks; the checked hash must still be current when the session commits.
      const rehash = !row.is_demo && needsRehash(row.password_hash) ? await hashPassword(input.password) : null;
      const { current, session } = await tx(async (t) => {
        await t.query('set transaction isolation level read committed');
        const current = await t.one<PublicUserRow & { password_hash: string }>(`select ${USER_COLUMNS}, password_hash from users where id = $1 for update`, [row.id]);
        if (!current || current.email !== row.email || current.password_hash !== row.password_hash) throw invalidCredentials();
        assertLoginEligible(current);
        if (rehash && !current.is_demo) {
          await t.query('update users set password_hash = $2 where id = $1 and password_hash = $3', [current.id, rehash, row.password_hash]);
        }
        const session = await createSession(current.id, req.get('user-agent') ?? '', t);
        return { current, session };
      });
      const body: AuthResponse = { token: session.token, expiresAt: session.expiresAt.toISOString(), user: meDto(current) };
      res.json(body);
    }),
  );

  r.post(
    '/auth/logout',
    requireAuth,
    h(async (req, res) => {
      const user = me(req);
      await revokeSession(user.sessionId);
      hub().disconnectSession(user.sessionId);
      res.status(204).end();
    }),
  );

  r.post(
    '/auth/password',
    requireAuth,
    passwordLimit,
    h(async (req, res) => {
      const user = me(req);
      if (user.isDemo) throw forbidden('This is a shared demo login, so its password cannot be changed.');
      const input = parse(passwordSchema, req.body);
      const problem = passwordProblem(input.newPassword);
      if (problem) throw new HttpError(400, 'validation', problem, { newPassword: problem });
      const row = await db.one<{ password_hash: string }>('select password_hash from users where id = $1', [user.id]);
      if (!row || !(await verifyPassword(input.currentPassword, row.password_hash))) {
        throw wrongPassword();
      }
      if (input.currentPassword === input.newPassword) throw new HttpError(400, 'validation', 'Choose a new password that is different from the current one.', { newPassword: 'Choose a different password' });
      const passwordHash = await hashPassword(input.newPassword);
      await tx(async (t) => {
        await t.query('set transaction isolation level read committed');
        const current = await lockSessionUser(t, user);
        if (current.is_demo) throw forbidden('This is a shared demo login, so its password cannot be changed.');
        if (current.password_hash !== row.password_hash) throw wrongPassword();
        await t.query('update users set password_hash = $2 where id = $1', [user.id, passwordHash]);
        // Every other device is signed out atomically; tabs sharing this session stay signed in.
        await revokeUserSessions(user.id, user.sessionId, t);
      });
      forgetUser(user.id);
      hub().disconnectUser(user.id, user.sessionId);
      res.status(204).end();
    }),
  );

  r.get(
    '/auth/me',
    requireAuth,
    h(async (req, res) => {
      const row = await userById(db, me(req).id);
      if (!row) throw unauthorized();
      const body: MeResponse = { user: meDto(row) };
      res.json(body);
    }),
  );

  /** Everything the app needs for its first screen, in one request. */
  r.get(
    '/bootstrap',
    requireAuth,
    h(async (req, res) => {
      const user = me(req);
      const [row, users, channels, memberships, saved, notificationsUnread, scheduledPending] = await Promise.all([
        userById(db, user.id),
        db.many<PublicUserRow>(`select ${USER_COLUMNS} from users order by name, id`),
        channelDtosFor(db, user.id),
        membershipDtos(db, user.id),
        db.many<{ message_id: number }>('select message_id from saved_messages where user_id = $1', [user.id]),
        unreadNotifications(db, user.id),
        pendingCount(user.id),
      ]);
      if (!row) throw unauthorized();
      const body: BootstrapResponse = {
        me: meDto(row),
        workspace: workspaceDto(),
        users: users.map(userDto),
        channels,
        memberships,
        online: hub().onlineUserIds(),
        savedIds: saved.map((s) => s.message_id),
        notificationsUnread,
        scheduledPending,
        limits: limitsDto(),
        fileToken: fileTokenFor(user),
        serverTime: new Date().toISOString(),
      };
      res.json(body);
    }),
  );

  /** A fresh token for file links (they last one to two hours). */
  r.get(
    '/files/token',
    requireAuth,
    h(async (req, res) => {
      const body: FileTokenDto = fileTokenFor(me(req));
      res.json(body);
    }),
  );

  r.patch(
    '/me',
    requireAuth,
    h(async (req, res) => {
      const user = me(req);
      const input = parse(profileSchema, req.body);
      if (user.isDemo) throw forbidden('This is a shared demo login, so its profile cannot be changed. Create your own account to try this.');
      const row = await db.one<PublicUserRow>(`update users set name = coalesce($2, name), title = coalesce($3, title) where id = $1 returning ${USER_COLUMNS}`, [
        user.id,
        input.name ?? null,
        input.title ?? null,
      ]);
      if (!row) throw unauthorized();
      forgetUser(user.id);
      hub().refreshUser(user.id, { name: row.name });
      hub().broadcast({ t: 'user.updated', user: userDto(row) });
      const body: MeResponse = { user: meDto(row) };
      res.json(body);
    }),
  );

  /** Notification settings: mention-only mode and do-not-disturb hours. */
  r.put(
    '/me/settings',
    requireAuth,
    h(async (req, res) => {
      const user = me(req);
      const input = parse(settingsSchema, req.body);
      const row = await db.one<PublicUserRow>(
        `update users set notify_mode = coalesce($2, notify_mode), dnd_enabled = coalesce($3, dnd_enabled),
                dnd_start = coalesce($4, dnd_start), dnd_end = coalesce($5, dnd_end)
          where id = $1 returning ${USER_COLUMNS}`,
        [user.id, input.notifyMode ?? null, input.dndEnabled ?? null, input.dndStart ?? null, input.dndEnd ?? null],
      );
      if (!row) throw unauthorized();
      const settings = settingsDto(row);
      hub().sendToUser(user.id, { t: 'settings.updated', settings });
      const body: SettingsResponse = { settings };
      res.json(body);
    }),
  );

  return r;
}
