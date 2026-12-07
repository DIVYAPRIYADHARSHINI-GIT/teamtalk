// Housekeeping: expired sessions/previews, plus explicitly opted-in unused-upload purging.
import { cfg } from '../context.ts';
import { db, safeDbMessage } from '../db.ts';

const EVERY_MS = 6 * 60 * 60 * 1000;
let first: NodeJS.Timeout | null = null;
let timer: NodeJS.Timeout | null = null;

export async function runCleanup(): Promise<{ files: number; sessions: number; previews: number }> {
  // Preserve uploads by default. Opt-in retains the original narrow age/unattached policy.
  let files = 0;
  if (cfg().purgeUnusedUploads === true) {
    const purged = await db.query(`delete from files where message_id is null and created_at < now() - interval '24 hours'`);
    files = purged.rowCount ?? 0;
  }
  const sessions = await db.query(`delete from sessions where expires_at < now() - interval '1 day' or revoked_at < now() - interval '1 day'`);
  const previews = await db.query(`delete from link_previews where fetched_at < now() - interval '30 days'`);
  return { files, sessions: sessions.rowCount ?? 0, previews: previews.rowCount ?? 0 };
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
