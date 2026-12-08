// File sharing: upload (with safety checks), download, thumbnails and the per-channel files tab.
import { Router, type Request, type RequestHandler } from 'express';
import multer from 'multer';
import { z } from 'zod';
import type { FileResponse, FilesPage } from '../api.ts';
import { bearerToken, me, requireAuth } from '../auth/middleware.ts';
import { authenticate, sessionUser } from '../auth/tokens.ts';
import { cfg } from '../context.ts';
import { db } from '../db.ts';
import { badRequest, forbidden, h, HttpError, notFound, paramId, parse, tooLarge, unauthorized, zId } from '../http.ts';
import { limiter } from '../limits.ts';
import { assertCanPost, requireRead, withContentActor } from '../services/access.ts';
import { FILE_COLUMNS, fileDto, type FileMetaRow } from '../services/dto.ts';
import { contentDisposition, inspectThumb, inspectUpload, readFileToken, THUMB_MAX_BYTES } from '../services/files.ts';
import { formatBytes } from '../services/text.ts';
import type { AuthUser } from '../types.ts';
import { zLimit } from './shared.ts';

/** Per-person limit on files that are uploaded but not attached to a message yet. */
const MAX_PENDING_UPLOADS = 20;
/** Workspace-wide, positive bigint singleton; distinct from migration/seed/auth/call locks. */
const UPLOAD_QUOTA_LOCK = 727_409;

/**
 * File requests are authorised by the Authorization header or, for <img> tags and download links that
 * cannot send headers, by a short-lived `?token=`. That token is checked against the live session.
 */
async function fileUser(req: Request): Promise<AuthUser> {
  const bearer = bearerToken(req);
  if (bearer) {
    const user = await authenticate(bearer);
    if (!user) throw unauthorized('Your session has ended. Please sign in again.');
    return user;
  }
  const raw = typeof req.query.token === 'string' ? req.query.token : '';
  const parsed = raw ? readFileToken(cfg().jwtSecret, raw) : null;
  if (!parsed) throw unauthorized('This file link has expired. Reload the page to get a new one.');
  const user = await sessionUser(parsed.sessionId, parsed.userId);
  if (!user) throw unauthorized('Your session has ended. Please sign in again.');
  return user;
}

type StoredFile = FileMetaRow & { data: Buffer; sha256: string };

export function fileRoutes(): Router {
  const r = Router();
  const maxBytes = cfg().maxFileBytes;
  const upload = multer({
    storage: multer.memoryStorage(),
    // Browsers send file names as UTF-8; without this, names such as "résumé.pdf" would be garbled.
    defParamCharset: 'utf8',
    limits: { fileSize: maxBytes, files: 2, fields: 4, fieldSize: 1024, parts: 8 },
  }).fields([
    { name: 'file', maxCount: 1 },
    { name: 'thumb', maxCount: 1 },
  ]);
  const receive: RequestHandler = (req, res, next) => {
    upload(req, res, (err: unknown) => {
      if (!err) return next();
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') return next(tooLarge(`That file is larger than the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`));
        return next(badRequest('That upload could not be read. Please try again with one file at a time.'));
      }
      next(err);
    });
  };
  const uploadLimit = limiter({ windowMs: 10 * 60_000, max: 40, by: 'user', message: 'You have uploaded a lot of files in a short time. Please wait a few minutes and try again.' });
  const downloadLimit = limiter({ windowMs: 60_000, max: 400, message: 'Too many file requests. Please wait a moment and try again.' });

  /** Uploads one file to a channel. It is attached to a message when that message is sent. */
  r.post(
    '/channels/:id/files',
    requireAuth,
    uploadLimit,
    receive,
    h(async (req, res) => {
      const user = me(req);
      const channelId = paramId(req, 'id');
      const parts = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
      const file = parts.file?.[0];
      if (!file) throw badRequest('Choose a file to upload.');
      const access = await requireRead(db, channelId, user);
      await assertCanPost(db, access, user, true);

      const info = inspectUpload(file.buffer, file.originalname, maxBytes);
      // The small preview the browser made for an image. If it is missing or not acceptable, the original is used.
      const thumbBuffer = parts.thumb?.[0]?.buffer;
      const thumb = info.kind === 'image' && thumbBuffer && thumbBuffer.length <= THUMB_MAX_BYTES ? inspectThumb(thumbBuffer) : null;

      // Parsing, hashing and thumbnail inspection above stay outside the serialized section.
      const row = await withContentActor(user, async (t, current) => {
        // withContentActor sets READ COMMITTED before any reads (fresh snapshots after waits),
        // and holds the shared account gate, actor and session locks before resource locks.
        await t.query('select pg_advisory_xact_lock($1)', [UPLOAD_QUOTA_LOCK]);
        // Then quota -> channel SHARE -> new file. SHARE conflicts with the ACL writers' channel
        // NO KEY UPDATE, but permits FK KEY SHARE; no existing file/message locks or lock upgrades.
        // Recheck after waiting; cached middleware/preflight authorization is not a write permission.
        await t.query('select id from channels where id = $1 for share', [channelId]);
        const currentAccess = await requireRead(t, channelId, current);
        await assertCanPost(t, currentAccess, current, true);

        const pending = await t.one<{ n: number }>('select count(*) as n from files where uploader_id = $1 and message_id is null', [user.id]);
        if ((pending?.n ?? 0) >= MAX_PENDING_UPLOADS) throw badRequest('You have many uploads that are not sent yet. Send or remove them before uploading more.');
        const used = await t.one<{ bytes: number }>('select coalesce(sum(size), 0)::bigint as bytes from files');
        if ((used?.bytes ?? 0) + info.size > cfg().storageLimitBytes) {
          throw new HttpError(507, 'storage_full', `The workspace has reached its ${formatBytes(cfg().storageLimitBytes)} storage limit. Ask an admin to free some space.`);
        }

        const inserted = await t.one<FileMetaRow>(
          `insert into files as f (uploader_id, channel_id, name, ext, mime, kind, size, width, height, sha256, data, thumb, thumb_mime, content_text)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           returning ${FILE_COLUMNS}`,
          [user.id, channelId, info.name, info.ext, info.mime, info.kind, info.size, info.width, info.height, info.sha256, file.buffer, thumb ? thumbBuffer : null, thumb?.mime ?? null, info.contentText],
        );
        if (!inserted) throw new Error('File insert returned no row');
        return inserted;
      });
      const body: FileResponse = { file: fileDto(row) };
      res.status(201).json(body);
    }),
  );

  /** The files tab: everything shared in a channel, newest first. */
  r.get(
    '/channels/:id/files',
    requireAuth,
    h(async (req, res) => {
      const user = me(req);
      const channelId = paramId(req, 'id');
      const q = parse(z.object({ before: zId.optional(), kind: z.enum(['image', 'document']).optional(), limit: zLimit(30, 100) }), req.query);
      await requireRead(db, channelId, user);
      const rows = await db.many<FileMetaRow>(
        `select ${FILE_COLUMNS} from files f
          where f.channel_id = $1 and f.message_id is not null and ($2::bigint is null or f.id < $2) and ($3::text is null or f.kind = $3)
          order by f.id desc limit $4`,
        [channelId, q.before ?? null, q.kind ?? null, q.limit + 1],
      );
      const body: FilesPage = { files: rows.slice(0, q.limit).map(fileDto), hasMore: rows.length > q.limit };
      res.json(body);
    }),
  );

  /** Removes an upload that has not been sent yet. */
  r.delete(
    '/files/:id',
    requireAuth,
    h(async (req, res) => {
      const removed = await db.query('delete from files where id = $1 and uploader_id = $2 and message_id is null', [paramId(req, 'id'), me(req).id]);
      if (removed.rowCount === 0) throw notFound('That upload is no longer available.');
      res.status(204).end();
    }),
  );

  const serve = (thumbnail: boolean) =>
    h(async (req, res) => {
      const user = await fileUser(req);
      const id = paramId(req, 'id');
      const meta = await db.one<{ channel_id: number; message_id: number | null; uploader_id: number }>('select channel_id, message_id, uploader_id from files where id = $1', [id]);
      if (!meta) throw notFound('That file no longer exists.');
      // An upload that is not attached yet is only visible to the person who uploaded it.
      if (meta.message_id === null && meta.uploader_id !== user.id) throw notFound('That file no longer exists.');
      try {
        await requireRead(db, meta.channel_id, user);
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) throw notFound('That file no longer exists.');
        throw err;
      }

      const row = await db.one<StoredFile & { thumb: Buffer | null; thumb_mime: string | null }>(
        `select ${FILE_COLUMNS}, f.sha256, f.thumb_mime,
                case when $2::boolean then f.thumb end as thumb,
                case when $2::boolean and f.thumb is not null then null else f.data end as data
           from files f where f.id = $1`,
        [id, thumbnail],
      );
      if (!row) throw notFound('That file no longer exists.');
      if (thumbnail && row.kind !== 'image') throw forbidden('Only images have a preview.');
      const useThumb = thumbnail && row.thumb !== null && row.thumb_mime !== null;
      const data = useThumb ? (row.thumb as Buffer) : row.data;
      const mime = useThumb ? (row.thumb_mime as string) : row.mime;

      // Never let the browser guess a type or run anything from an uploaded file.
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('Accept-Ranges', 'none');
      const etag = `"${row.sha256.slice(0, 32)}${useThumb ? '-t' : ''}"`;
      res.setHeader('ETag', etag);
      if (req.get('if-none-match') === etag) {
        res.status(304).end();
        return;
      }
      // Only images are shown in the page. Everything else is always downloaded.
      const inline = row.kind === 'image' && req.query.download !== '1';
      res.setHeader('Content-Type', mime.startsWith('text/') ? `${mime}; charset=utf-8` : mime);
      res.setHeader('Content-Disposition', contentDisposition(row.name, inline));
      res.setHeader('Content-Length', String(data.length));
      res.end(data);
    });

  r.get('/files/:id', downloadLimit, serve(false));
  r.get('/files/:id/thumb', downloadLimit, serve(true));

  return r;
}
