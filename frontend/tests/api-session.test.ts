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
