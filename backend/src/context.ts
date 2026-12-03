// Process-wide singletons created once at start-up: the configuration and the WebSocket hub.
import type { Config } from './config.ts';
import type { Hub } from './ws/hub.ts';

export type Ctx = { config: Config; hub: Hub; startedAt: Date };

let ctx: Ctx | null = null;

export function setCtx(value: Ctx | null): void {
  ctx = value;
}

export function getCtx(): Ctx {
  if (!ctx) throw new Error('TeamTalk is not initialised');
  return ctx;
}

export const cfg = (): Config => getCtx().config;
export const hub = (): Hub => getCtx().hub;

export const VERSION = '1.0.0';

/** Fixed product limits, also sent to the client. */
export const LIMITS = {
  messageMaxLength: 4000,
  filesPerMessage: 5,
  pollMaxOptions: 10,
  groupDmMaxMembers: 8,
  pinsPerChannel: 50,
  reactionsPerMessage: 20,
  scheduledPerUser: 50,
} as const;
