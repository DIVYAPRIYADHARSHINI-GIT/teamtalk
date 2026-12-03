// Upload safety checks. A file is accepted only when its extension is on the allow-list AND its
// bytes really are that type (signature check). The MIME type the browser sends is never trusted.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { HttpError, unsupported } from '../http.ts';
import { cleanText } from '../http.ts';

export type FileKind = 'image' | 'document';
type TypeInfo = { mime: string; kind: FileKind };

const TYPES: Record<string, TypeInfo> = {
  png: { mime: 'image/png', kind: 'image' },
  jpg: { mime: 'image/jpeg', kind: 'image' },
  jpeg: { mime: 'image/jpeg', kind: 'image' },
  gif: { mime: 'image/gif', kind: 'image' },
  webp: { mime: 'image/webp', kind: 'image' },
  pdf: { mime: 'application/pdf', kind: 'document' },
  txt: { mime: 'text/plain', kind: 'document' },
  md: { mime: 'text/markdown', kind: 'document' },
  csv: { mime: 'text/csv', kind: 'document' },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'document' },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'document' },
  pptx: { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', kind: 'document' },
};

export const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp'];
export const DOCUMENT_EXTENSIONS = ['pdf', 'txt', 'md', 'csv', 'docx', 'xlsx', 'pptx'];
export const ALLOWED_LABEL = 'PNG, JPG, GIF, WebP, PDF, TXT, MD, CSV, DOCX, XLSX and PPTX';

const MAX_IMAGE_SIDE = 12_000;
const MAX_IMAGE_PIXELS = 50_000_000;
export const THUMB_MAX_BYTES = 256 * 1024;

export type Inspected = {
  name: string;
  ext: string;
  mime: string;
  kind: FileKind;
  size: number;
  width: number | null;
  height: number | null;
  sha256: string;
  /** Text content for full-text search (text files only). */
  contentText: string | null;
};

/**
 * Makes an uploaded file name safe to store and show: no folders, no control or direction-override
 * characters, no leading dots, sensible length. Returns '' when nothing usable is left.
 */
export function sanitizeFileName(raw: string): string {
  let name = cleanText(raw).replace(/\\/g, '/');
  name = name.slice(name.lastIndexOf('/') + 1);
  name = name.replace(/[<>:"|?*]/g, '_').replace(/\s+/g, ' ').trim();
  name = name.replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (name.length > 120) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot) : '';
    name = name.slice(0, 120 - ext.length).trimEnd() + ext;
  }
  return name;
}

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

const startsWith = (buf: Buffer, bytes: number[], offset = 0) => buf.length >= offset + bytes.length && bytes.every((b, i) => buf[offset + i] === b);

/** Reads the type from the file's first bytes. Returns null when it is not a known binary type. */
function sniff(buf: Buffer): 'png' | 'jpg' | 'gif' | 'webp' | 'pdf' | 'zip' | null {
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return 'jpg';
  if (buf.subarray(0, 6).toString('latin1') === 'GIF87a' || buf.subarray(0, 6).toString('latin1') === 'GIF89a') return 'gif';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (startsWith(buf, [0x50, 0x4b, 0x03, 0x04])) return 'zip';
  return null;
}

/** Width and height from the image header, or null when the header is damaged. */
export function imageSize(buf: Buffer, type: 'png' | 'jpg' | 'gif' | 'webp'): { width: number; height: number } | null {
  try {
    if (type === 'png') {
      if (buf.length < 24 || buf.subarray(12, 16).toString('latin1') !== 'IHDR') return null;
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (type === 'gif') {
      if (buf.length < 10) return null;
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if (type === 'webp') {
      if (buf.length < 30) return null;
      const chunk = buf.subarray(12, 16).toString('latin1');
      if (chunk === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
      if (chunk === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      if (chunk === 'VP8L') {
        if (buf[20] !== 0x2f) return null;
        const bits = buf.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
      return null;
    }
    // JPEG: walk the segments until a start-of-frame marker.
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = buf[i + 1] ?? 0;
      if (marker === 0xff) {
        i += 1;
        continue;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) return null;
      const length = buf.readUInt16BE(i + 2);
      if (length < 2) return null;
      const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isFrame) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      i += 2 + length;
    }
    return null;
  } catch {
    return null;
  }
}

/** Entry names from a ZIP file's central directory (no decompression). */
export function zipEntryNames(buf: Buffer): string[] | null {
  const start = Math.max(0, buf.length - 65_557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= start; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const names: string[] = [];
  for (let n = 0; n < count && n < 5000; n++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) return null;
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    if (offset + 46 + nameLen > buf.length) return null;
    names.push(buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8'));
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

const OFFICE_MARKER: Record<string, string> = { docx: 'word/', xlsx: 'xl/', pptx: 'ppt/' };

function decodeText(buf: Buffer): string | null {
  if (buf.includes(0)) return null; // binary data (also rejects UTF-16)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

/** Validates an upload and returns what to store. Throws a user-facing error when it is not acceptable. */
export function inspectUpload(buffer: Buffer, rawName: string, maxBytes: number): Inspected {
  const name = sanitizeFileName(rawName);
  if (!name) throw new HttpError(400, 'bad_file_name', 'This file has no usable name.');
  if (buffer.length === 0) throw new HttpError(400, 'empty_file', `"${name}" is empty.`);
  if (buffer.length > maxBytes) throw new HttpError(413, 'too_large', `"${name}" is larger than the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);

  const ext = extensionOf(name);
  const info = TYPES[ext];
  if (!info) {
    throw unsupported(`"${name}" cannot be uploaded. Allowed types: ${ALLOWED_LABEL}.`);
  }
  const mismatch = () => new HttpError(415, 'type_mismatch', `"${name}" does not look like a real .${ext} file, so it was not uploaded.`);
  const sniffed = sniff(buffer);
  let width: number | null = null;
  let height: number | null = null;
  let contentText: string | null = null;

  if (info.kind === 'image') {
    const expected = ext === 'jpeg' ? 'jpg' : ext;
    if (sniffed !== expected) throw mismatch();
    const size = imageSize(buffer, sniffed as 'png' | 'jpg' | 'gif' | 'webp');
    if (!size || size.width < 1 || size.height < 1) throw mismatch();
    if (size.width > MAX_IMAGE_SIDE || size.height > MAX_IMAGE_SIDE || size.width * size.height > MAX_IMAGE_PIXELS) {
      throw new HttpError(413, 'image_too_big', `"${name}" is ${size.width} x ${size.height} pixels, which is too large to preview safely.`);
    }
    width = size.width;
    height = size.height;
  } else if (ext === 'pdf') {
    if (sniffed !== 'pdf') throw mismatch();
  } else if (ext in OFFICE_MARKER) {
    if (sniffed !== 'zip') throw mismatch();
    const names = zipEntryNames(buffer);
    if (!names || !names.includes('[Content_Types].xml') || !names.some((n) => n.startsWith(OFFICE_MARKER[ext] as string))) throw mismatch();
    // Documents with macros are refused whatever their extension says.
    if (names.some((n) => /vbaProject\.bin$/i.test(n))) {
      throw new HttpError(415, 'macros', `"${name}" contains macros, so it was not uploaded.`);
    }
  } else {
    // Plain text types: must not be a disguised binary, and must be valid UTF-8.
    if (sniffed) throw mismatch();
    const text = decodeText(buffer);
    if (text === null) throw new HttpError(415, 'not_text', `"${name}" is not a plain UTF-8 text file, so it was not uploaded.`);
    contentText = text.replace(/^\uFEFF/, '').slice(0, 200_000);
  }

  return {
    name,
    ext,
    mime: info.mime,
    kind: info.kind,
    size: buffer.length,
    width,
    height,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    contentText,
  };
}

/** Validates the small preview image the browser makes for an uploaded picture. */
export function inspectThumb(buffer: Buffer): { mime: string } | null {
  if (buffer.length === 0 || buffer.length > THUMB_MAX_BYTES) return null;
  const type = sniff(buffer);
  if (type !== 'jpg' && type !== 'webp' && type !== 'png') return null;
  const size = imageSize(buffer, type);
  if (!size || size.width < 1 || size.height < 1 || size.width > 1024 || size.height > 1024) return null;
  return { mime: type === 'jpg' ? 'image/jpeg' : `image/${type}` };
}

/** Value for the Content-Disposition header with a correctly encoded file name. */
export function contentDisposition(name: string, inline: boolean): string {
  const ascii = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

// ---- file access tokens ------------------------------------------------------------
// <img> tags and download links cannot send the Authorization header, so file URLs carry a short-lived
// token instead. It is an HMAC bound to the user, their current session and the hour, so it stops
// working when the user signs out or is deactivated, and never exposes the session token in a URL.

const BUCKET_MS = 60 * 60 * 1000;

function fileSignature(secret: string, sessionId: string, userId: number, bucket: number): string {
  return createHmac('sha256', secret).update(`file-access.${sessionId}.${userId}.${bucket}`).digest('base64url').slice(0, 32);
}

export function makeFileToken(secret: string, sessionId: string, userId: number, now = Date.now()): { token: string; expiresAt: number } {
  const bucket = Math.floor(now / BUCKET_MS);
  return {
    token: `${userId}.${sessionId}.${bucket}.${fileSignature(secret, sessionId, userId, bucket)}`,
    // Tokens from the current and the previous hour are accepted, so a token lives 1 to 2 hours.
    expiresAt: (bucket + 1) * BUCKET_MS,
  };
}

/** Returns the user and session a token belongs to, or null when it is malformed, forged or expired. */
export function readFileToken(secret: string, token: string, now = Date.now()): { userId: number; sessionId: string } | null {
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const userId = Number(parts[0]);
  const sessionId = parts[1] ?? '';
  const bucket = Number(parts[2]);
  const signature = parts[3] ?? '';
  if (!Number.isSafeInteger(userId) || userId <= 0 || !/^[0-9a-f-]{36}$/.test(sessionId) || !Number.isSafeInteger(bucket)) return null;
  const current = Math.floor(now / BUCKET_MS);
  if (bucket !== current && bucket !== current - 1) return null;
  const expected = Buffer.from(fileSignature(secret, sessionId, userId, bucket));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return { userId, sessionId };
}
