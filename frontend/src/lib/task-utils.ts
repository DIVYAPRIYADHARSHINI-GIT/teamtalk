// Presentation and validation only. The API, not these helpers, authorizes task access.
import { toLocalInput } from './format.ts';
import { normalizeTaskText, taskTextLength } from '../../../shared/task-text.ts';
import type { CreateWorkTaskRequest, TaskContextResponse, TaskPersonDto, TaskPriority, TaskScope, TaskStatus, WorkTaskDto } from '../types.ts';

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = { todo: 'To do', in_progress: 'In progress', blocked: 'Blocked', done: 'Done' };
export const TASK_PRIORITY_LABELS: Record<TaskPriority, string> = { low: 'Low', normal: 'Normal', high: 'High' };
export type TaskTab = TaskScope | 'hierarchy' | 'admin';
export function taskScopeLabel(scope: TaskScope, isHr = false): string {
  return scope === 'mine' ? 'Tasks assigned to you' : scope === 'team' ? 'Team tasks' : isHr ? 'HR overall view' : 'All tasks';
}
export function taskTabs(context: TaskContextResponse): { id: TaskTab; label: string }[] {
  return [
    ...context.access.scopes.map((scope) => ({ id: scope, label: taskScopeLabel(scope, context.access.isHr) })),
    { id: 'hierarchy', label: 'My hierarchy' },
    ...(context.access.isAdmin ? [{ id: 'admin' as const, label: 'Reporting administration' }] : []),
  ];
}
/** A navigation default, never an access grant. Respect explicit choices and the fresh server scopes. */
export function selectedTaskTab(context: TaskContextResponse, requested: TaskTab | null): TaskTab {
  const tabs = taskTabs(context);
  if (requested && tabs.some((tab) => tab.id === requested)) return requested;
  if (context.access.isAdmin && context.access.scopes.includes('all')) return 'all';
  return tabs[0]?.id ?? 'hierarchy';
}
export const activeAssignees = (context: TaskContextResponse): TaskPersonDto[] => context.access.canAssign ? context.assignable.filter((person) => person.isActive) : [];
export const canChangeAccount = (person: TaskPersonDto, viewerId: number): boolean => person.id !== viewerId && !person.isDemo;
export const manualRatingLabel = (rating: number | null): string => rating === null ? 'Not reviewed' : `${rating.toFixed(1)} / 5`;
export const taskIsOverdue = (task: Pick<WorkTaskDto, 'status' | 'dueAt'>, now: Date): boolean => task.status !== 'done' && task.dueAt !== null && Date.parse(task.dueAt) < now.getTime();

export function progressForStatus(status: TaskStatus, progress: number): number {
  return status === 'todo' ? 0 : status === 'done' ? 100 : Math.max(0, Math.min(99, Number.isFinite(progress) ? Math.round(progress) : 0));
}
export function progressProblem(status: TaskStatus, progress: number): string | null {
  if (!Number.isInteger(progress) || progress < 0 || progress > 100) return 'Enter a whole percentage from 0 to 100.';
  if (status === 'todo' && progress !== 0) return 'To do tasks must have 0% progress.';
  if (status === 'done' && progress !== 100) return 'Done tasks must have 100% progress.';
  if (status !== 'todo' && status !== 'done' && progress > 99) return 'Choose Done for 100%; other work in progress can be at most 99%.';
  return null;
}
export function reviewProblem(rating: number, comment: string): string | null {
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return 'Choose a manual rating from 1 to 5.';
  if (comment.length > 8000 || taskTextLength(comment, true) < 1 || taskTextLength(comment, true) > 2000) return 'Enter a review comment from 1 to 2,000 characters.';
  if (/[<>]/.test(comment)) return 'Use plain text without HTML or angle brackets.';
  return null;
}

export type TaskDraft = { title: string; description: string; priority: TaskPriority; dueLocal: string };
/** Local wall time becomes an ISO instant. Reject invalid dates and DST gaps instead of silently moving them. */
export function localDueToIso(value: string): string | null | undefined {
  if (!value) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return undefined;
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime()) || toLocalInput(instant) !== value) return undefined;
  return instant.toISOString();
}
export function taskDraftProblems(draft: TaskDraft): Record<string, string> {
  const errors: Record<string, string> = {};
  if (draft.title.length > 600 || taskTextLength(draft.title) < 2 || taskTextLength(draft.title) > 150) errors.title = 'Enter a title from 2 to 150 characters.';
  if (draft.description.length > 16000 || taskTextLength(draft.description, true) > 4000) errors.description = 'Keep the description within 4,000 characters.';
  if (/[<>]/.test(draft.title)) errors.title = 'Use plain text without HTML or angle brackets.';
  if (/[<>]/.test(draft.description)) errors.description = 'Use plain text without HTML or angle brackets.';
  if (!(draft.priority in TASK_PRIORITY_LABELS)) errors.priority = 'Choose Low, Normal or High priority.';
  if (localDueToIso(draft.dueLocal) === undefined) errors.dueAt = 'Enter a valid local date and time, or leave it empty.';
  return errors;
}
export function taskMetadata(draft: TaskDraft): Omit<CreateWorkTaskRequest, 'assigneeId'> {
  const dueAt = localDueToIso(draft.dueLocal);
  if (Object.keys(taskDraftProblems(draft)).length || dueAt === undefined) throw new Error('Invalid task fields.');
  return { title: normalizeTaskText(draft.title), description: normalizeTaskText(draft.description, true), priority: draft.priority, dueAt };
}
