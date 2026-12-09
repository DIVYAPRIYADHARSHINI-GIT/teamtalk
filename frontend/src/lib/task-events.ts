// Task-view invalidations only; no task data, hierarchy or evaluations are persisted in this bus.
import type { ServerEvent } from '../types.ts';
export type TaskEvent = Extract<ServerEvent, { t: 'ready' | 'tasks.changed' | 'user.updated' | 'user.created' }>;
const listeners = new Set<(event: TaskEvent) => void>();
export function onTaskEvent(listener: (event: TaskEvent) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function emitTaskEvent(event: ServerEvent): void {
  if (event.t !== 'ready' && event.t !== 'tasks.changed' && event.t !== 'user.updated' && event.t !== 'user.created') return;
  for (const listener of listeners) listener(event);
}
