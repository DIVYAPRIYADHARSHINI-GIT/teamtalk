// Deliberately narrow account-management history. No generic metadata/request serialization.
import { z } from 'zod';
import type { AdminAuditAction, AdminAuditEventDto, AdminAuditResponse, Role } from '../api.ts';
import { db, type Db } from '../db.ts';
import { cleanText } from '../http.ts';

export const ADMIN_AUDIT_ACTIONS = [
  'account.created', 'account.role_changed', 'account.activated', 'account.deactivated',
  'account.profile_changed', 'account.password_reset',
] as const satisfies readonly AdminAuditAction[];

// Do not coerce arrays, empty strings, scientific notation or fractional cursors into an id.
const positiveQueryInteger = z.string().max(16).regex(/^[1-9][0-9]*$/, 'Use a positive whole number')
  .transform(Number).pipe(z.number().int().positive().max(Number.MAX_SAFE_INTEGER));
export const adminAuditQuerySchema = z.object({
  before: positiveQueryInteger.optional(),
  limit: positiveQueryInteger.pipe(z.number().max(100, 'Use a limit between 1 and 100')).default(25),
  action: z.enum(ADMIN_AUDIT_ACTIONS).optional(),
}).strict();

type Identity = { id: number; name: string };
type ProfileField = 'name' | 'title';
type AccountAuditWrite =
  | { action: 'account.created' | 'account.password_reset' }
  | { action: 'account.role_changed'; from: Role; to: Role }
  | { action: 'account.activated' | 'account.deactivated'; from: boolean; to: boolean }
  | { action: 'account.profile_changed'; fields: ProfileField[] };

function nameSnapshot(name: string): string {
  // Use persisted display names, never request metadata. Bound legacy names too, without splitting emoji.
  return [...cleanText(name).replace(/\s+/g, ' ').trim()].slice(0, 60).join('') || 'Unknown account';
}

/**
 * Must use the SAME transaction as the account write/revocation; no pool-backed default is provided.
 * Actor is the locked pre-write identity; target is the resulting identity (new name on a rename).
 * Only changed field names are stored for profile changes, never titles or profile before/after dumps.
 */
export async function recordAdminAccountAudit(t: Db, actor: Identity, target: Identity, event: AccountAuditWrite): Promise<void> {
  const role = event.action === 'account.role_changed' ? event : null;
  const active = event.action === 'account.activated' || event.action === 'account.deactivated' ? event : null;
  const fields = event.action === 'account.profile_changed' ? event.fields : [];
  await t.query(
    `insert into admin_account_audit
      (action, actor_id, actor_name, target_id, target_name, role_from, role_to, active_from, active_to, profile_fields)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [event.action, actor.id, nameSnapshot(actor.name), target.id, nameSnapshot(target.name),
      role?.from ?? null, role?.to ?? null, active?.from ?? null, active?.to ?? null, fields],
  );
}

type AuditRow = {
  id: number; created_at: Date; action: AdminAuditAction;
  actor_id: number | null; actor_name: string; target_id: number | null; target_name: string;
  role_from: Role | null; role_to: Role | null; active_from: boolean | null; active_to: boolean | null;
  profile_fields: ProfileField[];
};

function auditDto(row: AuditRow): AdminAuditEventDto {
  const changes: AdminAuditEventDto['changes'] = {};
  // Migration 006 constrains the action/change shape, including distinct from/to values.
  if (row.action === 'account.role_changed') changes.role = { from: row.role_from!, to: row.role_to! };
  if (row.action === 'account.activated' || row.action === 'account.deactivated') changes.active = { from: row.active_from!, to: row.active_to! };
  if (row.action === 'account.profile_changed') changes.fields = row.profile_fields;
  return {
    id: row.id, createdAt: row.created_at.toISOString(), action: row.action,
    actorId: row.actor_id, actorName: row.actor_name, targetId: row.target_id, targetName: row.target_name, changes,
  };
}

/** The HTTP caller supplies its revalidated admin read transaction and bounded query input. */
export async function listAdminAccountAudit(input: z.infer<typeof adminAuditQuerySchema>, readDb: Db = db): Promise<AdminAuditResponse> {
  const rows = await readDb.many<AuditRow>(
    `select id, created_at, action, actor_id, actor_name, target_id, target_name,
            role_from, role_to, active_from, active_to, profile_fields
       from admin_account_audit
      where ($1::bigint is null or id < $1) and ($2::text is null or action = $2)
      order by id desc limit $3`,
    [input.before ?? null, input.action ?? null, input.limit + 1],
  );
  const events = rows.slice(0, input.limit).map(auditDto);
  return { events, nextCursor: rows.length > input.limit ? events[events.length - 1]!.id : null };
}
