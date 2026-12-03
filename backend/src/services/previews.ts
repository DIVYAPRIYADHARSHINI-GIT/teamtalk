// Link previews: fetches the title, description and image of links posted in messages.
//
// The server fetches addresses that users type, which is the classic "server-side request forgery" risk.
// Defences used here:
//   - http and https only, default ports only, no credentials in the URL
//   - the host name is resolved here, EVERY resolved address must be public, and the request is then
//     pinned to that exact address (so a second DNS answer cannot redirect it to a private one)
//   - redirects are followed by hand (at most 3) and every hop is checked again
//   - 6 second overall deadline, 512 KB body limit, HTML only, decompressed size is capped too
//   - results are cached, fetches are rate limited, and at most 2 run at a time
import { createHash } from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Readable } from 'node:stream';
import zlib from 'node:zlib';
import type { LinkPreviewDto } from '../api.ts';
import { cfg, hub } from '../context.ts';
import { db } from '../db.ts';
import { cleanText } from '../http.ts';
import type { MessageRow } from '../types.ts';
import { MESSAGE_COLUMNS } from '../types.ts';
import { audienceOf, channelById } from './access.ts';
import { hydrateOne, messageRowById } from './dto.ts';
import { extractUrls, truncate } from './text.ts';

const MAX_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const DEADLINE_MS = 6_000;
const DNS_TIMEOUT_MS = 3_000;
const TTL_OK_MS = 7 * 86_400_000;
const TTL_NONE_MS = 6 * 3_600_000;
const MAX_CONCURRENT = 2;
const MAX_WAITING = 40;
const MAX_FETCHES_PER_MINUTE = 30;

// ---- address checks ---------------------------------------------------------------

const blocked = new net.BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, includes the cloud metadata address 169.254.169.254
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, includes broadcast
] as const) {
  blocked.addSubnet(address, bits, 'ipv4');
}
// IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) are matched against the IPv4 rules above by BlockList itself.
for (const [address, bits] of [
  ['::', 96], // unspecified, loopback and IPv4-compatible addresses
  ['64:ff9b::', 96], // NAT64: embeds an IPv4 address
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard-only
  ['2001::', 23], // IETF protocol assignments, includes Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4: embeds an IPv4 address
  ['fc00::', 7], // unique local (private)
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
] as const) {
  blocked.addSubnet(address, bits, 'ipv6');
}

/** True when an IP address is on the public internet (not private, loopback, link-local or reserved). */
export function isPublicAddress(address: string, family?: number): boolean {
  const kind = family ?? net.isIP(address);
  if (kind !== 4 && kind !== 6) return false;
  return !blocked.check(address, kind === 6 ? 'ipv6' : 'ipv4');
}

const INTERNAL_NAME = /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|test|example|invalid|onion)$/;

export type FetchTarget = { url: URL; address: string; family: 4 | 6 };

/**
 * Checks a URL and resolves it to the single address the request will be pinned to.
 * Returns null when the URL must not be fetched. `allowPrivate` exists for automated tests only.
 */
export async function resolveTarget(raw: string, allowPrivate = false): Promise<FetchTarget | null> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!allowPrivate && url.port !== '') return null;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return null;

  const literal = net.isIP(host);
  if (literal === 4 || literal === 6) {
    if (!allowPrivate && !isPublicAddress(host, literal)) return null;
    return { url, address: host, family: literal };
  }
  if (!allowPrivate && (!host.includes('.') || INTERNAL_NAME.test(host))) return null;

  let records: { address: string; family: number }[];
  try {
    records = await Promise.race([
      dns.lookup(host, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('dns timeout')), DNS_TIMEOUT_MS).unref()),
    ]);
  } catch {
    return null;
  }
  if (records.length === 0) return null;
  // If any answer is private the whole name is refused, so mixed answers cannot be used to slip through.
  if (!allowPrivate && records.some((r) => !isPublicAddress(r.address, r.family))) return null;
  const pick = records.find((r) => r.family === 4) ?? records[0];
  if (!pick || (pick.family !== 4 && pick.family !== 6)) return null;
  return { url, address: pick.address, family: pick.family };
}

// ---- fetching ---------------------------------------------------------------------

type Fetched = { status: number; location: string | null; contentType: string; body: Buffer };

function requestOnce(target: FetchTarget, signal: AbortSignal): Promise<Fetched> {
  return new Promise((resolve, reject) => {
    const mod = target.url.protocol === 'https:' ? https : http;
    // Always answer DNS with the address that was checked, whatever the system resolver would say now.
    const lookup = (_host: string, options: unknown, callback?: unknown) => {
      const cb = (typeof options === 'function' ? options : callback) as (err: Error | null, address: unknown, family?: number) => void;
      const all = typeof options === 'object' && options !== null && (options as { all?: boolean }).all;
      if (all) cb(null, [{ address: target.address, family: target.family }]);
      else cb(null, target.address, target.family);
    };
    const req = mod.request(
      target.url,
      {
        method: 'GET',
        agent: false,
        signal,
        timeout: 5_000,
        lookup: lookup as net.LookupFunction,
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; TeamTalk-LinkPreview/1.0)',
          accept: 'text/html,application/xhtml+xml;q=0.9',
          'accept-language': 'en',
          'accept-encoding': 'identity',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
        const location = typeof res.headers.location === 'string' ? res.headers.location : null;
        const empty = (code: number) => {
          res.destroy();
          resolve({ status: code, location, contentType, body: Buffer.alloc(0) });
        };
        if (status >= 300 && status < 400) return empty(status);
        if (status !== 200) return empty(status || 502);
        if (!/text\/html|application\/xhtml\+xml/.test(contentType)) return empty(415);

        const encoding = String(res.headers['content-encoding'] ?? 'identity').toLowerCase();
        let stream: Readable = res;
        if (encoding === 'gzip' || encoding === 'x-gzip') stream = res.pipe(zlib.createGunzip());
        else if (encoding === 'deflate') stream = res.pipe(zlib.createInflate());
        else if (encoding === 'br') stream = res.pipe(zlib.createBrotliDecompress());
        else if (encoding !== 'identity' && encoding !== '') return empty(415);

        const chunks: Buffer[] = [];
        let size = 0;
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          res.destroy();
          resolve({ status, location, contentType, body: Buffer.concat(chunks).subarray(0, MAX_BYTES) });
        };
        stream.on('data', (chunk: Buffer) => {
          size += chunk.length;
          chunks.push(chunk);
          if (size >= MAX_BYTES) finish(); // enough to find the page's <head>; stop reading
        });
        stream.on('end', finish);
        stream.on('error', finish); // a cut-off or damaged stream: use what arrived
        res.on('error', finish);
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

function decodeBody(body: Buffer, contentType: string): string {
  const declared = /charset=["']?([\w-]+)/.exec(contentType)?.[1];
  if (declared && !/^utf-?8$/i.test(declared)) {
    try {
      return new TextDecoder(declared).decode(body);
    } catch {
      // unknown charset label: fall through to UTF-8
    }
  }
  return new TextDecoder('utf-8').decode(body);
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®', trade: '™', middot: '·', bull: '•', laquo: '«', raquo: '»',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,10});/gi, (match, code: string) => {
    if (code[0] === '#') {
      const n = code[1]?.toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '';
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? match;
  });
}

function tidy(raw: string | undefined, max: number): string {
  if (!raw) return '';
  const text = cleanText(decodeEntities(raw.replace(/<[^>]*>/g, ' ')))
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(text, max);
}

/** An image the reader's browser may load: https, a normal public host name, default port. */
function safeImageUrl(raw: string | undefined, base: URL): string | null {
  if (!raw) return null;
  try {
    const u = new URL(decodeEntities(raw).trim(), base);
    if (u.protocol !== 'https:' || u.port !== '' || u.username || u.password) return null;
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (net.isIP(host) || !host.includes('.') || INTERNAL_NAME.test(host)) return null;
    return u.href.length <= 1000 ? u.href : null;
  } catch {
    return null;
  }
}

export type PreviewData = Omit<LinkPreviewDto, 'url'>;

/** Reads the Open Graph / Twitter / standard tags from a page. Returns null when the page has no title. */
export function parsePreview(html: string, finalUrl: URL): PreviewData | null {
  const meta = new Map<string, string>();
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const attrs = new Map<string, string>();
    for (const m of tag.matchAll(/([a-zA-Z:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
      attrs.set((m[1] ?? '').toLowerCase(), m[2] ?? m[3] ?? m[4] ?? '');
    }
    const key = (attrs.get('property') ?? attrs.get('name') ?? '').toLowerCase();
    const content = attrs.get('content');
    if (key && content && !meta.has(key)) meta.set(key, content);
  }
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const title = tidy(meta.get('og:title') ?? meta.get('twitter:title') ?? titleTag, 200);
  if (!title) return null;
  return {
    title,
    description: tidy(meta.get('og:description') ?? meta.get('twitter:description') ?? meta.get('description'), 300),
    siteName: tidy(meta.get('og:site_name'), 80) || finalUrl.hostname.replace(/^www\./, ''),
    image: safeImageUrl(meta.get('og:image:secure_url') ?? meta.get('og:image') ?? meta.get('twitter:image'), finalUrl),
  };
}

/** Fetches one page, following redirects safely. Returns null when there is nothing to preview. */
export async function fetchPreview(rawUrl: string, allowPrivate = false): Promise<PreviewData | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEADLINE_MS);
  timer.unref();
  try {
    let current = rawUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const target = await resolveTarget(current, allowPrivate);
      if (!target) return null;
      const res = await requestOnce(target, controller.signal);
      if (res.status >= 300 && res.status < 400) {
        if (!res.location) return null;
        current = new URL(res.location, target.url).href;
        continue;
      }
      if (res.status !== 200) return null;
      return parsePreview(decodeBody(res.body, res.contentType), target.url);
    }
    return null; // too many redirects
  } catch {
    return null; // timeout, connection refused, TLS error, bad redirect target
  } finally {
    clearTimeout(timer);
  }
}

// ---- cache, queue and message updates ---------------------------------------------------

const hashUrl = (url: string) => createHash('sha256').update(url).digest('hex');

let active = 0;
const waiting: (() => void)[] = [];
const recentFetches: number[] = [];
const inFlight = new Map<string, Promise<void>>();

function withinBudget(): boolean {
  const cutoff = Date.now() - 60_000;
  while (recentFetches.length && (recentFetches[0] ?? 0) < cutoff) recentFetches.shift();
  if (recentFetches.length >= MAX_FETCHES_PER_MINUTE) return false;
  recentFetches.push(Date.now());
  return true;
}

async function acquire(): Promise<boolean> {
  if (active < MAX_CONCURRENT) {
    active += 1;
    return true;
  }
  if (waiting.length >= MAX_WAITING) return false; // previews are best effort; drop under load
  await new Promise<void>((resolve) => waiting.push(resolve));
  return true;
}

function release(): void {
  const next = waiting.shift();
  if (next) next();
  else active -= 1;
}

/** Makes sure the cache has an up-to-date entry for a URL (fetching it if needed). */
async function ensureCached(url: string): Promise<void> {
  const key = hashUrl(url);
  const row = await db.one<{ status: string; fetched_at: Date }>('select status, fetched_at from link_previews where url_hash = $1', [key]);
  if (row && Date.now() - row.fetched_at.getTime() < (row.status === 'ok' ? TTL_OK_MS : TTL_NONE_MS)) return;
  const running = inFlight.get(key);
  if (running) return running;

  const job = (async () => {
    if (!withinBudget() || !(await acquire())) return;
    try {
      const data = await fetchPreview(url, cfg().linkPreviewAllowPrivate);
      await db.query(
        `insert into link_previews (url_hash, url, status, data, fetched_at) values ($1, $2, $3, $4::jsonb, now())
         on conflict (url_hash) do update set status = excluded.status, data = excluded.data, fetched_at = now()`,
        [key, url, data ? 'ok' : 'none', data ? JSON.stringify(data) : null],
      );
    } finally {
      release();
    }
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, job);
  return job;
}

/** Keeps only the previews whose link is still in the message (used when a message is edited). */
export function previewsStillInBody(previews: LinkPreviewDto[], body: string): LinkPreviewDto[] {
  const urls = new Set(extractUrls(body));
  return previews.filter((p) => urls.has(p.url));
}

/** Rebuilds a message's previews from the cache and tells clients when they changed. */
export async function refreshPreviews(messageId: number): Promise<void> {
  const row = await messageRowById(db, messageId);
  if (!row || row.deleted_at || row.kind === 'system' || row.previews_hidden) return;
  const urls = extractUrls(row.body);
  const hashes = urls.map(hashUrl);
  const cached = await db.many<{ url_hash: string; data: PreviewData }>(
    `select url_hash, data from link_previews where url_hash = any($1::text[]) and status = 'ok'`,
    [hashes],
  );
  const byHash = new Map(cached.map((c) => [c.url_hash, c.data]));
  const previews: LinkPreviewDto[] = [];
  urls.forEach((url, i) => {
    const data = byHash.get(hashes[i] ?? '');
    if (data) previews.push({ url, title: data.title, description: data.description, siteName: data.siteName, image: data.image });
  });
  if (JSON.stringify(previews) === JSON.stringify(row.previews)) return;

  // "body = $3" skips the write if the message was edited meanwhile; that edit queues its own refresh.
  const updated = await db.one<MessageRow>(
    `update messages m set previews = $2::jsonb
      where m.id = $1 and m.deleted_at is null and not m.previews_hidden and m.body = $3
      returning ${MESSAGE_COLUMNS}`,
    [messageId, JSON.stringify(previews), row.body],
  );
  if (!updated) return;
  const channel = await channelById(db, updated.channel_id);
  if (!channel) return;
  hub().toAudience(await audienceOf(db, channel), { t: 'message.updated', message: await hydrateOne(db, updated, null) });
}

/** Fetches previews for the links in a message in the background. Never throws. */
export function queueLinkPreviews(messageId: number, body: string): void {
  const urls = extractUrls(body);
  if (urls.length === 0) return;
  void (async () => {
    try {
      await Promise.all(urls.map((url) => ensureCached(url)));
      await refreshPreviews(messageId);
    } catch (err) {
      console.warn(`[previews] message ${messageId}: ${(err as Error).message}`);
    }
  })();
}
