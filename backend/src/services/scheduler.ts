// Sends scheduled messages when they fall due.
//
// The time of the next pending message is kept in memory and compared with the wall clock at least every
// 30 seconds while a message is waiting. The scheduler does not rely on one long timer: whether a long
// timer notices time that passed while the machine was suspended depends on the platform, and on something
// else waking the event loop. Looking at the clock needs no database query, so an idle server still lets a
// serverless database sleep.
//
// Nothing can be sent while the computer is asleep or the server is stopped (free hosting stops an idle
// server). Messages that came due in the meantime go out when it is awake again, or at start-up.
import { cfg, hub } from '../context.ts';
import { employeeMayAuthenticate } from '../auth/employee-policy.ts';
import { db, isTransientDbError, safeDbMessage, tx, type Db } from '../db.ts';
import { HttpError } from '../http.ts';
import { lockChannel, lockScheduledAuthor, requireRead, type ScheduledAuthor } from './access.ts';
import { announceCreated, insertMessage, type Created } from './messages.ts';

/** The longest the scheduler goes without looking at the clock while a message is waiting. */
export const HEARTBEAT_MS = 30_000;
/** How often the next due time is read from the database again, even when nothing seems to have changed. */
const REFRESH_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 30_000;
// These abort a transaction, not the queued content. Leave it pending for a later worker pass.
const RETRYABLE_TRANSACTION_CODES = new Set(['40001', '40P01', '55P03', '57014']);

let timer: NodeJS.Timeout | null = null;
let started = false;
let running = false;
let again = false;
let armSeq = 0;
/** When the earliest pending message is due (null when none is waiting), and when to ask the database again. */
let nextDueAt: number | null = null;
let refreshAt = 0;
let heartbeatMs = HEARTBEAT_MS;
let clock: () => number = Date.now;

export async function pendingCount(userId: number): Promise<number> {
  const row = await db.one<{ n: number }>(`select count(*) as n from scheduled_messages where user_id = $1 and status = 'pending'`, [userId]);
  return row?.n ?? 0;
}

type Outcome = { userId: number; created: Created | null };
type DueMessage = { user_id: number; channel_id: number; body: string };

/** The unlocked peeks locate locks only; neither is a claim or an authorization decision. */
async function withDueMessage<R>(id: number, now: Date, action: (t: Db, row: DueMessage, user: ScheduledAuthor | undefined) => Promise<R>): Promise<R | null> {
  const candidate = await db.one<{ user_id: number }>('select user_id from scheduled_messages where id = $1', [id]);
  if (!candidate) return null;
  return tx(async (t) => {
    // Account -> user SHARE -> channel -> scheduled, matching HTTP queue writes. No session needed.
    const user = await lockScheduledAuthor(t, candidate.user_id);
    const location = await t.one<{ channel_id: number }>(
      `select channel_id from scheduled_messages where id = $1 and user_id = $2 and status = 'pending' and send_at <= $3`,
      [id, candidate.user_id, now],
    );
    if (!location) return null;
    try { await lockChannel(t, location.channel_id); }
    catch (err) {
      // Channel deletion cascades to the queue; do not turn that disappearance into a send failure.
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
    // Recheck identity, status and due time AFTER every wait. SKIP LOCKED also permits other workers.
    const row = await t.one<DueMessage>(
      `select user_id, channel_id, body from scheduled_messages
        where id = $1 and user_id = $2 and channel_id = $3 and status = 'pending' and send_at <= $4 for update skip locked`,
      [id, candidate.user_id, location.channel_id, now],
    );
    if (!row) return null;
    return action(t, row, user);
  });
}

/** Sends one due message. Returns null when someone else already handled or rescheduled it. */
async function sendOne(id: number, now: Date): Promise<Outcome | null> {
  return withDueMessage(id, now, async (t, row, user) => {
    let created: Created | null = null;
    let reason: string | null = null;
    // All authority/queue locks precede the savepoint: rejecting content must not release them
    // and then reacquire a channel/user lock while still holding the scheduled row.
    await t.query('savepoint sending');
    try {
      if (!user || !user.is_active) throw new HttpError(403, 'inactive', 'Your account was deactivated before this message was due.');
      if (cfg().employeeAuth.enabled && !employeeMayAuthenticate(user, cfg().employeeAuth.allowedDomains)) throw new HttpError(403, 'employee_verification_required', 'Your company email must be verified before a scheduled message can be sent.');
      const access = await requireRead(t, row.channel_id, user);
      created = await insertMessage(t, access, user, { channelId: row.channel_id, body: row.body });
    } catch (err) {
      if (!(err instanceof HttpError)) throw err; // database trouble: nothing is recorded, it is retried later
      await t.query('rollback to savepoint sending');
      created = null;
      reason = err.status === 404 ? 'You no longer have access to this conversation.' : err.message;
    }
    await t.query('release savepoint sending');
    await t.query(
      `update scheduled_messages set status = $2, error = $3, sent_message_id = $4, sent_at = $5, updated_at = now() where id = $1`,
      [id, created ? 'sent' : 'failed', reason, created ? created.row.id : null, created ? created.row.created_at : null],
    );
    return { userId: row.user_id, created };
  });
}

/** Sends every scheduled message that is due. Returns how many were handled. */
export async function runDue(now = new Date(clock())): Promise<number> {
  let handled = 0;
  const seen = new Set<number>();
  for (;;) {
    const next = await db.one<{ id: number }>(
      `select id from scheduled_messages where status = 'pending' and send_at <= $1 and id <> all($2::bigint[]) order by send_at, id limit 1`,
      [now, [...seen]],
    );
    if (!next) return handled;
    seen.add(next.id);
    let outcome: Outcome | null;
    try {
      outcome = await sendOne(next.id, now);
    } catch (err) {
      if (isTransientDbError(err) || RETRYABLE_TRANSACTION_CODES.has((err as { code?: string })?.code ?? '')) throw err;
      // One broken message must not block the ones behind it.
      console.error(`[scheduler] message ${next.id} could not be sent: ${safeDbMessage(err)}`);
      // Use the same lock order and due recheck; never overwrite a cancellation or a new future time.
      outcome = await withDueMessage(next.id, now, async (t, row) => {
        await t.query(
          `update scheduled_messages set status = 'failed', error = 'This message could not be sent because of a server error.', updated_at = now() where id = $1`,
          [next.id],
        );
        return { userId: row.user_id, created: null };
      });
    }
    if (!outcome) continue;
    handled += 1;
    try {
      if (outcome.created) await announceCreated(outcome.created);
      hub().sendToUser(outcome.userId, { t: 'scheduled.updated', pending: await pendingCount(outcome.userId) });
    } catch (err) {
      // Message/status already committed. A live-event read failure is not a failed send or rollback.
      console.warn(`[scheduler] message ${next.id} committed; live update failed: ${safeDbMessage(err)}`);
    }
  }
}

/**
 * How long to wait before looking at the clock again: until the next message is due (or until the next
 * database refresh), but never longer than the heartbeat. The 5 ms keep a timer from firing a moment early.
 */
export function nextWait(now: number, dueAt: number, refresh: number, heartbeat = HEARTBEAT_MS): number {
  return Math.min(Math.max(Math.min(dueAt, refresh) - now + 5, 0), heartbeat);
}

function setTimer(delay: number): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(wake, delay);
  timer.unref();
}

/** Timer callback. Reads only the clock, never the database, unless a message is due. */
function wake(): void {
  timer = null;
  if (!started) return;
  const now = clock();
  if (nextDueAt === null || now >= nextDueAt || now >= refreshAt) void tick();
  else setTimer(nextWait(now, nextDueAt, refreshAt, heartbeatMs));
}

/** After a failure: try again in a while (a database that is waking up needs a moment). */
function retryLater(): void {
  refreshAt = clock() + RETRY_MS;
  setTimer(RETRY_MS);
}

async function tick(): Promise<void> {
  if (!started) return;
  if (running) {
    again = true;
    return;
  }
  running = true;
  let handled = 0;
  try {
    do {
      again = false;
      handled += await runDue();
    } while (again);
  } catch (err) {
    console.warn(`[scheduler] will retry in ${RETRY_MS / 1000}s: ${safeDbMessage(err)}`);
    running = false;
    if (started) retryLater();
    return;
  }
  running = false;
  await arm(handled === 0);
}

/** Reads when the next pending message is due and sets the timer. `gentle` adds a small pause so a loop can never spin. */
async function arm(gentle = false): Promise<void> {
  if (!started) return;
  const seq = ++armSeq;
  try {
    const row = await db.one<{ next: Date | null }>(`select min(send_at) as next from scheduled_messages where status = 'pending'`);
    if (seq !== armSeq || !started) return; // a newer look-up is under way, and its answer is at least as fresh
    const now = clock();
    nextDueAt = row?.next ? row.next.getTime() : null;
    refreshAt = now + REFRESH_MS;
    if (nextDueAt === null) {
      // Nothing is waiting: no timer at all. Scheduling a message calls rearmScheduler().
      if (timer) clearTimeout(timer);
      timer = null;
      return;
    }
    setTimer(Math.max(nextWait(now, nextDueAt, refreshAt, heartbeatMs), gentle ? 250 : 0));
  } catch (err) {
    if (seq !== armSeq || !started) return;
    console.warn(`[scheduler] could not read the schedule, retrying in ${RETRY_MS / 1000}s: ${safeDbMessage(err)}`);
    retryLater();
  }
}

/** Call after a scheduled message is created, changed or cancelled. */
export function rearmScheduler(): void {
  if (!started) return;
  if (running) again = true;
  else void arm();
}

/** For automated tests: a faster heartbeat, and a clock that can be made to jump like a computer that slept. */
export type SchedulerOptions = { heartbeatMs?: number; now?: () => number };

/** Sends anything overdue (for example after the server was asleep) and starts watching the clock. */
export function startScheduler(options: SchedulerOptions = {}): void {
  heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  clock = options.now ?? Date.now;
  started = true;
  void tick();
}

export function stopScheduler(): void {
  started = false;
  if (timer) clearTimeout(timer);
  timer = null;
  nextDueAt = null;
}
