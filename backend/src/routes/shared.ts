// Small helpers shared by the route files.
import { z } from 'zod';
import type { FileTokenDto, LimitsDto, WorkspaceDto } from '../api.ts';
import { cfg, LIMITS } from '../context.ts';
import { cleanText } from '../http.ts';
import { DOCUMENT_EXTENSIONS, IMAGE_EXTENSIONS, makeFileToken } from '../services/files.ts';
import type { AuthUser } from '../types.ts';

export function workspaceDto(): WorkspaceDto {
  const c = cfg();
  return { name: c.workspaceName, demoMode: c.demoMode, allowSignup: c.allowSignup,
    ...(c.employeeAuth.enabled ? { employeeAuth: {
      allowedDomains: c.employeeAuth.allowedDomains, verificationRequired: true as const,
      ...(c.employeeAuth.verificationMethod === 'otp' ? { verificationMethod: 'otp' as const } : {}),
    } } : {}),
  };
}

export function limitsDto(): LimitsDto {
  return {
    messageMaxLength: LIMITS.messageMaxLength,
    fileMaxBytes: cfg().maxFileBytes,
    filesPerMessage: LIMITS.filesPerMessage,
    imageExtensions: IMAGE_EXTENSIONS,
    documentExtensions: DOCUMENT_EXTENSIONS,
    pollMaxOptions: LIMITS.pollMaxOptions,
    groupDmMaxMembers: LIMITS.groupDmMaxMembers,
    pinsPerChannel: LIMITS.pinsPerChannel,
  };
}

export function fileTokenFor(user: AuthUser): FileTokenDto {
  const { token, expiresAt } = makeFileToken(cfg().jwtSecret, user.sessionId, user.id);
  return { token, expiresAt: new Date(expiresAt).toISOString() };
}

/** A message body: may be empty (a message can consist of attachments only). */
export const zBody = z
  .string({ error: 'Message must be text' })
  .max(LIMITS.messageMaxLength * 4, 'Message is too long')
  .transform((v) => cleanText(v, { multiline: true }).trim())
  .pipe(z.string().max(LIMITS.messageMaxLength, `Message must be at most ${LIMITS.messageMaxLength.toLocaleString('en-US')} characters`));

/** The id a client gives a message it is sending, so a retry cannot post it twice. */
export const zClientId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'Invalid client id');

export const zLimit = (fallback: number, max: number) => z.coerce.number().int().min(1).max(max).default(fallback);
