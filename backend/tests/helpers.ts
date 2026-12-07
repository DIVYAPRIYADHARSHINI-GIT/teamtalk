// Test helpers: a small HTTP client and a WebSocket client that records every event it receives.
import { randomBytes } from 'node:crypto';
import { inject } from 'vitest';
import { WebSocket } from 'ws';
import type { ServerEvent } from '../src/api.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    databasePassword: string;
  }
}

export const testPassword = () => `T1-${randomBytes(24).toString('base64url')}`;
const databasePassword = encodeURIComponent(inject('databasePassword'));
/** The throwaway database started by tests/global-setup.ts. */
export const DATABASE_URL = `postgresql://teamtalk:${databasePassword}@localhost:54310/teamtalk_test`;
/** A second, separate database for the tests that need an empty workspace. */
export const DATABASE_URL_2 = `postgresql://teamtalk:${databasePassword}@localhost:54310/teamtalk_test2`;
/** Dedicated database for employee-authentication/migration tests; existing suites remain isolated. */
export const EMPLOYEE_DATABASE_URL = `postgresql://teamtalk:${databasePassword}@localhost:54310/teamtalk_employee_test`;
export const PRESENCE_DATABASE_URL = `postgresql://teamtalk:${databasePassword}@localhost:54310/teamtalk_presence_test`;
export const CALLS_DATABASE_URL = `postgresql://teamtalk:${databasePassword}@localhost:54310/teamtalk_calls_test`;
export const OTP_DATABASE_URL = `postgresql://teamtalk:${databasePassword}@localhost:54310/teamtalk_otp_test`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Reply = { status: number; body: any; headers: Headers };

export function makeApi(base: string) {
  async function call(method: string, path: string, token?: string | null, body?: unknown): Promise<Reply> {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    let payload: FormData | string | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${base}${path}`, { method, headers, body: payload });
    const type = res.headers.get('content-type') ?? '';
    const parsed = res.status === 204 || res.status === 304 ? null : type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, body: parsed, headers: res.headers };
  }
  return {
    base,
    get: (path: string, token?: string | null) => call('GET', path, token),
    post: (path: string, token?: string | null, body?: unknown) => call('POST', path, token, body),
    put: (path: string, token?: string | null, body?: unknown) => call('PUT', path, token, body),
    patch: (path: string, token?: string | null, body?: unknown) => call('PATCH', path, token, body),
    del: (path: string, token?: string | null) => call('DELETE', path, token),
  };
}
export type Api = ReturnType<typeof makeApi>;

type EventOf<T extends ServerEvent['t']> = Extract<ServerEvent, { t: T }>;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class Socket {
  events: ServerEvent[] = [];
  closeCode: number | null = null;
  opened: Promise<void>;
  private ws: WebSocket;

  constructor(port: number) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    this.ws.on('message', (data) => this.events.push(JSON.parse(String(data)) as ServerEvent));
    this.ws.on('close', (code) => {
      this.closeCode = code;
    });
    this.opened = new Promise((resolve, reject) => {
      this.ws.once('open', () => resolve());
      this.ws.once('error', reject);
    });
  }

  /** Connects and signs in. Resolves when the server has answered with "ready". */
  static async open(port: number, token: string): Promise<Socket> {
    const socket = new Socket(port);
    await socket.opened;
    socket.send({ t: 'auth', token });
    await socket.wait('ready');
    return socket;
  }

  send(message: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(message));
  }

  all<T extends ServerEvent['t']>(type: T): EventOf<T>[] {
    return this.events.filter((e): e is EventOf<T> => e.t === type);
  }

  /** Waits for an event of this type (that matches, if a check is given). Events already received count too. */
  async wait<T extends ServerEvent['t']>(type: T, match: (event: EventOf<T>) => boolean = () => true, timeoutMs = 5000): Promise<EventOf<T>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.all(type).find(match);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for a "${type}" event`);
      await pause(10);
    }
  }

  /**
   * Waits until everything the server had already sent to this socket has arrived.
   * Use it before asserting that an event did NOT arrive.
   */
  async sync(): Promise<void> {
    const before = this.all('pong').length;
    this.send({ t: 'ping' });
    const deadline = Date.now() + 5000;
    while (this.all('pong').length === before) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for the server to answer a ping');
      await pause(10);
    }
  }

  async waitClosed(timeoutMs = 5000): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    while (this.closeCode === null) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for the socket to close');
      await pause(10);
    }
    return this.closeCode;
  }

  close(): void {
    this.ws.close();
  }
}
