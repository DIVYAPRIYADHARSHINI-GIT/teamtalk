import { useState, type Dispatch, type FormEvent, type SetStateAction } from 'react';
import { normalizeTaskText, taskTextLength } from '../../../../shared/task-text.ts';
import { api } from '../../lib/api.ts';
import { toLocalInput } from '../../lib/format.ts';
import { useTaskRead, useTaskWrite, type TaskGuard } from '../../lib/task-requests.ts';
import { activeAssignees, progressForStatus, progressProblem, reviewProblem, TASK_PRIORITY_LABELS, TASK_STATUS_LABELS, taskDraftProblems, taskMetadata, type TaskDraft } from '../../lib/task-utils.ts';
import type { CreateWorkTaskRequest, EvaluateWorkTaskRequest, TaskContextResponse, TaskPersonDto, TaskPriority, TaskStatus, UpdateTaskProgressRequest, UpdateWorkTaskRequest, WorkTaskDto, WorkTaskResponse } from '../../types.ts';
import { Button, Dialog, Field, Notice, Tag } from '../ui.tsx';
import { TASK_FIELD, TASK_PANEL, TaskPerson, TaskProgress, TaskReadState, TaskTime, TaskWriteNotice } from './TaskViews.tsx';

type Writer = ReturnType<typeof useTaskWrite>;
type DialogActions = { guard: TaskGuard; close: () => void; refresh: () => void; saved: () => void };
const localDue = (iso: string | null) => iso && Number.isFinite(Date.parse(iso)) ? toLocalInput(new Date(iso)) : '';

function MetadataFields({ draft, change, errors }: { draft: TaskDraft; change: Dispatch<SetStateAction<TaskDraft>>; errors: Record<string, string> }) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return <>
    <Field label="Task title" error={errors.title} hint="2–150 characters">
      <input className={TASK_FIELD} value={draft.title} maxLength={600} required autoComplete="off" aria-invalid={Boolean(errors.title)} onChange={(event) => change((value) => ({ ...value, title: event.target.value }))} />
    </Field>
    <Field label="Description" optional error={errors.description} hint={`${taskTextLength(draft.description, true)} / 4,000 characters`}>
      <textarea className={TASK_FIELD} rows={4} value={draft.description} maxLength={16000} aria-invalid={Boolean(errors.description)} onChange={(event) => change((value) => ({ ...value, description: event.target.value }))} />
    </Field>
    <div className="grid min-w-0 gap-4 sm:grid-cols-2">
      <Field label="Priority" error={errors.priority}><select className={TASK_FIELD} value={draft.priority} onChange={(event) => change((value) => ({ ...value, priority: event.target.value as TaskPriority }))}>
        {Object.entries(TASK_PRIORITY_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></Field>
      <Field label="Due date and time" optional error={errors.dueAt} hint={`Your time zone: ${zone}. Leave empty for no deadline.`}>
        <input className={TASK_FIELD} type="datetime-local" value={draft.dueLocal} aria-invalid={Boolean(errors.dueAt)} onChange={(event) => change((value) => ({ ...value, dueLocal: event.target.value }))} />
      </Field>
    </div>
  </>;
}
function TaskMetadataForm({ task, people = [], writer, saved, cancel }: { task?: WorkTaskDto; people?: TaskPersonDto[]; writer: Writer; saved: () => void; cancel: () => void }) {
  const [draft, setDraft] = useState<TaskDraft>(() => ({ title: task?.title ?? '', description: task?.description ?? '', priority: task?.priority ?? 'normal', dueLocal: localDue(task?.dueAt ?? null) }));
  const [assignee, setAssignee] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (writer.disabled) return;
    const problems = taskDraftProblems(draft);
    if (!task && !people.some((person) => person.id === Number(assignee) && person.isActive)) problems.assigneeId = 'Choose an active, authorized assignee.';
    if (task && (!task.permissions.canEdit || task.evaluation)) return;
    setErrors(problems);
    if (Object.keys(problems).length) return;
    const metadata = taskMetadata(draft);
    // Omit an unchanged deadline: neither the minute-only input nor a Date round-trip may round it.
    if (task && draft.dueLocal === localDue(task.dueAt)) delete metadata.dueAt;
    const ok = task
      ? await writer.run((options) => api.patch<WorkTaskResponse>(`/api/tasks/${task.id}`, { ...metadata, expectedRevision: task.revision } satisfies UpdateWorkTaskRequest, options))
      : await writer.run((options) => api.post<WorkTaskResponse>('/api/tasks', { ...metadata, assigneeId: Number(assignee) } satisfies CreateWorkTaskRequest, options));
    if (ok) saved();
  };
  return <form onSubmit={(event) => void submit(event)} noValidate>
    <fieldset disabled={writer.disabled} className="min-w-0 space-y-4">
      <legend className="sr-only">{task ? 'Edit task metadata' : 'Create task'}</legend>
      {task ? <Notice>Assigned to <strong>{task.assignee.name}</strong>. The assignee is fixed and cannot be changed.</Notice> : <Field label="Assign to employee" error={errors.assigneeId} hint="Only active employees the server allows you to assign are listed.">
        <select className={TASK_FIELD} value={assignee} required aria-invalid={Boolean(errors.assigneeId)} onChange={(event) => setAssignee(event.target.value)}>
          <option value="">Choose an employee</option>{people.filter((person) => person.isActive).map((person) => <option key={person.id} value={person.id}>{person.name} · @{person.handle}</option>)}
        </select>
      </Field>}
      <MetadataFields draft={draft} change={setDraft} errors={errors} />
      <div className="flex flex-wrap justify-end gap-2"><Button className="min-h-11" onClick={cancel}>Cancel</Button><Button className="min-h-11" type="submit" variant="primary" busy={writer.busy}>{task ? 'Save task details' : 'Create task'}</Button></div>
    </fieldset>
  </form>;
}
export function CreateTaskDialog({ context, guard, close, refresh, saved }: DialogActions & { context: TaskContextResponse }) {
  const writer = useTaskWrite(guard);
  const people = activeAssignees(context);
  if (!people.length) return null;
  return <Dialog title="Create task" wide onClose={() => { if (!writer.busy) close(); }}>
    <div className="space-y-4 [overflow-wrap:anywhere]">
      <p className="text-sm text-fg-soft">A new task starts at To do · 0%. Assigning a task does not activate an account or grant module access.</p>
      <TaskWriteNotice {...writer} refresh={refresh} />
      <TaskMetadataForm people={people} writer={writer} saved={saved} cancel={close} />
    </div>
  </Dialog>;
}

function ProgressForm({ task, writer, saved }: { task: WorkTaskDto; writer: Writer; saved: () => void }) {
  const [status, setStatus] = useState<TaskStatus>(task.status);
  const [progress, setProgress] = useState(String(task.progress));
  const [problem, setProblem] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (writer.disabled || !task.permissions.canProgress || task.evaluation) return;
    const error = progress.trim() ? progressProblem(status, Number(progress)) : 'Enter a whole progress percentage.';
    setProblem(error);
    if (error) return;
    const body: UpdateTaskProgressRequest = { expectedRevision: task.revision, status, progress: Number(progress) };
    if (await writer.run((options) => api.put<WorkTaskResponse>(`/api/tasks/${task.id}/progress`, body, options))) saved();
  };
  return <form className={TASK_PANEL} onSubmit={(event) => void submit(event)} noValidate>
    <fieldset disabled={writer.disabled} className="min-w-0 space-y-3">
      <legend className="font-semibold">Update your progress</legend>
      <p className="text-sm text-fg-soft">To do is 0%; Done is 100%; other statuses allow 0–99%. A Done task can be reopened until it has a final review.</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Task status"><select className={TASK_FIELD} value={status} onChange={(event) => { const next = event.target.value as TaskStatus; setStatus(next); setProgress(String(progressForStatus(next, Number(progress)))); setProblem(null); }}>
          {Object.entries(TASK_STATUS_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></Field>
        <Field label="Progress (%)" error={problem}><input className={TASK_FIELD} type="number" inputMode="numeric" min={0} max={status === 'done' ? 100 : 99} step={1} value={progress} readOnly={status === 'todo' || status === 'done'} aria-invalid={Boolean(problem)} onChange={(event) => { setProgress(event.target.value); setProblem(null); }} /></Field>
      </div>
      <Button className="min-h-11" type="submit" variant="primary" busy={writer.busy}>Save progress</Button>
    </fieldset>
  </form>;
}
function ReviewForm({ task, viewerId, writer, saved }: { task: WorkTaskDto; viewerId: number; writer: Writer; saved: () => void }) {
  const [rating, setRating] = useState('');
  const [comment, setComment] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (writer.disabled || !task.permissions.canEvaluate || task.evaluation || task.status !== 'done' || task.assignee.id === viewerId) return;
    const error = reviewProblem(Number(rating), comment);
    setProblem(error);
    if (error) return;
    const body: EvaluateWorkTaskRequest = { expectedRevision: task.revision, rating: Number(rating), comment: normalizeTaskText(comment, true) };
    if (await writer.run((options) => api.post<WorkTaskResponse>(`/api/tasks/${task.id}/evaluation`, body, options), { title: 'Submit final review?', body: 'This is the one final manual rating and comment for this completed task. After submission, the task details and progress are locked.', confirmLabel: 'Submit final review' })) saved();
  };
  return <form className={TASK_PANEL} onSubmit={(event) => void submit(event)} noValidate>
    <fieldset disabled={writer.disabled} className="min-w-0 space-y-3">
      <legend className="font-semibold">Final manual review</legend>
      <p className="text-sm text-fg-soft">One final review for this completed task. This is a task rating, not an automatic employee score. Self-review is not allowed.</p>
      <Field label="Manual rating (1–5)"><select className={TASK_FIELD} value={rating} required onChange={(event) => { setRating(event.target.value); setProblem(null); }}><option value="">Choose a rating</option>{[1, 2, 3, 4, 5].map((value) => <option key={value} value={value}>{value} / 5</option>)}</select></Field>
      <Field label="Review comment" hint={`${taskTextLength(comment, true)} / 2,000 characters`}><textarea className={TASK_FIELD} rows={4} value={comment} required maxLength={8000} onChange={(event) => { setComment(event.target.value); setProblem(null); }} /></Field>
      {problem && <p role="alert" className="text-sm text-danger">{problem}</p>}
      <Button className="min-h-11" type="submit" variant="primary" busy={writer.busy}>Submit final review</Button>
    </fieldset>
  </form>;
}
function TaskDetailContent({ task, viewerId, writer, saved }: { task: WorkTaskDto; viewerId: number; writer: Writer; saved: () => void }) {
  const [editing, setEditing] = useState(false);
  const canEdit = task.permissions.canEdit && !task.evaluation;
  const canProgress = task.permissions.canProgress && !task.evaluation && task.assignee.id === viewerId;
  const canReview = task.permissions.canEvaluate && !task.evaluation && task.status === 'done' && task.assignee.id !== viewerId;
  if (editing && canEdit) return <TaskMetadataForm task={task} writer={writer} saved={saved} cancel={() => setEditing(false)} />;
  return <div className="space-y-5 [overflow-wrap:anywhere]">
    <section>
      <div className="mb-2 flex flex-wrap gap-1.5"><Tag>{TASK_STATUS_LABELS[task.status]}</Tag><Tag>{TASK_PRIORITY_LABELS[task.priority]} priority</Tag><Tag>Revision {task.revision}</Tag></div>
      <h3 className="text-lg font-bold">{task.title}</h3>
      <p className="mt-2 whitespace-pre-wrap text-sm text-fg-soft">{task.description || 'No description provided.'}</p>
      <TaskProgress progress={task.progress} />
      <dl className="mt-4 grid gap-4 text-sm sm:grid-cols-2">
        <div><dt className="mb-2 text-xs font-semibold text-fg-mute">Assigned to</dt><dd><TaskPerson person={task.assignee} /></dd></div>
        <div><dt className="mb-2 text-xs font-semibold text-fg-mute">Assigned by</dt><dd>{task.assignedBy ? <TaskPerson person={task.assignedBy} /> : 'Unavailable account'}</dd></div>
        <div><dt className="text-xs font-semibold text-fg-mute">Due</dt><dd><TaskTime value={task.dueAt} empty="No due date" /></dd></div>
        <div><dt className="text-xs font-semibold text-fg-mute">Created</dt><dd><TaskTime value={task.createdAt} /></dd></div>
        <div><dt className="text-xs font-semibold text-fg-mute">Last updated</dt><dd><TaskTime value={task.updatedAt} /></dd></div>
        {task.completedAt && <div><dt className="text-xs font-semibold text-fg-mute">Completed</dt><dd><TaskTime value={task.completedAt} /></dd></div>}
      </dl>
      {canEdit && <Button className="mt-4 min-h-11" disabled={writer.disabled} onClick={() => setEditing(true)}>Edit task details</Button>}
    </section>
    {task.evaluation ? <section className={TASK_PANEL} aria-label="Final task review">
      <h3 className="font-semibold">Final manual review · {task.evaluation.rating} / 5</h3>
      <p className="mt-1 text-xs text-fg-mute">By {task.evaluation.reviewer?.name || 'Unavailable account'} · <TaskTime value={task.evaluation.createdAt} /></p>
      <p className="mt-3 whitespace-pre-wrap text-sm">{task.evaluation.comment}</p>
      <Notice className="mt-3">Reviewed task: progress, metadata and the final review are locked.</Notice>
    </section> : <p className="text-sm text-fg-mute">Not reviewed{task.status !== 'done' ? ' · Final review becomes available after the task is Done.' : '.'}</p>}
    {canProgress && <ProgressForm task={task} writer={writer} saved={saved} />}
    {canReview && <ReviewForm task={task} viewerId={viewerId} writer={writer} saved={saved} />}
    {!canEdit && !canProgress && !canReview && !task.evaluation && <Notice>Read-only view. Only the assignee can update progress; only an authorized primary Manager or Admin can edit or review, with no self-review.</Notice>}
  </div>;
}
export function TaskDetailsDialog({ id, viewerId, guard, close, refresh, saved }: DialogActions & { id: number; viewerId: number }) {
  const read = useTaskRead<WorkTaskResponse>(`/api/tasks/${id}`, undefined, guard);
  const writer = useTaskWrite(guard);
  return <Dialog title="Task details" wide onClose={() => { if (!writer.busy) close(); }} footer={<Button className="min-h-11" disabled={writer.busy} onClick={close}>Close task</Button>}>
    <div className="space-y-4">
      <TaskWriteNotice {...writer} refresh={refresh} />
      {read.data ? <TaskDetailContent key={`${read.data.task.id}:${read.data.task.revision}`} task={read.data.task} viewerId={viewerId} writer={writer} saved={saved} /> : <TaskReadState {...read} retry={read.reload} />}
    </div>
  </Dialog>;
}
