// Admin panel: role permissions, account-management audit, members, channels, export and demo reset.
import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { AdminChannelDto, AdminChannelResponse, AdminChannelsResponse, AdminOverviewDto, AdminUserDto, AdminUserResponse, AdminUsersResponse, CreatedUserResponse, PasswordResetResponse } from '../api.ts';
import { accountMayAuthenticate, lockAdminMutation } from '../auth/account-mutations.ts';
import { me, requireAdmin, requireAuth } from '../auth/middleware.ts';
import { employeeMayAuthenticate } from '../auth/employee-policy.ts';
import { hashPassword } from '../auth/password.ts';
import { mayAdminister, permissionOverview } from '../auth/role-policy.ts';
import { forgetAllSessions, forgetUser, revokeUserSessions } from '../auth/tokens.ts';
import { cfg, getCtx, hub, VERSION } from '../context.ts';
import { db, tx, type Db } from '../db.ts';
import { badRequest, forbidden, h, notFound, paramId, parse, zDate, zEmail, zLine } from '../http.ts';
import { limiter } from '../limits.ts';
import { audienceOf, channelById, withContentActor } from '../services/access.ts';
import { adminAuditQuerySchema, listAdminAccountAudit, recordAdminAccountAudit } from '../services/admin-audit.ts';
import { setArchived } from '../services/channels.ts';
import { CHANNEL_DTO_COLUMNS, channelDto, memberCount, USER_COLUMNS, userDto, type ChannelDtoRow, type PublicUserRow } from '../services/dto.ts';
import { exportChannel, isTimeZone } from '../services/export.ts';
import { queueLinkPreviews } from '../services/previews.ts';
import { rearmScheduler } from '../services/scheduler.ts';
import { resetDemo } from '../services/seed.ts';
import { announceUser, createUser, maskEmail, temporaryPassword } from '../services/users.ts';
import type { AuthUser } from '../types.ts';

const DEMO_LOCKED = 'This is a shared demo login, so it cannot be changed.';

const createSchema = z.object({ name: zLine('Name', 2, 60), email: zEmail, role: z.enum(['admin', 'member'], { error: 'Choose a role' }), title: zLine('Title', 0, 60).optional() });
const updateSchema = z.object({ name: zLine('Name', 2, 60).optional(), title: zLine('Title', 0, 60).optional(), role: z.enum(['admin', 'member']).optional(), isActive: z.boolean().optional() });
const exportSchema = z.object({
  format: z.enum(['csv', 'pdf'], { error: 'Choose CSV or PDF' }),
  from: zDate.optional(),
  to: zDate.optional(),
  tz: z.string().max(60).optional(),
});

type AdminUserRow = PublicUserRow & { message_count: number };

function adminUserDto(row: AdminUserRow): AdminUserDto {
  // The demo admin login is public, so real people's email addresses are hidden while demo mode is on.
  const email = cfg().demoMode && !row.is_demo ? maskEmail(row.email) : row.email;
  return { ...userDto(row), email, createdAt: row.created_at.toISOString(), messageCount: row.message_count };
}

const ADMIN_USER_SELECT = `select ${USER_COLUMNS}, (select count(*) from messages m where m.user_id = users.id and m.kind <> 'system' and m.deleted_at is null) as message_count from users`;

async function adminUser(id: number): Promise<AdminUserDto> {
  const row = await db.one<AdminUserRow>(`${ADMIN_USER_SELECT} where id = $1`, [id]);
  if (!row) throw notFound('That person does not exist.');
  return adminUserDto(row);
}

/** Bounded reads revalidate current admin/session eligibility under the existing account gate. */
function withAdminRead<R>(user: AuthUser, read: (t: Db, actor: AuthUser) => Promise<R>): Promise<R> {
  return withContentActor(user, async (t, actor) => {
    if (!mayAdminister(actor.role)) throw forbidden('Only workspace admins can do that.');
    return read(t, actor);
  });
}

type AdminChannelRow = ChannelDtoRow & { kind: 'channel'; name: string; message_count: number; file_count: number; is_member: boolean };

/** ACL and metadata use one statement snapshot; the restricted branch is an explicit allowlist. */
async function readAdminChannels(t: Db, userId: number, channelId?: number): Promise<AdminChannelDto[]> {
  const rows = await t.many<AdminChannelRow>(
    `select ${CHANNEL_DTO_COLUMNS},
            (select count(*) from messages m where m.channel_id = c.id and m.kind <> 'system' and m.deleted_at is null) as message_count,
            (select count(*) from files f where f.channel_id = c.id and f.message_id is not null) as file_count,
            exists (select 1 from channel_members me where me.channel_id = c.id and me.user_id = $1) as is_member
       from channels c where c.kind = 'channel' and ($2::bigint is null or c.id = $2)
      order by (c.archived_at is not null), lower(c.name)`,
    [userId, channelId ?? null],
  );
  return rows.map((row): AdminChannelDto => {
    if (row.visibility === 'private' && !row.is_member) {
      return {
        id: row.id, kind: row.kind, name: row.name, visibility: 'private', isDefault: row.is_default,
        archivedAt: row.archived_at?.toISOString() ?? null, canRead: false,
      };
    }
    return { ...channelDto(row), kind: row.kind, name: row.name, messageCount: row.message_count, fileCount: row.file_count, canRead: true };
  });
}

async function archiveAdminChannel(user: AuthUser, id: number, archived: boolean): Promise<AdminChannelDto> {
  // The shared service retains its regular ChannelResponse contract and reader-only live audience.
  // Never serialize its full DTO here: rebuild the management response with current membership.
  await setArchived(user, id, archived, true);
  return withAdminRead(user, async (t, actor) => {
    const [channel] = await readAdminChannels(t, actor.id, id);
    if (!channel) throw notFound('That channel does not exist.');
    return channel;
  });
}

export function adminRoutes(): Router {
  const r = Router();
  r.use(requireAuth, requireAdmin);
  const exportLimit = limiter({ windowMs: 10 * 60_000, max: 20, by: 'user', message: 'Too many exports in a short time. Please wait a few minutes and try again.' });
  const resetLimit = limiter({ windowMs: 60 * 60_000, max: 6, message: 'The demo was reset several times recently. Please try again later.' });

  r.get('/permissions', h(async (req, res) => {
    res.json(await withAdminRead(me(req), async () => permissionOverview({ employeeAuth: cfg().employeeAuth.enabled, demoMode: cfg().demoMode })));
  }));

  // Read-only API. Events are appended only within successful admin account transactions below.
  r.get('/audit', h(async (req, res) => {
    res.json(await withAdminRead(me(req), (t) => listAdminAccountAudit(parse(adminAuditQuerySchema, req.query), t)));
  }));

  r.get(
    '/overview',
    h(async (req, res) => {
      const row = await db.one<{ users: number; active: number; admins: number; channels: number; archived: number; messages: number; files: number; bytes: number }>(
        `select (select count(*) from users) as users,
                (select count(*) from users where is_active) as active,
                (select count(*) from users where is_active and role = 'admin') as admins,
                (select count(*) from channels where kind = 'channel') as channels,
                (select count(*) from channels where kind = 'channel' and archived_at is not null) as archived,
                (select count(*) from messages where kind <> 'system' and deleted_at is null) as messages,
                (select count(*) from files where message_id is not null) as files,
                (select coalesce(sum(size), 0)::bigint from files) as bytes`,
      );
      const body: AdminOverviewDto = {
        users: { total: row?.users ?? 0, active: row?.active ?? 0, admins: row?.admins ?? 0 },
        channels: { total: row?.channels ?? 0, archived: row?.archived ?? 0 },
        messages: row?.messages ?? 0,
        files: { count: row?.files ?? 0, bytes: row?.bytes ?? 0, limitBytes: cfg().storageLimitBytes },
        online: hub().onlineUserIds().length,
        demoMode: cfg().demoMode,
        version: VERSION,
        startedAt: getCtx().startedAt.toISOString(),
        clientIp: req.ip ?? '',
      };
      res.json(body);
    }),
  );

  // ---- members and roles -----------------------------------------------------------

  r.get(
    '/users',
    h(async (_req, res) => {
      const rows = await db.many<AdminUserRow>(`${ADMIN_USER_SELECT} order by is_active desc, lower(name), id`);
      const body: AdminUsersResponse = { users: rows.map(adminUserDto) };
      res.json(body);
    }),
  );

  /** Creates an account with a temporary password that is shown to the admin once. */
  r.post(
    '/users',
    h(async (req, res) => {
      if (cfg().employeeAuth.enabled) throw forbidden('Employees must register and verify their own company mailbox before joining.');
      const input = parse(createSchema, req.body);
      const password = temporaryPassword(randomBytes);
      const passwordHash = await hashPassword(password);
      const created = await tx(async (t) => {
        const actor = await lockAdminMutation(t, me(req));
        const result = await createUser(t, { name: input.name, email: input.email, password: '', passwordHash, role: input.role, title: input.title });
        await recordAdminAccountAudit(t, actor, result.user, { action: 'account.created' });
        return result;
      });
      await announceUser(created);
      const body: CreatedUserResponse = { user: await adminUser(created.user.id), temporaryPassword: password };
      res.status(201).json(body);
    }),
  );

  /** Changes a person's name, title, role or status. */
  r.patch(
    '/users/:id',
    h(async (req, res) => {
      const admin = me(req);
      const id = paramId(req, 'id');
      const input = parse(updateSchema, req.body);
      const result = await tx(async (t) => {
        const actor = await lockAdminMutation(t, admin);
        const current = await t.one<PublicUserRow>(`select ${USER_COLUMNS} from users where id = $1 for update`, [id]);
        if (!current) throw notFound('That person does not exist.');
        const roleChange = input.role !== undefined && input.role !== current.role;
        const statusChange = input.isActive !== undefined && input.isActive !== current.is_active;
        const fields: ('name' | 'title')[] = [];
        if (input.name !== undefined && input.name !== current.name) fields.push('name');
        if (input.title !== undefined && input.title !== current.title) fields.push('title');
        if (cfg().employeeAuth.enabled && ((roleChange && input.role === 'admin') || (statusChange && input.isActive === true)) && !employeeMayAuthenticate(current, cfg().employeeAuth.allowedDomains)) {
          throw forbidden('Only a verified employee account can be activated or promoted.');
        }
        if (current.is_demo && (roleChange || statusChange || input.name !== undefined || input.title !== undefined)) throw forbidden(DEMO_LOCKED);
        if (id === admin.id && roleChange) throw forbidden('You cannot change your own role. Ask another admin.');
        if (id === admin.id && statusChange) throw forbidden('You cannot deactivate your own account.');
        const losesAdmin = current.role === 'admin' && accountMayAuthenticate(current) && ((roleChange && input.role === 'member') || (statusChange && input.isActive === false));
        if (losesAdmin) {
          // The mutation lock serializes removals; do not acquire a conflicting set of admin row locks.
          const admins = await t.many<PublicUserRow>(`select ${USER_COLUMNS} from users where role = 'admin' and is_active`);
          if (admins.filter(accountMayAuthenticate).length <= 1) throw forbidden('A workspace needs at least one admin. Make someone else an admin first.');
        }
        // No-op requests must not rewrite a row, revoke sessions, announce changes or add audit events.
        if (!roleChange && !statusChange && fields.length === 0) return null;
        const updated = await t.one<PublicUserRow>(
          `update users set name = coalesce($2, name), title = coalesce($3, title), role = coalesce($4, role), is_active = coalesce($5, is_active)
            where id = $1 returning ${USER_COLUMNS}`,
          [id, input.name ?? null, input.title ?? null, input.role ?? null, input.isActive ?? null],
        );
        if (!updated) throw notFound('That person does not exist.');
        if (!updated.is_active) await revokeUserSessions(id, undefined, t);
        const channels = statusChange ? (await t.many<{ channel_id: number }>(`select cm.channel_id from channel_members cm join channels c on c.id = cm.channel_id where cm.user_id = $1 and c.kind = 'channel'`, [id])).map((c) => c.channel_id) : [];
        if (statusChange && !updated.is_active) await t.query(`update scheduled_messages set status = 'failed', error = 'Your account was deactivated before this message was due.', updated_at = now() where user_id = $1 and status = 'pending'`, [id]);
        // A mixed PATCH yields one event per actual category of change, all in the SAME transaction.
        if (roleChange) await recordAdminAccountAudit(t, actor, updated, { action: 'account.role_changed', from: current.role, to: updated.role });
        if (statusChange) await recordAdminAccountAudit(t, actor, updated, { action: updated.is_active ? 'account.activated' : 'account.deactivated', from: current.is_active, to: updated.is_active });
        if (fields.length) await recordAdminAccountAudit(t, actor, updated, { action: 'account.profile_changed', fields });
        return { updated, statusChange, channels };
      });

      if (!result) {
        const body: AdminUserResponse = { user: await adminUser(id) };
        res.json(body);
        return;
      }
      const { updated } = result;
      forgetUser(id);
      const send = hub();
      if (!updated.is_active) {
        send.disconnectUser(id);
        rearmScheduler();
      } else {
        send.refreshUser(id, { name: updated.name, role: updated.role });
      }
      send.broadcast({ t: 'user.updated', user: userDto(updated) });
      // Member counts only include active accounts, so they change when someone is deactivated or restored.
      for (const channelId of result.channels) {
        const count = await memberCount(db, channelId);
        const channel = await channelById(db, channelId);
        if (!channel) continue;
        send.toAudience(await audienceOf(db, channel), updated.is_active ? { t: 'member.joined', channelId, userId: id, memberCount: count } : { t: 'member.left', channelId, userId: id, memberCount: count });
      }
      const body: AdminUserResponse = { user: await adminUser(id) };
      res.json(body);
    }),
  );

  /** Gives a person a new temporary password and signs them out everywhere. */
  r.post(
    '/users/:id/reset-password',
    h(async (req, res) => {
      const admin = me(req);
      const id = paramId(req, 'id');
      const password = temporaryPassword(randomBytes);
      const passwordHash = await hashPassword(password);
      await tx(async (t) => {
        const actor = await lockAdminMutation(t, admin);
        const target = await t.one<{ id: number; name: string; is_demo: boolean }>('select id, name, is_demo from users where id = $1 for update', [id]);
        if (!target) throw notFound('That person does not exist.');
        if (target.is_demo) throw forbidden(DEMO_LOCKED);
        if (id === admin.id) throw badRequest('To change your own password, use your profile settings.');
        await t.query('update users set password_hash = $2 where id = $1', [id, passwordHash]);
        await revokeUserSessions(id, undefined, t);
        await recordAdminAccountAudit(t, actor, target, { action: 'account.password_reset' });
      });
      forgetUser(id);
      hub().disconnectUser(id);
      const body: PasswordResetResponse = { temporaryPassword: password };
      res.json(body);
    }),
  );

  // ---- channels ------------------------------------------------------------------------

  /** Every named channel; unjoined private channels expose only their name and archive controls. */
  r.get(
    '/channels',
    h(async (req, res) => {
      const channels = await withAdminRead(me(req), (t, actor) => readAdminChannels(t, actor.id));
      const body: AdminChannelsResponse = { channels };
      res.json(body);
    }),
  );

  r.post(
    '/channels/:id/archive',
    h(async (req, res) => {
      const body: AdminChannelResponse = { channel: await archiveAdminChannel(me(req), paramId(req, 'id'), true) };
      res.json(body);
    }),
  );

  r.post(
    '/channels/:id/unarchive',
    h(async (req, res) => {
      const body: AdminChannelResponse = { channel: await archiveAdminChannel(me(req), paramId(req, 'id'), false) };
      res.json(body);
    }),
  );

  /** Downloads a channel's history as CSV or PDF. Private channels can only be exported by their members. */
  r.get(
    '/channels/:id/export',
    exportLimit,
    h(async (req, res) => {
      const admin = me(req);
      const id = paramId(req, 'id');
      const q = parse(exportSchema, req.query);
      if (q.from && q.to && q.from >= q.to) throw badRequest('The start date must be before the end date.');
      const channel = await withAdminRead(admin, async (t, actor) => {
        const current = await channelById(t, id);
        if (!current || current.kind !== 'channel') throw notFound('That channel does not exist.');
        if (current.visibility === 'private') {
          const member = await t.one('select 1 from channel_members where channel_id = $1 and user_id = $2', [id, actor.id]);
          if (!member) throw forbidden('This is a private channel that you are not a member of, so its messages cannot be exported.');
        }
        return current;
      });
      // Admission is revalidated above; streaming is unchanged and does not hold account locks.
      // A later revocation cannot retroactively cancel an already admitted export.
      const timeZone = q.tz && isTimeZone(q.tz) ? q.tz : 'UTC';
      await exportChannel(res, channel, { format: q.format, from: q.from, to: q.to, timeZone, exportedBy: admin.name });
    }),
  );

  // ---- demo ----------------------------------------------------------------------------

  /** Puts the demo workspace back to its starting state. Only available in demo mode. */
  r.post(
    '/demo/reset',
    resetLimit,
    h(async (req, res) => {
      if (!cfg().demoMode) throw notFound();
      const seeded = await resetDemo(undefined, me(req));
      forgetAllSessions();
      hub().kickAll({ t: 'demo.reset' });
      rearmScheduler();
      // The same as on the very first start: the sample messages with links get their previews.
      if (cfg().linkPreviews) for (const m of seeded.links) queueLinkPreviews(m.id, m.body);
      res.status(204).end();
    }),
  );

  return r;
}
