// Pure presentation rules. A saved availability choice never supplies evidence of connectivity.
import type { Availability } from '../types.ts';

export type PresenceConnection = 'online' | 'offline' | 'unknown';
export type EffectivePresence = Availability | 'offline' | 'unknown';

export const AVAILABILITY_OPTIONS = [
  { value: 'available', label: 'Available' },
  { value: 'away', label: 'Away' },
  { value: 'dnd', label: 'Do not disturb' },
  { value: 'in_meeting', label: 'In a meeting' },
] as const satisfies readonly { value: Availability; label: string }[];

/** The persisted choice, including the default for older DTOs/fixtures. Not a connectivity label. */
export function availabilityLabel(availability: Availability = 'available'): string {
  return AVAILABILITY_OPTIONS.find((option) => option.value === availability)?.label ?? 'Available';
}

/**
 * `connected` means this client's conn === 'online'; `online` is the subject's live-map entry.
 * For self, only this client's connection counts (the map may be stale or include another tab).
 * For peers, a disconnected observer cannot know their current state, even from a cached false.
 * An explicitly inactive account cannot be online. Missing/unknown users should use 'unknown'.
 */
export function presenceConnection({ connected, online, self = false, active = true }: {
  connected: boolean;
  online: boolean;
  self?: boolean;
  active?: boolean;
}): PresenceConnection {
  if (!active) return 'offline';
  if (self) return connected ? 'online' : 'offline';
  if (!connected) return 'unknown';
  return online ? 'online' : 'offline';
}

/** Apply a choice ONLY to a known online connection. Offline and unknown always win. */
export function effectivePresence(connection: PresenceConnection, availability: Availability = 'available'): EffectivePresence {
  return connection === 'online' ? availability : connection;
}

/** Preserve the legacy Online label for connected/default-Available users. */
export function presenceLabel(presence: EffectivePresence): string {
  if (presence === 'available') return 'Online';
  if (presence === 'offline') return 'Offline';
  if (presence === 'unknown') return 'Status unavailable';
  return availabilityLabel(presence);
}
