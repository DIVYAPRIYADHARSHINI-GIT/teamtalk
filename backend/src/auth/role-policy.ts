// The two existing workspace roles. This gate does NOT replace resource ownership/membership guards.
import type { AdminPermissionsResponse, Role } from '../api.ts';

export const ROLE_POLICY = {
  admin: { administer: true },
  member: { administer: false },
} as const satisfies Record<Role, { administer: boolean }>;

/** Used both by the HTTP admin gate and by uncached, locked account-mutation authorization. */
export function mayAdminister(role: Role | undefined): boolean {
  return role !== undefined && ROLE_POLICY[role]?.administer === true;
}

/** Describes the existing guards; none of these descriptions grants access to a resource. */
export function permissionOverview(options: { employeeAuth: boolean; demoMode: boolean }): AdminPermissionsResponse {
  const access = (role: Role) => mayAdminister(role) ? 'Allowed' : 'Not allowed';
  return {
    roles: Object.keys(ROLE_POLICY) as Role[],
    rules: [
      {
        id: 'admin.access', action: 'Open Admin tools and permission overview',
        admin: access('admin'), member: access('member'),
        boundary: 'Requires an active, eligible signed-in admin session. Admin status does not override private conversation access.',
      },
      {
        id: 'accounts.create', action: 'Create workspace accounts',
        admin: options.employeeAuth ? 'Not available in employee mode' : 'Allowed, with a generated temporary password',
        member: 'Not allowed through Admin tools',
        boundary: 'In employee mode people must register and verify their own company mailbox. Signup cannot choose a role; the existing empty-workspace and verified-owner bootstrap rules still apply.',
      },
      {
        id: 'accounts.manage', action: 'Manage accounts and reset passwords',
        admin: 'Change names, titles, roles and active status; reset another account password', member: 'Not allowed',
        boundary: 'Shared demo accounts are protected. No self-demotion or self-deactivation; an eligible admin must remain. Employee activation/promotion requires verified company access. Password reset and deactivation revoke sessions.',
      },
      {
        id: 'profile.self', action: 'Edit own profile and password',
        admin: 'Own profile settings', member: 'Own profile settings',
        boundary: 'Shared demo profiles/passwords are protected. Changing your own password requires the current password and revokes other sessions. These self-service actions are not in the admin account audit.',
      },
      {
        id: 'content.read', action: 'Read conversations, search and download attachments',
        admin: 'Public channels and joined private channels or direct conversations',
        member: 'Public channels and joined private channels or direct conversations',
        boundary: 'No admin exception for unjoined private channels or other people’s DMs. Message/file search, downloads and conversation events follow visibility checks. Unsent uploads remain uploader-only.',
      },
      {
        id: 'channels.create', action: 'Create channels',
        admin: 'Public, private and announcement channels', member: 'Public and private channels',
        boundary: 'Only admins may create announcement channels. Creating a channel makes its creator a member, not a new workspace role.',
      },
      {
        id: 'channels.edit', action: 'Edit channel name, description and topic',
        admin: 'Rename or change description/topic in joined channels',
        member: 'Creator while a member: name/description; other members: ordinary topics',
        boundary: 'Editing requires membership and a non-archived named channel. Announcement topics require the channel creator or an admin. This does not allow editing DMs.',
      },
      {
        id: 'channels.members', action: 'Add or remove channel members',
        admin: 'Add while a member; remove from readable named channels',
        member: 'Add while a member; remove only as the creator while a member',
        boundary: 'Adding requires a non-archived channel and active invitees. Default-channel members cannot be removed. Nobody can use this to enter an unjoined private channel or alter DM participants.',
      },
      {
        id: 'channels.archive', action: 'Archive or restore channels',
        admin: 'Named channels, including unjoined private channels through Admin tools',
        member: 'Own channels while still a member',
        boundary: 'Default channels cannot be archived. Unjoined private channels expose only their name, identity/type and archive-control state, never descriptions, topics, participants, activity or counts. Readable channels retain metadata and counts. No DM inventory or private-history bypass; archiving does not grant read/export access.',
      },
      {
        id: 'messages.post', action: 'Post messages and announcements',
        admin: 'Ordinary messages, replies and top-level announcements',
        member: 'Ordinary messages and thread replies, not top-level announcements',
        boundary: 'Posting requires membership in a non-archived conversation; deactivated DM recipients cannot receive new messages.',
      },
      {
        id: 'messages.edit', action: 'Edit messages',
        admin: 'Own text messages only', member: 'Own text messages only',
        boundary: 'Requires membership in a non-archived conversation. Neither role may edit someone else’s message, a poll or a system message.',
      },
      {
        id: 'messages.delete', action: 'Delete messages',
        admin: 'Own or other people’s readable non-system messages', member: 'Own readable non-system messages',
        boundary: 'No deletion in archived conversations, no bypass of private-channel/DM visibility, and no deletion of system messages. A thread root with replies becomes a tombstone.',
      },
      {
        id: 'channels.export', action: 'Export channel history as CSV or PDF',
        admin: 'Public channels or joined private named channels', member: 'Not allowed',
        boundary: 'Unjoined private channels cannot be exported. Direct conversations are not supported by the Admin export endpoint, including an admin’s own DMs.',
      },
      {
        id: 'meetings.manage', action: 'Schedule and manage meeting invitations',
        admin: 'Schedule in own one-to-one DMs; edit/cancel only as organizer',
        member: 'Schedule in own one-to-one DMs; edit/cancel only as organizer',
        boundary: 'Both participants must remain active and eligible in the original DM. No admin override of the organizer boundary, no group/public-channel meetings, and no automatic calls or mail.',
      },
      {
        id: 'audit.read', action: 'Read admin account-management history',
        admin: access('admin'), member: access('member'),
        boundary: 'Successful admin account creation, role/status changes, name/title changes and admin password resets only. Reads revalidate the current eligible admin and session in a short transaction. No audit create/update/delete API.',
      },
      {
        id: 'tasks.read', action: 'Read assigned tasks, hierarchy and manual performance reviews',
        admin: 'All task records', member: 'Own records; explicit reporting assignments; all records only with Admin-assigned HR access',
        boundary: 'Team Leads and Higher-Level Managers monitor only explicitly assigned employees. No inferred or transitive reporting access, job-title grants or new workspace roles. Inactive employees’ history remains scoped; connectivity is not account Active status.',
      },
      {
        id: 'tasks.manage', action: 'Assign task details and submit final manual evaluations',
        admin: 'All tasks, but never self-review', member: 'Current primary Manager for explicitly assigned employees only; never self-review',
        boundary: 'New assignments require active, eligible accounts. Assignment is immutable. One final rating from 1 to 5 per completed task locks its details and progress. HR alone, Team Lead and Higher-Level Manager access do not grant assignment or evaluation. No automatic employee score or ranking.',
      },
      {
        id: 'tasks.progress', action: 'Update task progress',
        admin: 'Own assigned, unreviewed tasks only', member: 'Own assigned, unreviewed tasks only',
        boundary: 'Managers and HR cannot submit another employee’s progress. Todo requires 0%, done requires 100%, and other states stay below 100%. Stale revisions are rejected.',
      },
      {
        id: 'tasks.hierarchy', action: 'Manage reporting links and HR capability; read task-access history',
        admin: access('admin'), member: access('member'),
        boundary: 'Three explicit slots per employee; no self-reporting or cycles. New links and HR grants require active, eligible accounts. Successful changed hierarchy/HR settings append fixed-action history atomically from migration 007, with no backfill or history-write API. Account Active status and its existing protections stay in the existing Admin account API.',
      },
    ],
    notice: 'History starts with migration 006; there is no backfilled history. Only the listed admin account-management changes are audited, not self-service, channel/message/file/call/meeting activity or failed, denied or no-op requests. Display names are bounded snapshots; emails, credentials and content are not captured as audit fields. History is read-only through the API, not tamper-proof: direct database access can alter it. User deletion nulls identity references but keeps snapshots; the existing demo reset clears history through TRUNCATE CASCADE. No audit retention deletion is added.' +
      (options.demoMode ? ' The demo admin login is public: admin-only access here is not confidential production security.' : ''),
  };
}
