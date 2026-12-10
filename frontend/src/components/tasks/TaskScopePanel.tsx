import { ClipboardList, Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { useTaskCursor, useTaskRead, type TaskGuard } from '../../lib/task-requests.ts';
import { activeAssignees, TASK_STATUS_LABELS, taskScopeLabel } from '../../lib/task-utils.ts';
import type { TaskContextResponse, TaskPerformanceResponse, TaskScope, TaskStatus, WorkTasksResponse } from '../../types.ts';
import { Button, Empty, Field, Notice, Tabs, useNow } from '../ui.tsx';
import { PerformanceCards, TASK_FIELD, TaskCard, TaskPagination, TaskReadState, TaskSummary } from './TaskViews.tsx';

function TaskList({ scope, context, guard, open }: { scope: TaskScope; context: TaskContextResponse; guard: TaskGuard; open: (id: number) => void }) {
  const now = useNow(); // Presentation clock only: it never requests data or keeps a session alive.
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<TaskStatus | ''>('');
  const [employee, setEmployee] = useState('');
  const cursor = useTaskCursor();
  const read = useTaskRead<WorkTasksResponse>('/api/tasks', { scope, status, assigneeId: scope === 'mine' ? undefined : employee, q: query, before: cursor.before, limit: 25 }, guard);
  return <section aria-label={`${taskScopeLabel(scope, context.access.isHr)} list`} className="space-y-4">
    <form className="grid min-w-0 items-end gap-3 sm:grid-cols-2 xl:grid-cols-4" onSubmit={(event) => { event.preventDefault(); setQuery(search.trim()); cursor.first(); }}>
      <div className="flex min-w-0 items-end gap-2 xl:col-span-2"><div className="min-w-0 flex-1"><Field label="Search tasks"><input className={TASK_FIELD} type="search" value={search} maxLength={150} placeholder="Task title or description" onChange={(event) => setSearch(event.target.value)} /></Field></div><Button className="min-h-11" type="submit" aria-label="Search tasks" icon={<Search size={16} aria-hidden="true" />}>Search</Button></div>
      <Field label="Status filter"><select className={TASK_FIELD} value={status} onChange={(event) => { setStatus(event.target.value as TaskStatus | ''); cursor.first(); }}><option value="">All statuses</option>{Object.entries(TASK_STATUS_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></Field>
      {scope !== 'mine' && <Field label="Employee filter"><select className={TASK_FIELD} value={employee} onChange={(event) => { setEmployee(event.target.value); cursor.first(); }}><option value="">All employees in this scope</option>{context.people.map((person) => <option key={person.id} value={person.id}>{person.name} · @{person.handle}{person.isActive ? '' : ' (Inactive)'}</option>)}</select></Field>}
    </form>
    {read.data ? <>
      <TaskSummary summary={read.data.summary} />
      <p role="status" className="text-sm text-fg-soft">{read.data.total} matching {read.data.total === 1 ? 'task' : 'tasks'} · {read.data.tasks.length} on this page. Summary covers all matches, not just this page.</p>
      {read.data.tasks.length ? <div className="grid min-w-0 gap-3 lg:grid-cols-2">{read.data.tasks.map((task) => <TaskCard key={task.id} task={task} now={now} open={open} />)}</div>
        : <Empty icon={<ClipboardList size={24} aria-hidden="true" />} title="No matching tasks"><p>{query || status || employee ? 'Try a different search or filter.' : 'No tasks have been assigned in this scope.'}</p></Empty>}
      <TaskPagination {...cursor} nextCursor={read.data.nextCursor} />
    </> : <TaskReadState {...read} retry={read.reload} />}
  </section>;
}
function PerformancePane({ scope, guard }: { scope: TaskScope; guard: TaskGuard }) {
  const cursor = useTaskCursor();
  const read = useTaskRead<TaskPerformanceResponse>('/api/tasks/performance', { scope, before: cursor.before, limit: 25 }, guard);
  return <section className="space-y-4" aria-labelledby="task-performance-heading">
    <h3 id="task-performance-heading" className="font-semibold">Performance & manual reviews</h3>
    <Notice>Factual task counts and average manual task ratings for the whole selected scope. Task-list search, status and employee filters do not apply here. No automatic productivity score or employee ranking is calculated.</Notice>
    {read.data ? <>
      <p role="status" className="text-sm text-fg-soft">{read.data.total} {read.data.total === 1 ? 'employee' : 'employees'} in this scope · {read.data.employees.length} on this page.</p>
      {read.data.employees.length ? <PerformanceCards employees={read.data.employees} /> : <p className="py-6 text-sm text-fg-mute">No employee performance records in this scope.</p>}
      <TaskPagination {...cursor} nextCursor={read.data.nextCursor} noun="employees" />
    </> : <TaskReadState {...read} retry={read.reload} />}
  </section>;
}
export function TaskScopePanel({ scope, context, guard, open, create, pane, onPane }: { scope: TaskScope; context: TaskContextResponse; guard: TaskGuard; open: (id: number) => void; create: () => void; pane: 'tasks' | 'performance'; onPane: (pane: 'tasks' | 'performance') => void }) {
  const canCreate = activeAssignees(context).length > 0;
  const panes = [{ id: 'tasks' as const, label: 'Task list' }, { id: 'performance' as const, label: 'Performance & reviews' }];
  return <div className="space-y-4">
    {context.access.isAdmin ? <section className="admin-hero" aria-label="Admin task overview">
      <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-5">
        <div className="min-w-0 flex-1"><p className="admin-kicker">{scope === 'all' ? 'Workspace-wide oversight' : scope === 'team' ? 'Reporting team' : 'Personal task view'}</p>
          <h2 className="admin-heading mt-2">{taskScopeLabel(scope, context.access.isHr)}</h2>
          <p className="admin-description mt-3 max-w-2xl text-sm">{scope === 'all' ? 'Monitor employee assignments and completed work across the workspace. Completion and manual review ratings are separate measures.' : scope === 'mine' ? 'These counts cover only your own assignments. Choose All tasks above to see employee progress across the workspace.' : 'Monitor the employees explicitly linked to your reporting positions.'}</p>
        </div>
        {canCreate && <Button className="admin-hero-action min-h-11" variant="primary" icon={<Plus size={16} aria-hidden="true" />} onClick={create}>Create task</Button>}
      </div>
    </section> : <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 flex-1"><h2 className="text-lg font-bold">{taskScopeLabel(scope, context.access.isHr)}</h2><p className="mt-1 text-sm text-fg-soft">{scope === 'mine' ? 'Your assignments, progress and final manual reviews.' : scope === 'team' ? 'Monitor employees explicitly assigned to you. Write controls appear only when the server authorizes them.' : 'Workspace-wide task visibility. HR access alone is read-only.'}</p></div>
      {canCreate && <Button className="min-h-11" variant="primary" icon={<Plus size={16} aria-hidden="true" />} onClick={create}>Create task</Button>}
    </div>}
    {context.access.canAssign && !canCreate && <Notice>No active employees are available for you to assign. Reporting assignments and account activation are separate Admin actions.</Notice>}
    <Tabs tabs={panes} value={pane} onChange={onPane} label="Task information" idPrefix="task-information-tab" panelId="task-information-panel" className="min-w-0 flex-wrap px-0 [&_button]:min-h-11" />
    <div id="task-information-panel" role="tabpanel" aria-label={panes.find((item) => item.id === pane)?.label} aria-labelledby={`task-information-tab-${pane}`}>
      {pane === 'tasks' ? <TaskList scope={scope} context={context} guard={guard} open={open} /> : <PerformancePane scope={scope} guard={guard} />}
    </div>
  </div>;
}
