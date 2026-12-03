// Channel history export for admins: CSV (every detail, opens in Excel) and PDF (readable, printable).
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import type { Response } from 'express';
import PDFDocument from 'pdfkit';
import type { SystemEventDto } from '../api.ts';
import { cfg } from '../context.ts';
import { db } from '../db.ts';
import type { ChannelRow } from '../types.ts';
import { contentDisposition } from './files.ts';
import { formatBytes } from './text.ts';

export const CSV_MAX_MESSAGES = 20_000;
export const PDF_MAX_MESSAGES = 5_000;
const BATCH = 1_000;

const FONT_REGULAR = fileURLToPath(new URL('../../assets/fonts/NotoSans-Regular.ttf', import.meta.url));
const FONT_BOLD = fileURLToPath(new URL('../../assets/fonts/NotoSans-Bold.ttf', import.meta.url));

export type ExportOptions = { format: 'csv' | 'pdf'; from?: Date; to?: Date; timeZone: string; exportedBy: string };

type Row = {
  id: number;
  root_id: number;
  thread_root_id: number | null;
  kind: 'text' | 'poll' | 'system';
  body: string;
  system: SystemEventDto | null;
  created_at: Date;
  edited_at: Date | null;
  deleted_at: Date | null;
  pinned_at: Date | null;
  author: string;
  handle: string;
  files: { name: string; size: number }[] | null;
  reactions: { emoji: string; n: number }[] | null;
};

type PollLine = { text: string; votes: number };

export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

// A thread is exported together: the period filter looks at the date of the thread's first message.
const RANGE = `($2::timestamptz is null or root.created_at >= $2) and ($3::timestamptz is null or root.created_at < $3)`;

async function countMessages(channelId: number, o: ExportOptions): Promise<number> {
  const row = await db.one<{ n: number }>(
    `select count(*) as n from messages m join messages root on root.id = coalesce(m.thread_root_id, m.id)
      where m.channel_id = $1 and ${RANGE}`,
    [channelId, o.from ?? null, o.to ?? null],
  );
  return row?.n ?? 0;
}

/** Loads the next messages after the cursor, ordered so that replies follow the message they belong to. */
async function loadBatch(channelId: number, o: ExportOptions, after: [number, number], limit: number): Promise<Row[]> {
  return db.many<Row>(
    `select m.id, coalesce(m.thread_root_id, m.id) as root_id, m.thread_root_id, m.kind, m.body, m.system,
            m.created_at, m.edited_at, m.deleted_at, m.pinned_at, u.name as author, u.handle,
            (select json_agg(json_build_object('name', f.name, 'size', f.size) order by f.id) from files f where f.message_id = m.id) as files,
            (select json_agg(json_build_object('emoji', r.emoji, 'n', r.n) order by r.first_at, r.emoji)
               from (select emoji, count(*) as n, min(created_at) as first_at from reactions where message_id = m.id group by emoji) r) as reactions
       from messages m
       join messages root on root.id = coalesce(m.thread_root_id, m.id)
       join users u on u.id = m.user_id
      where m.channel_id = $1 and ${RANGE}
        and (coalesce(m.thread_root_id, m.id), m.id) > ($4::bigint, $5::bigint)
      order by coalesce(m.thread_root_id, m.id), m.id
      limit $6`,
    [channelId, o.from ?? null, o.to ?? null, after[0], after[1], limit],
  );
}

async function pollLines(rows: Row[]): Promise<Map<number, PollLine[]>> {
  const out = new Map<number, PollLine[]>();
  const ids = rows.filter((r) => r.kind === 'poll' && !r.deleted_at).map((r) => r.id);
  if (ids.length === 0) return out;
  const options = await db.many<{ message_id: number; text: string; votes: number }>(
    `select o.message_id, o.text, (select count(*) from poll_votes v where v.option_id = o.id) as votes
       from poll_options o where o.message_id = any($1::bigint[]) order by o.message_id, o.position`,
    [ids],
  );
  for (const o of options) out.set(o.message_id, [...(out.get(o.message_id) ?? []), { text: o.text, votes: o.votes }]);
  return out;
}

function nameList(ids: number[], names: Map<number, string>): string {
  const list = ids.map((id) => names.get(id) ?? 'someone');
  if (list.length <= 1) return list[0] ?? 'someone';
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

/** A channel event as a sentence, for example "Maya added Arjun and Sana". */
export function systemText(event: SystemEventDto | null, actor: string, names: Map<number, string>): string {
  if (!event) return `${actor} updated the channel`;
  switch (event.type) {
    case 'created':
      return `${actor} created this channel`;
    case 'join':
      return `${actor} joined`;
    case 'leave':
      return `${actor} left`;
    case 'add':
      return `${actor} added ${nameList(event.userIds, names)}`;
    case 'remove':
      return `${actor} removed ${nameList(event.userIds, names)}`;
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

function messageText(row: Row, names: Map<number, string>, polls: Map<number, PollLine[]>): string {
  if (row.deleted_at) return '(This message was deleted)';
  if (row.kind === 'system') return systemText(row.system, row.author, names);
  if (row.kind === 'poll') {
    const lines = (polls.get(row.id) ?? []).map((o) => `- ${o.text}: ${o.votes} ${o.votes === 1 ? 'vote' : 'votes'}`);
    return [`Poll: ${row.body}`, ...lines].join('\n');
  }
  return row.body;
}

function rowType(row: Row): string {
  if (row.deleted_at) return 'deleted';
  if (row.kind === 'system') return 'event';
  if (row.kind === 'poll') return 'poll';
  return row.thread_root_id === null ? 'message' : 'reply';
}

function formatters(timeZone: string) {
  const numeric = new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const parts = (d: Date) => Object.fromEntries(numeric.formatToParts(d).map((p) => [p.type, p.value])) as Record<string, string>;
  const day = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const clock = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' });
  const stamp = new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const zone = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' });
  return {
    date: (d: Date) => {
      const p = parts(d);
      return `${p.year}-${p.month}-${p.day}`;
    },
    time: (d: Date) => {
      const p = parts(d);
      return `${p.hour}:${p.minute}:${p.second}`;
    },
    day: (d: Date) => day.format(d),
    clock: (d: Date) => clock.format(d),
    stamp: (d: Date) => stamp.format(d),
    offset: (d: Date) => zone.formatToParts(d).find((p) => p.type === 'timeZoneName')?.value ?? '',
  };
}

/**
 * One CSV cell. Always quoted. A value that a spreadsheet would run as a formula (it starts with
 * =, +, - or @) gets a leading apostrophe so it is shown as text instead.
 */
export function csvCell(value: string | number | null): string {
  let s = value === null ? '' : String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

async function writeChunk(res: Response, chunk: string): Promise<boolean> {
  if (res.destroyed) return false; // the person cancelled the download
  if (!res.write(chunk)) await once(res, 'drain');
  return true;
}

async function exportCsv(res: Response, channel: ChannelRow, o: ExportOptions, names: Map<number, string>, fileBase: string): Promise<void> {
  const fmt = formatters(o.timeZone);
  const total = await countMessages(channel.id, o);
  let batch = await loadBatch(channel.id, o, [0, 0], BATCH);

  res.status(200);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', contentDisposition(`${fileBase}.csv`, false));
  res.setHeader('X-TeamTalk-Messages', String(Math.min(total, CSV_MAX_MESSAGES)));
  if (total > CSV_MAX_MESSAGES) res.setHeader('X-TeamTalk-Truncated', '1');

  const header = ['Message ID', 'Reply to (message ID)', `Date (${o.timeZone})`, `Time (${o.timeZone})`, 'Sent at (UTC)', 'Author', 'Handle', 'Type', 'Message', 'Attachments', 'Reactions', 'Edited', 'Pinned'];
  // The byte order mark makes Excel read the file as UTF-8.
  if (!(await writeChunk(res, `\uFEFF${header.map(csvCell).join(',')}\r\n`))) return;

  let written = 0;
  while (batch.length > 0 && written < CSV_MAX_MESSAGES) {
    const polls = await pollLines(batch);
    let chunk = '';
    for (const row of batch) {
      if (written >= CSV_MAX_MESSAGES) break;
      const cells = [
        row.id,
        row.thread_root_id,
        fmt.date(row.created_at),
        fmt.time(row.created_at),
        row.created_at.toISOString(),
        row.author,
        row.handle,
        rowType(row),
        messageText(row, names, polls),
        (row.files ?? []).map((f) => `${f.name} (${formatBytes(f.size)})`).join('; '),
        (row.reactions ?? []).map((r) => `${r.emoji} ${r.n}`).join('  '),
        row.edited_at && !row.deleted_at ? 'yes' : '',
        row.pinned_at && !row.deleted_at ? 'yes' : '',
      ];
      chunk += `${cells.map(csvCell).join(',')}\r\n`;
      written += 1;
    }
    if (!(await writeChunk(res, chunk))) return;
    const last = batch[batch.length - 1];
    if (!last || batch.length < BATCH) break;
    batch = await loadBatch(channel.id, o, [last.root_id, last.id], BATCH);
  }
  res.end();
}

// ---- PDF -------------------------------------------------------------------------------

type GlyphFont = { hasGlyphForCodePoint(codePoint: number): boolean };
type PdfDoc = InstanceType<typeof PDFDocument>;

/**
 * Registers the two export fonts on a document, selects the regular one and returns the object that
 * tells which characters can be drawn. Both weights cover the same characters (a unit test checks this),
 * so one answer is valid for regular and bold text.
 */
export function useExportFonts(doc: PdfDoc): GlyphFont {
  doc.registerFont('regular', FONT_REGULAR);
  doc.registerFont('bold', FONT_BOLD);
  doc.font('regular');
  return (doc as unknown as { _font: { font: GlyphFont } })._font.font;
}

/**
 * The mark printed where a character cannot be drawn: U+FFFD, the standard "cannot be shown" sign.
 * A plain "?" is never used, because "Works for me ?" reads as a question and changes the meaning.
 */
export function placeholderFor(font: GlyphFont): string {
  return font.hasGlyphForCodePoint(0xfffd) ? '\uFFFD' : '[?]';
}

const clusters = new Intl.Segmenter('en', { granularity: 'grapheme' });
// Invisible presentation hints (variation selectors, keycap, joiners). Dropped silently when they cannot be drawn.
const HINTS = new Set([0xfe0e, 0xfe0f, 0x20e3, 0x200b, 0x200c, 0x200d, 0x2060, 0xfeff]);

/**
 * Makes text safe to draw with the PDF font. Whatever the font cannot draw (emoji, scripts it does not
 * contain) is replaced by one placeholder mark per run, instead of a broken or misleading character.
 * Text is handled one user-perceived character at a time, so a joined emoji becomes a single mark.
 */
export function makeSanitizer(font: GlyphFont): (text: string) => string {
  const known = new Map<number, boolean>();
  const has = (cp: number) => {
    let value = known.get(cp);
    if (value === undefined) {
      value = font.hasGlyphForCodePoint(cp);
      known.set(cp, value);
    }
    return value;
  };
  const mark = placeholderFor(font);
  return (text: string) => {
    let out = '';
    let marked = false; // the previous character was replaced by the mark
    for (const { segment } of clusters.segment(text)) {
      if (segment === '\n' || segment === '\r\n') {
        out += '\n';
        marked = false;
        continue;
      }
      if (segment === '\t') {
        out += '    ';
        marked = false;
        continue;
      }
      let kept = '';
      let drawable = true;
      for (const ch of segment) {
        const cp = ch.codePointAt(0) ?? 0;
        if (cp < 0x20 || cp === 0x7f) continue; // control characters
        if (has(cp)) kept += ch;
        else if (/\s/u.test(ch)) kept += ' ';
        else if (!HINTS.has(cp)) drawable = false;
      }
      if (!drawable) {
        if (!marked) out += mark;
        marked = true;
      } else if (kept) {
        out += kept;
        marked = false;
      }
    }
    return out;
  };
}

async function exportPdf(res: Response, channel: ChannelRow, o: ExportOptions, names: Map<number, string>, fileBase: string): Promise<void> {
  const fmt = formatters(o.timeZone);
  const total = await countMessages(channel.id, o);
  const rows: Row[] = [];
  let cursor: [number, number] = [0, 0];
  while (rows.length < PDF_MAX_MESSAGES) {
    const batch = await loadBatch(channel.id, o, cursor, Math.min(BATCH, PDF_MAX_MESSAGES - rows.length));
    rows.push(...batch);
    const last = batch[batch.length - 1];
    if (!last || batch.length < BATCH) break;
    cursor = [last.root_id, last.id];
  }
  const polls = await pollLines(rows);
  const now = new Date();

  res.status(200);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', contentDisposition(`${fileBase}.pdf`, false));
  res.setHeader('X-TeamTalk-Messages', String(rows.length));
  if (total > rows.length) res.setHeader('X-TeamTalk-Truncated', '1');

  await new Promise<void>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 54, bottom: 60, left: 48, right: 48 },
      bufferPages: true,
      info: { Title: `#${channel.name} - channel history`, Author: cfg().workspaceName, Creator: 'TeamTalk', Producer: 'TeamTalk' },
    });
    // If drawing fails, stop feeding the response so the error can be reported instead of a broken file.
    const fail = (err: unknown) => {
      doc.unpipe(res);
      reject(err);
    };
    doc.on('error', fail);
    res.on('close', () => resolve());
    doc.pipe(res);
    try {

    const glyphs = useExportFonts(doc);
    const clean = makeSanitizer(glyphs);

    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;
    const bottom = () => doc.page.height - doc.page.margins.bottom;
    const INK = '#111827';
    const TEXT = '#1f2937';
    const MUTED = '#6b7280';
    const RULE = '#e5e7eb';

    const rule = () => {
      doc.moveTo(left, doc.y).lineTo(left + width, doc.y).lineWidth(0.6).strokeColor(RULE).stroke();
    };

    // Title block
    doc.font('bold').fontSize(18).fillColor(INK).text(clean(`#${channel.name}`), left, doc.y, { width });
    doc.font('regular').fontSize(10).fillColor(TEXT).text(clean(`${cfg().workspaceName} \u00b7 Channel history`), { width });
    doc.moveDown(0.5);
    doc.fontSize(8.5).fillColor(MUTED);
    doc.text(clean(`Exported on ${fmt.stamp(now)} by ${o.exportedBy}. Times are shown in ${o.timeZone} (${fmt.offset(now)}).`), { width });
    const period = o.from || o.to ? `${o.from ? fmt.stamp(o.from) : 'the beginning'} to ${o.to ? fmt.stamp(o.to) : 'now'}` : 'Whole history';
    doc.text(clean(`Period: ${period}. Messages: ${rows.length.toLocaleString('en-US')}.`), { width });
    if (total > rows.length) {
      doc.fillColor('#b45309').text(`Only the first ${rows.length.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} messages are included. Choose a shorter period to export the rest.`, { width });
      doc.fillColor(MUTED);
    }
    if (channel.description) doc.text(clean(`About this channel: ${channel.description}`), { width });
    doc.text(`Message text is shown as it was typed. Emoji and scripts that this PDF cannot show are replaced by ${placeholderFor(glyphs)} ; the CSV export keeps them.`, { width });
    doc.moveDown(0.6);
    rule();
    doc.moveDown(0.6);

    if (rows.length === 0) doc.font('regular').fontSize(10).fillColor(MUTED).text('There are no messages in this period.', left, doc.y, { width });

    let lastDay = '';
    for (const row of rows) {
      const reply = row.thread_root_id !== null;
      const x = reply ? left + 18 : left;
      const w = width - (x - left);

      if (!reply) {
        const day = fmt.day(row.created_at);
        if (day !== lastDay) {
          lastDay = day;
          if (doc.y > bottom() - 70) doc.addPage();
          doc.moveDown(0.5);
          doc.font('bold').fontSize(10).fillColor(INK).text(day, left, doc.y, { width });
          doc.moveDown(0.2);
          rule();
          doc.moveDown(0.5);
        }
      }
      if (doc.y > bottom() - 34) doc.addPage();

      const text = clean(messageText(row, names, polls));
      const when = fmt.clock(row.created_at);
      if (row.kind === 'system' && !row.deleted_at) {
        doc.font('regular').fontSize(8.5).fillColor(MUTED).text(`${text} \u00b7 ${when}`, x, doc.y, { width: w });
        doc.moveDown(0.5);
        continue;
      }

      const flags = [when, reply ? 'reply' : '', row.edited_at && !row.deleted_at ? 'edited' : '', row.pinned_at && !row.deleted_at ? 'pinned' : ''].filter(Boolean).join(' \u00b7 ');
      const page = doc.bufferedPageRange().count;
      const top = doc.y;
      doc.font('bold').fontSize(9.5).fillColor(INK).text(clean(row.author), x, doc.y, { width: w, continued: true });
      doc.font('regular').fillColor(MUTED).text(`   ${flags}`, { width: w });
      if (text) doc.font('regular').fontSize(9.5).fillColor(row.deleted_at ? MUTED : TEXT).text(text, x, doc.y, { width: w, lineGap: 1.5 });
      const files = row.deleted_at ? [] : (row.files ?? []);
      if (files.length) {
        doc.fontSize(8.5).fillColor(MUTED).text(clean(`Attachments: ${files.map((f) => `${f.name} (${formatBytes(f.size)})`).join('; ')}`), x, doc.y, { width: w });
      }
      const reactions = row.deleted_at ? 0 : (row.reactions ?? []).reduce((sum, r) => sum + r.n, 0);
      if (reactions) doc.fontSize(8.5).fillColor(MUTED).text(`${reactions} ${reactions === 1 ? 'reaction' : 'reactions'}`, x, doc.y, { width: w });
      // A thin line beside replies shows that they belong to the message above (only when it fits on one page).
      if (reply && doc.bufferedPageRange().count === page) {
        doc.moveTo(left + 8, top + 1).lineTo(left + 8, doc.y - 1).lineWidth(1.2).strokeColor(RULE).stroke();
      }
      doc.moveDown(0.55);
    }

    // Page footers are written last, when the total number of pages is known.
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const keep = doc.page.margins.bottom;
      doc.page.margins.bottom = 0; // otherwise writing below the margin would start a new page
      doc.font('regular').fontSize(8).fillColor(MUTED);
      doc.text(clean(`TeamTalk \u00b7 #${channel.name}`), left, doc.page.height - 38, { width: width / 2, lineBreak: false });
      doc.text(`Page ${i - range.start + 1} of ${range.count}`, left + width / 2, doc.page.height - 38, { width: width / 2, align: 'right', lineBreak: false });
      doc.page.margins.bottom = keep;
    }
    doc.end();
    } catch (err) {
      fail(err);
    }
  });
}

/** Streams a channel's history to the response as a CSV or PDF download. */
export async function exportChannel(res: Response, channel: ChannelRow, o: ExportOptions): Promise<void> {
  const names = new Map((await db.many<{ id: number; name: string }>('select id, name from users')).map((u) => [u.id, u.name]));
  const fileBase = `teamtalk-${channel.name ?? 'channel'}-${formatters(o.timeZone).date(new Date())}`;
  if (o.format === 'csv') await exportCsv(res, channel, o, names, fileBase);
  else await exportPdf(res, channel, o, names, fileBase);
}
