// Deployment aliases and host settings only. Existing API/logic tests remain unchanged.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';

const base = () => ({ DATABASE_URL: 'postgresql://localhost/teamtalk_test', JWT_SECRET: randomBytes(32).toString('hex') });

describe('deployment environment', () => {
  it('accepts the singular CORS_ORIGIN used by the Render Blueprint', () => {
    expect(loadConfig({ ...base(), CORS_ORIGIN: ' https://web.example.test/ ' }).corsOrigins).toEqual(['https://web.example.test']);
  });

  it('keeps the existing plural setting and multiple exact origins working', () => {
    expect(loadConfig({ ...base(), CORS_ORIGINS: 'https://one.example.test, https://two.example.test/' }).corsOrigins).toEqual(['https://one.example.test', 'https://two.example.test']);
  });

  it('preserves precedence of the existing plural name if both are supplied', () => {
    expect(loadConfig({ ...base(), CORS_ORIGINS: 'https://existing.example.test', CORS_ORIGIN: 'https://other.example.test' }).corsOrigins).toEqual(['https://existing.example.test']);
  });

  it('preserves the current local-development origin when neither name is supplied', () => {
    expect(loadConfig(base()).corsOrigins).toEqual(['http://localhost:5310']);
  });

  it('rejects wildcard and path-bearing production origins', () => {
    for (const origin of ['*', 'https://*.vercel.app', 'https://web.example.test/chat', 'not-an-origin']) {
      expect(() => loadConfig({ ...base(), CORS_ORIGIN: origin })).toThrow(/CORS_ORIGIN/);
    }
  });

  it('uses the host port and public bind address while retaining production protections', () => {
    const config = loadConfig({ ...base(), NODE_ENV: 'production', PORT: '10000', TRUST_PROXY_HOPS: '1', CORS_ORIGIN: 'https://web.example.test', FAST_PASSWORD_HASH: 'true', LINK_PREVIEW_ALLOW_PRIVATE: 'true' });
    expect(config.port).toBe(10000);
    expect(config.host).toBe('0.0.0.0');
    expect(config.trustProxyHops).toBe(1);
    expect(config.fastPasswordHash).toBe(false);
    expect(config.linkPreviewAllowPrivate).toBe(false);
  });
});
