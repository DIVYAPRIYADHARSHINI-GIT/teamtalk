// Small, text-only views shared by task screens. No authority is inferred from job titles or roles.
import { CalendarClock, ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { formatFull } from '../../lib/format.ts';
import { manualRatingLabel, TASK_PRIORITY_LABELS, TASK_STATUS_LABELS, taskIsOverdue } from '../../lib/task-utils.ts';
import type { ReportingHierarchyDto, TaskAccessEventDto, TaskEmployeePerformanceDto, TaskPersonDto, TaskSummaryDto, WorkTaskDto } from '../../types.ts';
import { Avatar, Button, Notice, Spinner, Tag } from '../ui.tsx';

export const TASK_FIELD = 'field min-h-11 min-w-0';
export const TASK_PANEL = 'min-w-0 rounded-xl border border-line bg-bg p-4 [overflow-wrap:anywhere]';

export function TaskReadState({ loading, error, retry }: { loading: boolean; error: string | null; retry: () => void }) {
  if (loading) return <p role="status" className="flex items-center gap-2 py-6 text-sm text-fg-soft"><Spinner />Loading current task information…</p>;
  if (!error) return null;
  return <Notice tone="danger"><p role="alert">{error}</p><Button className="mt-3 min-h-11" icon={<RefreshCw size={16} aria-hidden="true" />} onClick={retry}>Try again</Button></Notice>;
}
export function TaskWriteNotice({ error, needsRefresh, refresh }: { error: string | null; needsRefresh: boolean; refresh: () => void }) {
  if (!error) return null;
  return <Notice tone="danger"><p role="alert">{error}</p>{needsRefresh && <Button className="mt-3 min-h-11" onClick={refresh}>Refresh current data</Button>}</Notice>;
}
export function TaskPagination({ page, nextCursor, previous, next, noun = 'tasks' }: { page: number; nextCursor: number | null; previous: () => void; next: (cursor: number) => void; noun?: string }) {
  if (page === 1 && nextCursor === null) return null;
  return <nav aria-label={`${noun} pages`} className="mt-4 flex flex-wrap items-center gap-2">
    <Button className="min-h-11" disabled={page === 1} icon={<ChevronLeft size={16} aria-hidden="true" />} onClick={previous}>Previous</Button>
    <span role="status" className="px-2 text-sm text-fg-soft">Page {page}</span>
    <Button className="min-h-11" disabled={nextCursor === null} onClick={() => { if (nextCursor !== null) next(nextCursor); }}>Next {noun}<ChevronRight size={16} aria-hidden="true" /></Button>
  </nav>;
}
export function TaskTime({ value, empty = 'Time unavailable' }: { value: string | null; empty?: string }) {
  return value && Number.isFinite(Date.parse(value)) ? <time dateTime={value}>{formatFull(value)}</time> : <span>{empty}</span>;
}
export function TaskPerson({ person }: { person: TaskPersonDto }) {
  return <div className="flex min-w-0 items-start gap-2.5">
    <Avatar user={person} size={32} />
    <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
      <p className="font-semibold">{person.name}</p>
      <p className="text-xs text-fg-mute">@{person.handle}{person.title ? ` · ${person.title}` : ''}</p>
      <div className="mt-1 flex flex-wrap gap-1"><Tag tone={person.isActive ? 'success' : 'neutral'}>{person.isActive ? 'Active' : 'Inactive'}</Tag>{person.isDemo && <Tag>Demo login</Tag>}</div>
    </div>
  </div>;
}
export function HierarchyCards({ hierarchy }: { hierarchy: ReportingHierarchyDto }) {
  const cards = [{ label: 'Team Lead', person: hierarchy.teamLead }, { label: 'Manager', person: hierarchy.manager }, { label: 'Higher Manager', person: hierarchy.higherManager }];
  return <dl className="grid min-w-0 gap-3 md:grid-cols-3" aria-label="Explicit reporting assignments">
    {cards.map(({ label, person }) => <div key={label} className={TASK_PANEL}>
      <dt className="mb-3 text-xs font-semibold uppercase tracking-wide text-fg-mute">{label}</dt>
      <dd>{person ? <TaskPerson person={person} /> : <><p className="font-semibold">Unassigned</p><p className="mt-1 text-sm text-fg-mute">An Admin has not assigned this position.</p></>}</dd>
    </div>)}
  </dl>;
}
export function TaskSummary({ summary }: { summary: TaskSummaryDto }) {
  const values = [
    { label: 'Tasks', value: summary.total, hint: `${summary.todo} to do` },
    { label: 'In progress', value: summary.inProgress },
    { label: 'Blocked', value: summary.blocked },
    { label: 'Done', value: summary.done },
    { label: 'Overdue', value: summary.overdue },
    { label: 'Manual reviews', value: summary.reviewed, hint: `Average: ${manualRatingLabel(summary.averageRating)}` },
  ];
  return <dl aria-label="Summary of matching tasks" className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
    {values.map(({ label, value, hint }) => <div key={label} className={TASK_PANEL}>
      <dt className="text-xs font-semibold text-fg-mute">{label}</dt><dd className="mt-1 text-2xl font-bold tabular-nums">{value}</dd>{hint && <dd className="mt-1 text-xs text-fg-soft">{hint}</dd>}
    </div>)}
  </dl>;
}
export function TaskProgress({ progress }: { progress: number }) {
  return <div className="mt-3">
    <p className="mb-1 text-xs font-medium text-fg-soft">Progress · {progress}%</p>
    <div role="progressbar" aria-label="Task progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress} className="h-2 overflow-hidden rounded-full bg-mute"><div className="h-full rounded-full bg-accent" style={{ width: `${Math.max(0, Math.min(100, progress))}%` }} /></div>
  </div>;
}
export function TaskCard({ task, now, open }: { task: WorkTaskDto; now: Date; open: (id: number) => void }) {
  return <article className={TASK_PANEL} aria-labelledby={`task-title-${task.id}`}>
    <div className="flex flex-wrap items-center gap-1.5">
      <Tag tone={task.status === 'done' ? 'success' : task.status === 'blocked' ? 'warn' : 'neutral'}>{TASK_STATUS_LABELS[task.status]}</Tag>
      <Tag tone={task.priority === 'high' ? 'warn' : 'neutral'}>{TASK_PRIORITY_LABELS[task.priority]} priority</Tag>
      {task.evaluation && <Tag tone="accent">Reviewed · {task.evaluation.rating} / 5</Tag>}
      {taskIsOverdue(task, now) && <Tag tone="danger">Overdue</Tag>}
    </div>
    <h3 id={`task-title-${task.id}`} className="mt-3 font-semibold [overflow-wrap:anywhere]">{task.title}</h3>
    {task.description && <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-sm text-fg-soft [overflow-wrap:anywhere]">{task.description}</p>}
    <TaskProgress progress={task.progress} />
    <div className="mt-4 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0 flex-1 space-y-2 text-sm"><TaskPerson person={task.assignee} /><p className="flex items-start gap-1.5 text-xs text-fg-mute"><CalendarClock size={14} className="mt-0.5 shrink-0" aria-hidden="true" /><span>Due: <TaskTime value={task.dueAt} empty="No due date" /></span></p></div>
      <Button className="min-h-11" aria-label={`Open task: ${task.title}`} onClick={() => open(task.id)}>Open task</Button>
    </div>
  </article>;
}
export function PerformanceCards({ employees }: { employees: TaskEmployeePerformanceDto[] }) {
  return <ul className="grid gap-3 lg:grid-cols-2" aria-label="Employee task counts and manual ratings">
    {employees.map((row) => <li key={row.employee.id} className={TASK_PANEL}>
      <TaskPerson person={row.employee} />
      <dl className="mt-4 grid grid-cols-3 gap-3 text-sm">
        {([{ label: 'Tasks', value: row.total }, { label: 'To do', value: row.todo }, { label: 'In progress', value: row.inProgress }, { label: 'Blocked', value: row.blocked }, { label: 'Done', value: row.done }, { label: 'Overdue', value: row.overdue }]).map(({ label, value }) => <div key={label}><dt className="text-xs text-fg-mute">{label}</dt><dd className="mt-1 font-semibold tabular-nums">{value}</dd></div>)}
      </dl>
      <p className="mt-4 border-t border-line pt-3 text-sm"><strong>{manualRatingLabel(row.averageRating)}</strong><span className="ml-2 text-fg-soft">{row.reviewed} manually reviewed {row.reviewed === 1 ? 'task' : 'tasks'}</span></p>
    </li>)}
  </ul>;
}
const ACCESS_ACTIONS: Record<TaskAccessEventDto['action'], string> = { 'hierarchy.changed': 'Reporting hierarchy changed', 'hr.granted': 'HR read-all access granted', 'hr.revoked': 'HR read-all access revoked' };
export function TaskAccessEvents({ events }: { events: TaskAccessEventDto[] }) {
  return <ol className="space-y-3" aria-label="Task-module access history">
    {events.map((event) => <li key={event.id} className={TASK_PANEL}>
      <h3 className="text-sm font-semibold">{ACCESS_ACTIONS[event.action] ?? 'Module access changed'}</h3>
      <p className="mt-1 text-xs text-fg-mute"><TaskTime value={event.createdAt} /></p>
      <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2"><div><dt className="text-xs text-fg-mute">Actor</dt><dd>{event.actorName || 'Unavailable account'}</dd></div><div><dt className="text-xs text-fg-mute">Employee</dt><dd>{event.employeeName || 'Unavailable account'}</dd></div></dl>
    </li>)}
  </ol>;
}
