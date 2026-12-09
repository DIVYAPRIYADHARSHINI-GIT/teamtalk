// Builds the Express app and starts the whole server: database, migrations, seed data, HTTP and WebSocket.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import cors from 'cors';
import express, { type ErrorRequestHandler, type Express, type Request } from 'express';
import helmet from 'helmet';
import type { ApiErrorBody, HealthResponse } from './api.ts';
import { FAST, setPasswordParams, STRONG } from './auth/password.ts';
import { initTokens } from './auth/tokens.ts';
import type { Config } from './config.ts';
import { cfg, getCtx, setCtx, VERSION } from './context.ts';
import { closeDb, db, initDb, isTransientDbError, safeDbMessage, waitForDb } from './db.ts';
import { HttpError } from './http.ts';
import { migrate } from './migrate.ts';
import { adminRoutes } from './routes/admin.ts';
import { authRoutes } from './routes/auth.ts';
import { channelRoutes } from './routes/channels.ts';
import { fileRoutes } from './routes/files.ts';
import { inboxRoutes } from './routes/inbox.ts';
import { messageRoutes } from './routes/messages.ts';
import { presenceRoutes } from './routes/presence.ts';
import { callRoutes } from './routes/calls.ts';
import { meetingRoutes } from './routes/meetings.ts';
import { taskRoutes } from './routes/tasks.ts';
import { startCallMaintenance, stopCallMaintenance } from './services/calls.ts';
import { startCleanup, stopCleanup } from './services/cleanup.ts';
import { enforceEmployeeAccess } from './services/email-verification.ts';
import { queueLinkPreviews } from './services/previews.ts';
import { startScheduler, stopScheduler } from './services/scheduler.ts';
import { seedIfEmpty, syncDemoCredentials } from './services/seed.ts';
import { Hub } from './ws/hub.ts';

const HEALTH_CACHE_MS = 10_000;

function errorBody(code: string, message: string, fields?: Record<string, string>): ApiErrorBody {
  return { error: fields ? { code, message, fields } : { code, message } };
}

export function createApp(): Express {
  const config = cfg();
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  // How many proxies to trust for the client address (1 on Render). Wrong values break per-address rate limits.
  app.set('trust proxy', config.trustProxyHops);

  app.use(
    helmet({
      // This server only returns JSON and files, never pages, so nothing may be loaded or framed from it.
      contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      // The web app runs on another origin and shows images from here.
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );
  app.use(
    cors({
      origin: config.corsOrigins,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      allowedHeaders: ['Authorization', 'Content-Type'],
      exposedHeaders: ['Content-Disposition', 'X-TeamTalk-Messages', 'X-TeamTalk-Truncated', 'RateLimit', 'RateLimit-Policy', 'Retry-After'],
      maxAge: 600,
    }),
  );

  if (config.logRequests) {
    app.use((req, res, next) => {
      const started = process.hrtime.bigint();
      res.on('finish', () => {
        // The full path without the query string: query strings can carry file tokens and search text.
        const path = req.originalUrl.split('?')[0];
        if (path === '/health') return;
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        console.log(`${req.method} ${path} ${res.statusCode} ${ms.toFixed(0)}ms`);
      });
      next();
    });
  }

  // Used by the host to decide whether the server is healthy. It really asks the database (at most every 10 seconds).
  let health: { at: number; ok: boolean } = { at: 0, ok: false };
  app.get('/health', async (_req, res) => {
    if (Date.now() - health.at > HEALTH_CACHE_MS) {
      try {
        await db.query('select 1');
        health = { at: Date.now(), ok: true };
      } catch (err) {
        health = { at: Date.now(), ok: false };
        console.warn(`[health] database check failed: ${safeDbMessage(err)}`);
      }
    }
    const body: HealthResponse = { ok: health.ok, db: health.ok ? 'ok' : 'down', version: VERSION, uptimeSeconds: Math.round((Date.now() - getCtx().startedAt.getTime()) / 1000) };
    res.set('Cache-Control', 'no-store').status(health.ok ? 200 : 503).json(body);
  });

  app.get('/', (_req, res) => {
    res.json({ name: 'TeamTalk API', version: VERSION, health: '/health' });
  });

  const api = express.Router();
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  api.use(express.json({ limit: '128kb' }));
  // Order matters: the first two decide per route who may call them; everything after needs a signed-in user.
  api.use(authRoutes());
  api.use(fileRoutes());
  api.use(presenceRoutes());
  api.use(callRoutes());
  api.use(meetingRoutes());
  api.use('/tasks', taskRoutes());
  api.use(channelRoutes());
  api.use(messageRoutes());
  api.use(inboxRoutes());
  api.use('/admin', adminRoutes());
  app.use('/api', api);

  app.use((_req, res) => {
    res.status(404).json(errorBody('not_found', 'Not found.'));
  });

  const onError: ErrorRequestHandler = (err: unknown, req: Request, res, _next) => {
    if (res.headersSent) {
      // A download that failed half-way: the only honest thing left is to cut the connection.
      console.error(`[error] ${req.method} ${req.path} failed after the response started: ${safeDbMessage(err)}`);
      res.destroy();
      return;
    }
    res.removeHeader('Content-Disposition'); // an export that failed before it started must not download the error as a file
    if (err instanceof HttpError) {
      res.status(err.status).json(errorBody(err.code, err.message, err.fields));
      return;
    }
    const e = err as { type?: string; status?: number; message?: string; stack?: string };
    if (e?.type === 'entity.parse.failed') {
      res.status(400).json(errorBody('bad_json', 'The request body is not valid JSON.'));
      return;
    }
    if (e?.type === 'entity.too.large') {
      res.status(413).json(errorBody('too_large', 'The request is too large.'));
      return;
    }
    if (isTransientDbError(err)) {
      console.warn(`[error] ${req.method} ${req.path}: database unavailable: ${safeDbMessage(err)}`);
      res.set('Retry-After', '3').status(503).json(errorBody('unavailable', 'The server is waking up. Please try again in a moment.'));
      return;
    }
    console.error(`[error] ${req.method} ${req.path}: ${safeDbMessage(e?.stack ?? err)}`);
    res.status(500).json(errorBody('server_error', 'Something went wrong on the server. Please try again.'));
  };
  app.use(onError);
  return app;
}

export type Running = { port: number; server: http.Server; hub: Hub; close: () => Promise<void> };

/** Starts everything. Resolves once the server is accepting requests. */
export async function start(config: Config, log: (line: string) => void = console.log): Promise<Running> {
  initDb(config.databaseUrl);
  const version = await waitForDb();
  log(`[db] connected: ${version.split(' ').slice(0, 2).join(' ')}`);
  const migrated = await migrate();
  log(migrated.applied.length ? `[db] applied migrations: ${migrated.applied.join(', ')}` : `[db] schema is up to date (${migrated.total} migrations)`);

  setPasswordParams(config.fastPasswordHash ? FAST : STRONG);
  initTokens(config.jwtSecret, config.sessionDays);
  const hub = new Hub(config.corsOrigins);
  setCtx({ config, hub, startedAt: new Date() });

  await enforceEmployeeAccess();
  const seeded = await seedIfEmpty(config.seedDemo);
  await syncDemoCredentials();
  if (seeded) {
    log(`[seed] demo workspace loaded: ${seeded.users} people, ${seeded.channels} conversations, ${seeded.messages} messages`);
    if (config.linkPreviews) for (const m of seeded.links) queueLinkPreviews(m.id, m.body);
  }

  await startCallMaintenance();
  const app = createApp();
  const server = http.createServer(app);
  // Longer than the usual 60 second idle timeout of hosting proxies, so they never reuse a closed connection.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  hub.attach(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // Always name the address. Without one, Node listens on every network interface of the machine.
    server.listen(config.port, config.host, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  startScheduler();
  startCleanup();
  log(`[http] TeamTalk API ${VERSION} listening on ${config.host}:${port} (${config.env}${config.demoMode ? ', demo mode' : ''})`);

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      stopScheduler();
      stopCleanup();
      await stopCallMaintenance();
      hub.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
        setTimeout(() => server.closeAllConnections(), 3_000).unref();
      });
      await closeDb();
      setCtx(null);
    })();
    return closing;
  };
  return { port, server, hub, close };
}
