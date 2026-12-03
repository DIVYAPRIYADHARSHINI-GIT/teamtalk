// Pure helpers: dates, names, notification rules and small text utilities. No DOM access, so they
// can be unit-tested without a browser.
import type { ChannelDto, ChannelNotify, LimitsDto, MessageDto, NotificationKind, NotifyMode, SettingsDto, SystemEventDto, UserDto } from '../types.ts';

// ---- dates and times (shown in the viewer's own time zone) ------------------------------

const pad = (n: number) => String(n).padStart(2, '0');

/** "2026-11-27" in local time; used to group messages by day. */
export function dayKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const timeFormat = new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true });
const dayFormat = new Intl.DateTimeFormat('en-IN', { weekday: 'long', day: 'numeric', month: 'long' });
const dayYearFormat = new Intl.DateTimeFormat('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const shortDateFormat = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short' });
const shortDateYearFormat = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
const fullFormat = new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true });

/** "10:42 am" */
export function formatTime(iso: string | Date): string {
  return timeFormat.format(new Date(iso));
}

/** "10:42" (for the narrow column next to a message). */
export function formatClock(iso: string | Date): string {
  const date = new Date(iso);
  return `${date.getHours() % 12 || 12}:${pad(date.getMinutes())}`;
}

/** "Fri, 27 Nov 2026, 10:42 am" */
export function formatFull(iso: string | Date): string {
  return fullFormat.format(new Date(iso));
}

/** "27 Nov", or "27 Nov 2025" for another year. */
export function formatShortDate(iso: string | Date, now = new Date()): string {
  const date = new Date(iso);
  return (date.getFullYear() === now.getFullYear() ? shortDateFormat : shortDateYearFormat).format(date);
}

/** "Today", "Yesterday", or "Wednesday, 25 November" (with the year when it differs). */
export function dayLabel(iso: string | Date, now = new Date()): string {
  const date = new Date(iso);
  const key = dayKey(date);
  if (key === dayKey(now)) return 'Today';
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (key === dayKey(yesterday)) return 'Yesterday';
  return (date.getFullYear() === now.getFullYear() ? dayFormat : dayYearFormat).format(date);
}

/** "just now", "5 min ago", "3 h ago", "Yesterday", "27 Nov". */
export function relativeTime(iso: string | Date, now = new Date()): string {
  const date = new Date(iso);
  const seconds = Math.round((now.getTime() - date.getTime()) / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  if (dayKey(date) === dayKey(now)) return `${Math.round(minutes / 60)} h ago`;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (dayKey(date) === dayKey(yesterday)) return 'Yesterday';
  return formatShortDate(date, now);
}

/** A time in the future: "in 25 min", "today at 4:00 pm", "tomorrow at 9:00 am", "Mon, 30 Nov at 9:00 am". */
export function formatFuture(iso: string | Date, now = new Date()): string {
  const date = new Date(iso);
  const minutes = Math.round((date.getTime() - now.getTime()) / 60_000);
  if (minutes >= 0 && minutes < 60) return minutes <= 1 ? 'in about a minute' : `in ${minutes} min`;
  const time = formatTime(date);
  if (dayKey(date) === dayKey(now)) return `today at ${time}`;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (dayKey(date) === dayKey(tomorrow)) return `tomorrow at ${time}`;
  const weekday = new Intl.DateTimeFormat('en-IN', { weekday: 'short' }).format(date);
  return `${weekday}, ${formatShortDate(date, now)} at ${time}`;
}

/** What a person is told after scheduling a message: "Your message will be sent tomorrow at 9:00 am." */
export const scheduledNotice = (at: string | Date, now = new Date()): string => `Your message will be sent ${formatFuture(at, now)}.`;

/** Value for an `<input type="datetime-local">`, in local time. */
export function toLocalInput(date: Date): string {
  return `${dayKey(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Value for an `<input type="date">`, in local time. */
export const toDateInput = dayKey;

/** Start of a local day given as "2026-11-27", or null when the text is not a date. */
export function startOfLocalDay(value: string, addDays = 0): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + addDays);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Minutes after midnight to "22:00", and back. */
export function minutesToTime(minutes: number): string {
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}
export function timeToMinutes(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  return Number(match[1]) < 24 && Number(match[2]) < 60 ? minutes : null;
}
/** "10:00 pm" for a minutes-after-midnight value. */
export function minutesLabel(minutes: number): string {
  return formatTime(new Date(2026, 0, 1, Math.floor(minutes / 60), minutes % 60));
}

/** Ready-made times for "send later". */
export function scheduleShortcuts(now = new Date()): { label: string; at: Date }[] {
  const at = (days: number, hour: number, minute = 0) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour, minute);
  const out: { label: string; at: Date }[] = [{ label: 'In 30 minutes', at: new Date(now.getTime() + 30 * 60_000) }];
  if (now.getHours() < 13) out.push({ label: 'Today at 2:00 pm', at: at(0, 14) });
  out.push({ label: 'Tomorrow at 9:00 am', at: at(1, 9) });
  const untilMonday = (8 - now.getDay()) % 7 || 7;
  if (untilMonday > 1) out.push({ label: 'Monday at 9:00 am', at: at(untilMonday, 9) });
  return out;
}

// ---- notification rules ---------------------------------------------------------------------

/** True while "do not disturb" hours are running. The hours are minutes after local midnight. */
export function isDndActive(settings: Pick<SettingsDto, 'dndEnabled' | 'dndStart' | 'dndEnd'>, now = new Date()): boolean {
  if (!settings.dndEnabled || settings.dndStart === settings.dndEnd) return false;
  const minute = now.getHours() * 60 + now.getMinutes();
  // A window such as 22:00 to 08:00 runs over midnight.
  return settings.dndStart < settings.dndEnd ? minute >= settings.dndStart && minute < settings.dndEnd : minute >= settings.dndStart || minute < settings.dndEnd;
}

/** What a channel's setting means once "default" is replaced by the person's global mode. */
export function effectiveNotify(channelNotify: ChannelNotify, globalMode: NotifyMode): 'all' | 'mentions' | 'muted' {
  return channelNotify === 'default' ? globalMode : channelNotify;
}

export type AlertKind = 'message' | NotificationKind;

/**
 * Decides whether something should pop up an alert (unread badges are not affected).
 * "Personal" means a mention, a reply in a thread you are part of, or an announcement.
 * - do not disturb: nothing alerts
 * - muted conversation: only a mention by name
 * - "mentions only" for one conversation: only personal things
 * - "all messages" for one conversation: everything
 * - otherwise the global mode: everything, or in mention-only mode personal things and direct messages
 */
export function shouldAlert(input: { kind: AlertKind; channelNotify: ChannelNotify; globalMode: NotifyMode; direct: boolean; dnd: boolean }): boolean {
  if (input.dnd) return false;
  const personal = input.kind !== 'message';
  if (input.channelNotify === 'muted') return input.kind === 'mention';
  if (input.channelNotify === 'all') return true;
  if (input.channelNotify === 'mentions') return personal;
  if (input.globalMode === 'all') return true;
  return personal || input.direct;
}

// ---- people and conversations ------------------------------------------------------------------

/** 12 avatar colours; each background has at least 4.5:1 contrast with white text. */
export const AVATAR_COLORS = ['#4f46e5', '#0e7490', '#b45309', '#be185d', '#15803d', '#7c3aed', '#b91c1c', '#0369a1', '#a16207', '#9d174d', '#0f766e', '#6d28d9'];

export function avatarColor(index: number): string {
  return AVATAR_COLORS[((index % AVATAR_COLORS.length) + AVATAR_COLORS.length) % AVATAR_COLORS.length] ?? '#4f46e5';
}

export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = words[0]?.[0] ?? '?';
  const last = words.length > 1 ? (words[words.length - 1]?.[0] ?? '') : '';
  return (first + last).toUpperCase();
}

export const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

type Users = Record<number, UserDto | undefined>;

/** The other people in a direct conversation. */
export function dmPeers(channel: ChannelDto, users: Users, meId: number): UserDto[] {
  return (channel.memberIds ?? []).filter((id) => id !== meId).flatMap((id) => (users[id] ? [users[id]] : []));
}

/** What a conversation is called: "general", "Arjun Mehta", or "Arjun, Sana" for a group. */
export function channelLabel(channel: ChannelDto, users: Users, meId: number): string {
  if (channel.kind === 'channel') return channel.name ?? 'channel';
  const peers = dmPeers(channel, users, meId);
  if (peers.length === 0) return 'Direct message';
  if (peers.length === 1) return peers[0]?.name ?? 'Direct message';
  return peers.map((p) => firstName(p.name)).join(', ');
}

/** "#general" for channels, the plain label for direct conversations. */
export function channelTitle(channel: ChannelDto, users: Users, meId: number): string {
  const label = channelLabel(channel, users, meId);
  return channel.kind === 'channel' ? `#${label}` : label;
}

/** Channel names: lower case, spaces to dashes, no leading "#" (the same rule as the server). */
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

/**
 * Why this person cannot write here, or null when they can. `reply` is true for a thread reply.
 * The server applies the same rules; this only decides what the message box shows.
 */
export function postBlocker(input: { channel: ChannelDto; member: boolean; role: 'admin' | 'member'; reply: boolean; peer?: UserDto }): string | null {
  const { channel } = input;
  if (channel.archivedAt) return 'This channel is archived, so it is read-only.';
  if (!input.member) return input.reply ? 'Join this channel to reply.' : 'Join this channel to post in it.';
  if (channel.isAnnouncement && !input.reply && input.role !== 'admin') return 'Only admins can post in this channel. You can still react, or reply in a thread.';
  if (channel.kind === 'dm' && input.peer && !input.peer.isActive) return `${input.peer.name}'s account is deactivated, so they cannot receive messages.`;
  return null;
}

function nameList(ids: number[], nameOf: (id: number) => string): string {
  const list = ids.map(nameOf);
  if (list.length <= 1) return list[0] ?? 'someone';
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

/** A channel event as a sentence, for example "Maya added Arjun and Sana". */
export function systemText(event: SystemEventDto | null, actor: string, nameOf: (id: number) => string): string {
  if (!event) return `${actor} updated the channel`;
  switch (event.type) {
    case 'created':
      return `${actor} created this channel`;
    case 'join':
      return `${actor} joined`;
    case 'leave':
      return `${actor} left`;
    case 'add':
      return `${actor} added ${nameList(event.userIds, nameOf)}`;
    case 'remove':
      return `${actor} removed ${nameList(event.userIds, nameOf)}`;
    case 'topic':
      return event.topic ? `${actor} set the topic: ${event.topic}` : `${actor} cleared the topic`;
    case 'description':
      return `${actor} changed the description`;
    case 'rename':
      return `${actor} renamed the channel from #${event.from} to #${event.to}`;
    case 'archive':
      return `${actor} archived this channel`;
    case 'unarchive':
      return `${actor} restored this channel`;
  }
}

/** A one-line summary of a message for lists and alerts. */
export function messageSummary(message: Pick<MessageDto, 'body' | 'files' | 'kind' | 'deleted'>, max = 140): string {
  if (message.deleted) return 'This message was deleted';
  const text = message.body.replace(/```/g, ' ').replace(/\s+/g, ' ').trim();
  if (message.kind === 'poll') return `Poll: ${text}`;
  if (text) return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
  const count = message.files.length;
  if (count === 1) return `Shared a file: ${message.files[0]?.name ?? 'file'}`;
  return count > 1 ? `Shared ${count} files` : '';
}

// ---- messages ---------------------------------------------------------------------------------------

/** True when `current` continues a run of messages by the same person, so its header can be left out. */
export function continuesRun(previous: MessageDto | undefined, current: MessageDto): boolean {
  if (!previous || previous.kind === 'system' || current.kind === 'system') return false;
  if (previous.userId !== current.userId || previous.deleted || current.deleted) return false;
  const gap = new Date(current.createdAt).getTime() - new Date(previous.createdAt).getTime();
  return gap >= 0 && gap < 5 * 60_000 && dayKey(new Date(previous.createdAt)) === dayKey(new Date(current.createdAt));
}

const EMOJI_ONLY = /^(?:\s*(?:\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|[\u{1F3FB}-\u{1F3FF}])*|\p{Regional_Indicator}{2})){1,3}\s*$/u;

/** True for a message that is only one to three emoji (shown larger). */
export function isEmojiOnly(text: string): boolean {
  return text.length <= 40 && EMOJI_ONLY.test(text);
}

/** The server marks search matches with the control characters U+0002 and U+0003. */
export function splitSnippet(snippet: string): { text: string; hit: boolean }[] {
  const parts: { text: string; hit: boolean }[] = [];
  let rest = snippet;
  while (rest.length > 0) {
    const start = rest.indexOf('\u0002');
    if (start < 0) {
      parts.push({ text: rest, hit: false });
      break;
    }
    if (start > 0) parts.push({ text: rest.slice(0, start), hit: false });
    const end = rest.indexOf('\u0003', start + 1);
    if (end < 0) {
      parts.push({ text: rest.slice(start + 1), hit: true });
      break;
    }
    parts.push({ text: rest.slice(start + 1, end), hit: true });
    rest = rest.slice(end + 1);
  }
  return parts.map((p) => ({ ...p, text: p.text.replace(/[\u0002\u0003]/g, '') })).filter((p) => p.text.length > 0);
}

export const MENTION_RE = /(^|[^\p{L}\p{N}_@./\\-])@([a-z0-9][a-z0-9._-]{0,28}[a-z0-9])/giu;

/** Splits text into plain parts and "@handle" parts, using the same rule as the server. */
export function splitMentions(text: string): { text: string; handle: string | null }[] {
  const parts: { text: string; handle: string | null }[] = [];
  let last = 0;
  for (const match of text.matchAll(MENTION_RE)) {
    const lead = match[1] ?? '';
    const handle = match[2] ?? '';
    const at = (match.index ?? 0) + lead.length;
    if (at > last) parts.push({ text: text.slice(last, at), handle: null });
    parts.push({ text: `@${handle}`, handle: handle.toLowerCase() });
    last = at + handle.length + 1;
  }
  if (last < text.length) parts.push({ text: text.slice(last), handle: null });
  return parts;
}

/** The "@word" being typed just before the cursor, for the mention suggestions. */
export function mentionQuery(text: string, cursor: number): { start: number; query: string } | null {
  const before = text.slice(0, cursor);
  const match = /(^|[^\p{L}\p{N}_@./\\-])@([a-z0-9._-]{0,29})$/iu.exec(before);
  if (!match) return null;
  const query = match[2] ?? '';
  return { start: cursor - query.length - 1, query: query.toLowerCase() };
}

// ---- files ----------------------------------------------------------------------------------------

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** Why a file cannot be uploaded, or null when it can. The server checks again, including the file's real content. */
export function fileProblem(file: { name: string; size: number }, limits: Pick<LimitsDto, 'fileMaxBytes' | 'imageExtensions' | 'documentExtensions'>): string | null {
  const ext = extensionOf(file.name);
  const allowed = [...limits.imageExtensions, ...limits.documentExtensions];
  if (!ext || !allowed.includes(ext)) return `"${file.name}" is not a supported type. Allowed: ${allowed.map((e) => e.toUpperCase()).join(', ')}.`;
  if (file.size === 0) return `"${file.name}" is empty.`;
  if (file.size > limits.fileMaxBytes) return `"${file.name}" is ${formatBytes(file.size)}. The limit is ${formatBytes(limits.fileMaxBytes)} per file.`;
  return null;
}

export const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** A random id for a message being sent, so a retry cannot post it twice. */
export function newClientId(): string {
  const bytes = new Uint8Array(15);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 24);
}
