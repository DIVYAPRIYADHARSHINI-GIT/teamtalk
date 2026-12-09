// Request/session races at the real HTTP-client boundary. Synthetic tokens stay out of assertions.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/lib/config.ts', () => ({ API_URL: 'https://api.example.test' }));
let client: typeof import('../src/lib/api.ts');
let token: string | null;
let fetcher: ReturnType<typeof vi.fn>;
let unauthorized: ReturnType<typeof vi.fn<() => void>>;
const json = (status = 200) => new Response(JSON.stringify(status === 200 ? { ok: true } : { error: { code: 'test', message: 'Synthetic response' } }), { status, headers: { 'content-type': 'application/json' } });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const flush = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };
const rejects = (request: Promise<unknown>) => request.then(() => false, () => true);

// Observe settlement without awaiting a stalled request (which must fail deterministically on the old client).
function outcomeOf(request: Promise<unknown>) {
  const outcome: { state: 'pending' | 'fulfilled' | 'rejected'; value?: unknown; error?: unknown } = { state: 'pending' };
  void request.then(
    (value) => { outcome.state = 'fulfilled'; outcome.value = value; },
    (error) => { outcome.state = 'rejected'; outcome.error = error; },
  );
  return outcome;
}

// Headers arrive immediately; the real JSON/blob reader waits on a controlled stream. Like fetch,
// the default fixture errors its body when the supplied attempt signal is aborted.
function delayedBody(status = 200, abortAware = true) {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let signal!: AbortSignal;
  const response = new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }), {
    status, headers: { 'content-type': 'application/json' },
  });
  const jsonBody = vi.spyOn(response, 'json');
  const blobBody = vi.spyOn(response, 'blob');
  const onAbort = vi.fn(() => stream.error(new DOMException('Synthetic body cancellation', 'AbortError')));
  fetcher.mockImplementationOnce((_url: string, options: RequestInit) => {
    signal = options.signal!;
    if (abortAware) signal.addEventListener('abort', onAbort, { once: true });
    return Promise.resolve(response);
  });
  return {
    response, jsonBody, blobBody, onAbort,
    get signal() { return signal; },
    finish(text = JSON.stringify({ ok: true })) {
      signal.removeEventListener('abort', onAbort);
      stream.enqueue(new TextEncoder().encode(text)); stream.close();
    },
    fail(error: Error) { signal.removeEventListener('abort', onAbort); stream.error(error); },
  };
}

function expectBodyTimeout(outcome: ReturnType<typeof outcomeOf>) {
  expect(outcome.state).toBe('rejected');
  expect(outcome.error).toBeInstanceOf(client.ApiError);
  expect(outcome.error).toMatchObject({ status: 0, code: 'timeout' });
  expect(client.errorMessage(outcome.error)).toMatch(/may have completed/i);
}

beforeEach(async () => {
  vi.useFakeTimers(); vi.resetModules();
  token = 'synthetic-session-a'; unauthorized = vi.fn(); fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  client = await import('../src/lib/api.ts');
  client.setAuth({ getToken: () => token, onUnauthorized: unauthorized });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('HTTP requests are bound to the session that started them', () => {
  it.each(['GET', 'PUT'] as const)('never retries %s as a newly signed-in account', async (method) => {
    fetcher.mockResolvedValueOnce(json(503)).mockResolvedValueOnce(json());
    const result = rejects(method === 'GET' ? client.api.get('/api/example') : client.api.put('/api/example', { value: 1 }));
    await flush(); token = 'synthetic-session-b';
    await vi.advanceTimersByTimeAsync(1500);
    expect(await result).toBe(true);
    expect(fetcher.mock.calls.length).toBe(1);
  });
  it('does not retry a signed-out request', async () => {
    fetcher.mockRejectedValueOnce(new Error('synthetic connection loss')).mockResolvedValueOnce(json());
    const result = rejects(client.api.get('/api/example'));
    await flush(); token = null;
    await vi.advanceTimersByTimeAsync(1500);
    expect(await result).toBe(true);
    expect(fetcher.mock.calls.length).toBe(1);
  });
  it.each(['request', 'download'])('a late %s 401 cannot sign out a newer account', async (kind) => {
    const response = deferred<Response>(); fetcher.mockReturnValueOnce(response.promise);
    const result = rejects(kind === 'request' ? client.api.get('/api/example') : client.api.download('/api/export'));
    token = 'synthetic-session-b'; response.resolve(json(401));
    expect(await result).toBe(true);
    expect(unauthorized.mock.calls.length).toBe(0);
  });
  it('rejects successful stale-account data rather than handing it to a new session', async () => {
    const response = deferred<Response>(); fetcher.mockReturnValueOnce(response.promise);
    const result = rejects(client.api.get('/api/example'));
    token = 'synthetic-session-b'; response.resolve(json());
    expect(await result).toBe(true);
  });
  it('also checks session ownership after an asynchronous response body', async () => {
    const body = deferred<{ ok: boolean }>();
    const response = json(); response.json = () => body.promise;
    fetcher.mockResolvedValueOnce(response);
    const result = rejects(client.api.get('/api/example'));
    await flush(); token = 'synthetic-session-b'; body.resolve({ ok: true });
    expect(await result).toBe(true);
  });
  it('does not send an already-aborted request', async () => {
    const controller = new AbortController(); controller.abort(); fetcher.mockResolvedValueOnce(json());
    expect(await rejects(client.api.get('/api/example', undefined, { signal: controller.signal }))).toBe(true);
    expect(fetcher.mock.calls.length).toBe(0);
  });
  it('still signs out the same account on a current-session 401', async () => {
    fetcher.mockResolvedValueOnce(json(401));
    expect(await rejects(client.api.get('/api/example'))).toBe(true);
    expect(unauthorized.mock.calls.length).toBe(1);
  });
  it('still retries a safe request while the same account is waiting for the server', async () => {
    fetcher.mockResolvedValueOnce(json(503)).mockResolvedValueOnce(json());
    const result = client.api.get<{ ok: boolean }>('/api/example');
    await flush(); await vi.advanceTimersByTimeAsync(1500);
    expect((await result).ok).toBe(true);
    expect(fetcher.mock.calls.length).toBe(2);
    expect(fetcher.mock.calls.every(([, options]) => options.headers.Authorization === `Bearer ${token}`)).toBe(true);
  });
  it('anonymous verification is independent of saved authentication and never sends it', async () => {
    const response = deferred<Response>(); fetcher.mockReturnValueOnce(response.promise);
    const result = client.api.post<{ ok: boolean }>('/api/auth/verification/otp/check', {}, { anonymous: true, patienceMs: 0 });
    token = 'synthetic-session-b'; response.resolve(json());
    expect((await result).ok).toBe(true);
    expect(fetcher.mock.calls.every(([, options]) => !options.headers.Authorization)).toBe(true);
    expect(unauthorized.mock.calls.length).toBe(0);
  });
  it('one-use verification failure remains a single actual request', async () => {
    fetcher.mockResolvedValueOnce(json(503));
    expect(await rejects(client.api.post('/api/auth/verification/complete', {}, { anonymous: true, patienceMs: 0 }))).toBe(true);
    expect(fetcher.mock.calls.length).toBe(1);
  });

  it.each([502, 503, 504])('does not replay an ordinary write after an ambiguous HTTP %s', async (status) => {
    fetcher.mockResolvedValueOnce(json(status)).mockResolvedValueOnce(json());
    const outcome = rejects(client.api.post('/api/scheduled', { body: 'Synthetic scheduled item' }));
    await flush(); await vi.advanceTimersByTimeAsync(1600);
    expect(await outcome).toBe(true);
    expect(fetcher.mock.calls.length).toBe(1);
  });
  it.each([502, 503, 504])('retains retries for an explicitly idempotent write after HTTP %s', async (status) => {
    fetcher.mockResolvedValueOnce(json(status)).mockResolvedValueOnce(json());
    const outcome = client.api.post<{ ok: boolean }>('/api/example-deduplicated', { clientId: 'synthetic-client-id' }, { idempotent: true });
    await flush(); await vi.advanceTimersByTimeAsync(1600);
    expect((await outcome).ok).toBe(true);
    expect(fetcher.mock.calls.length).toBe(2);
  });
});

const bodyCases = [
  { name: 'POST success JSON', status: 200, blob: false, start: () => client.api.post('/api/example', {}) },
  { name: 'PATCH error JSON', status: 400, blob: false, start: () => client.api.patch('/api/example', {}) },
  { name: 'POST proxy error JSON', status: 503, blob: false, start: () => client.api.post('/api/example', {}) },
  { name: 'POST unauthorized JSON', status: 401, blob: false, start: () => client.api.post('/api/example', {}) },
  { name: 'GET success JSON', status: 200, blob: false, start: () => client.api.get('/api/example') },
  { name: 'idempotent PUT success JSON', status: 200, blob: false, start: () => client.api.put('/api/example', {}) },
  { name: 'request blob', status: 200, blob: true, start: () => client.api.get('/api/example', undefined, { blob: true }) },
  { name: 'download blob', status: 200, blob: true, start: () => client.api.download('/api/export') },
  { name: 'download error JSON', status: 401, blob: false, start: () => client.api.download('/api/export') },
];

describe('attempt limits include response bodies', () => {
  it.each(bodyCases)('bounds a stalled $name without replay or a false success', async ({ status, blob, start }) => {
    const body = delayedBody(status); fetcher.mockResolvedValueOnce(json());
    const statuses = vi.fn(); client.onServerStatus(statuses);
    const outcome = outcomeOf(start());
    await flush();
    expect(blob ? body.blobBody : body.jsonBody).toHaveBeenCalledTimes(1);
    expect(outcome.state).toBe('pending');
    await vi.advanceTimersByTimeAsync(75_000);
    expectBodyTimeout(outcome);
    expect(body.signal.aborted).toBe(true);
    expect(body.onAbort).toHaveBeenCalledTimes(1);
    expect(unauthorized).not.toHaveBeenCalled();
    expect(statuses.mock.calls).toEqual([[true], [false]]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(150_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(statuses.mock.calls).toEqual([[true], [false]]);
  });

  it('uses the remaining attempt budget after delayed headers, not a new body timeout', async () => {
    const headers = deferred<Response>(); const body = deferred<{ ok: boolean }>();
    const response = json(); response.json = vi.fn(() => body.promise);
    fetcher.mockReturnValueOnce(headers.promise);
    const statuses = vi.fn(); client.onServerStatus(statuses);
    const outcome = outcomeOf(client.api.post('/api/example', {}));
    await vi.advanceTimersByTimeAsync(50_000);
    headers.resolve(response); await flush();
    expect(response.json).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(24_999);
    expect(outcome.state).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expectBodyTimeout(outcome);
    body.resolve({ ok: true }); await flush();
    expect(outcome.state).toBe('rejected');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(statuses.mock.calls).toEqual([[true], [false]]);
  });

  it('retains the longer upload attempt limit through its JSON body without replay', async () => {
    const body = delayedBody();
    const outcome = outcomeOf(client.api.upload('/api/example', new FormData()));
    await flush(); await vi.advanceTimersByTimeAsync(149_999);
    expect(outcome.state).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expectBodyTimeout(outcome);
    expect(body.signal.aborted).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { name: 'success JSON', status: 200, start: (signal: AbortSignal) => client.api.post('/api/example', {}, { signal }) },
    { name: 'error JSON', status: 401, start: (signal: AbortSignal) => client.api.post('/api/example', {}, { signal }) },
    { name: 'blob', status: 200, start: (signal: AbortSignal) => client.api.get('/api/example', undefined, { signal, blob: true }) },
    { name: 'upload', status: 200, start: (signal: AbortSignal) => client.api.upload('/api/example', new FormData(), signal) },
  ])('honors caller abort after $name headers and removes its listener once', async ({ status, start }) => {
    const body = delayedBody(status);
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const statuses = vi.fn(); client.onServerStatus(statuses);
    const outcome = outcomeOf(start(controller.signal));
    await flush(); await vi.advanceTimersByTimeAsync(4_000);
    controller.abort(); await flush();
    expect(outcome.state).toBe('rejected');
    expect(outcome.error).toMatchObject({ name: 'AbortError' });
    expect(body.signal.aborted).toBe(true);
    expect(body.onAbort).toHaveBeenCalledTimes(1);
    expect(unauthorized).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledTimes(1); expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0]?.[1]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(150_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(statuses.mock.calls).toEqual([[true], [false]]);
  });

  it.each(['timeout', 'caller abort'] as const)('settles on %s even if a body ignores abort; a late 401 has no effects', async (cause) => {
    const body = delayedBody(401, false);
    const controller = new AbortController();
    const outcome = outcomeOf(client.api.post('/api/example', {}, { signal: controller.signal }));
    await flush();
    if (cause === 'timeout') { await vi.advanceTimersByTimeAsync(75_000); expectBodyTimeout(outcome); }
    else { controller.abort(); await flush(); expect(outcome.error).toMatchObject({ name: 'AbortError' }); }
    expect(outcome.state).toBe('rejected');
    expect(body.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    const nextUnauthorized = vi.fn();
    token = 'synthetic-session-b'; client.setAuth({ getToken: () => token, onUnauthorized: nextUnauthorized });
    body.finish(JSON.stringify({ error: { code: 'expired', message: 'Synthetic expired session' } }));
    await flush();
    expect(outcome.state).toBe('rejected');
    expect(unauthorized).not.toHaveBeenCalled(); expect(nextUnauthorized).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['POST', 'GET', 'idempotent POST'] as const)('does not add a retry after a failed %s success body', async (method) => {
    const body = delayedBody(); fetcher.mockResolvedValueOnce(json());
    const statuses = vi.fn(); client.onServerStatus(statuses);
    const outcome = outcomeOf(method === 'GET' ? client.api.get('/api/example') : client.api.post('/api/example', {}, { idempotent: method === 'idempotent POST' }));
    await flush(); await vi.advanceTimersByTimeAsync(4_000);
    const failure = new TypeError('Synthetic interrupted response'); body.fail(failure); await flush();
    expect(outcome.state).toBe('rejected'); expect(outcome.error).toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(150_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(statuses.mock.calls).toEqual([[true], [false]]);
  });
});

describe.each(['token', 'owner'] as const)('delayed bodies still belong to their original session %s', (change) => {
  it.each(bodyCases.filter(({ name }) => ['POST success JSON', 'POST unauthorized JSON', 'request blob', 'download blob', 'download error JSON'].includes(name)))('rejects stale $name after consumption', async ({ status, blob, start }) => {
    const body = delayedBody(status);
    const outcome = outcomeOf(start()); await flush();
    expect(blob ? body.blobBody : body.jsonBody).toHaveBeenCalledTimes(1);
    const nextUnauthorized = vi.fn();
    if (change === 'token') token = 'synthetic-session-b';
    else client.setAuth({ getToken: () => token, onUnauthorized: nextUnauthorized });
    body.finish(JSON.stringify(status === 401 ? { error: { code: 'expired', message: 'Synthetic expired session' } } : { ok: true }));
    await flush();
    expect(outcome.state).toBe('rejected');
    expect(outcome.error).toMatchObject({ name: 'AbortError' });
    expect(unauthorized).not.toHaveBeenCalled(); expect(nextUnauthorized).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
  });
});

describe('body and retry cleanup', () => {
  it.each([200, 400, 401, 413, 429])('cleans a completed slow JSON body once (HTTP %s)', async (status) => {
    const body = delayedBody(status);
    const controller = new AbortController(); const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const statuses = vi.fn(); client.onServerStatus(statuses);
    // Signing out can itself change auth; the current 401 must still be the error returned.
    unauthorized.mockImplementation(() => { token = null; });
    const outcome = outcomeOf(client.api.post('/api/example', {}, { signal: controller.signal }));
    await flush(); await vi.advanceTimersByTimeAsync(4_000);
    expect(statuses.mock.calls).toEqual([[true]]);
    expect(remove).not.toHaveBeenCalled();
    body.finish(status === 413 || status === 429 ? 'Proxy HTML, not JSON' : JSON.stringify(status === 200 ? { ok: true } : { error: { code: 'test', message: 'Synthetic response', fields: { title: 'Required' } } }));
    await flush();
    if (status === 200) { expect(outcome.state).toBe('fulfilled'); expect(outcome.value).toEqual({ ok: true }); }
    else {
      expect(outcome.state).toBe('rejected');
      expect(outcome.error).toMatchObject({ status, code: status === 413 ? 'too_large' : status === 429 ? 'rate_limited' : 'test' });
      if (status === 400 || status === 401) expect(outcome.error).toMatchObject({ fields: { title: 'Required' } });
    }
    expect(unauthorized).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    expect(remove).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
    expect(statuses.mock.calls).toEqual([[true], [false]]);
    controller.abort(); await vi.advanceTimersByTimeAsync(150_000);
    expect(body.signal.aborted).toBe(false);
    expect(statuses.mock.calls).toEqual([[true], [false]]);
  });

  it('does not report malformed success JSON as saved or replay the write', async () => {
    const body = delayedBody(); const statuses = vi.fn(); client.onServerStatus(statuses);
    const outcome = outcomeOf(client.api.post('/api/example', {}));
    await flush(); await vi.advanceTimersByTimeAsync(4_000);
    body.finish('Incomplete JSON {'); await flush();
    expect(outcome.state).toBe('rejected'); expect(outcome.error).toBeInstanceOf(SyntaxError);
    expect(statuses.mock.calls).toEqual([[true], [false]]); expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(150_000); expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('keeps slow status until every concurrent body has settled, including a download', async () => {
    const first = delayedBody(); const second = delayedBody();
    second.response.headers.set('content-disposition', "attachment; filename=\"fallback.csv\"; filename*=UTF-8''Team%20export.csv");
    const controller = new AbortController(); const statuses = vi.fn(); client.onServerStatus(statuses);
    const one = outcomeOf(client.api.get('/api/example', undefined, { signal: controller.signal }));
    const two = outcomeOf(client.api.download('/api/export'));
    await flush(); await vi.advanceTimersByTimeAsync(4_000);
    expect(statuses.mock.calls).toEqual([[true]]);
    controller.abort(); await flush();
    expect(one.error).toMatchObject({ name: 'AbortError' }); expect(first.signal.aborted).toBe(true);
    expect(two.state).toBe('pending'); expect(statuses.mock.calls).toEqual([[true]]);
    second.finish('Synthetic export'); await flush();
    expect(two.state).toBe('fulfilled');
    expect(two.value).toMatchObject({ filename: 'Team export.csv', headers: second.response.headers });
    expect(await (two.value as { blob: Blob }).blob.text()).toBe('Synthetic export');
    expect(second.signal.aborted).toBe(false);
    expect(statuses.mock.calls).toEqual([[true], [false]]); expect(vi.getTimerCount()).toBe(0);
  });

  it('cleans a 204 without trying to consume a body or publishing slow status', async () => {
    const response = new Response(null, { status: 204 });
    const jsonBody = vi.spyOn(response, 'json'); const blobBody = vi.spyOn(response, 'blob');
    fetcher.mockResolvedValueOnce(response);
    const controller = new AbortController(); const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const statuses = vi.fn(); client.onServerStatus(statuses);
    expect(await client.api.post('/api/example', {}, { signal: controller.signal })).toBeUndefined();
    expect(jsonBody).not.toHaveBeenCalled(); expect(blobBody).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(150_000); expect(statuses).not.toHaveBeenCalled();
  });

  it('discards a retryable proxy body and cleans that attempt before the safe retry', async () => {
    const body = delayedBody(503); fetcher.mockResolvedValueOnce(json());
    const controller = new AbortController(); const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const statuses = vi.fn(); client.onServerStatus(statuses);
    const outcome = outcomeOf(client.api.get('/api/example', undefined, { signal: controller.signal }));
    await flush();
    expect(body.jsonBody).not.toHaveBeenCalled(); expect(body.signal.aborted).toBe(true);
    expect(remove).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(1); // only retry backoff
    await vi.advanceTimersByTimeAsync(1500);
    expect(outcome.state).toBe('fulfilled'); expect(outcome.value).toEqual({ ok: true });
    expect(fetcher).toHaveBeenCalledTimes(2); expect(remove).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0); expect(statuses.mock.calls).toEqual([[true], [false]]);
  });

  it.each(['GET', 'PUT'] as const)('still retries a safe %s timeout before headers and cleans both attempts', async (method) => {
    fetcher.mockImplementationOnce((_url: string, options: RequestInit) => new Promise<Response>((_resolve, reject) => {
      options.signal!.addEventListener('abort', () => reject(new DOMException('Synthetic fetch timeout', 'AbortError')), { once: true });
    })).mockResolvedValueOnce(json());
    const controller = new AbortController(); const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const outcome = outcomeOf(method === 'GET' ? client.api.get('/api/example', undefined, { signal: controller.signal }) : client.api.put('/api/example', {}, { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(75_000);
    expect(outcome.state).toBe('pending'); expect(remove).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1500);
    expect(outcome.state).toBe('fulfilled'); expect(fetcher).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledTimes(2); expect(vi.getTimerCount()).toBe(0);
  });
});
