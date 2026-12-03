// Housekeeping: removes data nobody needs any more so the free database stays small.
import { db, safeDbMessage } from '../db.ts';

const EVERY_MS = 6 * 60 * 60 * 1000;
let first: NodeJS.Timeout | null = null;
let timer: NodeJS.Timeout | null = null;

export async function runCleanup(): Promise<{ files: number; sessions: number; previews: number }> {
  // Uploads that were never attached to a message (the person closed the tab or removed the file).
  const files = await db.query(`delete from files where message_id is null and created_at < now() - interval '24 hours'`);
  const sessions = await db.query(`delete from sessions where expires_at < now() - interval '1 day' or revoked_at < now() - interval '1 day'`);
  const previews = await db.query(`delete from link_previews where fetched_at < now() - interval '30 days'`);
  return { files: files.rowCount ?? 0, sessions: sessions.rowCount ?? 0, previews: previews.rowCount ?? 0 };
}

export function startCleanup(): void {
  const run = () => {
    runCleanup()
      .then((n) => {
        if (n.files || n.sessions || n.previews) console.log(`[cleanup] removed ${n.files} unused uploads, ${n.sessions} old sessions, ${n.previews} old link previews`);
      })
      .catch((err) => console.warn(`[cleanup] skipped: ${safeDbMessage(err)}`));
  };
  first = setTimeout(run, 20_000);
  first.unref();
  timer = setInterval(run, EVERY_MS);
  timer.unref();
}

export function stopCleanup(): void {
  if (first) clearTimeout(first);
  if (timer) clearInterval(timer);
  first = null;
  timer = null;
}
