import type { NextFunction, Request, Response } from 'express';
import { forbidden, unauthorized } from '../http.ts';
import type { AuthUser } from '../types.ts';
import { mayAdminister } from './role-policy.ts';
import { authenticate } from './tokens.ts';

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
  }
}

export function bearerToken(req: Request): string | null {
  const header = req.get('authorization') ?? '';
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match ? (match[1] ?? null) : null;
}

/** Requires a valid session. Sets `req.user`. */
export async function requireAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  if (req.user) return next(); // already checked by an earlier router for this request
  const token = bearerToken(req);
  if (!token) throw unauthorized();
  const user = await authenticate(token);
  if (!user) throw unauthorized('Your session has ended. Please sign in again.');
  req.user = user;
  next();
}

/** Requires a workspace admin. Use after `requireAuth`. */
export function requireAdmin(req: Request, _res: Response, next: NextFunction): void {
  if (!mayAdminister(req.user?.role)) throw forbidden('Only workspace admins can do that.');
  next();
}

/** The signed-in user of a request that passed `requireAuth`. */
export function me(req: Request): AuthUser {
  if (!req.user) throw unauthorized();
  return req.user;
}
