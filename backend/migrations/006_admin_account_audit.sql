-- Successful admin account-management actions only, starting here; no historical backfill.
-- Fixed columns deliberately exclude request dumps, email, credentials, IP/UA and conversation/file content.
-- Names are explicit bounded display-name snapshots, not profile-change before/after payloads.
-- Application API: insert inside the account transaction, read by admins, no update/delete endpoint.
-- NOT tamper-proof: the DB owner can change/remove rows. ON DELETE SET NULL preserves snapshots
-- on ordinary user deletion, but the existing demo reset's TRUNCATE users ... CASCADE clears this
-- table (and restarts its identity). No retention cleanup or reset behavior is added by this migration.
create table admin_account_audit (
  id             bigint generated always as identity primary key,
  created_at     timestamptz not null default now(),
  action         text        not null,
  actor_id       bigint      references users (id) on delete set null,
  actor_name     text        not null,
  target_id      bigint      references users (id) on delete set null,
  target_name    text        not null,
  role_from      text,
  role_to        text,
  active_from    boolean,
  active_to      boolean,
  profile_fields text[]      not null default '{}',
  constraint admin_account_audit_action_check check (action in (
    'account.created', 'account.role_changed', 'account.activated', 'account.deactivated',
    'account.profile_changed', 'account.password_reset'
  )),
  constraint admin_account_audit_actor_name_check check (char_length(actor_name) between 1 and 60),
  constraint admin_account_audit_target_name_check check (char_length(target_name) between 1 and 60),
  constraint admin_account_audit_role_check check (
    (role_from is null and role_to is null) or
    (role_from is not null and role_to is not null and role_from in ('admin', 'member')
      and role_to in ('admin', 'member') and role_from <> role_to)
  ),
  constraint admin_account_audit_active_check check (
    (active_from is null and active_to is null) or
    (active_from is not null and active_to is not null and active_from <> active_to)
  ),
  -- Canonical order also excludes duplicates, null elements and arbitrary text.
  constraint admin_account_audit_fields_check check (
    profile_fields in ('{}'::text[], array['name'], array['title'], array['name', 'title'])
  ),
  constraint admin_account_audit_shape_check check ((case
    when action in ('account.created', 'account.password_reset') then
      role_from is null and active_from is null and profile_fields = '{}'::text[]
    when action = 'account.role_changed' then
      role_from is not null and active_from is null and profile_fields = '{}'::text[]
    when action = 'account.activated' then
      role_from is null and active_from = false and active_to = true and profile_fields = '{}'::text[]
    when action = 'account.deactivated' then
      role_from is null and active_from = true and active_to = false and profile_fields = '{}'::text[]
    when action = 'account.profile_changed' then
      role_from is null and active_from is null and cardinality(profile_fields) > 0
    else false
  end) is true)
);

-- The primary key supports unfiltered newest-first paging; this index supports action-filtered paging.
create index admin_account_audit_action_id_idx on admin_account_audit (action, id desc);
create index admin_account_audit_actor_idx on admin_account_audit (actor_id);
create index admin_account_audit_target_idx on admin_account_audit (target_id);
