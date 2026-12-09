// Task access policy. Workspace roles remain Admin/Member; no inferred or automatic grants.
import type {
  CreateWorkTaskRequest, EvaluateWorkTaskRequest, ReportingHierarchyDto, TaskAccessEventDto,
  TaskAccessHistoryResponse, TaskContextResponse, TaskDirectoryResponse, TaskHierarchyResponse,
  TaskPerformanceResponse, TaskPersonDto, TaskPriority, TaskScope, TaskStatus, TaskSummaryDto,
  UpdateTaskHierarchyRequest, UpdateTaskProgressRequest, UpdateWorkTaskRequest, WorkTaskDto,
  WorkTaskResponse, WorkTasksResponse,
} from '../api.ts';
import { accountMayAuthenticate } from '../auth/account-mutations.ts';
import { cfg, hub } from '../context.ts';
import type { Db } from '../db.ts';
import { badRequest, cleanText, conflict, forbidden, notFound } from '../http.ts';
import type { AuthUser, UserRow } from '../types.ts';
import { withContentActor } from './access.ts';

// New singleton namespace, distinct from migrations/signup/seed/verification (727401..727407),
// account mutations (727408), upload quota (727409), and negative call-user locks.
// ALWAYS account shared guard -> actor -> session (withContentActor) -> org -> module rows.
// Never take an exclusive users/session lock here or upgrade the account guard. Admin account
// mutations acquire the exclusive account guard first and do not need this organization lock.
export const TASK_ORGANIZATION_LOCK = 727_410;
const TASK_POLICY_NOTICE = 'Only Admin assigns reporting links and separate HR read-all access. Primary Managers may assign and review their explicit reports; Team Leads and Higher-Level Managers only monitor explicit reports. Progress belongs to the assignee. Ratings are final manual reviews, not automatic performance scores.';

type PersonRow = Pick<UserRow, 'id' | 'name' | 'handle' | 'title' | 'avatar_color' | 'is_active' | 'is_demo' | 'role' | 'email' | 'email_verified_at'>;
type HierarchyRow = {
  employee_id: number; team_lead_id: number | null; manager_id: number | null; higher_manager_id: number | null;
  hr_access: boolean; revision: number; updated_at: Date | null;
};
type Organization = { actor: AuthUser; people: Map<number, PersonRow>; hierarchies: Map<number, HierarchyRow> };
type TaskRow = {
  id: number; assignee_id: number; assigned_by: number | null; title: string; description: string;
  priority: TaskPriority; status: TaskStatus; progress: number; due_at: Date | null;
  created_at: Date; updated_at: Date; completed_at: Date | null; revision: number;
  evaluation_id: number | null; reviewer_id: number | null; rating: number | null;
  comment: string | null; evaluated_at: Date | null;
};
export type TaskPage = { before?: number; limit: number };
export type TaskListQuery = TaskPage & { scope: TaskScope; status?: TaskStatus; assigneeId?: number; q?: string };
export type TaskPerformanceQuery = TaskPage & { scope: TaskScope };

const TASK_SELECT = `select w.id, w.assignee_id, w.assigned_by, w.title, w.description, w.priority,
  w.status, w.progress, w.due_at, w.created_at, w.updated_at, w.completed_at, w.revision,
  e.id as evaluation_id, e.reviewer_id, e.rating, e.comment, e.created_at as evaluated_at
  from work_tasks w left join task_evaluations e on e.task_id = w.id`;
// Both aggregates execute after the organization lock. Use one statement-time cutoff, not now(),
// whose transaction-start value can precede a deadline crossed while waiting for that lock.
const SUMMARY_SELECT = `count(w.id) as total,
  count(w.id) filter (where w.status = 'todo') as todo,
  count(w.id) filter (where w.status = 'in_progress') as in_progress,
  count(w.id) filter (where w.status = 'blocked') as blocked,
  count(w.id) filter (where w.status = 'done') as done,
  count(w.id) filter (where w.status <> 'done' and w.due_at < statement_timestamp()) as overdue,
  count(e.id) as reviewed, avg(e.rating)::float8 as average_rating`;
const TASK_FILTER = `w.assignee_id = any($1::bigint[])
  and ($2::text is null or w.status = $2)
  and ($3::bigint is null or w.assignee_id = $3)
  and ($4::text is null or strpos(lower(w.title || chr(10) || w.description), lower($4)) > 0)`;
type SummaryRow = { total: number; todo: number; in_progress: number; blocked: number; done: number; overdue: number; reviewed: number; average_rating: number | null };

function summaryDto(row: SummaryRow): TaskSummaryDto {
  return { total: row.total, todo: row.todo, inProgress: row.in_progress, blocked: row.blocked,
    done: row.done, overdue: row.overdue, reviewed: row.reviewed, averageRating: row.average_rating };
}
function personDto(row: PersonRow): TaskPersonDto {
  // Explicit allowlist. Eligibility emails/roles are internal, never serialized as task people.
  return { id: row.id, name: row.name, handle: row.handle, title: row.title, avatarColor: row.avatar_color,
    isActive: row.is_active, isDemo: row.is_demo };
}
function person(org: Organization, id: number | null): TaskPersonDto | null {
  const row = id === null ? undefined : org.people.get(id);
  return row ? personDto(row) : null;
}
function hierarchy(org: Organization, id: number): HierarchyRow {
  return org.hierarchies.get(id) ?? {
    employee_id: id, team_lead_id: null, manager_id: null, higher_manager_id: null,
    hr_access: false, revision: 0, updated_at: null,
  };
}
function hierarchyDto(org: Organization, id: number): ReportingHierarchyDto {
  const employee = person(org, id);
  if (!employee) throw notFound('That person does not exist.');
  const row = hierarchy(org, id);
  return { employee, teamLead: person(org, row.team_lead_id), manager: person(org, row.manager_id),
    higherManager: person(org, row.higher_manager_id), hrAccess: row.hr_access, revision: row.revision,
    updatedAt: row.updated_at?.toISOString() ?? null };
}
function supervisors(row: HierarchyRow): number[] {
  return [...new Set([row.team_lead_id, row.manager_id, row.higher_manager_id].filter((id): id is number => id !== null))];
}
function isAdmin(org: Organization): boolean { return org.actor.role === 'admin'; }
function isHr(org: Organization): boolean { return hierarchy(org, org.actor.id).hr_access; }
function requireAdmin(org: Organization): void {
  if (!isAdmin(org)) throw forbidden('Only workspace admins can manage task access.');
}
function mayManage(org: Organization, employeeId: number): boolean {
  return isAdmin(org) || hierarchy(org, employeeId).manager_id === org.actor.id;
}
function mayRead(org: Organization, employeeId: number): boolean {
  return employeeId === org.actor.id || isAdmin(org) || isHr(org) || supervisors(hierarchy(org, employeeId)).includes(org.actor.id);
}
function reports(org: Organization): number[] {
  return [...org.hierarchies.values()].filter((row) => supervisors(row).includes(org.actor.id)).map((row) => row.employee_id);
}
function scopeIds(org: Organization, scope: TaskScope): number[] {
  if (scope === 'mine') return [org.actor.id];
  if (scope === 'all') {
    if (!isAdmin(org) && !isHr(org)) throw forbidden('Overall task access requires an Admin-assigned HR capability or workspace Admin role.');
    return [...org.people.keys()];
  }
  const ids = reports(org);
  if (!ids.length) throw forbidden('Team access requires an explicit reporting assignment.');
  return ids;
}

/** Fresh, transaction-local organization state only; no middleware-role or hierarchy cache. */
function withTasks<R>(user: AuthUser, write: boolean, action: (t: Db, org: Organization) => Promise<R>): Promise<R> {
  return withContentActor(user, async (t, actor) => {
    await t.query(write ? 'select pg_advisory_xact_lock($1)' : 'select pg_advisory_xact_lock_shared($1)', [TASK_ORGANIZATION_LOCK]);
    // READ COMMITTED statements run AFTER the lock wait, so a queued request sees a committed revocation.
    // Small workspace directory is also used by the unpaged context/admin-directory contract.
    const people = await t.many<PersonRow>('select id, name, handle, title, avatar_color, is_active, is_demo, role, email, email_verified_at from users order by id');
    const hierarchies = await t.many<HierarchyRow>('select employee_id, team_lead_id, manager_id, higher_manager_id, hr_access, revision, updated_at from task_hierarchy');
    return action(t, { actor, people: new Map(people.map((p) => [p.id, p])), hierarchies: new Map(hierarchies.map((h) => [h.employee_id, h])) });
  });
}

function readers(org: Organization, employeeId: number): number[] {
  const assigned = new Set([employeeId, ...supervisors(hierarchy(org, employeeId))]);
  return [...org.people.values()].filter((p) => accountMayAuthenticate(p)
    && (assigned.has(p.id) || p.role === 'admin' || hierarchy(org, p.id).hr_access)).map((p) => p.id);
}
function invalidate(userIds: number[]): void {
  if (!userIds.length) return;
  // Commit has already succeeded. Delivery is best-effort and must NEVER masquerade as a rollback.
  // This is the entire event: no task/employee id, title, progress, review or scope payload.
  try { hub().sendToUsers(new Set(userIds), { t: 'tasks.changed' }); }
  catch { console.warn('[tasks] committed change; live invalidation unavailable'); }
}
async function writeTasks<R>(user: AuthUser, action: (t: Db, org: Organization) => Promise<{ value: R; audience: number[] }>): Promise<R> {
  const result = await withTasks(user, true, action);
  invalidate(result.audience);
  return result.value;
}

function taskDto(org: Organization, row: TaskRow): WorkTaskDto {
  const assignee = person(org, row.assignee_id);
  if (!assignee) throw new Error('Task assignee is missing'); // FK prevents ordinary deletion.
  const reviewed = row.evaluation_id !== null;
  const manage = mayManage(org, row.assignee_id);
  return {
    id: row.id, title: row.title, description: row.description, assignee, assignedBy: person(org, row.assigned_by),
    status: row.status, priority: row.priority, progress: row.progress, dueAt: row.due_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), completedAt: row.completed_at?.toISOString() ?? null,
    revision: row.revision,
    evaluation: reviewed ? { id: row.evaluation_id!, reviewer: person(org, row.reviewer_id), rating: row.rating!, comment: row.comment!, createdAt: row.evaluated_at!.toISOString() } : null,
    permissions: { canEdit: manage && !reviewed, canProgress: org.actor.id === row.assignee_id && !reviewed,
      canEvaluate: manage && !reviewed && row.status === 'done' && org.actor.id !== row.assignee_id },
  };
}
async function readTask(t: Db, org: Organization, id: number, lock = false): Promise<TaskRow> {
  const row = await t.one<TaskRow>(`${TASK_SELECT} where w.id = $1${lock ? ' for update of w' : ''}`, [id]);
  if (!row || !mayRead(org, row.assignee_id)) throw notFound('That task does not exist.');
  return row;
}
function checkRevision(actual: number, expected: number): void {
  if (actual !== expected) throw conflict('This record changed. Refresh it before saving again.');
}
function requireUnreviewed(row: TaskRow): void {
  if (row.evaluation_id !== null) throw conflict('This task has a final evaluation and is locked.');
}
async function changeTask(user: AuthUser, id: number, change: (t: Db, org: Organization, row: TaskRow) => Promise<boolean>): Promise<WorkTaskResponse> {
  return writeTasks(user, async (t, org) => {
    const row = await readTask(t, org, id, true);
    const changed = await change(t, org, row);
    const task = taskDto(org, changed ? await readTask(t, org, id) : row);
    return { value: { task }, audience: changed ? readers(org, row.assignee_id) : [] };
  });
}

export function taskContext(user: AuthUser): Promise<TaskContextResponse> {
  return withTasks(user, false, async (_t, org) => {
    const allPeople = [...org.people.values()];
    const assignable = allPeople.filter((p) => mayManage(org, p.id) && accountMayAuthenticate(p)).map(personDto);
    const scopes: TaskScope[] = ['mine'];
    if (reports(org).length) scopes.push('team');
    if (isAdmin(org) || isHr(org)) scopes.push('all');
    return { access: { isAdmin: isAdmin(org), isHr: isHr(org), scopes, canAssign: assignable.length > 0 },
      hierarchy: hierarchyDto(org, org.actor.id), people: allPeople.filter((p) => mayRead(org, p.id)).map(personDto),
      assignable, demoMode: cfg().demoMode,
      notice: TASK_POLICY_NOTICE + (cfg().demoMode ? ' Public shared demo credentials are not confidential production access.' : '') };
  });
}

export function listTasks(user: AuthUser, input: TaskListQuery): Promise<WorkTasksResponse> {
  return withTasks(user, false, async (t, org) => {
    const params: unknown[] = [scopeIds(org, input.scope), input.status ?? null, input.assigneeId ?? null, input.q || null];
    const aggregate = (await t.one<SummaryRow>(`select ${SUMMARY_SELECT} from work_tasks w left join task_evaluations e on e.task_id = w.id where ${TASK_FILTER}`, params))!;
    const rows = await t.many<TaskRow>(`${TASK_SELECT} where ${TASK_FILTER} and ($5::bigint is null or w.id < $5) order by w.id desc limit $6`,
      [...params, input.before ?? null, input.limit + 1]);
    const tasks = rows.slice(0, input.limit).map((row) => taskDto(org, row));
    // Totals/summary cover the SAME scoped filters, not just the current page or another team's rows.
    return { tasks, total: aggregate.total, summary: summaryDto(aggregate),
      nextCursor: rows.length > input.limit ? tasks[tasks.length - 1]!.id : null };
  });
}

export function taskPerformance(user: AuthUser, input: TaskPerformanceQuery): Promise<TaskPerformanceResponse> {
  return withTasks(user, false, async (t, org) => {
    const ids = scopeIds(org, input.scope);
    const rows = await t.many<SummaryRow & { employee_id: number }>(
      `with selected as (select id from users where id = any($1::bigint[]) and ($2::bigint is null or id < $2) order by id desc limit $3)
       select selected.id as employee_id, ${SUMMARY_SELECT} from selected
       left join work_tasks w on w.assignee_id = selected.id left join task_evaluations e on e.task_id = w.id
       group by selected.id order by selected.id desc`, [ids, input.before ?? null, input.limit + 1]);
    const employees = rows.slice(0, input.limit).map((row) => ({ employee: person(org, row.employee_id)!, ...summaryDto(row) }));
    // LEFT JOIN deliberately retains zero-task employees, including inactive historical accounts.
    return { employees, total: ids.length, nextCursor: rows.length > input.limit ? employees[employees.length - 1]!.employee.id : null };
  });
}

export function getTask(user: AuthUser, id: number): Promise<WorkTaskResponse> {
  return withTasks(user, false, async (t, org) => ({ task: taskDto(org, await readTask(t, org, id)) }));
}

export function createTask(user: AuthUser, input: CreateWorkTaskRequest): Promise<WorkTaskResponse> {
  return writeTasks(user, async (t, org) => {
    if (!mayManage(org, input.assigneeId)) throw forbidden('Only the current primary Manager or an Admin may assign this person a task.');
    const target = org.people.get(input.assigneeId);
    if (!target) throw notFound('That person does not exist.');
    if (!accountMayAuthenticate(target)) throw badRequest('New tasks require an active, eligible assignee.');
    const row = (await t.one<{ id: number }>(
      `insert into work_tasks (assignee_id, assigned_by, title, description, priority, due_at)
       values ($1, $2, $3, $4, $5, $6) returning id`,
      [target.id, org.actor.id, input.title, input.description ?? '', input.priority ?? 'normal', input.dueAt ?? null]))!;
    return { value: { task: taskDto(org, await readTask(t, org, row.id)) }, audience: readers(org, target.id) };
  });
}

export function updateTask(user: AuthUser, id: number, input: UpdateWorkTaskRequest): Promise<WorkTaskResponse> {
  return changeTask(user, id, async (t, org, row) => {
    if (!mayManage(org, row.assignee_id)) throw forbidden('Only the current primary Manager or an Admin may edit task details.');
    requireUnreviewed(row);
    checkRevision(row.revision, input.expectedRevision);
    const title = input.title ?? row.title;
    const description = input.description ?? row.description;
    const priority = input.priority ?? row.priority;
    // Routes canonicalize supplied deadlines. Preserve omitted values and compare explicit changes
    // at PostgreSQL precision: a driver Date round-trip would silently lose stored microseconds.
    const changed = await t.one<{ id: number }>(`update work_tasks set title = $2, description = $3, priority = $4,
      due_at = case when $6::boolean then $5::timestamptz else due_at end,
      updated_at = clock_timestamp(), revision = revision + 1
      where id = $1 and (title is distinct from $2 or description is distinct from $3 or priority is distinct from $4
        or ($6::boolean and due_at is distinct from $5::timestamptz)) returning id`,
    [id, title, description, priority, input.dueAt ?? null, input.dueAt !== undefined]);
    return changed !== undefined;
  });
}

export function updateTaskProgress(user: AuthUser, id: number, input: UpdateTaskProgressRequest): Promise<WorkTaskResponse> {
  return changeTask(user, id, async (t, org, row) => {
    if (row.assignee_id !== org.actor.id) throw forbidden('Only the assignee may update task progress.');
    requireUnreviewed(row);
    checkRevision(row.revision, input.expectedRevision);
    if (!Number.isInteger(input.progress) || input.progress < 0 || input.progress > 100
      || (input.status === 'todo' && input.progress !== 0) || (input.status === 'done' && input.progress !== 100)
      || (input.status !== 'done' && input.progress > 99)) throw badRequest('Progress must match the task status.');
    if (input.status === row.status && input.progress === row.progress) return false;
    await t.query(`update work_tasks set status = $2, progress = $3,
      completed_at = case when $2 = 'done' then coalesce(completed_at, clock_timestamp()) else null end,
      updated_at = clock_timestamp(), revision = revision + 1 where id = $1`, [id, input.status, input.progress]);
    return true;
  });
}

export function evaluateTask(user: AuthUser, id: number, input: EvaluateWorkTaskRequest): Promise<WorkTaskResponse> {
  return changeTask(user, id, async (t, org, row) => {
    if (!mayManage(org, row.assignee_id) || row.assignee_id === org.actor.id) throw forbidden('Only the current primary Manager or an Admin may review another employee’s completed task.');
    requireUnreviewed(row);
    checkRevision(row.revision, input.expectedRevision);
    if (row.status !== 'done') throw conflict('Complete this task before its final evaluation.');
    await t.query('insert into task_evaluations (task_id, reviewer_id, rating, comment) values ($1, $2, $3, $4)', [id, org.actor.id, input.rating, input.comment]);
    await t.query('update work_tasks set updated_at = clock_timestamp(), revision = revision + 1 where id = $1', [id]);
    return true;
  });
}

export function taskDirectory(user: AuthUser): Promise<TaskDirectoryResponse> {
  return withTasks(user, false, async (_t, org) => {
    requireAdmin(org);
    return { employees: [...org.people.keys()].map((id) => hierarchyDto(org, id)) };
  });
}

function assertAcyclic(org: Organization, employeeId: number, links: number[]): void {
  const seen = new Set<number>();
  const pending = [...links];
  while (pending.length) {
    const id = pending.pop()!;
    if (id === employeeId) throw badRequest('Reporting assignments cannot contain self-reporting or a cycle.');
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...supervisors(hierarchy(org, id)));
  }
}
function nameSnapshot(name: string): string {
  return [...cleanText(name).replace(/\s+/g, ' ').trim()].slice(0, 60).join('') || 'Unknown account';
}
async function recordAccess(t: Db, org: Organization, employee: PersonRow, action: TaskAccessEventDto['action']): Promise<void> {
  await t.query(`insert into task_access_history (actor_id, actor_name, employee_id, employee_name, action) values ($1, $2, $3, $4, $5)`,
    [org.actor.id, nameSnapshot(org.people.get(org.actor.id)!.name), employee.id, nameSnapshot(employee.name), action]);
}

export function updateTaskHierarchy(user: AuthUser, employeeId: number, input: UpdateTaskHierarchyRequest): Promise<TaskHierarchyResponse> {
  return writeTasks(user, async (t, org) => {
    requireAdmin(org);
    const employee = org.people.get(employeeId);
    if (!employee) throw notFound('That person does not exist.');
    const previous = hierarchy(org, employeeId);
    checkRevision(previous.revision, input.expectedRevision);
    const next: HierarchyRow = { employee_id: employeeId, team_lead_id: input.teamLeadId, manager_id: input.managerId,
      higher_manager_id: input.higherManagerId, hr_access: input.hrAccess, revision: previous.revision + 1, updated_at: null };
    const linksChanged = next.team_lead_id !== previous.team_lead_id || next.manager_id !== previous.manager_id || next.higher_manager_id !== previous.higher_manager_id;
    const hrChanged = next.hr_access !== previous.hr_access;
    if (!linksChanged && !hrChanged) return { value: { hierarchy: hierarchyDto(org, employeeId) }, audience: [] };
    for (const key of ['team_lead_id', 'manager_id', 'higher_manager_id'] as const) {
      const id = next[key];
      // Unchanged inactive historical links stay visible. No new link can grant login or bypass eligibility.
      if (id === null || id === previous[key]) continue;
      const supervisor = org.people.get(id);
      if (!supervisor || !accountMayAuthenticate(supervisor)) throw badRequest('New reporting links require active, eligible accounts.');
    }
    if (hrChanged && next.hr_access && !accountMayAuthenticate(employee)) throw badRequest('New HR access requires an active, eligible account.');
    assertAcyclic(org, employeeId, supervisors(next));
    const oldReaders = readers(org, employeeId);
    const saved = (await t.one<HierarchyRow>(`insert into task_hierarchy (employee_id, team_lead_id, manager_id, higher_manager_id, hr_access, revision)
      values ($1, $2, $3, $4, $5, $6) on conflict (employee_id) do update set
      team_lead_id = excluded.team_lead_id, manager_id = excluded.manager_id, higher_manager_id = excluded.higher_manager_id,
      hr_access = excluded.hr_access, revision = excluded.revision, updated_at = clock_timestamp()
      returning employee_id, team_lead_id, manager_id, higher_manager_id, hr_access, revision, updated_at`,
    [employeeId, next.team_lead_id, next.manager_id, next.higher_manager_id, next.hr_access, next.revision]))!;
    // Fail either insert -> roll back BOTH the hierarchy and every history row in this transaction.
    if (linksChanged) await recordAccess(t, org, employee, 'hierarchy.changed');
    if (hrChanged) await recordAccess(t, org, employee, next.hr_access ? 'hr.granted' : 'hr.revoked');
    org.hierarchies.set(employeeId, saved);
    return { value: { hierarchy: hierarchyDto(org, employeeId) }, audience: [...new Set([...oldReaders, ...readers(org, employeeId)])] };
  });
}

export function taskAccessHistory(user: AuthUser, input: TaskPage): Promise<TaskAccessHistoryResponse> {
  return withTasks(user, false, async (t, org) => {
    requireAdmin(org);
    const rows = await t.many<{ id: number; created_at: Date; actor_id: number | null; actor_name: string; employee_id: number | null; employee_name: string; action: TaskAccessEventDto['action'] }>(
      `select id, created_at, actor_id, actor_name, employee_id, employee_name, action from task_access_history
       where ($1::bigint is null or id < $1) order by id desc limit $2`, [input.before ?? null, input.limit + 1]);
    const events = rows.slice(0, input.limit).map((row): TaskAccessEventDto => ({ id: row.id, createdAt: row.created_at.toISOString(),
      actorId: row.actor_id, actorName: row.actor_name, employeeId: row.employee_id, employeeName: row.employee_name, action: row.action }));
    return { events, nextCursor: rows.length > input.limit ? events[events.length - 1]!.id : null };
  });
}
