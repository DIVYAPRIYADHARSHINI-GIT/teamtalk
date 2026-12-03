// The live connection to the server (WebSocket). It only receives events; every change is made through
// the HTTP API. If the connection drops it reconnects by itself, waiting a little longer each time.
import type { ClientEvent, ServerEvent } from '../types.ts';
import { WS_URL } from './config.ts';

export type ConnState =
  | 'stopped' // signed out
  | 'connecting' // first connection of this visit
  | 'online'
  | 'reconnecting' // lost the connection, trying again
  | 'offline' // the browser has no network
  | 'paused' // the tab was in the background for a long time
  | 'replaced'; // too many tabs: the server closed this one

type Hooks = {
  getToken: () => string | null;
  onEvent: (event: ServerEvent) => void;
  /** `attempts` counts failed tries since the last working connection. */
  onState: (state: ConnState, attempts: number) => void;
  /** Called after the server accepted the sign-in. `again` is true for every connection after the first. */
  onReady: (again: boolean) => void;
  onUnauthorized: () => void;
};

const PING_EVERY_MS = 25_000;
const PONG_WAIT_MS = 10_000;
const READY_WAIT_MS = 15_000;
/** A tab left in the background this long disconnects, so an unused server is allowed to go to sleep. */
export const BACKGROUND_PAUSE_MS = 15 * 60_000;
const CLOSE_UNAUTHORIZED = 4401;
const CLOSE_REPLACED = 4409;

/** How long to wait before try number `attempt` (1, 2, 4, 8, then 15 seconds, with some randomness). */
export function reconnectDelay(attempt: number, random = Math.random()): number {
  const base = Math.min(15_000, 1000 * 2 ** Math.min(Math.max(attempt, 0), 4));
  return Math.round(base * (0.75 + random * 0.5));
}

export class LiveSocket {
  private hooks: Hooks;
  private ws: WebSocket | null = null;
  private ready = false;
  private wanted = false;
  private paused = false;
  private everReady = false;
  private attempts = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private readyTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private pongTimer: ReturnType<typeof setTimeout> | undefined;
  private hiddenTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(hooks: Hooks) {
    this.hooks = hooks;
  }

  start(): void {
    if (this.wanted) return;
    this.wanted = true;
    this.paused = false;
    this.everReady = false;
    this.attempts = 0;
    window.addEventListener('online', this.onOnline);
    window.addEventListener('offline', this.onOffline);
    document.addEventListener('visibilitychange', this.onVisibility);
    this.connect();
  }

  stop(): void {
    if (!this.wanted) return;
    this.wanted = false;
    window.removeEventListener('online', this.onOnline);
    window.removeEventListener('offline', this.onOffline);
    document.removeEventListener('visibilitychange', this.onVisibility);
    clearTimeout(this.retryTimer);
    clearTimeout(this.hiddenTimer);
    this.drop();
    this.hooks.onState('stopped', 0);
  }

  /** Try again right now instead of waiting for the next automatic attempt. */
  retryNow(): void {
    if (!this.wanted || this.ready) return;
    this.paused = false;
    clearTimeout(this.retryTimer);
    if (!this.ws) this.connect();
  }

  send(event: ClientEvent): boolean {
    if (!this.ws || !this.ready) return false;
    try {
      this.ws.send(JSON.stringify(event));
      return true;
    } catch {
      return false;
    }
  }

  private connect(): void {
    if (!this.wanted || this.paused || this.ws) return;
    const token = this.hooks.getToken();
    if (!token) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.hooks.onState('offline', this.attempts);
      return;
    }
    this.hooks.onState(this.everReady ? 'reconnecting' : 'connecting', this.attempts);

    let ws: WebSocket;
    try {
      ws = new WebSocket(WS_URL);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    this.ready = false;
    // The token goes in the first message, never in the address, so it cannot end up in server logs.
    ws.onopen = () => ws.send(JSON.stringify({ t: 'auth', token } satisfies ClientEvent));
    ws.onmessage = (message) => this.onMessage(ws, message.data);
    ws.onerror = () => undefined; // a close event always follows
    ws.onclose = (close) => this.onClose(ws, close.code);
    this.readyTimer = setTimeout(() => this.lost(ws), READY_WAIT_MS);
  }

  private onMessage(ws: WebSocket, data: unknown): void {
    if (ws !== this.ws || typeof data !== 'string') return;
    let event: ServerEvent;
    try {
      event = JSON.parse(data) as ServerEvent;
    } catch {
      return;
    }
    if (event.t === 'pong') {
      clearTimeout(this.pongTimer);
      return;
    }
    if (event.t === 'ready') {
      clearTimeout(this.readyTimer);
      const again = this.everReady;
      this.ready = true;
      this.everReady = true;
      this.attempts = 0;
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => this.ping(ws), PING_EVERY_MS);
      this.hooks.onState('online', 0);
      this.hooks.onEvent(event);
      this.hooks.onReady(again);
      return;
    }
    this.hooks.onEvent(event);
  }

  /** Browsers do not tell a page when a connection silently died, so the page asks now and then. */
  private ping(ws: WebSocket): void {
    if (ws !== this.ws || !this.ready) return;
    try {
      ws.send(JSON.stringify({ t: 'ping' } satisfies ClientEvent));
    } catch {
      this.lost(ws);
      return;
    }
    clearTimeout(this.pongTimer);
    this.pongTimer = setTimeout(() => this.lost(ws), PONG_WAIT_MS);
  }

  /** The connection stopped answering: give up on it now rather than wait for the browser to notice. */
  private lost(ws: WebSocket): void {
    if (ws !== this.ws) return;
    this.drop();
    if (this.wanted && !this.paused) this.scheduleRetry();
  }

  private drop(): void {
    clearTimeout(this.readyTimer);
    clearTimeout(this.pongTimer);
    clearInterval(this.pingTimer);
    const ws = this.ws;
    this.ws = null;
    this.ready = false;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    try {
      ws.close();
    } catch {
      // already closed
    }
  }

  private onClose(ws: WebSocket, code: number): void {
    if (ws !== this.ws) return;
    this.drop();
    if (!this.wanted) return;
    if (code === CLOSE_UNAUTHORIZED) {
      this.hooks.onUnauthorized();
      return;
    }
    if (code === CLOSE_REPLACED) {
      this.hooks.onState('replaced', 0);
      return;
    }
    if (this.paused) return;
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (!this.wanted || this.paused) return;
    const delay = reconnectDelay(this.attempts);
    this.attempts += 1;
    this.hooks.onState(this.everReady ? 'reconnecting' : 'connecting', this.attempts);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  private onOnline = (): void => {
    this.attempts = 0;
    this.retryNow();
  };

  private onOffline = (): void => {
    if (!this.wanted) return;
    clearTimeout(this.retryTimer);
    this.drop();
    this.hooks.onState('offline', this.attempts);
  };

  private onVisibility = (): void => {
    clearTimeout(this.hiddenTimer);
    if (document.visibilityState === 'hidden') {
      this.hiddenTimer = setTimeout(() => this.pause(), BACKGROUND_PAUSE_MS);
      return;
    }
    if (this.paused) {
      this.paused = false;
      this.attempts = 0;
      this.connect();
    } else if (!this.ready) {
      this.retryNow();
    }
  };

  private pause(): void {
    if (!this.wanted || document.visibilityState !== 'hidden') return;
    this.paused = true;
    clearTimeout(this.retryTimer);
    this.drop();
    this.hooks.onState('paused', 0);
  }
}
