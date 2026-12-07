// Ephemeral live events for calls/meetings. Kept out of message history and persistent browser storage.
import type { ServerEvent } from '../types.ts';
export type CollaborationEvent = Extract<ServerEvent, { t: 'ready' | 'call.updated' | 'call.signal' | 'meeting.updated' }>;
const listeners = new Set<(event: CollaborationEvent) => void>();
export function onCollaborationEvent(listener: (event: CollaborationEvent) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function emitCollaborationEvent(event: ServerEvent): void {
  if (event.t !== 'ready' && event.t !== 'call.updated' && event.t !== 'call.signal' && event.t !== 'meeting.updated') return;
  for (const listener of listeners) listener(event);
}
