// Payload-free access invalidation, including a DM not yet present in this tab's channel index.
import type { ServerEvent } from '../types.ts';
const listeners = new Set<() => void>();
export function onWorkspaceAccessEvent(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function emitWorkspaceAccessEvent(event: ServerEvent): void {
  if (!['channel.created', 'channel.updated', 'channel.joined', 'channel.left', 'member.joined', 'member.left', 'user.updated'].includes(event.t)) return;
  for (const listener of listeners) listener();
}
