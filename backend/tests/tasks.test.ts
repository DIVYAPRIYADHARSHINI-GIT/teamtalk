// Run serially: this suite exclusively owns its isolated task fixture.
// Real app/HTTP/PostgreSQL/WS in a NEW database owned by the existing throwaway global setup.
// No environment database URL, live service, alternate router, helper/setup edit, seed/reset or provider.
// Timing gates delay real transactions; authorization and SQL results are never fabricated.
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ReportingHierarchyDto, Role, TaskAccessHistoryResponse, TaskContextResponse, TaskDirectoryResponse, TaskPerformanceResponse, TaskSummaryDto, UpdateTaskHierarchyRequest, WorkTaskDto, WorkTasksResponse } from '../src/api.ts';
import { start, type Running } from '../src/app.ts';
import { hashPassword } from '../src/auth/password.ts';
import { authenticate } from '../src/auth/tokens.ts';
import { loadConfig, type Config } from '../src/config.ts';
import * as database from '../src/db.ts';
import type { Db } from '../src/db.ts';
import { stopCallMaintenance } from '../src/services/calls.ts';
import { stopCleanup } from '../src/services/cleanup.ts';
import { stopScheduler } from '../src/services/scheduler.ts';
import { TASK_ORGANIZATION_LOCK } from '../src/services/tasks.ts';
import { createUser } from '../src/services/users.ts';
import { DATABASE_URL, makeApi, Socket, testPassword, type Api, type Reply } from './helpers.ts';

const { db } = database;
const DATABASE_NAME = 'teamtalk_tasks_test';
const PERSON_KEYS = ['id', 'name', 'handle', 'title', 'avatarColor', 'isActive', 'isDemo'].sort();
const ZERO: TaskSummaryDto = { total: 0, todo: 0, inProgress: 0, blocked: 0, done: 0, overdue: 0, reviewed: 0, averageRating: null };
type Person = { id: number; name: string; email: string; password: string; token: string; sessionId: string };
let running: Running;
let config: Config;
let api: Api;
let admin: Person;
let sequence = 0;
const sockets: Socket[] = [];
const secrets: string[] = [];
function status(reply: Reply, expected: number): void { expect(reply.status).toBe(expected); }
function errorOnly(reply: Reply, expected: number): void { status(reply, expected); expect(Object.keys(reply.body)).toEqual(['error']); }
async function safeStep<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    throw new Error(`Isolated tasks database operation failed (${typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'unavailable'}); details withheld`);
  }
}
async function person(role: Role = 'member', demo = false): Promise<Person> {
  const n = ++sequence;
  const name = `Task Person ${n}`;
  const email = `task-${n}@company.test`;
  const password = testPassword();
  const passwordHash = await hashPassword(password);
  secrets.push(email, password, passwordHash);
  const created = await safeStep(() => database.tx((t) => createUser(t, { name, email, password: '', passwordHash, role, isDemo: demo })));
  const login = await api.post('/api/auth/login', null, { email, password });
  status(login, 200);
  const token: string = login.body.token;
  secrets.push(token);
  const actor = await authenticate(token);
  expect(actor !== null).toBe(true);
  return { id: created.user.id, name, email, password, token, sessionId: actor!.sessionId };
}
async function context(who: Person): Promise<TaskContextResponse> {
  const reply = await api.get('/api/tasks/context', who.token); status(reply, 200); return reply.body;
}
async function hierarchy(who: Person): Promise<ReportingHierarchyDto> {
  const reply = await api.get('/api/tasks/admin/people', admin.token); status(reply, 200);
  const value = (reply.body as TaskDirectoryResponse).employees.find((row) => row.employee.id === who.id);
  expect(value !== undefined).toBe(true); return value!;
}
function hierarchyInput(row: ReportingHierarchyDto): UpdateTaskHierarchyRequest {
  return { expectedRevision: row.revision, teamLeadId: row.teamLead?.id ?? null, managerId: row.manager?.id ?? null,
    higherManagerId: row.higherManager?.id ?? null, hrAccess: row.hrAccess };
}
async function assign(who: Person, changes: Partial<UpdateTaskHierarchyRequest>): Promise<ReportingHierarchyDto> {
  const reply = await api.put(`/api/tasks/admin/people/${who.id}/hierarchy`, admin.token, { ...hierarchyInput(await hierarchy(who)), ...changes });
  status(reply, 200); return reply.body.hierarchy;
}
async function team() {
  const manager = await person(); const lead = await person(); const higher = await person();
  const employee = await person(); const hr = await person(); const outsider = await person();
  await assign(employee, { managerId: manager.id, teamLeadId: lead.id, higherManagerId: higher.id });
  await assign(hr, { hrAccess: true });
  return { manager, lead, higher, employee, hr, outsider };
}
async function create(by: Person, assignee: Person, title = 'Task fixture', extras: Record<string, unknown> = {}): Promise<WorkTaskDto> {
  const reply = await api.post('/api/tasks', by.token, { assigneeId: assignee.id, title, ...extras });
  status(reply, 201); return reply.body.task;
}
async function get(who: Person, id: number): Promise<WorkTaskDto> {
  const reply = await api.get(`/api/tasks/${id}`, who.token); status(reply, 200); return reply.body.task;
}
async function storedDeadline(id: number): Promise<string | null> {
  // Read PostgreSQL's full precision as text; a driver Date would conceal microsecond loss.
  return (await db.one<{ due_at: string | null }>(`select to_char(due_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as due_at
    from work_tasks where id = $1`, [id]))!.due_at;
}
async function progress(who: Person, task: WorkTaskDto, state: WorkTaskDto['status'], value: number): Promise<WorkTaskDto> {
  const reply = await api.put(`/api/tasks/${task.id}/progress`, who.token, { expectedRevision: task.revision, status: state, progress: value });
  status(reply, 200); return reply.body.task;
}
async function list(who: Person, query = ''): Promise<WorkTasksResponse> {
  const reply = await api.get(`/api/tasks${query ? `?${query}` : ''}`, who.token); status(reply, 200); return reply.body;
}
async function performance(who: Person, query = ''): Promise<TaskPerformanceResponse> {
  const reply = await api.get(`/api/tasks/performance${query ? `?${query}` : ''}`, who.token); status(reply, 200); return reply.body;
}
async function allHistory(): Promise<TaskAccessHistoryResponse['events']> {
  const events: TaskAccessHistoryResponse['events'] = []; let before: number | null = null;
  do {
    const reply = await api.get(`/api/tasks/admin/history?limit=100${before === null ? '' : `&before=${before}`}`, admin.token);
    status(reply, 200); const page = reply.body as TaskAccessHistoryResponse;
    events.push(...page.events); before = page.nextCursor;
  } while (before !== null);
  return events;
}
async function moduleSnapshot(): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (const table of ['task_hierarchy', 'work_tasks', 'task_evaluations', 'task_access_history']) {
    rows.push(await db.many(`select to_jsonb(r) as row from ${table} r order by to_jsonb(r)::text`));
  }
  return rows;
}
async function open(who: Person): Promise<Socket> { const socket = await Socket.open(running.port, who.token); sockets.push(socket); return socket; }
async function sync(): Promise<void> { await Promise.all(sockets.map((socket) => socket.sync())); }
async function clearEvents(): Promise<void> { await sync(); for (const socket of sockets) socket.events = []; }
function signal() { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; }
async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Task synchronization point not reached')), 5000); })]); }
  finally { if (timer) clearTimeout(timer); }
}
function pauseHierarchyWrite(employeeId: number) {
  const entered = signal(); const release = signal(); const original = database.tx; let paused = false;
  const spy = vi.spyOn(database, 'tx').mockImplementation((fn) => original((t) => fn({ ...t,
    one: async (sql, params = []) => {
      const result = await t.one(sql, params);
      if (!paused && /^insert into task_hierarchy/i.test(sql) && params[0] === employeeId) {
        paused = true; entered.resolve(); await release.promise;
      }
      return result;
    },
  } as Db)));
  return { entered: entered.promise, release: release.resolve, restore: () => spy.mockRestore() };
}
function pauseNextTransaction() {
  const entered = signal(); const release = signal(); const original = database.tx;
  const spy = vi.spyOn(database, 'tx').mockImplementationOnce(async (fn) => { entered.resolve(); await release.promise; return original(fn); });
  return { entered: entered.promise, release: release.resolve, restore: () => spy.mockRestore() };
}
async function waitForAdvisoryWait(key: number): Promise<number> {
  const end = Date.now() + 5000;
  for (;;) {
    const row = await db.one<{ pid: number }>(`select a.pid from pg_stat_activity a join pg_locks l on l.pid = a.pid
      where a.datname = current_database() and a.pid <> pg_backend_pid() and l.locktype = 'advisory'
      and l.classid = 0 and l.objid = $1 and l.objsubid = 1 and not l.granted
      and cardinality(pg_blocking_pids(a.pid)) > 0 limit 1`, [key]);
    if (row) return row.pid;
    if (Date.now() >= end) throw new Error('Expected real PostgreSQL advisory-lock wait was not observed');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeAll(async () => {
  const url = new URL(DATABASE_URL); // Injected random credentials only, never process.env.DATABASE_URL.
  expect(process.env.NODE_ENV === 'test' && url.hostname === 'localhost' && url.port === '54310'
    && url.pathname === '/teamtalk_test' && url.username === 'teamtalk' && url.password.length > 0 && !url.search && !url.hash).toBe(true);
  const control = new pg.Client({ connectionString: url.toString() });
  await safeStep(async () => {
    await control.connect();
    try {
      const row = (await control.query<{ database: string; directory: string }>("select current_database() as database, current_setting('data_directory') as directory")).rows[0];
      if (row?.database !== 'teamtalk_test' || row.directory !== fileURLToPath(new URL('../../.tmp/test-pg', import.meta.url))) throw new Error('Not the throwaway setup');
      await control.query(`create database ${DATABASE_NAME}`); // Fail on collision; never reuse/drop anything.
    } finally { await control.end(); }
  });
  url.pathname = `/${DATABASE_NAME}`;
  config = loadConfig({ NODE_ENV: 'test', PORT: '0', LISTEN_HOST: '127.0.0.1', DATABASE_URL: url.toString(), JWT_SECRET: testPassword(),
    DEMO_MODE: 'true', SEED_DEMO: 'false', EMPLOYEE_AUTH: 'false', EMAIL_PROVIDER: 'disabled', PURGE_UNUSED_UPLOADS: 'false',
    FAST_PASSWORD_HASH: 'true', RATE_LIMITS: 'false', LINK_PREVIEWS: 'false', LOG_REQUESTS: 'false', CALL_STUN_URLS: '', CALL_TURN_URLS: '' });
  running = await start(config, () => undefined); api = makeApi(`http://127.0.0.1:${running.port}`);
  stopScheduler(); stopCleanup(); await stopCallMaintenance();
  expect((await db.one<{ name: string }>('select current_database() as name'))?.name).toBe(DATABASE_NAME);
  admin = await person('admin');
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const socket of sockets.splice(0)) { socket.close(); await socket.waitClosed(); }
});
afterAll(async () => { await running?.close(); }); // Global setup alone owns database cleanup.

describe('task capability boundary and read-only defaults', () => {
  it('does not infer grants from job titles/email, mutate workspace roles, expose credentials, or write default rows on GET', async () => {
    const p = await person();
    status(await api.patch(`/api/admin/users/${p.id}`, admin.token, { title: 'HR Manager CEO Team Lead' }), 200);
    const before = await moduleSnapshot();
    const ctx = await context(p);
    expect(ctx.access).toEqual({ isAdmin: false, isHr: false, scopes: ['mine'], canAssign: false });
    expect(ctx.hierarchy).toMatchObject({ teamLead: null, manager: null, higherManager: null, hrAccess: false, revision: 0, updatedAt: null });
    expect(ctx.people.map((u) => u.id)).toEqual([p.id]); expect(ctx.assignable).toEqual([]);
    expect(ctx.demoMode).toBe(true); expect(ctx.notice).toMatch(/Only Admin assigns reporting links.*Progress belongs to the assignee/);
    expect(ctx.notice).toContain('Public shared demo credentials are not confidential production access.');
    expect((await list(p)).summary).toEqual(ZERO);
    expect((await performance(p)).employees).toEqual([{ employee: ctx.hierarchy.employee, ...ZERO }]);
    for (const row of (await api.get('/api/tasks/admin/people', admin.token)).body.employees as ReportingHierarchyDto[]) {
      expect(Object.keys(row.employee).sort()).toEqual(PERSON_KEYS);
    }
    await context(p); await hierarchy(p);
    expect(isDeepStrictEqual(before, await moduleSnapshot())).toBe(true);
    expect((await db.one<{ role: string }>('select role from users where id = $1', [p.id]))?.role).toBe('member');
    errorOnly(await api.get('/api/tasks/context'), 401);
    for (const path of ['/api/tasks?scope=all', '/api/tasks?scope=team', '/api/tasks/performance?scope=all', '/api/tasks/admin/people', '/api/tasks/admin/history']) errorOnly(await api.get(path, p.token), 403);
  });

  it('implements employee/primary Manager/Lead/Higher/HR/Admin/outsider access with authoritative flags', async () => {
    const f = await team(); const task = await create(f.manager, f.employee);
    expect(task).toMatchObject({ status: 'todo', progress: 0, priority: 'normal', description: '', dueAt: null, completedAt: null, revision: 1, evaluation: null });
    for (const [who, canEdit, canProgress] of [[admin, true, false], [f.manager, true, false], [f.employee, false, true], [f.lead, false, false], [f.higher, false, false], [f.hr, false, false]] as const) {
      const row = await get(who, task.id);
      expect(row.permissions).toEqual({ canEdit, canProgress, canEvaluate: false });
      expect(Object.keys(row.assignee).sort()).toEqual(PERSON_KEYS);
    }
    expect((await context(f.manager)).access.scopes).toEqual(['mine', 'team']);
    expect((await context(f.hr)).access.scopes).toEqual(['mine', 'all']);
    expect((await context(f.manager)).assignable.map((p) => p.id)).toEqual([f.employee.id]);
    expect((await context(f.lead)).assignable).toEqual([]);
    expect((await context(f.hr)).assignable).toEqual([]);
    expect((await context(f.employee)).hierarchy.manager?.id).toBe(f.manager.id);
    const unknown = await api.get('/api/tasks/9007199254740991', f.outsider.token);
    const hidden = await api.get(`/api/tasks/${task.id}`, f.outsider.token);
    errorOnly(unknown, 404); errorOnly(hidden, 404); expect(hidden.body).toEqual(unknown.body);
    const before = await moduleSnapshot();
    for (const who of [f.employee, f.manager, f.lead, f.higher, f.hr, f.outsider]) {
      errorOnly(await api.put(`/api/tasks/admin/people/${f.employee.id}/hierarchy`, who.token, hierarchyInput(await hierarchy(f.employee))), 403);
    }
    for (const who of [f.employee, f.lead, f.higher, f.hr, f.outsider]) errorOnly(await api.post('/api/tasks', who.token, { assigneeId: f.employee.id, title: 'Not authorized' }), 403);
    errorOnly(await api.post('/api/tasks', f.manager.token, { assigneeId: f.outsider.id, title: 'Not my report' }), 403);
    for (const who of [admin, f.manager, f.lead, f.higher, f.hr]) errorOnly(await api.put(`/api/tasks/${task.id}/progress`, who.token, { expectedRevision: 1, status: 'in_progress', progress: 20 }), 403);
    errorOnly(await api.put(`/api/tasks/${task.id}/progress`, f.outsider.token, { expectedRevision: 1, status: 'in_progress', progress: 20 }), 404);
    for (const who of [f.employee, f.lead, f.higher, f.hr]) errorOnly(await api.patch(`/api/tasks/${task.id}`, who.token, { expectedRevision: 1, title: 'Wrong editor' }), 403);
    expect(isDeepStrictEqual(before, await moduleSnapshot())).toBe(true);
  });
});

describe('hierarchy integrity, revision control and account Active status', () => {
  it('rejects self and mixed-edge cycles, rejects stale writes, accepts repeated supervisors, and preserves no-op revision/history', async () => {
    const a = await person(); const b = await person(); const c = await person();
    for (const key of ['teamLeadId', 'managerId', 'higherManagerId']) {
      const input = { ...hierarchyInput(await hierarchy(a)), [key]: a.id };
      errorOnly(await api.put(`/api/tasks/admin/people/${a.id}/hierarchy`, admin.token, input), 400);
    }
    await assign(a, { teamLeadId: b.id }); await assign(b, { managerId: c.id });
    const before = await moduleSnapshot();
    errorOnly(await api.put(`/api/tasks/admin/people/${c.id}/hierarchy`, admin.token, { ...hierarchyInput(await hierarchy(c)), higherManagerId: a.id }), 400);
    errorOnly(await api.put(`/api/tasks/admin/people/${a.id}/hierarchy`, admin.token, { ...hierarchyInput(await hierarchy(a)), expectedRevision: 0 }), 409);
    expect(isDeepStrictEqual(before, await moduleSnapshot())).toBe(true);
    const combined = await person(); const row = await assign(combined, { teamLeadId: c.id, managerId: c.id, higherManagerId: c.id });
    expect([row.teamLead?.id, row.manager?.id, row.higherManager?.id]).toEqual([c.id, c.id, c.id]);
    const noOpBefore = await moduleSnapshot();
    expect(await assign(combined, {})).toEqual(row);
    const untouched = await person(); await assign(untouched, {});
    expect((await hierarchy(untouched)).revision).toBe(0);
    expect(isDeepStrictEqual(noOpBefore, await moduleSnapshot())).toBe(true);
  });

  it('does not grant transitive access through a Manager’s own manager', async () => {
    const f = await team(); const ancestor = await person();
    await assign(f.manager, { managerId: ancestor.id });
    const childTask = await create(f.manager, f.employee); const managerTask = await create(admin, f.manager);
    errorOnly(await api.get(`/api/tasks/${childTask.id}`, ancestor.token), 404);
    expect((await list(ancestor, 'scope=team')).tasks.map((task) => task.id)).toEqual([managerTask.id]);
    expect((await performance(ancestor, 'scope=team')).employees.map((row) => row.employee.id)).toEqual([f.manager.id]);
  });

  it('separates active eligibility from connectivity, keeps inactive history, and leaves existing account protections in charge', async () => {
    const f = await team(); const task = await create(f.manager, f.employee);
    expect(running.hub.isOnline(f.employee.id)).toBe(false);
    expect((await context(f.manager)).assignable.some((p) => p.id === f.employee.id)).toBe(true);
    const employeeSocket = await open(f.employee);
    status(await api.patch(`/api/admin/users/${f.employee.id}`, admin.token, { isActive: false }), 200);
    expect(await employeeSocket.waitClosed()).toBe(4401);
    errorOnly(await api.get('/api/tasks/context', f.employee.token), 401);
    const login = await api.post('/api/auth/login', null, { email: f.employee.email, password: f.employee.password });
    expect([401, 403].includes(login.status)).toBe(true);
    for (const who of [admin, f.manager, f.lead, f.higher, f.hr]) expect((await get(who, task.id)).assignee.isActive).toBe(false);
    expect((await context(f.manager)).assignable).toEqual([]);
    errorOnly(await api.post('/api/tasks', admin.token, { assigneeId: f.employee.id, title: 'Inactive assignee' }), 400);
    status(await api.patch(`/api/admin/users/${f.manager.id}`, admin.token, { isActive: false }), 200);
    const historical = await assign(f.employee, { higherManagerId: f.lead.id });
    expect(historical.manager?.isActive).toBe(false); // Unchanged link retained, without login rights.
    errorOnly(await api.put(`/api/tasks/admin/people/${f.outsider.id}/hierarchy`, admin.token, { ...hierarchyInput(await hierarchy(f.outsider)), managerId: f.manager.id }), 400);
    errorOnly(await api.put(`/api/tasks/admin/people/${f.employee.id}/hierarchy`, admin.token, { ...hierarchyInput(historical), hrAccess: true }), 400);
    errorOnly(await api.patch(`/api/admin/users/${admin.id}`, admin.token, { isActive: false }), 403);
    const demo = await person('member', true);
    errorOnly(await api.patch(`/api/admin/users/${demo.id}`, admin.token, { isActive: false }), 403);
    expect(config.purgeUnusedUploads).toBe(false); expect(config.employeeAuth.enabled).toBe(false); expect(config.employeeAuth.emailProvider).toBe('disabled');
  });
});

describe('immutable assignment, owner progress and one final manual evaluation', () => {
  it('validates strictly and leaves every module row unchanged on malformed/forged payloads', async () => {
    const f = await team(); const task = await create(f.manager, f.employee);
    const before = await moduleSnapshot();
    for (const change of [{ title: 'x' }, { title: 'x'.repeat(151) }, { description: 'x'.repeat(4001) }, { title: '<b>Unsafe</b>' },
      { priority: 'urgent' }, { dueAt: '12/08/2026' }, { assigneeId: String(f.employee.id) }, { role: 'admin' }, { hrAccess: true }, { permissions: { canEdit: true } }]) {
      errorOnly(await api.post('/api/tasks', f.manager.token, { assigneeId: f.employee.id, title: 'Valid base title', ...change }), 400);
    }
    for (const value of [{ expectedRevision: 1, assigneeId: f.outsider.id }, { expectedRevision: 1, globalRole: 'admin' }, { title: 'Missing revision' }, { expectedRevision: 1 }]) errorOnly(await api.patch(`/api/tasks/${task.id}`, f.manager.token, value), 400);
    for (const [state, value] of [['todo', 1], ['done', 99], ['blocked', 100], ['in_progress', 100], ['in_progress', -1], ['in_progress', 1.5], ['done', 101]]) {
      errorOnly(await api.put(`/api/tasks/${task.id}/progress`, f.employee.token, { expectedRevision: 1, status: state, progress: value }), 400);
    }
    for (const change of [{ rating: 0 }, { rating: 6 }, { rating: 2.5 }, { comment: '' }, { comment: 'x'.repeat(2001) }, { reviewerId: f.employee.id }]) {
      errorOnly(await api.post(`/api/tasks/${task.id}/evaluation`, f.manager.token, { expectedRevision: 1, rating: 3, comment: 'Manual evidence', ...change }), 400);
    }
    for (const field of ['role', 'globalRole', 'actorName', 'employeeName', 'action', 'metadata']) {
      errorOnly(await api.put(`/api/tasks/admin/people/${f.employee.id}/hierarchy`, admin.token, { ...hierarchyInput(await hierarchy(f.employee)), [field]: 'forged' }), 400);
    }
    errorOnly(await api.del(`/api/tasks/${task.id}`, admin.token), 404);
    errorOnly(await api.del('/api/tasks/admin/history', admin.token), 404);
    expect(isDeepStrictEqual(before, await moduleSnapshot())).toBe(true);
    const valid = await create(f.manager, f.employee, '📋'.repeat(150), { description: 'z'.repeat(4000), dueAt: '2028-01-02T10:00:00+05:30', priority: 'high' });
    expect(valid.dueAt).toBe('2028-01-02T04:30:00.000Z');
  });

  it('tracks completion/reopening, rejects stale edits, locks reviewed tasks and never permits self-scoring', async () => {
    const f = await team(); let task = await create(f.manager, f.employee);
    errorOnly(await api.post(`/api/tasks/${task.id}/evaluation`, f.manager.token, { expectedRevision: task.revision, rating: 3, comment: 'Too early' }), 409);
    const edit = await api.patch(`/api/tasks/${task.id}`, f.manager.token, { expectedRevision: 1, title: 'Updated detail', dueAt: null }); status(edit, 200); task = edit.body.task;
    errorOnly(await api.patch(`/api/tasks/${task.id}`, f.manager.token, { expectedRevision: 1, title: 'Lost update' }), 409);
    task = await progress(f.employee, task, 'in_progress', 20); expect(task.completedAt).toBeNull();
    task = await progress(f.employee, task, 'blocked', 40);
    task = await progress(f.employee, task, 'done', 100); expect(task.completedAt).not.toBeNull();
    task = await progress(f.employee, task, 'in_progress', 75); expect(task.completedAt).toBeNull();
    task = await progress(f.employee, task, 'done', 100);
    for (const who of [f.employee, f.lead, f.higher, f.hr]) errorOnly(await api.post(`/api/tasks/${task.id}/evaluation`, who.token, { expectedRevision: task.revision, rating: 5, comment: 'Not a reviewer' }), 403);
    expect((await get(f.manager, task.id)).permissions.canEvaluate).toBe(true);
    const review = await api.post(`/api/tasks/${task.id}/evaluation`, f.manager.token, { expectedRevision: task.revision, rating: 4, comment: 'Manual evidence against the completed deliverable' });
    status(review, 200); task = review.body.task;
    expect(task.evaluation).toMatchObject({ rating: 4, reviewer: { id: f.manager.id } });
    expect(task.permissions).toEqual({ canEdit: false, canProgress: false, canEvaluate: false });
    const before = await moduleSnapshot();
    errorOnly(await api.patch(`/api/tasks/${task.id}`, admin.token, { expectedRevision: task.revision, title: 'Locked' }), 409);
    errorOnly(await api.put(`/api/tasks/${task.id}/progress`, f.employee.token, { expectedRevision: task.revision, status: 'todo', progress: 0 }), 409);
    errorOnly(await api.post(`/api/tasks/${task.id}/evaluation`, admin.token, { expectedRevision: task.revision, rating: 1, comment: 'Overwrite' }), 409);
    expect(isDeepStrictEqual(before, await moduleSnapshot())).toBe(true);
    let own = await create(admin, admin, 'Admin owns this task'); own = await progress(admin, own, 'done', 100);
    expect(own.permissions.canEvaluate).toBe(false);
    errorOnly(await api.post(`/api/tasks/${own.id}/evaluation`, admin.token, { expectedRevision: own.revision, rating: 5, comment: 'Self score' }), 403);
  });

  it('serializes concurrent final evaluations and revision-checked hierarchy writes', async () => {
    const f = await team(); const completed = await progress(f.employee, await create(f.manager, f.employee), 'done', 100);
    const reviews = await Promise.all([f.manager, admin].map((who) => api.post(`/api/tasks/${completed.id}/evaluation`, who.token, { expectedRevision: completed.revision, rating: 3, comment: 'One final review' })));
    expect(reviews.map((reply) => reply.status).sort()).toEqual([200, 409]);
    expect((await db.one<{ n: number }>('select count(*) as n from task_evaluations where task_id = $1', [completed.id]))?.n).toBe(1);
    const initial = hierarchyInput(await hierarchy(f.outsider));
    const writes = await Promise.all([f.manager, f.lead].map((who) => api.put(`/api/tasks/admin/people/${f.outsider.id}/hierarchy`, admin.token, { ...initial, managerId: who.id })));
    expect(writes.map((reply) => reply.status).sort()).toEqual([200, 409]);
    expect((await hierarchy(f.outsider)).revision).toBe(1);
  });
});

describe('millisecond task deadline contract', () => {
  it.each(['creation', 'update'] as const)('canonicalizes dueAt to UTC milliseconds without rounding on %s', async (operation) => {
    const employee = await person(); const socket = await open(employee);
    for (const [input, canonical, stored] of [
      ['2028-01-02T10:00:00.123456789+05:30', '2028-01-02T04:30:00.123Z', '2028-01-02T04:30:00.123000Z'],
      ['2028-12-31T23:59:59.999999999Z', '2028-12-31T23:59:59.999Z', '2028-12-31T23:59:59.999000Z'],
    ] as const) {
      let task = await create(admin, employee, 'Precise deadline fixture', operation === 'creation' ? { dueAt: input } : {});
      if (operation === 'update') {
        const reply = await api.patch(`/api/tasks/${task.id}`, admin.token, { expectedRevision: task.revision, dueAt: input });
        status(reply, 200); task = reply.body.task;
      }
      expect(task.dueAt).toBe(canonical); expect(await storedDeadline(task.id)).toBe(stored);
      await clearEvents(); const before = await moduleSnapshot();
      const same = await api.patch(`/api/tasks/${task.id}`, admin.token, { expectedRevision: task.revision, dueAt: input });
      status(same, 200); expect(same.body.task).toEqual(task);
      expect(isDeepStrictEqual(before, await moduleSnapshot())).toBe(true);
      await sync(); expect(socket.all('tasks.changed')).toEqual([]);
      const cleared = await api.patch(`/api/tasks/${task.id}`, admin.token, { expectedRevision: task.revision, dueAt: null });
      status(cleared, 200); expect(cleared.body.task).toMatchObject({ dueAt: null, revision: task.revision + 1 });
      expect(await storedDeadline(task.id)).toBeNull();
    }
  });

  it('preserves an exact stored deadline on metadata-only PATCH and changes it only when explicitly supplied', async () => {
    const employee = await person(); let task = await create(admin, employee, 'Unrelated metadata fixture');
    const precise = '2028-01-02T04:30:00.123456Z';
    // Fixture-only high precision, not a migration/backfill or a change to any existing task data.
    await db.query('update work_tasks set due_at = $2::timestamptz where id = $1', [task.id, precise]);
    expect(await storedDeadline(task.id)).toBe(precise);
    for (const change of [{ title: 'Changed title only' }, { description: 'Changed description only' }, { priority: 'high' }]) {
      const reply = await api.patch(`/api/tasks/${task.id}`, admin.token, { expectedRevision: task.revision, ...change });
      status(reply, 200); expect(reply.body.task.revision).toBe(task.revision + 1); task = reply.body.task;
      expect(task.dueAt).toBe('2028-01-02T04:30:00.123Z');
      expect(await storedDeadline(task.id)).toBe(precise);
    }
    const socket = await open(employee); await clearEvents(); const before = await moduleSnapshot();
    const same = await api.patch(`/api/tasks/${task.id}`, admin.token, { expectedRevision: task.revision, title: task.title });
    status(same, 200); expect(same.body.task).toEqual(task);
    expect(isDeepStrictEqual(before, await moduleSnapshot())).toBe(true);
    await sync(); expect(socket.all('tasks.changed')).toEqual([]);
    // The visible millisecond value matches, but an explicit deadline must compare at DB precision.
    const normalized = await api.patch(`/api/tasks/${task.id}`, admin.token, { expectedRevision: task.revision, dueAt: task.dueAt });
    status(normalized, 200); expect(normalized.body.task.revision).toBe(task.revision + 1);
    expect(await storedDeadline(task.id)).toBe('2028-01-02T04:30:00.123000Z');
  });
});

describe('scoped keyset paging, search and truthful manual summaries', () => {
  it('rejects NUL search strings with 400 without changing rows or invalidating readers', async () => {
    const employee = await person(); await create(admin, employee, 'NUL search fixture');
    const socket = await open(admin); await clearEvents(); const before = await moduleSnapshot();
    const replies: Reply[] = [];
    for (const q of ['%00', 'Scoped%00search', '%20%00%20']) replies.push(await api.get(`/api/tasks?q=${q}`, admin.token));
    expect(isDeepStrictEqual(before, await moduleSnapshot())).toBe(true);
    await sync(); expect(socket.all('tasks.changed')).toEqual([]);
    for (const reply of replies) {
      errorOnly(reply, 400); expect(reply.body.error.code).toBe('validation'); expect(reply.body.error.fields).toHaveProperty('q');
    }
  });

  it('never includes other teams in list/search/page/stats and keeps zero-task performance rows', async () => {
    const f = await team(); const zero = await person(); await assign(zero, { managerId: f.manager.id });
    const ids: number[] = [];
    for (let i = 0; i < 27; i++) ids.push((await create(f.manager, f.employee, `Scoped page ${i}`, { dueAt: '2000-01-01T00:00:00Z' })).id);
    const hidden = await create(admin, f.outsider, 'Outsider hidden-only-term');
    const ownManager = await create(admin, f.manager, 'Manager own private allocation');
    const page1 = await list(f.manager, 'scope=team&q=Scoped');
    expect(page1.tasks).toHaveLength(25); expect(page1.total).toBe(27); expect(page1.summary).toEqual({ ...ZERO, total: 27, todo: 27, overdue: 27 });
    const page2 = await list(f.manager, `scope=team&q=Scoped&before=${page1.nextCursor}`);
    expect(page2.tasks).toHaveLength(2); expect(page2.nextCursor).toBeNull(); expect(page2.total).toBe(27);
    expect([...page1.tasks, ...page2.tasks].map((row) => row.id)).toEqual(ids.toReversed());
    expect((await list(f.manager, `scope=team&assigneeId=${f.outsider.id}`)).summary).toEqual(ZERO);
    expect((await list(f.manager, 'scope=team&q=hidden-only-term')).summary).toEqual(ZERO);
    expect((await list(f.hr, 'scope=all&q=hidden-only-term')).tasks.map((row) => row.id)).toEqual([hidden.id]);
    expect((await list(f.manager)).tasks.map((row) => row.id)).toEqual([ownManager.id]);
    expect((await list(f.employee, `scope=mine&assigneeId=${f.outsider.id}`)).total).toBe(0);
    expect((await list(f.manager, `scope=team&q=${encodeURIComponent("%' OR 1=1 --")}`)).total).toBe(0);
    const literal = await create(f.manager, f.employee, 'Literal 50%_ completion');
    expect((await list(f.manager, `scope=team&q=${encodeURIComponent('%_')}`)).tasks.map((row) => row.id)).toEqual([literal.id]);
    const first = await performance(f.manager, 'scope=team&limit=1');
    const second = await performance(f.manager, `scope=team&limit=1&before=${first.nextCursor}`);
    const both = [...first.employees, ...second.employees];
    expect(first.total).toBe(2); expect(second.nextCursor).toBeNull();
    expect(both.map((row) => row.employee.id).sort((a, b) => a - b)).toEqual([f.employee.id, zero.id].sort((a, b) => a - b));
    expect(both.find((row) => row.employee.id === zero.id)).toEqual({ employee: (await context(zero)).hierarchy.employee, ...ZERO });
    const allIds: number[] = []; let cursor: number | null = null;
    do { const p = await performance(f.hr, `scope=all&limit=100${cursor === null ? '' : `&before=${cursor}`}`); allIds.push(...p.employees.map((r) => r.employee.id)); cursor = p.nextCursor; } while (cursor !== null);
    expect(allIds.length).toBe((await db.one<{ n: number }>('select count(*) as n from users'))!.n);
    expect(new Set(allIds).size).toBe(allIds.length);
    for (const query of ['limit=0', 'limit=101', 'limit=1e2', 'limit=1&limit=2', 'before=-1', 'before=1.5', 'scope=everything', 'q=' + 'x'.repeat(201)]) errorOnly(await api.get(`/api/tasks?${query}`, admin.token), 400);
    errorOnly(await api.get('/api/tasks/performance?scope=all&limit=101', f.hr.token), 400);
    errorOnly(await api.get('/api/tasks/admin/history?before=1e3', admin.token), 400);
  });

  it.each(['/api/tasks', '/api/tasks/performance'])('uses post-lock statement time for overdue counts at %s', async (path) => {
    const employee = await person(); const task = await create(admin, employee, 'Deadline crosses while queued');
    const holder = await database.getPool().connect();
    let pending: Promise<Reply> | undefined; let committed = false;
    try {
      await holder.query('begin');
      await holder.query("set local statement_timeout = '5s'");
      await holder.query("set local lock_timeout = '5s'");
      await holder.query('select pg_advisory_xact_lock($1)', [TASK_ORGANIZATION_LOCK]);
      pending = api.get(path, employee.token);
      const pid = await waitForAdvisoryWait(TASK_ORGANIZATION_LOCK); // Bounded, real PostgreSQL wait.
      // Put the fixture deadline strictly between the queued transaction start and lock release.
      // Database time + observed blocking avoids guessed deadline delays or fake clocks.
      await holder.query('update work_tasks set due_at = clock_timestamp() where id = $1', [task.id]);
      const timing = (await holder.query<{ after_start: boolean; elapsed: boolean; still_waiting: boolean }>(
        `select a.xact_start < w.due_at as after_start, w.due_at < clock_timestamp() as elapsed,
          pg_backend_pid() = any(pg_blocking_pids(a.pid)) as still_waiting
         from work_tasks w cross join pg_stat_activity a
         where w.id = $1 and a.pid = $2 and a.datname = current_database()`, [task.id, pid])).rows[0];
      expect(timing).toEqual({ after_start: true, elapsed: true, still_waiting: true });
      await holder.query('commit'); committed = true;
    } finally {
      try { if (!committed) await holder.query('rollback'); }
      finally { holder.release(); }
      if (pending) await within(pending);
    }
    const reply = await pending!; status(reply, 200);
    const summary = path === '/api/tasks' ? (reply.body as WorkTasksResponse).summary : (reply.body as TaskPerformanceResponse).employees[0];
    expect(summary).toMatchObject({ total: 1, todo: 1, overdue: 1 });
  });

  it('averages manual reviews only, with null for unreviewed people and no fabricated score/rank', async () => {
    const f = await team();
    for (const rating of [2, 5]) {
      const done = await progress(f.employee, await create(f.manager, f.employee), 'done', 100);
      status(await api.post(`/api/tasks/${done.id}/evaluation`, f.manager.token, { expectedRevision: done.revision, rating, comment: 'Observed manual review' }), 200);
    }
    await create(f.manager, f.employee, 'Unreviewed task');
    const summary = (await list(f.employee)).summary;
    expect(summary).toEqual({ ...ZERO, total: 3, done: 2, todo: 1, reviewed: 2, averageRating: 3.5 });
    const stats = (await performance(f.manager, 'scope=team')).employees[0]!;
    expect(stats.averageRating).toBe(3.5); expect(stats.reviewed).toBe(2);
    expect(Object.keys(stats).sort()).toEqual([...Object.keys(ZERO), 'employee'].sort());
    expect((await performance(f.outsider)).employees[0]!.averageRating).toBeNull();
  });
});

describe('atomic changes and minimal append-only module access history', () => {
  it('rolls back hierarchy, HR grant and the first history insert if the second history insert fails', async () => {
    const employee = await person(); const manager = await person(); const socket = await open(admin); await clearEvents();
    const before = await moduleSnapshot();
    await db.query("alter table task_access_history add constraint tasks_test_history_failure check (action <> 'hr.granted') not valid");
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      errorOnly(await api.put(`/api/tasks/admin/people/${employee.id}/hierarchy`, admin.token, { expectedRevision: 0, teamLeadId: null, managerId: manager.id, higherManagerId: null, hrAccess: true }), 500);
      expect(isDeepStrictEqual(before, await moduleSnapshot())).toBe(true);
      await sync(); expect(socket.all('tasks.changed')).toEqual([]);
    } finally { await db.query('alter table task_access_history drop constraint tasks_test_history_failure'); }
  });

  it('rolls back the final review insert if its task revision update fails', async () => {
    const f = await team(); const done = await progress(f.employee, await create(f.manager, f.employee), 'done', 100);
    const socket = await open(f.employee); await clearEvents(); const before = await moduleSnapshot();
    await db.query(`alter table work_tasks add constraint tasks_test_revision_failure check (id <> ${done.id} or revision = ${done.revision}) not valid`);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      errorOnly(await api.post(`/api/tasks/${done.id}/evaluation`, f.manager.token, { expectedRevision: done.revision, rating: 4, comment: 'Must roll back with task revision' }), 500);
      expect(isDeepStrictEqual(before, await moduleSnapshot())).toBe(true);
      await sync(); expect(socket.all('tasks.changed')).toEqual([]);
    } finally { await db.query('alter table work_tasks drop constraint tasks_test_revision_failure'); }
  });

  it('records only fixed actions and bounded persisted identities, without granting global roles', async () => {
    const employee = await person(); const supervisor = await person(); const auditAdmin = await person('admin');
    await context(auditAdmin); // Warm middleware name before a fixture-only legacy rename.
    await db.query('update users set name = $2 where id = $1', [auditAdmin.id, 'Persisted 🧭'.repeat(20)]);
    await db.query('update users set name = $2 where id = $1', [employee.id, 'Employee 📋'.repeat(20)]);
    const usersBefore = await db.many('select id, email, password_hash, role, is_active from users order by id');
    const first = await api.put(`/api/tasks/admin/people/${employee.id}/hierarchy`, auditAdmin.token, { expectedRevision: 0, teamLeadId: supervisor.id, managerId: supervisor.id, higherManagerId: supervisor.id, hrAccess: true }); status(first, 200);
    await assign(employee, { hrAccess: false });
    const rows = (await allHistory()).filter((event) => event.employeeId === employee.id).toReversed();
    expect(rows.map((r) => r.action)).toEqual(['hierarchy.changed', 'hr.granted', 'hr.revoked']);
    expect(rows[0]!.actorName.startsWith('Persisted')).toBe(true); expect([...rows[0]!.actorName]).toHaveLength(60);
    expect([...rows[0]!.employeeName]).toHaveLength(60);
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(['id', 'createdAt', 'actorId', 'actorName', 'employeeId', 'employeeName', 'action'].sort());
    const serialized = JSON.stringify(rows);
    expect(secrets.every((secret) => !serialized.includes(secret))).toBe(true);
    expect(isDeepStrictEqual(usersBefore, await db.many('select id, email, password_hash, role, is_active from users order by id'))).toBe(true);
    const columns = await db.many<{ column_name: string }>("select column_name from information_schema.columns where table_schema = 'public' and table_name = 'task_access_history' order by ordinal_position");
    expect(columns.map((r) => r.column_name)).toEqual(['id', 'created_at', 'actor_id', 'actor_name', 'employee_id', 'employee_name', 'action']);
    const history = await allHistory(); const head = await api.get('/api/tasks/admin/history?limit=1', admin.token); status(head, 200);
    expect(head.body.events[0].id).toBe(history[0]!.id);
    const next = await api.get(`/api/tasks/admin/history?limit=1&before=${head.body.nextCursor}`, admin.token); status(next, 200);
    expect(next.body.events[0].id).toBe(history[1]!.id);
  });

  it('does not report a committed create/progress/evaluation/hierarchy as rolled back when WS delivery fails', async () => {
    const f = await team(); vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const send = vi.spyOn(running.hub, 'sendToUsers').mockImplementation(() => { throw new Error('Injected socket failure'); });
    let task = await create(f.manager, f.employee, 'Committed despite socket failure');
    task = await progress(f.employee, task, 'done', 100);
    const review = await api.post(`/api/tasks/${task.id}/evaluation`, f.manager.token, { expectedRevision: task.revision, rating: 4, comment: 'Still committed' }); status(review, 200);
    await assign(f.outsider, { managerId: f.manager.id });
    send.mockRestore();
    expect((await get(f.employee, task.id)).evaluation?.rating).toBe(4);
    expect((await hierarchy(f.outsider)).manager?.id).toBe(f.manager.id);
  });
});

describe('fresh authorization after actual lock waits and after middleware', () => {
  it.each(['manager', 'lead', 'higher', 'hr'] as const)('revokes %s access before a queued request reads organization rows', async (kind) => {
    const f = await team(); const task = await create(f.manager, f.employee);
    const target = kind === 'hr' ? f.hr : f.employee;
    const input = hierarchyInput(await hierarchy(target));
    if (kind === 'hr') input.hrAccess = false;
    else if (kind === 'manager') input.managerId = null;
    else if (kind === 'lead') input.teamLeadId = null;
    else input.higherManagerId = null;
    const gate = pauseHierarchyWrite(target.id);
    const revoke = api.put(`/api/tasks/admin/people/${target.id}/hierarchy`, admin.token, input);
    let pending: Promise<Reply> | undefined;
    try {
      await within(gate.entered);
      pending = kind === 'manager'
        ? api.patch(`/api/tasks/${task.id}`, f.manager.token, { expectedRevision: task.revision, title: 'Must not survive revocation' })
        : api.get(kind === 'hr' ? '/api/tasks/performance?scope=all' : `/api/tasks/${task.id}`, f[kind].token);
      const pid = await waitForAdvisoryWait(TASK_ORGANIZATION_LOCK);
      expect((await db.one<{ held: boolean }>("select exists (select 1 from pg_locks where pid = $1 and locktype = 'advisory' and classid = 0 and objid = 727408 and mode = 'ShareLock' and granted) as held", [pid]))?.held).toBe(true);
    } finally { gate.release(); await revoke; if (pending) await pending; gate.restore(); }
    status(await revoke, 200); errorOnly(await pending!, kind === 'hr' ? 403 : 404);
    expect((await get(admin, task.id)).title).toBe(task.title);
    const ctx = await context(f[kind]); expect(ctx.access.scopes).toEqual(['mine']);
  });

  it.each(['deactivate', 'revoke-session', 'expire-session', 'demote-admin'] as const)('rechecks %s after middleware but before the module transaction', async (kind) => {
    const actor = await person(kind === 'demote-admin' ? 'admin' : 'member'); const target = await person();
    const task = await create(admin, actor); await context(actor);
    const gate = pauseNextTransaction();
    const pending = kind === 'demote-admin' ? api.post('/api/tasks', actor.token, { assigneeId: target.id, title: 'No stale admin grant' })
      : api.put(`/api/tasks/${task.id}/progress`, actor.token, { expectedRevision: 1, status: 'in_progress', progress: 20 });
    try {
      await within(gate.entered);
      if (kind === 'deactivate') status(await api.patch(`/api/admin/users/${actor.id}`, admin.token, { isActive: false }), 200);
      else if (kind === 'demote-admin') status(await api.patch(`/api/admin/users/${actor.id}`, admin.token, { role: 'member' }), 200);
      else if (kind === 'expire-session') await db.query("update sessions set expires_at = now() - interval '1 second' where id = $1", [actor.sessionId]);
      else await db.query('update sessions set revoked_at = now() where id = $1', [actor.sessionId]);
    } finally { gate.release(); await pending; gate.restore(); }
    errorOnly(await pending, kind === 'demote-admin' ? 403 : 401);
    expect((await get(admin, task.id)).revision).toBe(1);
    expect((await list(target)).total).toBe(0);
  });

  it('does not invert organization/account locks when account deactivation waits behind admitted module work', async () => {
    const f = await team(); const task = await create(f.manager, f.employee);
    const gate = pauseHierarchyWrite(f.employee.id);
    const change = api.put(`/api/tasks/admin/people/${f.employee.id}/hierarchy`, admin.token, { ...hierarchyInput(await hierarchy(f.employee)), higherManagerId: f.lead.id });
    let update: Promise<Reply> | undefined; let deactivate: Promise<Reply> | undefined;
    try {
      await within(gate.entered);
      update = api.put(`/api/tasks/${task.id}/progress`, f.employee.token, { expectedRevision: 1, status: 'in_progress', progress: 10 });
      await waitForAdvisoryWait(TASK_ORGANIZATION_LOCK);
      deactivate = api.patch(`/api/admin/users/${f.employee.id}`, admin.token, { isActive: false });
      await waitForAdvisoryWait(727_408);
    } finally { gate.release(); await change; if (update) await update; if (deactivate) await deactivate; gate.restore(); }
    status(await change, 200); status(await update!, 200); status(await deactivate!, 200);
    errorOnly(await api.get('/api/tasks/context', f.employee.token), 401);
  });
});

describe('targeted payload-free WebSocket invalidation', () => {
  it('deduplicates readers, includes former scopes only for cache clearing, and never broadcasts task activity', async () => {
    const f = await team();
    const watched = new Map<Person, Socket>();
    for (const who of [admin, f.employee, f.manager, f.lead, f.higher, f.hr, f.outsider]) watched.set(who, await open(who));
    await clearEvents(); let task = await create(f.manager, f.employee, 'Do not leak this task title'); await sync();
    for (const [who, socket] of watched) expect(socket.all('tasks.changed')).toEqual(who === f.outsider ? [] : [{ t: 'tasks.changed' }]);
    await clearEvents();
    const current = await hierarchy(f.employee);
    await assign(f.employee, {});
    errorOnly(await api.put(`/api/tasks/admin/people/${f.employee.id}/hierarchy`, admin.token, { ...hierarchyInput(current), expectedRevision: 0 }), 409);
    errorOnly(await api.put(`/api/tasks/${task.id}/progress`, f.manager.token, { expectedRevision: task.revision, status: 'in_progress', progress: 30 }), 403);
    await sync(); for (const socket of watched.values()) expect(socket.all('tasks.changed')).toEqual([]);
    await assign(f.employee, { teamLeadId: f.manager.id, higherManagerId: f.manager.id }); await sync();
    for (const who of [f.lead, f.higher, f.manager, f.employee, admin, f.hr]) expect(watched.get(who)!.all('tasks.changed')).toEqual([{ t: 'tasks.changed' }]);
    expect(watched.get(f.outsider)!.all('tasks.changed')).toEqual([]);
    await clearEvents(); task = await progress(f.employee, task, 'in_progress', 50); await sync();
    expect(watched.get(f.manager)!.all('tasks.changed')).toEqual([{ t: 'tasks.changed' }]); // Three slots, one invalidation.
    for (const who of [f.lead, f.higher, f.outsider]) expect(watched.get(who)!.all('tasks.changed')).toEqual([]);
    await clearEvents(); await assign(f.hr, { hrAccess: false }); await sync();
    expect(watched.get(f.hr)!.all('tasks.changed')).toEqual([{ t: 'tasks.changed' }]);
    await clearEvents(); task = await progress(f.employee, task, 'done', 100); await sync();
    expect(watched.get(f.hr)!.all('tasks.changed')).toEqual([]);
    errorOnly(await api.get(`/api/tasks/${task.id}`, f.hr.token), 404);
    await clearEvents(); await assign(f.employee, { managerId: null, teamLeadId: null, higherManagerId: null }); await sync();
    expect(watched.get(f.manager)!.all('tasks.changed')).toEqual([{ t: 'tasks.changed' }]);
    await clearEvents();
    status(await api.post(`/api/tasks/${task.id}/evaluation`, admin.token, { expectedRevision: task.revision, rating: 4, comment: 'Do not leak this evaluation' }), 200);
    await sync();
    for (const who of [f.manager, f.lead, f.higher, f.hr, f.outsider]) expect(watched.get(who)!.all('tasks.changed')).toEqual([]);
    for (const who of [admin, f.employee]) expect(watched.get(who)!.all('tasks.changed')).toEqual([{ t: 'tasks.changed' }]);
  });
});
