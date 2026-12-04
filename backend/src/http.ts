// Small HTTP helpers shared by every route: typed errors, validation and async handlers.
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { z } from 'zod';

export type FieldErrors = Record<string, string>;

/** An error that is safe to show to the user. Anything else becomes a generic 500. */
export class HttpError extends Error {
  status: number;
  code: string;
  fields?: FieldErrors;
  constructor(status: number, code: string, message: string, fields?: FieldErrors) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

export const badRequest = (message: string, fields?: FieldErrors) => new HttpError(400, 'bad_request', message, fields);
export const unauthorized = (message = 'Please sign in to continue.') => new HttpError(401, 'unauthorized', message);
export const forbidden = (message = 'You do not have permission to do that.') => new HttpError(403, 'forbidden', message);
export const notFound = (message = 'Not found.') => new HttpError(404, 'not_found', message);
export const conflict = (message: string, fields?: FieldErrors) => new HttpError(409, 'conflict', message, fields);
export const tooLarge = (message: string) => new HttpError(413, 'too_large', message);
export const unsupported = (message: string) => new HttpError(415, 'unsupported_type', message);

/** Turns a zod failure into one readable message plus per-field messages for forms. */
export function validationError(error: z.ZodError): HttpError {
  const fields: FieldErrors = {};
  for (const issue of error.issues) {
    const key = issue.path.length ? issue.path.join('.') : '_';
    if (!fields[key]) fields[key] = issue.message;
  }
  const first = error.issues[0];
  const where = first && first.path.length ? `${first.path.join('.')}: ` : '';
  return new HttpError(400, 'validation', `${where}${first?.message ?? 'Invalid input'}`, fields);
}

export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data);
  if (!result.success) throw validationError(result.error);
  return result.data;
}

/** Wraps an async route so a rejected promise reaches the error handler. */
export function h(fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
  };
}

// ---- shared field schemas -------------------------------------------------

/** A positive database id from a path parameter or JSON body. */
export const zId = z.coerce.number({ error: 'must be a number' }).int('must be a whole number').positive('must be a positive number').max(Number.MAX_SAFE_INTEGER);

/** An email address, trimmed and lower-cased. */
export const zEmail = z
  .string({ error: 'Email is required' })
  .trim()
  // Reject Unicode domain lookalikes before lowercasing (for example Kelvin-sign -> ASCII k).
  .refine((value) => /^[\x21-\x7e]+$/.test(value.slice(value.lastIndexOf('@') + 1)), 'Use an ASCII email domain')
  .toLowerCase()
  .pipe(z.email('Enter a valid email address').max(254, 'Email is too long'));

/** A date and time sent as an ISO string, for example 2026-11-27T10:30:00.000Z. */
export const zDate = z
  .string({ error: 'must be a date' })
  .max(40, 'must be a date')
  .refine((v) => !Number.isNaN(Date.parse(v)), 'must be a valid date and time')
  .transform((v) => new Date(v));

/** Removes characters that break layouts or hide text: NUL, control codes and direction overrides. */
export function cleanText(value: string, { multiline = false }: { multiline?: boolean } = {}): string {
  let s = value.normalize('NFC').replace(/\r\n?/g, '\n');
  // eslint-disable-next-line no-control-regex
  s = multiline ? s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '') : s.replace(/[\u0000-\u001F\u007F]/g, ' ');
  s = s.replace(/[\u202A-\u202E\u2066-\u2069]/g, '');
  return s;
}

/** One-line text field (names, titles, topics). */
export const zLine = (label: string, min: number, max: number) =>
  z
    .string({ error: `${label} is required` })
    .transform((v) => cleanText(v).replace(/\s+/g, ' ').trim())
    .pipe(
      z
        .string()
        .min(min, min <= 1 ? `${label} is required` : `${label} must be at least ${min} characters`)
        .max(max, `${label} must be at most ${max} characters`),
    );

/** Multi-line text field (descriptions, message bodies). */
export const zText = (label: string, min: number, max: number) =>
  z
    .string({ error: `${label} is required` })
    .transform((v) => cleanText(v, { multiline: true }).trim())
    .pipe(
      z
        .string()
        .min(min, `${label} cannot be empty`)
        .max(max, `${label} must be at most ${max.toLocaleString('en-US')} characters`),
    );

export function paramId(req: Request, name: string): number {
  const result = zId.safeParse(req.params[name]);
  if (!result.success) throw notFound();
  return result.data;
}
