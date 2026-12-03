// Rate limits. Switched off as a whole with RATE_LIMITS=false (used by the automated tests).
import type { Request, RequestHandler } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { cfg } from './context.ts';

type Options = {
  windowMs: number;
  max: number;
  /** Count per network address (default) or per signed-in user (routes behind requireAuth). */
  by?: 'ip' | 'user';
  /** Shown to the person when the limit is reached. */
  message: string;
  /** Count only failed requests (used for sign-in, so normal use never runs into the limit). */
  failedOnly?: boolean;
};

export function limiter(options: Options): RequestHandler {
  if (!cfg().rateLimits) return (_req, _res, next) => next();
  return rateLimit({
    windowMs: options.windowMs,
    limit: options.max,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skipSuccessfulRequests: options.failedOnly ?? false,
    keyGenerator: (req: Request) => (options.by === 'user' && req.user ? `u:${req.user.id}` : ipKeyGenerator(req.ip ?? '0.0.0.0')),
    handler: (_req, res) => {
      res.status(429).json({ error: { code: 'rate_limited', message: options.message } });
    },
  });
}
