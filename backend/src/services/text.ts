// Pure text helpers: mentions, links, excerpts, emoji and handles. No database access.

/** Handles that cannot be taken by a user because they have a special meaning after "@". */
export const RESERVED_HANDLES = new Set(['channel', 'here', 'everyone', 'all', 'admin', 'system', 'teamtalk', 'me']);

export const HANDLE_RE = /^[a-z0-9][a-z0-9._-]{0,28}[a-z0-9]$/;

/** Replaces code blocks and inline code with spaces so "@name" or a link inside code is ignored. */
export function stripCode(body: string): string {
  return body.replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ');
}

export type ParsedMentions = { handles: string[]; scope: 'channel' | 'here' | null };

const MENTION_RE = /(^|[^\p{L}\p{N}_@./\\-])@([a-z0-9][a-z0-9._-]{0,28}[a-z0-9])/giu;

/** Finds @handle mentions and the special @channel / @everyone / @here mentions. */
export function parseMentions(body: string): ParsedMentions {
  const handles = new Set<string>();
  let scope: ParsedMentions['scope'] = null;
  for (const match of stripCode(body).matchAll(MENTION_RE)) {
    const token = (match[2] ?? '').toLowerCase();
    if (token === 'channel' || token === 'everyone') scope = 'channel';
    else if (token === 'here') scope ??= 'here';
    else if (!RESERVED_HANDLES.has(token)) handles.add(token);
    if (handles.size >= 50) break;
  }
  return { handles: [...handles], scope };
}

const URL_RE = /https?:\/\/[^\s<>"'`\\^{}|]+/gi;

function trimUrl(raw: string): string {
  let url = raw;
  for (;;) {
    const last = url[url.length - 1];
    if (last === undefined) break;
    if ('.,;:!?*_~'.includes(last)) {
      url = url.slice(0, -1);
      continue;
    }
    // A closing bracket belongs to the URL only when it has a matching opening bracket.
    if (last === ')' && url.split(')').length > url.split('(').length) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ']' && url.split(']').length > url.split('[').length) {
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return url;
}

/** The first few distinct http(s) links in a message, outside code. */
export function extractUrls(body: string, max = 3): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const match of stripCode(body).matchAll(URL_RE)) {
    const raw = trimUrl(match[0]);
    if (raw.length > 2000) continue;
    let href: string;
    try {
      const u = new URL(raw);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      if (!u.hostname) continue;
      u.hash = '';
      href = u.href;
    } catch {
      continue;
    }
    if (seen.has(href)) continue;
    seen.add(href);
    found.push(href);
    if (found.length >= max) break;
  }
  return found;
}

/** Cuts a string to at most `max` UTF-16 units without splitting a surrogate pair. */
export function truncate(text: string, max: number, ellipsis = '…'): string {
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end).trimEnd() + ellipsis;
}

/** One-line summary of a message for notifications and lists. */
export function excerpt(body: string, max = 160): string {
  return truncate(body.replace(/```/g, ' ').replace(/\s+/g, ' ').trim(), max);
}

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
const EMOJI_RE = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)/u;

/** True when the string is exactly one emoji (including flags, skin tones and joined sequences). */
export function isSingleEmoji(value: string): boolean {
  if (!value || value.length > 32) return false;
  let count = 0;
  for (const _ of segmenter.segment(value)) if (++count > 1) return false;
  return EMOJI_RE.test(value);
}

/** Splits text into user-perceived characters. */
export function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

/** Candidate handles for a display name: "Maya Fernandes" -> ["maya", "maya.fernandes"]. */
export function handleCandidates(name: string): string[] {
  const words = name
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const first = (words[0] ?? '').slice(0, 20);
  const last = words.length > 1 ? (words[words.length - 1] ?? '').slice(0, 20) : '';
  const out: string[] = [];
  const push = (h: string) => {
    if (HANDLE_RE.test(h) && !RESERVED_HANDLES.has(h) && !out.includes(h)) out.push(h);
  };
  if (first) push(first);
  if (first && last) push(`${first}.${last}`);
  if (first && first.length < 2) push(`${first}${last || 'x'}`.slice(0, 20));
  return out;
}

/** Channel names: lower case, spaces to dashes, no leading "#". */
export function normaliseChannelName(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .trim()
    .toLowerCase()
    .replace(/^#+/, '')
    .replace(/[\s.]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

export const CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;

/** Turns a user's search text into a PostgreSQL tsquery string. Returns '' when nothing is searchable. */
export function toTsQuery(input: string): string {
  const parts: string[] = [];
  const re = /"([^"]*)"|([^\s"]+)/g;
  for (const match of input.slice(0, 200).matchAll(re)) {
    const phrase = match[1];
    const words = (phrase ?? match[2] ?? '').match(/[\p{L}\p{N}]+/gu) ?? [];
    if (words.length === 0) continue;
    if (phrase !== undefined) {
      // "exact phrase": the words must follow each other.
      parts.push(words.length > 1 ? `(${words.join(' <-> ')})` : `${words[0]}`);
    } else {
      // Every word is a prefix, so "deploy" also finds "deployment".
      for (const w of words) parts.push(`${w}:*`);
    }
    if (parts.length >= 12) break;
  }
  return parts.join(' & ');
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
