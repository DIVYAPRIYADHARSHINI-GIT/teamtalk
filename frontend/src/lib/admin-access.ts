// Fixed, secret-free presentation of the server's bounded audit contract.
import type { AdminAuditAction, AdminAuditEventDto } from '../types.ts';

export const AUDIT_ACTION_LABELS: Record<AdminAuditAction, string> = {
  'account.created': 'Account created',
  'account.role_changed': 'Role changed',
  'account.activated': 'Account activated',
  'account.deactivated': 'Account deactivated',
  'account.profile_changed': 'Profile updated by admin',
  'account.password_reset': 'Password reset by admin',
};
export const AUDIT_ACTIONS = Object.keys(AUDIT_ACTION_LABELS) as AdminAuditAction[];
const roleName = (value: unknown) => value === 'admin' ? 'Admin' : value === 'member' ? 'Member' : 'Unknown role';

/** Never stringify arbitrary change objects: only the explicitly permitted fields become text. */
export function auditChangeText(event: AdminAuditEventDto): string {
  const parts: string[] = [];
  if (event.changes.role) parts.push(`Role: ${roleName(event.changes.role.from)} → ${roleName(event.changes.role.to)}`);
  if (event.changes.active && typeof event.changes.active.from === 'boolean' && typeof event.changes.active.to === 'boolean') {
    parts.push(`Access: ${event.changes.active.from ? 'Active' : 'Deactivated'} → ${event.changes.active.to ? 'Active' : 'Deactivated'}`);
  }
  const fields = [...new Set(event.changes.fields ?? [])].filter((field) => field === 'name' || field === 'title');
  if (fields.length) parts.push(`${fields.map((field) => field === 'name' ? 'Name' : 'Job title').join(', ')} updated; previous/new values are not logged.`);
  if (parts.length) return parts.join(' · ');
  if (event.action === 'account.password_reset') return 'Password reset and existing sessions revoked. No password or token is logged.';
  if (event.action === 'account.created') return 'An administrator created this account. Password and email fields are not logged.';
  return 'Administrative account change recorded.';
}

/** Cursor pages can overlap when refreshes race; render each stored event only once. */
export function mergeAuditEvents(previous: AdminAuditEventDto[], next: AdminAuditEventDto[]): AdminAuditEventDto[] {
  const byId = new Map(previous.map((event) => [event.id, event]));
  for (const event of next) if (!byId.has(event.id)) byId.set(event.id, event);
  return [...byId.values()].sort((a, b) => b.id - a.id);
}
