-- Task-module tables and explicit-access policy. Apply through the normal migration runner.
-- Additive only: no user/role/status changes, inferred grants, default-row backfill or content cleanup.
-- Missing hierarchy rows mean revision 0, no reporting links and no HR capability.
-- Application lock order: account guard 727408 -> actor -> session -> organization 727410
-- -> module rows. All module reads take the shared org lock; writes take it exclusively.
create table task_hierarchy (
  employee_id       bigint primary key references users (id),
  team_lead_id      bigint references users (id),
  manager_id        bigint references users (id),
  higher_manager_id bigint references users (id),
  hr_access         boolean not null default false,
  revision          bigint not null default 1 check (revision > 0),
  updated_at        timestamptz not null default now(),
  constraint task_hierarchy_no_self check (
    employee_id <> team_lead_id and employee_id <> manager_id and employee_id <> higher_manager_id
  )
);
create index task_hierarchy_lead_idx on task_hierarchy (team_lead_id);
create index task_hierarchy_manager_idx on task_hierarchy (manager_id);
create index task_hierarchy_higher_idx on task_hierarchy (higher_manager_id);

create table work_tasks (
  id            bigint generated always as identity primary key,
  assignee_id   bigint not null references users (id),
  assigned_by   bigint references users (id) on delete set null,
  title         text not null check (char_length(title) between 2 and 150),
  description   text not null default '' check (char_length(description) <= 4000),
  priority      text not null default 'normal' check (priority in ('low', 'normal', 'high')),
  status        text not null default 'todo' check (status in ('todo', 'in_progress', 'blocked', 'done')),
  progress      smallint not null default 0 check (progress between 0 and 100),
  due_at        timestamptz check (isfinite(due_at)),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  completed_at  timestamptz,
  revision      bigint not null default 1 check (revision > 0),
  constraint work_tasks_progress_state check (
    (status = 'todo' and progress = 0) or
    (status = 'done' and progress = 100) or
    (status in ('in_progress', 'blocked') and progress <= 99)
  ),
  constraint work_tasks_completion_state check ((status = 'done') = (completed_at is not null))
);
create index work_tasks_assignee_id_idx on work_tasks (assignee_id, id desc);
create index work_tasks_status_id_idx on work_tasks (status, id desc);

-- A single FINAL, manually entered review. There is no update/delete API and assignment is fixed.
-- Service authorization, completion and self-review checks run under the same org/task locks.
create table task_evaluations (
  id          bigint generated always as identity primary key,
  task_id     bigint not null unique references work_tasks (id),
  reviewer_id bigint references users (id) on delete set null,
  rating      smallint not null check (rating between 1 and 5),
  comment     text not null check (char_length(comment) between 1 and 2000),
  created_at  timestamptz not null default now()
);

-- Append-only THROUGH THE MODULE: fixed actions and bounded persisted display-name snapshots.
-- No arbitrary request/metadata column, credentials, email, task title or review text.
-- Insert in the same transaction as the hierarchy/HR change; no events for denied/stale/no-op reads.
-- Not tamper-proof against a DB owner. Existing external TRUNCATE CASCADE behavior is not changed;
-- this module adds no reset, deletion, retention cleanup or purge operation.
create table task_access_history (
  id            bigint generated always as identity primary key,
  created_at    timestamptz not null default now(),
  actor_id      bigint references users (id) on delete set null,
  actor_name    text not null check (char_length(actor_name) between 1 and 60),
  employee_id   bigint references users (id) on delete set null,
  employee_name text not null check (char_length(employee_name) between 1 and 60),
  action        text not null check (action in ('hierarchy.changed', 'hr.granted', 'hr.revoked'))
);
create index task_access_history_employee_idx on task_access_history (employee_id);
create index task_access_history_actor_idx on task_access_history (actor_id);
