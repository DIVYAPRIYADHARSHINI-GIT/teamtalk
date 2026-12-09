import { useState, type FormEvent } from 'react';
import { api } from '../../lib/api.ts';
import { useTaskCursor, useTaskRead, useTaskWrite, type TaskGuard } from '../../lib/task-requests.ts';
import { canChangeAccount } from '../../lib/task-utils.ts';
import type { AdminUserResponse, ReportingHierarchyDto, TaskAccessHistoryResponse, TaskDirectoryResponse, TaskHierarchyResponse, TaskPersonDto, UpdateTaskHierarchyRequest } from '../../types.ts';
import { Button, Field, Notice } from '../ui.tsx';
import { HierarchyCards, TASK_FIELD, TASK_PANEL, TaskAccessEvents, TaskPagination, TaskPerson, TaskReadState, TaskTime, TaskWriteNotice } from './TaskViews.tsx';

type HierarchyField = 'teamLeadId' | 'managerId' | 'higherManagerId';
const POSITIONS: { field: HierarchyField; label: string }[] = [{ field: 'teamLeadId', label: 'Team Lead' }, { field: 'managerId', label: 'Manager' }, { field: 'higherManagerId', label: 'Higher Manager' }];
const idValue = (person: TaskPersonDto | null) => person ? String(person.id) : '';

function ReportingEditor({ hierarchy, people, viewerId, guard, refresh }: { hierarchy: ReportingHierarchyDto; people: TaskPersonDto[]; viewerId: number; guard: TaskGuard; refresh: () => void }) {
  const writer = useTaskWrite(guard);
  const initial = { teamLeadId: idValue(hierarchy.teamLead), managerId: idValue(hierarchy.manager), higherManagerId: idValue(hierarchy.higherManager), hrAccess: hierarchy.hrAccess };
  const [draft, setDraft] = useState(initial);
  const [problem, setProblem] = useState<string | null>(null);
  const changed = POSITIONS.some(({ field }) => draft[field] !== initial[field]) || draft.hrAccess !== initial.hrAccess;
  const person = hierarchy.employee;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (writer.disabled || !changed) return;
    if (POSITIONS.some(({ field }) => draft[field] !== '' && (!people.some((candidate) => String(candidate.id) === draft[field]) || draft[field] === String(person.id)))) {
      setProblem('Choose an existing, different employee for each assigned reporting position.');
      return;
    }
    setProblem(null);
    const body: UpdateTaskHierarchyRequest = {
      expectedRevision: hierarchy.revision,
      teamLeadId: draft.teamLeadId ? Number(draft.teamLeadId) : null,
      managerId: draft.managerId ? Number(draft.managerId) : null,
      higherManagerId: draft.higherManagerId ? Number(draft.higherManagerId) : null,
      hrAccess: draft.hrAccess,
    };
    if (await writer.run((options) => api.put<TaskHierarchyResponse>(`/api/tasks/admin/people/${person.id}/hierarchy`, body, options))) refresh();
  };
  const toggleActive = async () => {
    if (!canChangeAccount(person, viewerId) || writer.disabled) return;
    const confirm = person.isActive ? {
      title: `Deactivate ${person.name}?`,
      body: 'This account will be signed out and cannot sign in until explicitly activated again. Its tasks, reviews and reporting assignments remain. This is an account-access change, not an online/offline status.',
      confirmLabel: 'Deactivate account', danger: true,
    } : undefined;
    if (await writer.run((options) => api.patch<AdminUserResponse>(`/api/admin/users/${person.id}`, { isActive: !person.isActive }, options), confirm)) refresh();
  };
  return <div className="space-y-4">
    <section className={TASK_PANEL} aria-label="Selected employee account">
      <TaskPerson person={person} />
      <p className="mt-3 text-sm text-fg-soft">Active means this account is enabled, not that the person is online. Reporting changes never activate an account.</p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button className="min-h-11" variant={person.isActive ? 'danger' : 'secondary'} busy={writer.busy} disabled={!canChangeAccount(person, viewerId) || writer.disabled} onClick={() => void toggleActive()}>{person.isActive ? 'Deactivate account' : 'Activate account'}</Button>
        {!canChangeAccount(person, viewerId) && <p className="text-xs text-fg-mute">{person.isDemo ? 'Protected demo login: account status cannot be changed.' : 'You cannot change your own account status.'}</p>}
      </div>
    </section>
    <TaskWriteNotice {...writer} refresh={refresh} />
    <form className={TASK_PANEL} onSubmit={(event) => void submit(event)} noValidate>
      <fieldset disabled={writer.disabled} className="min-w-0 space-y-4">
        <legend className="font-semibold">Edit reporting hierarchy and HR access</legend>
        <p className="text-sm text-fg-soft">Three explicit assignments, not an inherited organization tree. The primary Manager may assign and review; Team Leads and Higher Managers monitor their explicitly assigned employees. Global Admin/Member roles stay unchanged.</p>
        <div className="grid min-w-0 gap-4 lg:grid-cols-3">
          {POSITIONS.map(({ field, label }) => <Field key={field} label={label}><select className={TASK_FIELD} value={draft[field]} onChange={(event) => setDraft((value) => ({ ...value, [field]: event.target.value }))}>
            <option value="">Unassigned</option>
            {people.filter((candidate) => candidate.id !== person.id).map((candidate) => <option key={candidate.id} value={candidate.id} disabled={!candidate.isActive && String(candidate.id) !== initial[field]}>{candidate.name} · @{candidate.handle}{candidate.isActive ? '' : ' (Inactive)'}</option>)}
          </select></Field>)}
        </div>
        <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-line p-3">
          <input type="checkbox" className="mt-0.5 h-5 w-5 shrink-0 accent-accent" checked={draft.hrAccess} disabled={!person.isActive && !initial.hrAccess} onChange={(event) => setDraft((value) => ({ ...value, hrAccess: event.target.checked }))} />
          <span className="min-w-0 text-sm"><strong className="block">HR: read all tasks and manual reviews</strong><span className="mt-1 block text-fg-soft">Read-only unless also authorized as a primary Manager or Admin. This checkbox is module access, not a new workspace role.</span></span>
        </label>
        {!person.isActive && <Notice tone="warn">This employee is Inactive. Saving reporting or HR access will not reactivate the account.</Notice>}
        <p className="text-xs text-fg-mute">Revision {hierarchy.revision} · Last saved: <TaskTime value={hierarchy.updatedAt} empty="No reporting changes recorded" /></p>
        {problem && <p role="alert" className="text-sm text-danger">{problem}</p>}
        <Button className="min-h-11" type="submit" variant="primary" busy={writer.busy} disabled={!changed}>Save reporting and HR access</Button>
      </fieldset>
    </form>
    <section aria-label="Currently saved reporting assignments"><h3 className="mb-3 text-sm font-semibold">Currently saved assignments</h3><HierarchyCards hierarchy={hierarchy} /></section>
  </div>;
}
function AccessHistory({ guard }: { guard: TaskGuard }) {
  const cursor = useTaskCursor();
  const read = useTaskRead<TaskAccessHistoryResponse>('/api/tasks/admin/history', { before: cursor.before, limit: 10 }, guard);
  return <section className="border-t border-line pt-6" aria-labelledby="task-access-history-heading">
    <h2 id="task-access-history-heading" className="text-lg font-bold">Module access history</h2>
    <p className="mb-4 mt-1 text-sm text-fg-soft">Recorded hierarchy and HR-access changes only, newest first. Account activation/deactivation is recorded separately in Admin panel → Audit history. Times use your local time zone.</p>
    {read.data ? <>
      {read.data.events.length ? <TaskAccessEvents events={read.data.events} /> : <p className="py-4 text-sm text-fg-mute">No module access changes recorded.</p>}
      <TaskPagination {...cursor} nextCursor={read.data.nextCursor} noun="events" />
    </> : <TaskReadState {...read} retry={read.reload} />}
  </section>;
}
export function TaskAdministration({ viewerId, guard, refresh, selected, onSelected }: { viewerId: number; guard: TaskGuard; refresh: () => void; selected: string; onSelected: (id: string) => void }) {
  const read = useTaskRead<TaskDirectoryResponse>('/api/tasks/admin/people', undefined, guard);
  const [search, setSearch] = useState('');
  const q = search.trim().toLocaleLowerCase();
  const rows = read.data?.employees ?? [];
  const filtered = rows.filter(({ employee }) => `${employee.name} ${employee.handle}`.toLocaleLowerCase().includes(q));
  const chosen = rows.find(({ employee }) => String(employee.id) === selected);
  return <div className="space-y-6">
    <section aria-labelledby="reporting-admin-heading" className="space-y-4">
      <div><h2 id="reporting-admin-heading" className="text-lg font-bold">Reporting administration</h2><p className="mt-1 text-sm text-fg-soft">Select an existing employee to manage explicit reporting assignments, HR read access and account activation. No accounts or assignments are created automatically.</p></div>
      <Notice tone="warn">Reporting and HR-access changes take effect immediately. Grant only the access this employee needs. Account activation is a separate action.</Notice>
      {read.data ? <>
        <p className="text-sm text-fg-soft">{rows.length} accounts · {rows.filter(({ employee }) => employee.isActive).length} Active · {rows.filter(({ employee }) => !employee.isActive).length} Inactive</p>
        <div className="grid min-w-0 gap-4 sm:grid-cols-2">
          <Field label="Find an employee"><input className={TASK_FIELD} type="search" value={search} placeholder="Name or handle" onChange={(event) => { setSearch(event.target.value); onSelected(''); }} /></Field>
          <Field label="Existing employee"><select className={TASK_FIELD} value={selected} onChange={(event) => onSelected(event.target.value)}>
            <option value="">Choose an employee</option>{filtered.map(({ employee }) => <option key={employee.id} value={employee.id}>{employee.name} · @{employee.handle} · {employee.isActive ? 'Active' : 'Inactive'}</option>)}
          </select></Field>
        </div>
        {filtered.length === 0 && <p role="status" className="text-sm text-fg-mute">No matching employees.</p>}
        {chosen ? <ReportingEditor key={`${chosen.employee.id}:${chosen.revision}`} hierarchy={chosen} people={rows.map(({ employee }) => employee)} viewerId={viewerId} guard={guard} refresh={refresh} /> : <p className="text-sm text-fg-mute">Choose an employee to see their current assignments. Unassigned positions are never inferred from job titles.</p>}
      </> : <TaskReadState {...read} retry={read.reload} />}
    </section>
    <AccessHistory guard={guard} />
  </div>;
}
