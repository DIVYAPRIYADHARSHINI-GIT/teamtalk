// Reads and validates environment variables once, at start-up.
// A missing or wrong value stops the server with a message that names the variable (never its value).
import { z } from 'zod';
import { isCompanyEmail, parseCompanyDomains } from './auth/employee-policy.ts';

const flag = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === '' ? fallback : ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase())));

const int = (fallback: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v.trim() === '') return fallback;
      const n = Number(v);
      if (!Number.isInteger(n) || n < min || n > max) {
        ctx.addIssue({ code: 'custom', message: `must be a whole number between ${min} and ${max}` });
        return z.NEVER;
      }
      return n;
    });

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: int(4310, 0, 65535),
  LISTEN_HOST: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim())),
  DATABASE_URL: z
    .string({ error: 'is required (the PostgreSQL connection string)' })
    .refine((v) => /^postgres(ql)?:\/\//.test(v), 'must start with postgres:// or postgresql://'),
  JWT_SECRET: z.string({ error: 'is required' }).min(32, 'must be at least 32 characters long'),
  SESSION_DAYS: int(7, 1, 60),
  CORS_ORIGIN: z.string().optional(),
  CORS_ORIGINS: z.string().optional(),
  TRUST_PROXY_HOPS: int(0, 0, 5),
  DEMO_MODE: flag(false),
  SEED_DEMO: z.string().optional(),
  ALLOW_SIGNUP: flag(true),
  WORKSPACE_NAME: z.string().trim().min(1).max(40).default('Sunbird Studio'),
  MAX_FILE_MB: int(5, 1, 20),
  STORAGE_LIMIT_MB: int(250, 1, 2000),
  PURGE_UNUSED_UPLOADS: flag(false),
  LINK_PREVIEWS: flag(true),
  LINK_PREVIEW_ALLOW_PRIVATE: flag(false),
  RATE_LIMITS: flag(true),
  FAST_PASSWORD_HASH: flag(false),
  LOG_REQUESTS: flag(true),
  EMPLOYEE_AUTH: flag(false),
  ALLOWED_EMAIL_DOMAINS: z.string().default(''),
  INITIAL_ADMIN_EMAIL: z.string().trim().toLowerCase().default(''),
  PUBLIC_APP_URL: z.string().trim().default(''),
  EMAIL_VERIFICATION_METHOD: z.enum(['otp', 'link']).default('otp'),
  EMAIL_PROVIDER: z.enum(['disabled', 'resend', 'test']).default('disabled'),
  EMAIL_FROM: z.string().trim().default(''),
  RESEND_API_KEY: z.string().default(''),
  VERIFICATION_EMAILS_PER_DAY: int(75, 1, 100),
  CALLS_ENABLED: flag(true),
  CALL_STUN_URLS: z.string().default('stun:stun.cloudflare.com:3478'),
  CALL_TURN_URLS: z.string().default(''),
  CALL_TURN_SHARED_SECRET: z.string().default(''),
  CALL_MAX_SECONDS: int(3600, 60, 14400),
});

export type Config = {
  env: 'development' | 'test' | 'production';
  port: number;
  /** The network address the server listens on. */
  host: string;
  databaseUrl: string;
  jwtSecret: string;
  sessionDays: number;
  corsOrigins: string[];
  /** How many reverse proxies sit in front of the server (0 when it is reached directly). */
  trustProxyHops: number;
  demoMode: boolean;
  seedDemo: boolean;
  allowSignup: boolean;
  workspaceName: string;
  maxFileBytes: number;
  storageLimitBytes: number;
  /** Opt-in cleanup of unattached uploads older than 24 hours; defaults to false. */
  purgeUnusedUploads: boolean;
  linkPreviews: boolean;
  linkPreviewAllowPrivate: boolean;
  rateLimits: boolean;
  fastPasswordHash: boolean;
  logRequests: boolean;
  employeeAuth: {
    enabled: boolean;
    allowedDomains: string[];
    initialAdminEmail: string;
    publicAppUrl: string;
    verificationMethod: 'otp' | 'link';
    emailProvider: 'disabled' | 'resend' | 'test';
    emailFrom: string;
    resendApiKey: string;
    emailsPerDay: number;
  };
  calling: { enabled: boolean; stunUrls: string[]; turnUrls: string[]; turnSharedSecret: string; maxSeconds: number };
};

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.') || 'environment'}: ${i.message}`);
    throw new ConfigError(`TeamTalk cannot start. Fix these environment variables:\n${lines.join('\n')}`);
  }
  const e = parsed.data;
  const production = e.NODE_ENV === 'production';
  const iceUrls = (value: string, kind: 'stun' | 'turn') => {
    const urls = value.split(',').map((s) => s.trim()).filter(Boolean);
    const pattern = kind === 'stun' ? /^stuns?:[a-z0-9.\[\]:-]+(?:\?transport=(?:udp|tcp))?$/i : /^turns?:[a-z0-9.\[\]:-]+(?:\?transport=(?:udp|tcp))?$/i;
    if (urls.length > 6 || urls.some((url) => url.length > 300 || !pattern.test(url))) throw new ConfigError(`CALL_${kind.toUpperCase()}_URLS must contain at most six valid ICE server URLs without embedded credentials.`);
    return urls;
  };
  const stunUrls = iceUrls(e.CALL_STUN_URLS, 'stun');
  const turnUrls = iceUrls(e.CALL_TURN_URLS, 'turn');
  if (turnUrls.length > 0 && e.CALL_TURN_SHARED_SECRET.length < 32) throw new ConfigError('CALL_TURN_SHARED_SECRET must be at least 32 characters when TURN URLs are configured.');
  let allowedDomains: string[];
  try { allowedDomains = parseCompanyDomains(e.ALLOWED_EMAIL_DOMAINS); }
  catch { throw new ConfigError('ALLOWED_EMAIL_DOMAINS must contain exact DNS domains only.'); }
  if (e.EMAIL_PROVIDER === 'test' && e.NODE_ENV !== 'test') throw new ConfigError('EMAIL_PROVIDER=test is permitted only when NODE_ENV=test.');
  if (e.EMPLOYEE_AUTH) {
    if (allowedDomains.length === 0) throw new ConfigError('ALLOWED_EMAIL_DOMAINS is required in employee mode.');
    if (!z.email().safeParse(e.INITIAL_ADMIN_EMAIL).success || !isCompanyEmail(e.INITIAL_ADMIN_EMAIL, allowedDomains)) throw new ConfigError('INITIAL_ADMIN_EMAIL must be a valid address in an allowed company domain.');
    let origin = false;
    try {
      const url = new URL(e.PUBLIC_APP_URL);
      origin = !url.username && !url.password && !url.search && !url.hash && url.pathname === '/' &&
        (url.protocol === 'https:' || (e.NODE_ENV === 'test' && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)));
    } catch { /* report the setting name only */ }
    if (!origin) throw new ConfigError('PUBLIC_APP_URL must be an exact HTTPS frontend origin in employee mode (test mode alone permits loopback HTTP).');
    if (e.EMAIL_PROVIDER === 'disabled') throw new ConfigError('EMAIL_PROVIDER must be configured before employee mode is enabled.');
    if (e.EMAIL_PROVIDER === 'resend' && (!e.RESEND_API_KEY.trim() || !z.email().safeParse(e.EMAIL_FROM).success)) throw new ConfigError('RESEND_API_KEY and a valid verified EMAIL_FROM are required for email delivery.');
  }

  // Keep the existing plural setting authoritative; the singular name is a deployment convenience.
  const corsOrigins = (e.CORS_ORIGINS ?? e.CORS_ORIGIN ?? 'http://localhost:5310').split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  for (const origin of corsOrigins) {
    let ok = false;
    try {
      const u = new URL(origin);
      ok = (u.protocol === 'https:' || u.protocol === 'http:') && u.origin === origin && !u.hostname.includes('*');
    } catch {
      ok = false;
    }
    if (!ok) {
      throw new ConfigError(
        `TeamTalk cannot start. CORS_ORIGIN/CORS_ORIGINS must be a comma-separated list of exact origins such as https://teamtalk.vercel.app (no path, no wildcard). Got an invalid entry at position ${corsOrigins.indexOf(origin) + 1}.`,
      );
    }
  }

  return {
    env: e.NODE_ENV,
    port: e.PORT,
    // During development and tests the server is reachable from this computer only.
    // A deployed server has to accept connections from outside (Render requires 0.0.0.0).
    host: e.LISTEN_HOST ?? (production ? '0.0.0.0' : '127.0.0.1'),
    databaseUrl: e.DATABASE_URL,
    jwtSecret: e.JWT_SECRET,
    sessionDays: e.SESSION_DAYS,
    corsOrigins,
    trustProxyHops: e.TRUST_PROXY_HOPS,
    // Employee mode cannot accidentally expose public demo credentials or reseed sample accounts.
    demoMode: e.EMPLOYEE_AUTH ? false : e.DEMO_MODE,
    seedDemo: !e.EMPLOYEE_AUTH && (e.SEED_DEMO === undefined || e.SEED_DEMO.trim() === '' ? e.DEMO_MODE : ['1', 'true', 'yes', 'on'].includes(e.SEED_DEMO.trim().toLowerCase())),
    allowSignup: e.ALLOW_SIGNUP,
    workspaceName: e.WORKSPACE_NAME,
    maxFileBytes: e.MAX_FILE_MB * 1024 * 1024,
    storageLimitBytes: e.STORAGE_LIMIT_MB * 1024 * 1024,
    purgeUnusedUploads: e.PURGE_UNUSED_UPLOADS,
    linkPreviews: e.LINK_PREVIEWS,
    // These two switches exist for the automated tests only; production always ignores them.
    linkPreviewAllowPrivate: production ? false : e.LINK_PREVIEW_ALLOW_PRIVATE,
    fastPasswordHash: production ? false : e.FAST_PASSWORD_HASH,
    rateLimits: e.RATE_LIMITS,
    logRequests: e.LOG_REQUESTS,
    employeeAuth: {
      enabled: e.EMPLOYEE_AUTH, allowedDomains, initialAdminEmail: e.INITIAL_ADMIN_EMAIL,
      publicAppUrl: e.PUBLIC_APP_URL.replace(/\/+$/, ''), emailProvider: e.EMAIL_PROVIDER,
      verificationMethod: e.EMAIL_VERIFICATION_METHOD,
      emailFrom: e.EMAIL_FROM, resendApiKey: e.RESEND_API_KEY, emailsPerDay: e.VERIFICATION_EMAILS_PER_DAY,
    },
    calling: { enabled: e.CALLS_ENABLED, stunUrls, turnUrls, turnSharedSecret: e.CALL_TURN_SHARED_SECRET, maxSeconds: e.CALL_MAX_SECONDS },
  };
}
