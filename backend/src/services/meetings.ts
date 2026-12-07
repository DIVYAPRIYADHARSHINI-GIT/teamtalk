// Two-person, in-app invitations. A scheduled time never places a call or sends an email.
import { randomUUID } from 'node:crypto';
import type { Availability, CallKind, MeetingDto } from '../api.ts';
import { employeeMayAuthenticate } from '../auth/employee-policy.ts';
import { cfg, hub } from '../context.ts';
import { db, tx, type Db } from '../db.ts';
import { badRequest, conflict, forbidden, HttpError, notFound, unauthorized } from '../http.ts';
import type { AuthUser } from '../types.ts';

/** Calls use these same guards: no public-channel, group-DM or administrator exception. */
export type DirectParticipant = {
  id: number; email: string; is_active: boolean; is_demo: boolean;
  email_verified_at: Date | null; availability: Availability;
};

function eligible(person: Pick<DirectParticipant, 'email' | 'is_demo' | 'email_verified_at'>): boolean {
  const policy = cfg().employeeAuth;
  return !policy.enabled || employeeMayAuthenticate(person, policy.allowedDomains);
}

/** Do not rely on the authentication cache for call/meeting control or relay credentials. */
export async function requireLiveUser(t: Db, user: Pick<AuthUser, 'id' | 'sessionId'>): Promise<void> {
  const person = await t.one<DirectParticipant>(
    `select u.id, u.email, u.is_active, u.is_demo, u.email_verified_at, u.availability
       from users u join sessions s on s.user_id = u.id
      where u.id = $1 and s.id = $2 and u.is_active and s.revoked_at is null and s.expires_at > clock_timestamp()`,
    [user.id, user.sessionId],
  );
  if (!person || !eligible(person)) throw unauthorized('Your session or employee access has ended. Please sign in again.');
}

export async function requireDirectParticipants(
  t: Db, channelId: number, userId: number, expectedIds?: readonly number[],
): Promise<[DirectParticipant, DirectParticipant]> {
  const channel = await t.one<{ kind: string; archived_at: Date | null }>(
    `select c.kind, c.archived_at from channels c
       join channel_members own on own.channel_id = c.id and own.user_id = $2 where c.id = $1`,
    [channelId, userId],
  );
  if (!channel) throw notFound('That direct conversation is not available.');
  if (channel.kind !== 'dm') throw badRequest('Calls and meetings require an existing one-to-one direct conversation.');
  if (channel.archived_at) throw forbidden('This conversation is archived.');
  const people = await t.many<DirectParticipant>(
    `select u.id, u.email, u.is_active, u.is_demo, u.email_verified_at, u.availability
       from channel_members cm join users u on u.id = cm.user_id
      where cm.channel_id = $1 order by u.id limit 3`,
    [channelId],
  );
  if (people.length !== 2 || !people.some((p) => p.id === userId) || (expectedIds && (expectedIds.length !== 2 || people.some((p) => !expectedIds.includes(p.id))))) {
    throw forbidden('The two original participants must still belong to this direct conversation.');
  }
  if (people.some((p) => !p.is_active || !eligible(p))) {
    throw forbidden('Both participants must have active, eligible accounts with verified company access when required.');
  }
  return [people[0], people[1]];
}

type MeetingRow = {
  id: string; channel_id: number; organizer_id: number; participant_id: number;
  title: string; kind: CallKind; starts_at: Date; ends_at: Date; time_zone: string;
  status: MeetingDto['status']; created_at: Date; updated_at: Date; revision: number;
};

export type MeetingInput = { title: string; kind: CallKind; startsAt: Date; endsAt: Date; timeZone: string };
export type MeetingPatch = Partial<MeetingInput>;

function meetingDto(row: MeetingRow): MeetingDto {
  return {
    id: row.id, channelId: row.channel_id, organizerId: row.organizer_id,
    participantIds: [row.organizer_id, row.participant_id].sort((a, b) => a - b),
    title: row.title, kind: row.kind, startsAt: row.starts_at.toISOString(), endsAt: row.ends_at.toISOString(),
    timeZone: row.time_zone, status: row.status, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
  };
}

export function validMeetingTimeZone(value: string): boolean {
  try { new Intl.DateTimeFormat('en', { timeZone: value }).format(0); return true; }
  catch { return false; }
}

/** Both create and edit use this rule, including edits that only change the title. */
function validateSchedule(input: MeetingInput, now: Date): void {
  const latest = new Date(now);
  latest.setUTCFullYear(latest.getUTCFullYear() + 1);
  const start = input.startsAt.getTime();
  const end = input.endsAt.getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw badRequest('Use valid UTC ISO dates.');
  // A minute of clock skew is tolerated; an already-finished meeting is never created.
  if (start < now.getTime() - 60_000 || start > latest.getTime() || end <= now.getTime()) {
    throw badRequest('Meetings must start in the future, no more than one year from now.', { startsAt: 'Choose a future start within one year' });
  }
  if (end <= start || end - start > 4 * 60 * 60_000) {
    throw badRequest('A meeting must have a positive duration of at most four hours.', { endsAt: 'Choose an end after the start, within four hours' });
  }
  if (!validMeetingTimeZone(input.timeZone)) throw badRequest('Choose a valid time zone.', { timeZone: 'Unknown time zone' });
}

function announceMeeting(row: MeetingRow): MeetingDto {
  const meeting = meetingDto(row);
  for (const userId of meeting.participantIds) {
    // The invitation is durable even if a socket disappears between commit and notification.
    try { hub().sendToUser(userId, { t: 'meeting.updated', meeting }); }
    catch { console.warn('[meetings] Invitation notification could not be delivered.'); }
  }
  return meeting;
}

async function ownMeeting(t: Db, user: AuthUser, id: string, lock = false): Promise<MeetingRow> {
  await requireLiveUser(t, user);
  const row = await t.one<MeetingRow>(
    `select * from meetings where id = $1 and (organizer_id = $2 or participant_id = $2)${lock ? ' for update' : ''}`,
    [id, user.id],
  );
  if (!row) throw notFound('That meeting is not available.');
  await requireDirectParticipants(t, row.channel_id, user.id, [row.organizer_id, row.participant_id]);
  await requireLiveUser(t, user);
  return row;
}

export async function createMeeting(user: AuthUser, channelId: number, input: MeetingInput): Promise<MeetingDto> {
  const row = await tx(async (t) => {
    await requireLiveUser(t, user);
    const people = await requireDirectParticipants(t, channelId, user.id);
    await requireLiveUser(t, user);
    const peer = people.find((person) => person.id !== user.id)!;
    const now = new Date();
    validateSchedule(input, now);
    // Offline and DND do not prevent scheduling: this is only an invitation.
    return (await t.one<MeetingRow>(
      `insert into meetings (id, channel_id, organizer_id, participant_id, title, kind, starts_at, ends_at, time_zone, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10) returning *`,
      [randomUUID(), channelId, user.id, peer.id, input.title, input.kind, input.startsAt, input.endsAt, input.timeZone, now],
    ))!;
  });
  return announceMeeting(row);
}

export async function updateMeeting(user: AuthUser, id: string, patch: MeetingPatch): Promise<MeetingDto> {
  const row = await tx(async (t) => {
    const current = await ownMeeting(t, user, id, true);
    if (current.organizer_id !== user.id) throw forbidden('Only the organizer can change this meeting.');
    if (current.status !== 'scheduled') throw conflict('A cancelled meeting cannot be changed. Create a new invitation instead.');
    const input: MeetingInput = {
      title: patch.title ?? current.title, kind: patch.kind ?? current.kind,
      startsAt: patch.startsAt ?? current.starts_at, endsAt: patch.endsAt ?? current.ends_at,
      timeZone: patch.timeZone ?? current.time_zone,
    };
    const now = new Date();
    validateSchedule(input, now);
    return (await t.one<MeetingRow>(
      `update meetings set title = $2, kind = $3, starts_at = $4, ends_at = $5, time_zone = $6,
          updated_at = $7, revision = revision + 1 where id = $1 returning *`,
      [id, input.title, input.kind, input.startsAt, input.endsAt, input.timeZone, now],
    ))!;
  });
  return announceMeeting(row);
}

export async function cancelMeeting(user: AuthUser, id: string): Promise<MeetingDto> {
  const result = await tx(async (t) => {
    const current = await ownMeeting(t, user, id, true);
    if (current.organizer_id !== user.id) throw forbidden('Only the organizer can cancel this meeting.');
    if (current.status === 'cancelled') return { row: current, changed: false };
    const row = (await t.one<MeetingRow>(
      `update meetings set status = 'cancelled', updated_at = $2, revision = revision + 1 where id = $1 returning *`,
      [id, new Date()],
    ))!;
    return { row, changed: true };
  });
  return result.changed ? announceMeeting(result.row) : meetingDto(result.row);
}

type ListedMeeting = MeetingRow & {
  organizer_email: string; organizer_demo: boolean; organizer_verified: Date | null;
  participant_email: string; participant_demo: boolean; participant_verified: Date | null;
};

export async function listMeetings(user: AuthUser, channelId?: number, includePast = false): Promise<MeetingDto[]> {
  await requireLiveUser(db, user);
  if (channelId !== undefined) await requireDirectParticipants(db, channelId, user.id);
  const rows = await db.many<ListedMeeting>(
    `select m.*, a.email as organizer_email, a.is_demo as organizer_demo, a.email_verified_at as organizer_verified,
                 b.email as participant_email, b.is_demo as participant_demo, b.email_verified_at as participant_verified
       from meetings m join channels c on c.id = m.channel_id and c.kind = 'dm' and c.archived_at is null
       join users a on a.id = m.organizer_id and a.is_active
       join users b on b.id = m.participant_id and b.is_active
       join channel_members am on am.channel_id = m.channel_id and am.user_id = m.organizer_id
       join channel_members bm on bm.channel_id = m.channel_id and bm.user_id = m.participant_id
      where (m.organizer_id = $1 or m.participant_id = $1) and ($2::bigint is null or m.channel_id = $2)
        and ($3::boolean or (m.status = 'scheduled' and m.ends_at >= $4))
        and (select count(*) from channel_members cm where cm.channel_id = m.channel_id) = 2
      order by case when m.status = 'scheduled' and m.ends_at >= $4 then 0 else 1 end,
               case when m.status = 'scheduled' and m.ends_at >= $4 then m.starts_at end asc,
               m.starts_at desc, m.id asc limit 100`,
    [user.id, channelId ?? null, includePast, new Date()],
  );
  return rows.filter((row) =>
    eligible({ email: row.organizer_email, is_demo: row.organizer_demo, email_verified_at: row.organizer_verified }) &&
    eligible({ email: row.participant_email, is_demo: row.participant_demo, email_verified_at: row.participant_verified }),
  ).map(meetingDto);
}

/**
 * Join window is inclusive: [startsAt - 15 minutes, endsAt]. The caller must explicitly
 * place a same-kind call in the same DM. Invites do not auto-dial or bypass online/busy checks.
 * Hold a shared meeting lock until creation/acceptance commits, so cancel/edit cannot race it.
 * Cancelling an invitation prevents new joins; it does not hang up an already established call.
 */
export async function assertMeetingJoin(
  t: Db, id: string, channelId: number, callerId: number, calleeId: number, kind: CallKind, now?: Date,
): Promise<void> {
  const meeting = await t.one<MeetingRow>(
    'select * from meetings where id = $1 and (organizer_id = $2 or participant_id = $2) for share', [id, callerId],
  );
  if (!meeting) throw notFound('That meeting is not available.');
  const ids = [meeting.organizer_id, meeting.participant_id];
  if (meeting.channel_id !== channelId || !ids.includes(calleeId)) throw conflict('This meeting belongs to a different direct conversation.');
  if (meeting.status !== 'scheduled') throw conflict('This meeting has been cancelled.');
  if (meeting.kind !== kind) throw conflict('The call kind must match the meeting invitation.');
  // In production read the clock AFTER waiting for the meeting lock. Tests may supply an instant.
  const at = now?.getTime() ?? Date.now();
  if (at < meeting.starts_at.getTime() - 15 * 60_000 || at > meeting.ends_at.getTime()) {
    throw conflict('Join from 15 minutes before the meeting starts through its scheduled end.');
  }
}

export function escapeCalendarText(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n').replace(/;/g, '\\;').replace(/,/g, '\\,');
}

/** RFC 5545 folding counts UTF-8 octets, including the continuation space, not JS characters. */
export function foldCalendarLine(value: string): string {
  const lines: string[] = [];
  let line = '';
  let width = 0;
  for (const character of value) {
    const size = Buffer.byteLength(character, 'utf8');
    if (width + size > 75) { lines.push(line); line = ' '; width = 1; }
    line += character;
    width += size;
  }
  lines.push(line);
  return lines.join('\r\n');
}

function calendarInstant(value: Date): string {
  return value.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

export async function meetingCalendar(user: AuthUser, id: string): Promise<string> {
  const row = await tx((t) => ownMeeting(t, user, id));
  const config = cfg();
  // Never use Host, Origin, forwarded headers, participant emails or an untrusted query parameter.
  const base = config.employeeAuth.publicAppUrl || config.corsOrigins[0];
  let join: URL;
  try {
    const origin = new URL(base ?? '');
    if (!['https:', 'http:'].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/') throw new Error();
    join = new URL(`/c/${row.channel_id}?meeting=${row.id}`, origin);
  } catch {
    throw new HttpError(503, 'calendar_unavailable', 'A trusted application URL is required for calendar downloads.');
  }
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//TeamTalk//Meetings//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT', `UID:${row.id}@teamtalk`, `DTSTAMP:${calendarInstant(row.updated_at)}`,
    `CREATED:${calendarInstant(row.created_at)}`, `LAST-MODIFIED:${calendarInstant(row.updated_at)}`, `SEQUENCE:${row.revision}`,
    `DTSTART:${calendarInstant(row.starts_at)}`, `DTEND:${calendarInstant(row.ends_at)}`,
    `SUMMARY:${escapeCalendarText(row.title)}`,
    `DESCRIPTION:${escapeCalendarText(`Join your in-app ${row.kind} meeting in TeamTalk. Time zone: ${row.time_zone}.`)}`,
    `URL:${join.href}`, `STATUS:${row.status === 'cancelled' ? 'CANCELLED' : 'CONFIRMED'}`, 'TRANSP:OPAQUE',
    'END:VEVENT', 'END:VCALENDAR',
  ];
  return lines.map(foldCalendarLine).join('\r\n') + '\r\n';
}
