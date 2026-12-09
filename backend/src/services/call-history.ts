// Display-only call metadata. Never enter call control, expiry, maintenance or signaling here.
import { z } from 'zod';
import type { CallHistoryDto, CallHistoryResponse } from '../api.ts';
import { accountMayAuthenticate } from '../auth/account-mutations.ts';
import { badRequest } from '../http.ts';
import type { AuthUser, UserRow } from '../types.ts';
import { withContentActor } from './access.ts';

export type CallHistoryPage = { before?: string; limit: number };
type Participant = Pick<UserRow, 'id' | 'email' | 'is_active' | 'is_demo' | 'email_verified_at'>;
type HistoryRow = {
  id: string; channel_id: number; caller_id: number; callee_id: number;
  kind: CallHistoryDto['kind']; state: CallHistoryDto['state'];
  created_at: string; answered_at: string | null; started_at: string | null; ended_at: string | null;
  reason: string | null;
};

const cursorSchema = z.object({
  v: z.literal(1),
  createdAt: z.iso.datetime({ precision: 6 }).refine((value) => !value.startsWith('0000-')),
  id: z.uuid().toLowerCase(),
}).strict();
type Cursor = z.infer<typeof cursorSchema>;

function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ v: 1, createdAt, id }), 'utf8').toString('base64url');
}

function decodeCursor(value: string | undefined): Cursor | null {
  if (value === undefined) return null;
  try {
    if (value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid encoding');
    const cursor = cursorSchema.parse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
    // Accept only our canonical encoding: no padding, duplicate JSON keys, extra fields,
    // lossy UTF-8, noncanonical UUIDs or alternative timestamp/JSON representations.
    if (encodeCursor(cursor.createdAt, cursor.id) !== value) throw new Error('Noncanonical cursor');
    return cursor;
  } catch {
    throw badRequest('Invalid call history cursor.', { before: 'Use the nextCursor returned by call history.' });
  }
}

function historyDto(row: HistoryRow): CallHistoryDto {
  // Explicit allowlist, not a spread of a call/participant row. No session, client or relay data.
  return {
    id: row.id, channelId: row.channel_id, callerId: row.caller_id, calleeId: row.callee_id,
    kind: row.kind, state: row.state, createdAt: row.created_at, answeredAt: row.answered_at,
    startedAt: row.started_at, endedAt: row.ended_at, reason: row.reason,
  };
}

export function listCallHistory(user: AuthUser, input: CallHistoryPage): Promise<CallHistoryResponse> {
  const before = decodeCursor(input.before);
  return withContentActor(user, async (t, actor) => {
    // Reuse the exact account/employee policy rather than approximate it in SQL. Read only
    // this actor's current one-to-one counterparts, never the whole workspace directory.
    // Eligibility is resolved BEFORE LIMIT, so hidden records cannot underfill a page or
    // produce a cursor. The shared account gate protects this lookup through the page read.
    const peers = await t.many<Participant>(
      `select distinct u.id, u.email, u.is_active, u.is_demo, u.email_verified_at
         from channel_members own
         join channels dm on dm.id = own.channel_id and dm.kind = 'dm' and dm.archived_at is null
         join channel_members peer on peer.channel_id = dm.id and peer.user_id <> own.user_id
         join users u on u.id = peer.user_id
        where own.user_id = $1
          and (select count(*) from channel_members cm where cm.channel_id = dm.id) = 2`,
      [actor.id],
    );
    const eligibleIds = peers.filter(accountMayAuthenticate).map((peer) => peer.id);
    if (!eligibleIds.length) return { calls: [], nextCursor: null };

    // Repeat current DM/membership constraints in the page's own snapshot, matching
    // requireDirectParticipants with the ORIGINAL caller/callee as expectedIds. No Admin
    // override, public/group conversations, archived DMs or replacement/extra participants.
    // A cursor is only a sort boundary; it never supplies an actor, membership or permission.
    const rows = await t.many<HistoryRow>(
      `select c.id, c.channel_id, c.caller_id, c.callee_id, c.kind, c.state,
              to_char(c.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at,
              to_char(c.answered_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as answered_at,
              to_char(c.started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as started_at,
              to_char(c.ended_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as ended_at,
              c.reason
         from calls c
         join channels dm on dm.id = c.channel_id and dm.kind = 'dm' and dm.archived_at is null
         join channel_members caller on caller.channel_id = dm.id and caller.user_id = c.caller_id
         join channel_members callee on callee.channel_id = dm.id and callee.user_id = c.callee_id
        where ((c.caller_id = $1 and c.callee_id = any($2::bigint[]))
            or (c.callee_id = $1 and c.caller_id = any($2::bigint[])))
          and not exists (select 1 from channel_members extra where extra.channel_id = dm.id
                           and extra.user_id not in (c.caller_id, c.callee_id))
          and ($3::timestamptz is null or (c.created_at, c.id) < ($3::timestamptz, $4::uuid))
        order by c.created_at desc, c.id desc limit $5`,
      [actor.id, eligibleIds, before?.createdAt ?? null, before?.id ?? null, input.limit + 1],
    );
    const calls = rows.slice(0, input.limit).map(historyDto);
    const last = calls.at(-1);
    // PostgreSQL formats the full six fractional digits as text. Never round-trip the
    // pagination boundary through a JS Date (which would drop microseconds and skip rows).
    return { calls, nextCursor: rows.length > input.limit && last ? encodeCursor(last.createdAt, last.id) : null };
  });
}
