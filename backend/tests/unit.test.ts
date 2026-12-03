// Unit tests for the pure helpers: text parsing, upload checks, address checks and notification rules.
import { randomBytes, randomUUID } from 'node:crypto';
import PDFDocument from 'pdfkit';
import { describe, expect, it } from 'vitest';
import { passwordProblem } from '../src/auth/password.ts';
import { loadConfig } from '../src/config.ts';
import { HttpError } from '../src/http.ts';
import { csvCell, makeSanitizer, placeholderFor, systemText, useExportFonts } from '../src/services/export.ts';
import { contentDisposition, inspectUpload, makeFileToken, readFileToken, sanitizeFileName } from '../src/services/files.ts';
import { pickRecipients } from '../src/services/messages.ts';
import { isPublicAddress, parsePreview } from '../src/services/previews.ts';
import { HEARTBEAT_MS, nextWait } from '../src/services/scheduler.ts';
import { makePng } from '../src/services/seed.ts';
import { extractUrls, isSingleEmoji, normaliseChannelName, parseMentions, toTsQuery } from '../src/services/text.ts';
import { maskEmail } from '../src/services/users.ts';

const MB = 1024 * 1024;
const testPassword = () => `T1-${randomBytes(24).toString('base64url')}`;

function status(fn: () => unknown): number | null {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof HttpError ? err.status : -1;
  }
}

describe('configuration', () => {
  const base = { DATABASE_URL: 'postgresql://localhost:5432/db', JWT_SECRET: testPassword() };

  it('listens on this computer only unless it is deployed', () => {
    expect(loadConfig(base).host).toBe('127.0.0.1');
    expect(loadConfig({ ...base, NODE_ENV: 'test' }).host).toBe('127.0.0.1');
    expect(loadConfig({ ...base, NODE_ENV: 'production' }).host).toBe('0.0.0.0');
    expect(loadConfig({ ...base, LISTEN_HOST: ' 0.0.0.0 ' }).host).toBe('0.0.0.0');
    expect(loadConfig({ ...base, LISTEN_HOST: '' }).host).toBe('127.0.0.1');
  });
  it('names a missing or wrong setting without printing its value', () => {
    let message = '';
    const shortSecret = randomBytes(8).toString('hex');
    try {
      loadConfig({ JWT_SECRET: shortSecret });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('DATABASE_URL');
    expect(message).toContain('JWT_SECRET');
    expect(message.includes(shortSecret)).toBe(false);
  });
  it('ignores the test-only switches in production', () => {
    const config = loadConfig({ ...base, NODE_ENV: 'production', FAST_PASSWORD_HASH: 'true', LINK_PREVIEW_ALLOW_PRIVATE: 'true' });
    expect(config.fastPasswordHash).toBe(false);
    expect(config.linkPreviewAllowPrivate).toBe(false);
  });
});

describe('PDF text', () => {
  // A stand-in font that can draw plain ASCII and the replacement mark, nothing else.
  const clean = makeSanitizer({ hasGlyphForCodePoint: (cp) => (cp >= 0x20 && cp < 0x7f) || cp === 0xfffd });

  it('replaces what the font cannot draw with one mark, never with a question mark', () => {
    expect(clean('Works for me 👍')).toBe('Works for me \uFFFD');
    expect(clean('Done ✅')).toBe('Done \uFFFD');
    expect(clean('Party 🎉🎉🎉 tonight')).toBe('Party \uFFFD tonight');
    expect(clean('👨‍👩‍👧 family, 🇮🇳 flag, 👍🏽 tone')).toBe('\uFFFD family, \uFFFD flag, \uFFFD tone');
    expect(clean('நன்றி everyone')).toBe('\uFFFD everyone');
    expect(clean('Press 1️⃣ to start')).toBe('Press 1 to start');
    expect(clean('Really?')).toBe('Really?');
  });
  it('keeps line breaks, expands tabs and drops control characters', () => {
    expect(clean('a\r\nb\tc\u0007d')).toBe('a\nb    cd');
  });
  it('falls back to a visible marker when the font has no replacement mark', () => {
    expect(makeSanitizer({ hasGlyphForCodePoint: (cp) => cp >= 0x20 && cp < 0x7f })('ok 👍')).toBe('ok [?]');
  });
  it('ships fonts whose regular and bold weights can draw the same characters', () => {
    const doc = new PDFDocument({ autoFirstPage: false });
    const regular = useExportFonts(doc);
    doc.font('bold');
    const bold = (doc as unknown as { _font: { font: typeof regular } })._font.font;
    expect(placeholderFor(regular)).toBe('\uFFFD');
    const different: number[] = [];
    for (let cp = 0x20; cp <= 0x2ffff; cp++) if (regular.hasGlyphForCodePoint(cp) !== bold.hasGlyphForCodePoint(cp)) different.push(cp);
    expect(different).toEqual([]);
    for (const ch of 'Aé€₹Жω·…–“”') expect(regular.hasGlyphForCodePoint(ch.codePointAt(0) ?? 0), ch).toBe(true);
    // Hindi (Devanagari) is in the font. Tamil and emoji are not, so the export replaces them with the mark.
    for (const ch of 'नमस्ते') expect(regular.hasGlyphForCodePoint(ch.codePointAt(0) ?? 0), ch).toBe(true);
    for (const ch of ['த', 'ன', '👍', '🎉', '✅']) expect(regular.hasGlyphForCodePoint(ch.codePointAt(0) ?? 0), ch).toBe(false);
  });
});

describe('mentions', () => {
  it('finds @handles but not email addresses or code', () => {
    const parsed = parseMentions('Thanks @maya and @Arjun. Mail a@b.com, see `@sana` and\n```\n@rohan\n```');
    expect(parsed.handles).toEqual(['maya', 'arjun']);
    expect(parsed.scope).toBeNull();
  });
  it('recognises @channel, @everyone and @here', () => {
    expect(parseMentions('@channel lunch').scope).toBe('channel');
    expect(parseMentions('@everyone lunch').scope).toBe('channel');
    expect(parseMentions('@here lunch').scope).toBe('here');
    expect(parseMentions('@here and @channel').scope).toBe('channel');
  });
});

describe('scheduled message timing', () => {
  const HOUR = 3600_000;

  it('looks at the clock at least every 30 seconds while a message is waiting', () => {
    expect(HEARTBEAT_MS).toBe(30_000);
    expect(nextWait(0, 5 * HOUR, 6 * HOUR)).toBe(30_000); // due in five hours: still checked every 30 seconds
    expect(nextWait(0, 10_000, 6 * HOUR)).toBe(10_005); // due in ten seconds: wake up exactly then
    expect(nextWait(50_000, 10_000, 6 * HOUR)).toBe(0); // already overdue: at once
    expect(nextWait(0, 5 * HOUR, 12_000)).toBe(12_005); // the regular re-read of the schedule comes first
    expect(nextWait(0, 5 * HOUR, 6 * HOUR, 200)).toBe(200); // a shorter heartbeat (used by the tests)
  });
});

describe('search text', () => {
  it('turns words into prefix matches and quotes into phrases', () => {
    expect(toTsQuery('deploy now')).toBe('deploy:* & now:*');
    expect(toTsQuery('"release notes" v2')).toBe('(release <-> notes) & v2:*');
  });
  it('cannot be used to inject query operators', () => {
    expect(toTsQuery("a | b & !c ) ( ' :*")).toBe('a:* & b:* & c:*');
    expect(toTsQuery('!!! ???')).toBe('');
  });
});

describe('links', () => {
  it('finds links outside code and trims punctuation', () => {
    expect(extractUrls('See https://example.com/a?b=1. And (https://example.org/x) but not `https://hidden.example`')).toEqual(['https://example.com/a?b=1', 'https://example.org/x']);
  });
  it('only treats public addresses as fetchable', () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.9', '192.168.1.1', '169.254.169.254', '0.0.0.0', '::1', 'fe80::1', 'fc00::1', '::ffff:10.0.0.1']) {
      expect(isPublicAddress(address), address).toBe(false);
    }
    expect(isPublicAddress('8.8.8.8')).toBe(true);
    expect(isPublicAddress('2606:4700:4700::1111')).toBe(true);
    expect(isPublicAddress('not-an-ip')).toBe(false);
  });
  it('reads a page title and refuses unsafe preview images', () => {
    const html = '<html><head><title>Fallback</title><meta property="og:title" content="Hello &amp; welcome"><meta property="og:image" content="http://insecure.example/a.png"></head></html>';
    const preview = parsePreview(html, new URL('https://www.example.com/post'));
    expect(preview).toMatchObject({ title: 'Hello & welcome', siteName: 'example.com', image: null });
  });
});

describe('uploads', () => {
  const png = makePng(20, 10, (rect) => rect(0, 0, 20, 10, [200, 30, 30]));

  it('accepts a real image and reads its size', () => {
    expect(inspectUpload(png, 'photo.png', 5 * MB)).toMatchObject({ kind: 'image', mime: 'image/png', width: 20, height: 10, ext: 'png' });
  });
  it('rejects a file whose content does not match its extension', () => {
    expect(status(() => inspectUpload(Buffer.from('just some text'), 'photo.png', 5 * MB))).toBe(415);
    expect(status(() => inspectUpload(png, 'notes.txt', 5 * MB))).toBe(415);
  });
  it('rejects types that are not allowed, empty files and oversized files', () => {
    expect(status(() => inspectUpload(Buffer.from('MZ'), 'setup.exe', 5 * MB))).toBe(415);
    expect(status(() => inspectUpload(Buffer.from('<svg/>'), 'logo.svg', 5 * MB))).toBe(415);
    expect(status(() => inspectUpload(Buffer.from('<h1>x</h1>'), 'page.html', 5 * MB))).toBe(415);
    expect(status(() => inspectUpload(Buffer.alloc(0), 'empty.txt', 5 * MB))).toBe(400);
    expect(status(() => inspectUpload(Buffer.alloc(2 * MB, 97), 'big.txt', MB))).toBe(413);
  });
  it('keeps text for search and requires UTF-8', () => {
    expect(inspectUpload(Buffer.from('hello wörld', 'utf8'), 'notes.txt', MB).contentText).toBe('hello wörld');
    expect(status(() => inspectUpload(Buffer.from([0xff, 0xfe, 0x00, 0x41]), 'notes.txt', MB))).toBe(415);
  });
  it('cleans file names', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFileName('C:\\Users\\me\\report.pdf')).toBe('report.pdf');
    expect(sanitizeFileName('invoice\u202Egnp.exe')).toBe('invoicegnp.exe');
    expect(sanitizeFileName('...')).toBe('');
    expect(contentDisposition('résumé "final".pdf', false)).toBe(`attachment; filename="r_sum_ _final_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22final%22.pdf`);
  });
  it('signs file links so they cannot be forged or reused later', () => {
    const secret = testPassword();
    const session = randomUUID();
    const now = Date.UTC(2026, 0, 1, 12, 30);
    const { token } = makeFileToken(secret, session, 7, now);
    expect(readFileToken(secret, token, now)).toEqual({ userId: 7, sessionId: session });
    expect(readFileToken(secret, token.replace(/^7\./, '8.'), now)).toBeNull();
    expect(readFileToken(testPassword(), token, now)).toBeNull();
    expect(readFileToken(secret, token, now + 3 * 3600_000)).toBeNull();
  });
});

describe('who gets notified', () => {
  const members = [
    { userId: 1, notify: 'default' as const },
    { userId: 2, notify: 'muted' as const },
    { userId: 3, notify: 'default' as const },
  ];
  const base = { authorId: 1, isAnnouncement: false, members, threadParticipants: [], mentionIds: [], scope: null, onlineIds: [] };

  it('never notifies the author', () => {
    expect(pickRecipients({ ...base, scope: 'channel', mentionIds: [1] }).map((r) => r.userId)).toEqual([3]);
  });
  it('lets a muted channel through only for a mention by name', () => {
    expect(pickRecipients({ ...base, scope: 'channel' })).toEqual([{ userId: 3, kind: 'mention' }]);
    expect(pickRecipients({ ...base, mentionIds: [2] })).toEqual([{ userId: 2, kind: 'mention' }]);
  });
  it('limits @here to people who are online', () => {
    expect(pickRecipients({ ...base, scope: 'here', onlineIds: [3, 99] })).toEqual([{ userId: 3, kind: 'mention' }]);
    expect(pickRecipients({ ...base, scope: 'here', onlineIds: [] })).toEqual([]);
  });
  it('notifies every member about an announcement and thread participants about a reply', () => {
    expect(pickRecipients({ ...base, isAnnouncement: true })).toEqual([{ userId: 3, kind: 'announcement' }]);
    expect(pickRecipients({ ...base, authorId: 3, threadParticipants: [1, 3] })).toEqual([{ userId: 1, kind: 'thread_reply' }]);
  });
});

describe('small rules', () => {
  it('checks passwords', () => {
    expect(passwordProblem(testPassword().slice(0, 6))).toMatch(/at least 8/);
    const letters = [...randomBytes(16)].map((value) => String.fromCharCode(97 + value % 26)).join('');
    expect(passwordProblem(letters)).toMatch(/letter and a number/);
    expect(passwordProblem(testPassword())).toBeNull();
  });
  it('normalises channel names', () => {
    expect(normaliseChannelName('  #Project Apollo ')).toBe('project-apollo');
    expect(normaliseChannelName('Café.Team')).toBe('cafe-team');
  });
  it('accepts exactly one emoji as a reaction', () => {
    for (const ok of ['👍', '🎉', '🇮🇳', '👨‍👩‍👧', '👍🏽', '1️⃣']) expect(isSingleEmoji(ok), ok).toBe(true);
    for (const bad of ['', 'a', 'ok', '👍👍', '<b>']) expect(isSingleEmoji(bad), bad).toBe(false);
  });
  it('hides most of an email address', () => {
    expect(maskEmail('sana.qureshi@teamtalk.example')).toBe('s•••@t•••.example');
  });
  it('stops spreadsheet formulas in CSV exports', () => {
    expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvCell('+1 and -1')).toBe(`"'+1 and -1"`);
    expect(csvCell('plain, "quoted"')).toBe('"plain, ""quoted"""');
    expect(csvCell(-5)).toBe('"-5"');
    expect(csvCell(null)).toBe('""');
  });
  it('describes channel events in words', () => {
    const names = new Map([
      [1, 'Maya'],
      [2, 'Arjun'],
      [3, 'Sana'],
    ]);
    expect(systemText({ type: 'add', userIds: [2, 3] }, 'Maya', names)).toBe('Maya added Arjun and Sana');
    expect(systemText({ type: 'rename', from: 'a', to: 'b' }, 'Maya', names)).toBe('Maya renamed the channel from #a to #b');
  });
});
