// HTTP client for the TeamTalk API.
//
// Free hosting puts the server to sleep when nobody uses it, and the first request after that can take
// up to a minute. So requests that are safe to repeat are retried quietly, and the app is told when
// the server is slow or unreachable so it can show "Waking up the server…" instead of an error.
import type { ApiErrorBody } from '../types.ts';
import { API_URL } from './config.ts';

export class ApiError extends Error {
  status: number;
  code: string;
  fields: Record<string, string>;
  constructor(status: number, code: string, message: string, fields: Record<string, string> = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

/** The message to show a person for any thrown value. */
export function errorMessage(err: unknown, fallback = 'Something went wrong. Please try again.'): string {
  return err instanceof ApiError ? err.message : fallback;
}

// ---- who is signed in -----------------------------------------------------------------

type Auth = { getToken: () => string | null; onUnauthorized: () => void };
let auth: Auth = { getToken: () => null, onUnauthorized: () => undefined };
export function setAuth(next: Auth): void {
  auth = next;
}

// ---- is the server awake? ---------------------------------------------------------------

type StatusListener = (waking: boolean) => void;
const listeners = new Set<StatusListener>();
let slowRequests = 0;
let failing = false;
let lastPublished = false;

function publish(): void {
  const waking = failing || slowRequests > 0;
  if (waking === lastPublished) return;
  lastPublished = waking;
  for (const listener of listeners) listener(waking);
}

/** Calls `fn` whenever the server starts or stops being slow or unreachable. */
export function onServerStatus(fn: StatusListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// ---- requests -----------------------------------------------------------------------------

export type RequestOptions = {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  form?: FormData;
  /** True when sending the request twice has the same effect as sending it once. GET always is. */
  idempotent?: boolean;
  /** Do not send the sign-in token (sign-in, sign-up, public settings). */
  anonymous?: boolean;
  signal?: AbortSignal;
  /** How long to keep retrying while the server wakes up. */
  patienceMs?: number;
  blob?: boolean;
};

const SLOW_AFTER_MS = 4_000;
const ATTEMPT_TIMEOUT_MS = 75_000;
const DEFAULT_PATIENCE_MS = 100_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function retryDelay(attempt: number, retryAfter: string | null): number {
  const asked = Number(retryAfter);
  if (retryAfter && Number.isFinite(asked) && asked > 0 && asked <= 10) return asked * 1000;
  return [1500, 2500, 4000][attempt - 1] ?? 5000;
}

function buildUrl(path: string, query?: RequestOptions['query']): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
  }
  const qs = params.toString();
  return `${API_URL}${path}${qs ? `?${qs}` : ''}`;
}

async function readError(res: Response): Promise<ApiError> {
  let body: Partial<ApiErrorBody> | null = null;
  try {
    body = (await res.json()) as Partial<ApiErrorBody>;
  } catch {
    // not JSON: a hosting proxy answered instead of the app
  }
  const e = body?.error;
  if (e && typeof e.message === 'string') return new ApiError(res.status, e.code ?? 'error', e.message, e.fields ?? {});
  if (res.status === 429) return new ApiError(429, 'rate_limited', 'Too many requests. Please wait a moment and try again.');
  if (res.status === 413) return new ApiError(413, 'too_large', 'That is too large to send.');
  return new ApiError(res.status, 'error', `The server answered with an error (${res.status}). Please try again.`);
}

type RequestSession = { owner: Auth; token: string | null } | null;
const requestSession = (anonymous = false): RequestSession => anonymous ? null : { owner: auth, token: auth.getToken() };

/** A retry/late response belongs to its original account, never whichever account signed in next. */
function assertCurrent(session: RequestSession, signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('The request was cancelled.', 'AbortError');
  if (session && (session.owner !== auth || session.token !== auth.getToken())) {
    throw new DOMException('The request was cancelled because the signed-in account changed.', 'AbortError');
  }
}

async function send(path: string, options: RequestOptions, session: RequestSession): Promise<Response> {
  const method = options.method ?? 'GET';
  const repeatable = method === 'GET' || options.idempotent === true;
  const deadline = Date.now() + (options.patienceMs ?? DEFAULT_PATIENCE_MS);
  const url = buildUrl(path, options.query);

  for (let attempt = 1; ; attempt++) {
    assertCurrent(session, options.signal);
    const headers: Record<string, string> = {};
    const token = session?.token;
    if (token) headers.Authorization = `Bearer ${token}`;
    let body: BodyInit | undefined;
    if (options.form) body = options.form;
    else if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }

    const timeout = new AbortController();
    const onCallerAbort = () => timeout.abort();
    options.signal?.addEventListener('abort', onCallerAbort);
    const timer = setTimeout(() => timeout.abort(), options.form ? ATTEMPT_TIMEOUT_MS * 2 : ATTEMPT_TIMEOUT_MS);
    let countedSlow = false;
    const slowTimer = setTimeout(() => {
      countedSlow = true;
      slowRequests += 1;
      publish();
    }, SLOW_AFTER_MS);
    const settle = () => {
      clearTimeout(timer);
      clearTimeout(slowTimer);
      options.signal?.removeEventListener('abort', onCallerAbort);
      if (countedSlow) slowRequests -= 1;
    };

    let res: Response;
    try {
      res = await fetch(url, { method, headers, body, signal: timeout.signal, cache: 'no-store' });
    } catch (err) {
      settle();
      publish();
      assertCurrent(session, options.signal);
      if (options.signal?.aborted) {
        publish();
        throw err;
      }
      // The request never got an answer: no network, the server is asleep, or it took too long.
      failing = true;
      publish();
      if (repeatable && Date.now() < deadline) {
        await sleep(retryDelay(attempt, null));
        continue;
      }
      throw new ApiError(0, 'network', 'Could not reach the server. Check your connection and try again.');
    }
    settle();
    publish();
    assertCurrent(session, options.signal);

    // 502 and 503 come from the hosting proxy while the server starts, or from the server while its
    // database wakes up. In both cases nothing was changed, so any request can be sent again.
    const waking = res.status === 502 || res.status === 503 || (res.status === 504 && repeatable);
    if (waking && Date.now() < deadline) {
      failing = true;
      publish();
      await sleep(retryDelay(attempt, res.headers.get('retry-after')));
      continue;
    }
    failing = false;
    publish();
    return res;
  }
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const session = requestSession(options.anonymous);
  const res = await send(path, options, session);
  if (!res.ok) {
    const err = await readError(res);
    assertCurrent(session, options.signal);
    if (res.status === 401 && session?.token) session.owner.onUnauthorized();
    throw err;
  }
  assertCurrent(session, options.signal);
  if (res.status === 204) return undefined as T;
  const body = options.blob ? await res.blob() : await res.json();
  assertCurrent(session, options.signal);
  return body as T;
}

export type Download = { blob: Blob; filename: string; headers: Headers };

/** Downloads a file that needs the sign-in token (admin exports). */
async function download(path: string, query?: RequestOptions['query']): Promise<Download> {
  const session = requestSession();
  const res = await send(path, { query }, session);
  if (!res.ok) {
    const err = await readError(res);
    assertCurrent(session);
    if (res.status === 401 && session?.token) session.owner.onUnauthorized();
    throw err;
  }
  const disposition = res.headers.get('content-disposition') ?? '';
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  const plain = /filename="([^"]+)"/i.exec(disposition)?.[1];
  let filename = plain ?? 'download';
  if (encoded) {
    try {
      filename = decodeURIComponent(encoded);
    } catch {
      // keep the plain name
    }
  }
  const blob = await res.blob();
  assertCurrent(session);
  return { blob, filename, headers: res.headers };
}

export const api = {
  get: <T>(path: string, query?: RequestOptions['query'], options: RequestOptions = {}) => request<T>(path, { ...options, method: 'GET', query }),
  post: <T>(path: string, body?: unknown, options: RequestOptions = {}) => request<T>(path, { ...options, method: 'POST', body }),
  put: <T>(path: string, body?: unknown, options: RequestOptions = {}) => request<T>(path, { idempotent: true, ...options, method: 'PUT', body }),
  patch: <T>(path: string, body?: unknown, options: RequestOptions = {}) => request<T>(path, { ...options, method: 'PATCH', body }),
  del: <T>(path: string, options: RequestOptions = {}) => request<T>(path, { idempotent: true, ...options, method: 'DELETE' }),
  upload: <T>(path: string, form: FormData, signal?: AbortSignal) => request<T>(path, { method: 'POST', form, signal, patienceMs: 30_000 }),
  download,
};

/** The address of an uploaded file. `<img>` and download links cannot send headers, so it carries a token. */
export function fileUrl(id: number, token: string, options: { thumb?: boolean; download?: boolean } = {}): string {
  return `${API_URL}/api/files/${id}${options.thumb ? '/thumb' : ''}?token=${encodeURIComponent(token)}${options.download ? '&download=1' : ''}`;
}
