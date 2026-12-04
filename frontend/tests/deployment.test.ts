// Additive deployment checks; the existing application-logic tests are unchanged.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentSecurityPolicy } from '../vite.config.ts';

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('DEV', true);
  vi.stubEnv('VITE_API_URL', '');
  vi.stubEnv('VITE_WS_URL', '');
});
afterEach(() => vi.unstubAllEnvs());

async function policyHtml(api: string, ws = ''): Promise<string> {
  const hook = contentSecurityPolicy(api, ws).transformIndexHtml;
  if (typeof hook !== 'function') throw new Error('Expected the HTML transform hook');
  // This transform does not use its Vite context, but the hook type still requires a receiver.
  const receiver = {} as ThisParameterType<typeof hook>;
  const result = await hook.call(receiver, '<html><head><meta charset="utf-8" /></head></html>', { path: '/', filename: 'index.html' });
  if (typeof result !== 'string') throw new Error('Expected transformed HTML');
  return result;
}

describe('deployment endpoint configuration', () => {
  it('preserves the existing localhost defaults during development', async () => {
    const config = await import('../src/lib/config.ts');
    expect(config.API_URL).toBe('http://localhost:4310');
    expect(config.WS_URL).toBe('ws://localhost:4310/ws');
    expect(config.API_CONFIGURED).toBe(true);
  });

  it('derives a secure WebSocket URL from a production HTTPS API', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_API_URL', ' https://api.example.test/// ');
    const config = await import('../src/lib/config.ts');
    expect(config.API_URL).toBe('https://api.example.test');
    expect(config.WS_URL).toBe('wss://api.example.test/ws');
  });

  it('honours an explicit public WebSocket endpoint', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_API_URL', 'https://api.example.test');
    vi.stubEnv('VITE_WS_URL', ' wss://socket.example.test/ws ');
    const config = await import('../src/lib/config.ts');
    expect(config.WS_URL).toBe('wss://socket.example.test/ws');
    expect(config.API_URL).toBe('https://api.example.test');
  });

  it('keeps the derived endpoint when the override is blank', async () => {
    vi.stubEnv('VITE_API_URL', 'http://127.0.0.1:4313/');
    vi.stubEnv('VITE_WS_URL', '   ');
    const config = await import('../src/lib/config.ts');
    expect(config.WS_URL).toBe('ws://127.0.0.1:4313/ws');
  });

  it('does not silently point a production build at localhost when the API is missing', async () => {
    vi.stubEnv('DEV', false);
    const config = await import('../src/lib/config.ts');
    expect(config.API_CONFIGURED).toBe(false);
    expect(config.API_URL).toBe('');
  });

  it('permits the explicit secure WebSocket endpoint in the built CSP', async () => {
    const html = await policyHtml('https://api.example.test/', 'wss://socket.example.test/ws');
    expect(html).toContain("connect-src 'self' https://api.example.test wss://socket.example.test/ws");
    expect(html).toContain("script-src 'self'");
    expect(html).not.toContain('http://localhost');
  });

  it('preserves same-host WebSocket CSP behaviour without an override', async () => {
    const html = await policyHtml('https://api.example.test');
    expect(html).toContain("connect-src 'self' https://api.example.test wss://api.example.test");
  });
});
