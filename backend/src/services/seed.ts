// Demo data: a small fictional company ("Sunbird Studio") with people, channels and a few weeks of conversation.
// Every id comes from the database; nothing here assumes that ids start at 1.
import { createHmac, randomBytes } from 'node:crypto';
import zlib from 'node:zlib';
import PDFDocument from 'pdfkit';
import type { DemoLoginDto, NotificationKind, Role, SystemEventDto } from '../api.ts';
import { lockAdminMutation } from '../auth/account-mutations.ts';
import { hashPassword, verifyPassword } from '../auth/password.ts';
import { cfg } from '../context.ts';
import { db, tx, type Db } from '../db.ts';
import type { AuthUser } from '../types.ts';
import { ensureDefaultChannels } from './channels.ts';
import { inspectUpload } from './files.ts';
import { pickRecipients } from './messages.ts';
import { parseMentions } from './text.ts';
import { createUser } from './users.ts';

const SEED_LOCK = 727_403;
// These are PUBLIC demo credentials, not private accounts. Derivation makes them stable across
// restarts/instances with the same host secret without publishing any fixed password in source.
function demoPassword(role: 'admin' | 'member'): string {
  return `D1-${createHmac('sha256', cfg().jwtSecret).update(`teamtalk-public-demo-v1:${role}`).digest('base64url').slice(0, 29)}`;
}

type Person = { key: string; name: string; email: string; title: string; role: Role; login?: 'admin' | 'member'; seenMinutesAgo?: number };

// The key is also the @handle each person gets (their first name).
const PEOPLE: Person[] = [
  { key: 'priya', name: 'Priya Raman', email: 'admin@teamtalk.example', title: 'Head of Operations', role: 'admin', login: 'admin' },
  { key: 'maya', name: 'Maya Fernandes', email: 'maya@teamtalk.example', title: 'Product Designer', role: 'member', login: 'member' },
  { key: 'arjun', name: 'Arjun Mehta', email: 'arjun@teamtalk.example', title: 'Backend Engineer', role: 'member', login: 'member' },
  { key: 'sana', name: 'Sana Qureshi', email: 'sana@teamtalk.example', title: 'Frontend Engineer', role: 'member', seenMinutesAgo: 35 },
  { key: 'daniel', name: 'Daniel Okafor', email: 'daniel@teamtalk.example', title: 'QA Engineer', role: 'member', seenMinutesAgo: 130 },
  { key: 'li', name: 'Li Wei', email: 'li@teamtalk.example', title: 'Data Analyst', role: 'member', seenMinutesAgo: 50 },
  { key: 'rohan', name: 'Rohan Kapoor', email: 'rohan@teamtalk.example', title: 'DevOps Engineer', role: 'member', seenMinutesAgo: 20 },
  { key: 'elena', name: 'Elena Petrova', email: 'elena@teamtalk.example', title: 'Marketing Lead', role: 'member', seenMinutesAgo: 1500 },
];
const EVERYONE = PEOPLE.map((p) => p.key).join(' ');

/** The shared demo logins shown on the sign-in page while demo mode is on. */
function demoLogins(): DemoLoginDto[] {
  return [
    { label: 'Admin', name: 'Priya Raman', email: 'admin@teamtalk.example', password: demoPassword('admin'), role: 'admin' },
    { label: 'Member', name: 'Maya Fernandes', email: 'maya@teamtalk.example', password: demoPassword('member'), role: 'member' },
    { label: 'Member', name: 'Arjun Mehta', email: 'arjun@teamtalk.example', password: demoPassword('member'), role: 'member' },
  ];
}

type ChannelSpec = { name: string; visibility: 'public' | 'private'; by: string; daysAgo: number; description: string; topic?: string; members: string; archivedDaysAgo?: number };

const CHANNELS: ChannelSpec[] = [
  { name: 'tech', visibility: 'public', by: 'arjun', daysAgo: 58, description: 'Engineering talk: builds, bugs, reviews and releases.', topic: 'Release 1.4 ships on Thursday', members: 'arjun sana daniel rohan li maya' },
  { name: 'random', visibility: 'public', by: 'maya', daysAgo: 58, description: 'Everything that is not work: food, games, plants and pets.', members: EVERYONE },
  { name: 'standup', visibility: 'public', by: 'priya', daysAgo: 45, description: 'One short update per person, every working day.', topic: 'Yesterday, today, blockers', members: 'priya arjun sana daniel rohan li maya' },
  { name: 'marketing', visibility: 'public', by: 'elena', daysAgo: 30, description: 'Campaigns, the newsletter and launch plans.', members: 'elena li priya' },
  { name: 'design-crit', visibility: 'private', by: 'maya', daysAgo: 21, description: 'Early design work for honest feedback. Private to the design group.', members: 'maya sana elena priya' },
  { name: 'office-move', visibility: 'public', by: 'priya', daysAgo: 44, description: 'Planning for the move to the new office (finished).', members: EVERYONE, archivedDaysAgo: 28 },
];

const DMS = ['maya arjun', 'priya maya', 'maya arjun sana', 'priya arjun'];

type PollSpec = { options: string[]; multiple?: boolean; votes: Record<string, number[]> };
type Spec = {
  key?: string;
  ch: string;
  by: string;
  at: Date;
  body: string;
  /** Key of the message this one replies to. */
  re?: string;
  /** Emoji -> the people who reacted. */
  react?: Record<string, string>;
  pin?: string;
  edited?: boolean;
  file?: string;
  poll?: PollSpec;
  /** People who confirmed an announcement. */
  acks?: string;
  /** People who saved the message. */
  save?: string;
  system?: SystemEventDto;
};

const IST_OFFSET_MIN = 330;

/** Times for the sample conversation. The demo company works in India (UTC+05:30, no daylight saving). */
function makeClock(now: Date) {
  const ist = new Date(now.getTime() + IST_OFFSET_MIN * 60_000); // its UTC fields now read as the IST wall clock
  const midnight = (daysAgo: number) => Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - daysAgo);
  return {
    /** `daysAgo` days before today, at the given India time (HH:MM). */
    day(daysAgo: number, hhmm: string): Date {
      const [h = 0, m = 0] = hhmm.split(':').map(Number);
      return new Date(midnight(daysAgo) + (h * 60 + m - IST_OFFSET_MIN) * 60_000);
    },
    ago: (minutes: number) => new Date(now.getTime() - minutes * 60_000),
    ahead: (days: number, hhmm: string): Date => {
      const [h = 0, m = 0] = hhmm.split(':').map(Number);
      return new Date(midnight(-days) + (h * 60 + m - IST_OFFSET_MIN) * 60_000);
    },
    /** 0 = Sunday ... 6 = Saturday, for the India date `daysAgo` days back. */
    weekday: (daysAgo: number) => new Date(midnight(daysAgo)).getUTCDay(),
  };
}

// ---- sample files ---------------------------------------------------------------------

type Rgb = [number, number, number];
type Painter = (x: number, y: number, w: number, h: number, rgb: Rgb) => void;

/** Encodes a simple picture made of rectangles as a PNG file. */
export function makePng(width: number, height: number, paint: (rect: Painter) => void): Buffer {
  const pixels = Buffer.alloc(width * height * 3, 255);
  paint((x, y, w, h, [r, g, b]) => {
    for (let yy = Math.max(0, y); yy < Math.min(height, y + h); yy++) {
      for (let xx = Math.max(0, x); xx < Math.min(width, x + w); xx++) {
        const i = (yy * width + xx) * 3;
        pixels[i] = r;
        pixels[i + 1] = g;
        pixels[i + 2] = b;
      }
    }
  });
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) pixels.copy(raw, y * stride + 1, y * width * 3, (y + 1) * width * 3);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bits per channel
  header[9] = 2; // colour type: RGB
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function chartPng(): Buffer {
  const values = [640, 710, 760, 905, 980, 1105, 1218];
  return makePng(720, 400, (rect) => {
    rect(0, 0, 720, 400, [248, 250, 252]);
    for (let i = 1; i <= 4; i++) rect(60, 340 - i * 70, 620, 1, [226, 232, 240]);
    rect(60, 340, 620, 2, [100, 116, 139]);
    values.forEach((v, i) => {
      const h = Math.round((v / 1300) * 280);
      rect(84 + i * 86, 340 - h, 54, h, i === values.length - 1 ? [79, 70, 229] : [165, 180, 252]);
    });
  });
}

function wireframePng(): Buffer {
  return makePng(720, 460, (rect) => {
    rect(0, 0, 720, 460, [241, 245, 249]);
    for (let i = 0; i < 3; i++) {
      const x = 30 + i * 230;
      rect(x, 40, 200, 380, [255, 255, 255]);
      rect(x, 40, 200, 2, [203, 213, 225]);
      rect(x, 418, 200, 2, [203, 213, 225]);
      rect(x, 40, 2, 380, [203, 213, 225]);
      rect(x + 198, 40, 2, 380, [203, 213, 225]);
      rect(x + 50, 90, 100, 100, [199, 210, 254]);
      rect(x + 30, 220, 140, 14, [51, 65, 85]);
      rect(x + 30, 248, 140, 8, [203, 213, 225]);
      rect(x + 30, 264, 110, 8, [203, 213, 225]);
      rect(x + 30, 350, 140, 36, i === 2 ? [79, 70, 229] : [226, 232, 240]);
    }
  });
}

function makePdf(title: string, paragraphs: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 56, info: { Title: title, Creator: 'TeamTalk demo data' } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.font('Helvetica-Bold').fontSize(20).text(title);
    doc.moveDown();
    doc.font('Helvetica').fontSize(11);
    for (const p of paragraphs) {
      doc.text(p, { lineGap: 3 });
      doc.moveDown(0.6);
    }
    doc.end();
  });
}

const CHECKLIST_MD = `# Release 1.4 checklist

## Before the release
- [x] All tickets for 1.4 are closed or moved
- [x] Regression suite is green on staging
- [ ] Release notes reviewed by Maya
- [ ] Database backup verified by Rohan

## Release day
- [ ] Announce the deployment window in #tech
- [ ] Deploy the API, then the web app
- [ ] Smoke test: sign in, send a message, upload a file, search

## After the release
- [ ] Watch the error dashboard for one hour
- [ ] Close the release ticket
`;

const CAMPAIGN_CSV = `Week,Channel,Activity,Owner,Budget (placeholder)
1,Newsletter,Launch teaser,Elena,0
1,Blog,Why we rebuilt search,Arjun,0
2,Social,Three short product clips,Elena,400
2,Newsletter,Launch announcement,Elena,0
3,Webinar,Live walkthrough with questions,Maya,250
4,Blog,What we learned from the launch,Li,0
`;

type Prepared = { hashes: { admin: string; member: string; none: string }; files: Record<string, { name: string; data: Buffer }> };

/** The slow work (password hashing, building sample files) happens before the transaction opens. */
async function prepare(): Promise<Prepared> {
  return {
    hashes: {
      admin: await hashPassword(demoPassword('admin')),
      member: await hashPassword(demoPassword('member')),
      // The other sample people cannot sign in: nobody knows this random password.
      none: await hashPassword(randomBytes(24).toString('base64url')),
    },
    files: {
      chart: { name: 'weekly-active-users.png', data: chartPng() },
      wireframe: { name: 'onboarding-wireframe.png', data: wireframePng() },
      checklist: { name: 'release-checklist.md', data: Buffer.from(CHECKLIST_MD, 'utf8') },
      campaign: { name: 'q4-campaign-plan.csv', data: Buffer.from(CAMPAIGN_CSV, 'utf8') },
      handbook: {
        name: 'team-handbook.pdf',
        data: await makePdf('Sunbird Studio team handbook', [
          'This is a short sample document for the TeamTalk demo. Sunbird Studio is a fictional company.',
          'Working hours: core hours are 10 am to 4 pm. Outside those hours, work when it suits you and your team.',
          'Communication: use channels for work that others may need to find later, threads for follow-ups, and direct messages for quick one-to-one questions.',
          'Leave: request leave at least one week ahead where possible. Up to eight unused days carry over to the next year.',
          'Security: use a password manager, lock your screen when you step away, and report anything suspicious to the operations team.',
        ]),
      },
    },
  };
}

// ---- the conversation -------------------------------------------------------------------

const STANDUP: Record<string, string[]> = {
  arjun: ['rate limiting on the upload endpoint', 'the search index migration', 'pagination for message history', 'the scheduled message worker', 'idempotent message sends', 'the CSV export for channel history', 'session revocation on sign-out', 'query plans for the unread counts', 'the notification settings API', 'retry logic for database reconnects'],
  sana: ['the thread panel layout', 'keyboard navigation in the channel list', 'the emoji picker', 'dark mode colour tokens', 'the mobile sidebar drawer', 'infinite scroll in the message list', 'markdown rendering for code blocks', 'the file upload progress bar', 'the search results page', 'the reconnecting banner'],
  daniel: ['regression tests for sign-in', 'the upload safety test cases', 'cross-browser checks on Safari', 'test data for the admin panel', 'the accessibility audit', 'load testing the message endpoint', 'bug triage for the 1.4 release', 'end-to-end tests for polls', 'the mobile viewport test run', 'retesting the fixed tickets'],
  rohan: ['the staging deploy pipeline', 'database backup verification', 'alerting for failed health checks', 'the CI cache to speed up builds', 'log retention settings', 'TLS certificate renewal', 'the rollback runbook', 'a cost review of the staging environment', 'container image size reduction', 'the uptime dashboard'],
};

function conversation(c: ReturnType<typeof makeClock>): Spec[] {
  const out: Spec[] = [];
  const say = (ch: string, by: string, at: Date, body: string, extra: Partial<Spec> = {}) => out.push({ ch, by, at, body, ...extra });

  // "Priya created this channel" at the top of every channel
  say('general', 'priya', c.day(60, '09:00'), '', { system: { type: 'created' } });
  say('announcements', 'priya', c.day(60, '09:01'), '', { system: { type: 'created' } });
  for (const ch of CHANNELS) say(ch.name, ch.by, c.day(ch.daysAgo, '10:00'), '', { system: { type: 'created' } });

  // #office-move (archived)
  say('office-move', 'priya', c.day(40, '10:05'), 'This channel is for the move to the new office. Packing crates arrive on Monday.');
  say('office-move', 'rohan', c.day(38, '15:20'), 'Network gear is labelled and ready. The internet line at the new place is already live.');
  say('office-move', 'elena', c.day(36, '11:45'), 'Movers are confirmed for Saturday at 8 am.');
  say('office-move', 'priya', c.day(30, '09:30'), 'We are in! Thank you all for a smooth move. I will archive this channel at the end of the week.', { react: { '🎉': 'maya arjun sana rohan', '🙌': 'elena li' } });
  say('office-move', 'priya', c.day(28, '17:00'), '', { system: { type: 'archive' } });

  // #standup: one short update per engineer on every working day
  const names = Object.keys(STANDUP);
  let n = 0;
  for (let d = 35; d >= 1; d--) {
    const weekday = c.weekday(d);
    if (weekday === 0 || weekday === 6) continue;
    n += 1;
    names.forEach((who, i) => {
      const pool = STANDUP[who] ?? [];
      const minute = 28 + i * 7 + ((d * 3 + i) % 5);
      let body = `**Yesterday:** ${pool[(n + i - 1) % pool.length]}\n**Today:** ${pool[(n + i) % pool.length]}`;
      if (who === 'arjun' && n % 9 === 4) body += '\n**Blocked:** waiting for design sign-off from @maya';
      if (who === 'daniel' && n % 11 === 6) body += '\n**Blocked:** the staging database is out of date, @rohan can you refresh it?';
      say('standup', who, c.day(d, `09:${String(minute).padStart(2, '0')}`), body);
    });
  }

  // #general
  say(
    'general',
    'priya',
    c.day(10, '09:35'),
    'Welcome to the Sunbird Studio workspace 👋\n\nA few house rules:\n- Keep work talk in the right channel: **tech** for engineering, **random** for everything else\n- Use threads for follow-ups so channels stay easy to read\n- `@name` gets one person\'s attention, `@channel` notifies everyone (use it sparingly)\n\nImportant updates are posted in **announcements**. Please press **Mark as read** on each one.',
    { key: 'welcome', pin: 'priya', react: { '👋': 'maya arjun sana li', '🎉': 'elena rohan' }, save: 'maya' },
  );
  say('general', 'maya', c.day(10, '09:50'), 'Thanks Priya! Glad we finally have everything in one place.', { react: { '💯': 'arjun' } });
  say('general', 'rohan', c.day(10, '10:02'), 'Agreed. I have muted my email notifications already 😄');
  say('general', 'priya', c.day(8, '10:05'), 'Reminder: timesheets are due every Friday by 6 pm.');
  say('general', 'elena', c.day(7, '15:20'), 'The new brand guidelines are final. In short: one primary colour, one typeface, lots of white space.', { react: { '👏': 'maya sana' } });
  say('general', 'li', c.day(6, '11:02'), 'Weekly active users for the last seven weeks. We crossed 1,200 for the first time 📈', { key: 'wau', file: 'chart', react: { '🎉': 'priya maya arjun elena rohan', '📈': 'sana' }, save: 'priya' });
  say('general', 'elena', c.day(6, '11:10'), 'Great news for the newsletter. Can I quote the number?', { re: 'wau' });
  say('general', 'li', c.day(6, '11:14'), 'Yes, it is final. Use 1,218.', { re: 'wau' });
  say('general', 'priya', c.day(5, '10:30'), 'Which days work for the monthly all-hands?', {
    poll: { options: ['Tuesday', 'Wednesday', 'Thursday'], multiple: true, votes: { maya: [1, 2], arjun: [2], sana: [0, 2], li: [2], elena: [1], rohan: [0, 1, 2] } },
  });
  say('general', 'priya', c.day(5, '10:32'), 'The team handbook is attached for everyone who joined recently. It is short, I promise.', { file: 'handbook', save: 'arjun' });
  say('general', 'sana', c.day(4, '09:40'), 'Morning! The lift on the east side is out of order, please use the west entrance.');
  say('general', 'daniel', c.day(4, '09:44'), 'Thanks, that saved me a climb.');
  say('general', 'maya', c.day(3, '14:30'), 'Design review moved to 3 pm today, same room.', { edited: true });
  say('general', 'arjun', c.day(3, '14:33'), 'Works for me 👍');
  say('general', 'rohan', c.day(2, '10:10'), 'Planned maintenance on the VPN tonight between 10 and 11 pm. You may need to reconnect once.');
  say('general', 'priya', c.day(1, '11:00'), '@channel please update your emergency contact details in the HR portal by Friday.');
  say('general', 'elena', c.day(1, '11:25'), 'Done ✅');
  say('general', 'li', c.ago(200), 'Is the 2 pm sync still on?');
  say('general', 'priya', c.ago(190), 'Yes, 2 pm in the big room. @arjun can you present the search update?');
  say('general', 'maya', c.ago(60), 'I have put the latest mockups in the shared drive. Feedback is welcome until tomorrow evening.');

  // #announcements (only admins post here)
  say('announcements', 'priya', c.day(9, '10:00'), '**Office closed this Friday**\n\nThe building is closed on Friday for the yearly electrical maintenance. Please work from home that day. The office reopens on Monday at 9 am.', { acks: 'maya arjun sana daniel li rohan elena' });
  say('announcements', 'priya', c.day(5, '11:00'), '**New leave policy from next month**\n\n- Leave requests go through the HR portal instead of email\n- Up to **8 unused days** carry over to the next year\n- Sick leave no longer needs a certificate for the first two days\n\nPlease read the summary and confirm with **Mark as read**.', { key: 'leave', acks: 'maya sana daniel li rohan', pin: 'priya' });
  say('announcements', 'maya', c.day(5, '11:20'), 'Does the carry-over limit also apply to this year\'s balance?', { re: 'leave' });
  say('announcements', 'priya', c.day(5, '11:31'), 'Yes. Anything above eight days should be used before the end of December.', { re: 'leave' });
  say('announcements', 'priya', c.day(1, '16:30'), '**Security reminder**\n\nPlease turn on two-step verification for your work email by the end of this week. It takes about two minutes, and the IT desk can help if you get stuck.', { acks: 'sana rohan' });

  // #tech
  say(
    'tech',
    'arjun',
    c.day(6, '10:12'),
    'Search now runs on PostgreSQL full-text search. Prefix matching works, so `deploy` also finds *deployment*.\n\n```sql\nselect id, ts_headline(\'english\', body, q) as snippet\n  from messages, to_tsquery(\'english\', \'deploy:*\') q\n where search @@ q\n order by id desc\n limit 20;\n```',
    { key: 'search', pin: 'arjun', react: { '🚀': 'sana rohan', '👏': 'daniel li' }, save: 'maya' },
  );
  say('tech', 'sana', c.day(6, '10:20'), 'Nice. Does it handle quoted phrases?', { re: 'search' });
  say('tech', 'arjun', c.day(6, '10:24'), 'Yes, `"exact phrase"` becomes a phrase query, so the words have to follow each other.', { re: 'search' });
  say('tech', 'rohan', c.day(5, '14:05'), 'Heads up: I am rotating the staging database credentials at 5 pm. Expect a two minute blip on staging.');
  say('tech', 'daniel', c.day(5, '14:09'), 'Thanks for the warning. I will pause the regression run.');
  say('tech', 'sana', c.day(4, '11:30'), 'Reading up on reconnect strategies for the socket layer. This is a good overview: https://developer.mozilla.org/en-US/docs/Web/API/WebSockets_API');
  say('tech', 'arjun', c.day(4, '11:41'), 'We should also send a heartbeat so idle connections are not dropped by the proxy.');
  say('tech', 'daniel', c.day(3, '16:02'), 'The release checklist for 1.4 is attached. @sana @arjun please tick your items before Thursday.', { key: 'checklist', file: 'checklist', save: 'maya arjun' });
  say('tech', 'sana', c.day(3, '16:20'), 'Done with mine ✅', { re: 'checklist' });
  say('tech', 'arjun', c.day(3, '17:45'), 'Two left, I will finish them tomorrow morning.', { re: 'checklist' });
  say('tech', 'li', c.day(3, '17:20'), 'Dashboard numbers for last week are in. Message volume is up 18% week over week.');
  say('tech', 'rohan', c.day(2, '09:48'), 'CI is green again. The flaky upload test was a race in the test itself, not in the code.', { react: { '🙌': 'arjun sana daniel' } });
  say('tech', 'maya', c.day(2, '12:15'), 'Could one of you review the new empty states? @sana you had opinions about the illustration sizes 🙂', { key: 'empty' });
  say('tech', 'sana', c.day(2, '12:40'), 'Looking now. First impression: much calmer than before.', { re: 'empty' });
  say('tech', 'arjun', c.day(1, '15:30'), 'For anyone who missed it: Node can now run TypeScript files directly by stripping the types, so our API has no build step. The work is tracked in the main repository: https://github.com/nodejs/node');
  say('tech', 'daniel', c.day(1, '17:05'), 'Found a bug in file uploads: a `.txt` file renamed to `.png` is correctly rejected, but the error message names the wrong extension. Ticket TT-212.');
  say('tech', 'arjun', c.ago(180), 'The fix for TT-212 is in review.');
  say('tech', 'sana', c.ago(95), '@maya the thread panel now slides in on mobile. Have a look when you can.');
  say('tech', 'rohan', c.ago(40), 'Deploy finished. All services are healthy.', { react: { '🚀': 'arjun' } });

  // #random
  say('random', 'elena', c.day(7, '13:02'), 'Whoever left the mango pickle in the fridge: you are a hero.', { react: { '😂': 'maya arjun li' } });
  say('random', 'rohan', c.day(7, '13:10'), 'Guilty. My mother sent two jars.');
  say('random', 'li', c.day(6, '18:40'), 'Board games on Friday evening? I can bring Codenames.');
  say('random', 'maya', c.day(6, '18:44'), 'In! 🎲');
  say('random', 'sana', c.day(4, '12:30'), 'Team lunch this Friday: where should we go?', {
    poll: { options: ['South Indian thali', 'Wood-fired pizza', 'Burmese', 'I will bring my own'], votes: { maya: [0], arjun: [1], li: [0], rohan: [0], elena: [2], daniel: [1], priya: [0] } },
  });
  say('random', 'daniel', c.day(3, '09:15'), 'Fun fact: the first webcam was set up to watch a coffee pot at the University of Cambridge.');
  say('random', 'arjun', c.day(3, '09:21'), 'Engineers have always had their priorities straight ☕');
  say('random', 'elena', c.day(2, '19:05'), 'The plants by the window need water and I am on leave tomorrow 🌱');
  say('random', 'priya', c.day(2, '19:20'), 'I will take care of them.');
  say('random', 'maya', c.day(1, '13:45'), 'Sketching in the park today. I recommend working outside for an hour.');
  say('random', 'li', c.ago(150), 'Does anyone have a spare laptop charger (USB-C, 65 W)?');
  say('random', 'rohan', c.ago(140), 'Top drawer next to the printer.');

  // #marketing
  say('marketing', 'elena', c.day(5, '10:15'), 'The draft plan for the Q4 campaign is attached. Budget numbers are placeholders until finance confirms.', { file: 'campaign' });
  say('marketing', 'li', c.day(5, '10:40'), 'I will add last quarter\'s conversion numbers so we can compare.');
  say('marketing', 'priya', c.day(4, '16:10'), 'Looks good. Please keep the launch date flexible by one week.');
  say('marketing', 'elena', c.day(1, '12:05'), 'The newsletter goes out on Monday. Final copy by Friday noon please.');

  // #design-crit (private)
  say('design-crit', 'maya', c.day(4, '15:00'), 'First pass at the onboarding flow: three screens instead of five.', { file: 'wireframe', react: { '👍': 'sana' } });
  say('design-crit', 'sana', c.day(4, '15:12'), 'Much better. The progress dots can go, the steps are obvious without them.');
  say('design-crit', 'elena', c.day(4, '15:30'), 'Could the headline fit on one line on mobile?');
  say('design-crit', 'maya', c.day(4, '15:41'), 'Yes, I will shorten it.');
  say('design-crit', 'priya', c.day(3, '10:00'), 'Approved from my side 👍');

  // direct messages
  say('dm:maya arjun', 'maya', c.day(1, '16:10'), 'Do you have ten minutes tomorrow to walk me through the search filters?');
  say('dm:maya arjun', 'arjun', c.day(1, '16:14'), 'Sure. Does 11 work?');
  say('dm:maya arjun', 'maya', c.day(1, '16:15'), 'Perfect, thanks!');
  say('dm:maya arjun', 'arjun', c.ago(75), 'Running five minutes late, sorry.');
  say('dm:priya maya', 'priya', c.day(2, '17:30'), 'Great work on the onboarding flow. The client loved it.');
  say('dm:priya maya', 'maya', c.day(2, '17:42'), 'Thank you! Sana did the heavy lifting on the build.');
  say('dm:maya arjun sana', 'sana', c.day(2, '13:00'), 'Launch checklist: copy, screenshots, release notes. Who has what?');
  say('dm:maya arjun sana', 'maya', c.day(2, '13:04'), 'Screenshots are mine.');
  say('dm:maya arjun sana', 'arjun', c.day(2, '13:06'), 'I will write the release notes.');
  say('dm:maya arjun sana', 'sana', c.day(2, '13:07'), 'Then I will take the copy. Deadline is Thursday.');
  say('dm:priya arjun', 'priya', c.day(3, '12:00'), 'Can you join the customer call on Thursday at 4?');
  say('dm:priya arjun', 'arjun', c.day(3, '12:20'), 'Yes, I will be there.');

  return out;
}

/** How many of the newest messages (from other people) each demo login has not read yet. */
const UNREAD: [who: string, channel: string, count: number][] = [
  ['maya', 'tech', 3],
  ['maya', 'random', 2],
  ['maya', 'announcements', 1],
  ['maya', 'dm:maya arjun', 1],
  ['arjun', 'general', 2],
  ['arjun', 'announcements', 2],
  ['priya', 'general', 1],
  ['priya', 'marketing', 1],
];

export type SeedResult = { users: number; channels: number; messages: number; links: { id: number; body: string }[] };

type Chan = { id: number; open: boolean; announcement: boolean; members: number[] };

async function seedDemoData(t: Db, prep: Prepared, now: Date): Promise<SeedResult> {
  const c = makeClock(now);
  await ensureDefaultChannels(t);

  // people
  const ids = new Map<string, number>();
  for (const p of PEOPLE) {
    const { user } = await createUser(t, { name: p.name, email: p.email, password: '', passwordHash: prep.hashes[p.login ?? 'none'], role: p.role, title: p.title, isDemo: Boolean(p.login) });
    if (user.handle !== p.key) throw new Error(`Demo data expected the handle @${p.key} but got @${user.handle}`);
    ids.set(p.key, user.id);
  }
  const uid = (key: string): number => {
    const id = ids.get(key);
    if (id === undefined) throw new Error(`Unknown person in demo data: ${key}`);
    return id;
  };
  const people = (keys: string) => keys.split(' ').filter(Boolean).map(uid);
  const everyone = people(EVERYONE);
  await t.query(
    `update users u set created_at = $1, last_seen_at = s.seen
       from unnest($2::bigint[], $3::timestamptz[]) as s(id, seen) where u.id = s.id`,
    [c.day(60, '09:00'), PEOPLE.map((p) => uid(p.key)), PEOPLE.map((p) => (p.seenMinutesAgo ? c.ago(p.seenMinutesAgo) : null))],
  );

  // channels
  const chans = new Map<string, Chan>();
  const defaults = await t.many<{ id: number; name: string; is_announcement: boolean }>(
    `update channels set created_by = $1, created_at = $2, topic = case when name = 'general' then 'Welcome to Sunbird Studio' else topic end
      where is_default returning id, name, is_announcement`,
    [uid('priya'), c.day(60, '09:00')],
  );
  for (const d of defaults) chans.set(d.name, { id: d.id, open: true, announcement: d.is_announcement, members: everyone });
  await t.query('update channel_members set joined_at = $1', [c.day(60, '09:00')]);

  const memberRows: { channel: number; user: number; at: Date }[] = [];
  for (const ch of CHANNELS) {
    const created = c.day(ch.daysAgo, '10:00');
    const archived = ch.archivedDaysAgo ? c.day(ch.archivedDaysAgo, '17:00') : null;
    const row = await t.one<{ id: number }>(
      `insert into channels (kind, name, visibility, description, topic, created_by, created_at, archived_at, archived_by)
       values ('channel', $1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [ch.name, ch.visibility, ch.description, ch.topic ?? '', uid(ch.by), created, archived, archived ? uid('priya') : null],
    );
    if (!row) throw new Error('Channel insert returned no row');
    const members = people(ch.members);
    chans.set(ch.name, { id: row.id, open: ch.visibility === 'public', announcement: false, members });
    for (const user of members) memberRows.push({ channel: row.id, user, at: created });
  }
  for (const dm of DMS) {
    const members = people(dm).sort((a, b) => a - b);
    const created = c.day(3, '09:00');
    const row = await t.one<{ id: number }>(`insert into channels (kind, visibility, dm_key, created_by, created_at) values ($1, 'private', $2, $3, $4) returning id`, [
      members.length === 2 ? 'dm' : 'group',
      members.join('-'),
      uid(dm.split(' ')[0] ?? ''),
      created,
    ]);
    if (!row) throw new Error('Conversation insert returned no row');
    chans.set(`dm:${dm}`, { id: row.id, open: false, announcement: false, members });
    for (const user of members) memberRows.push({ channel: row.id, user, at: created });
  }
  await t.query(`insert into channel_members (channel_id, user_id, joined_at) select * from unnest($1::bigint[], $2::bigint[], $3::timestamptz[])`, [
    memberRows.map((m) => m.channel),
    memberRows.map((m) => m.user),
    memberRows.map((m) => m.at),
  ]);
  const chan = (key: string): Chan => {
    const found = chans.get(key);
    if (!found) throw new Error(`Unknown channel in demo data: ${key}`);
    return found;
  };

  // messages, oldest first so that ids rise with time
  const specs = conversation(c)
    .map((spec, index) => ({ spec, index }))
    .sort((a, b) => a.spec.at.getTime() - b.spec.at.getTime() || a.index - b.index)
    .map((s) => s.spec);
  const handleIds = new Map(PEOPLE.map((p) => [p.key, uid(p.key)]));
  const position = new Map<string, number>();
  specs.forEach((s, i) => {
    if (s.key) position.set(s.key, i);
  });
  const rootOf = (s: Spec): number | null => {
    if (!s.re) return null;
    const i = position.get(s.re);
    if (i === undefined) throw new Error(`Demo data replies to an unknown message: ${s.re}`);
    return i;
  };

  const mentions = specs.map((s) => {
    if (s.system) return { ids: [] as number[], scope: null as 'channel' | 'here' | null };
    const parsed = parseMentions(s.body);
    const readers = chan(s.ch);
    const found = parsed.handles.map((h) => handleIds.get(h)).filter((id): id is number => id !== undefined && (readers.open || readers.members.includes(id)));
    return { ids: found.sort((a, b) => a - b), scope: parsed.scope };
  });

  const inserted = await t.many<{ id: number; client_id: string }>(
    `insert into messages (channel_id, user_id, kind, body, system, mentions, mention_scope, created_at, edited_at, pinned_at, pinned_by, client_id)
     select s.channel_id, s.user_id, s.kind, s.body, s.system::jsonb, s.mentions::jsonb, s.scope, s.created_at, s.edited_at, s.pinned_at, s.pinned_by, 'seed-' || s.ord
       from unnest($1::bigint[], $2::bigint[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::timestamptz[], $9::timestamptz[], $10::timestamptz[], $11::bigint[])
            with ordinality as s(channel_id, user_id, kind, body, system, mentions, scope, created_at, edited_at, pinned_at, pinned_by, ord)
      order by s.ord
     returning id, client_id`,
    [
      specs.map((s) => chan(s.ch).id),
      specs.map((s) => uid(s.by)),
      specs.map((s) => (s.system ? 'system' : s.poll ? 'poll' : 'text')),
      specs.map((s) => s.body),
      specs.map((s) => (s.system ? JSON.stringify(s.system) : null)),
      mentions.map((m) => JSON.stringify(m.ids)),
      mentions.map((m) => m.scope),
      specs.map((s) => s.at),
      specs.map((s) => (s.edited ? new Date(s.at.getTime() + 4 * 60_000) : null)),
      specs.map((s) => (s.pin ? new Date(s.at.getTime() + 10 * 60_000) : null)),
      specs.map((s) => (s.pin ? uid(s.pin) : null)),
    ],
  );
  const messageIds: number[] = new Array<number>(specs.length).fill(0);
  for (const row of inserted) messageIds[Number(row.client_id.slice(5)) - 1] = row.id;
  if (messageIds.some((id) => !id)) throw new Error('Demo messages were not all stored');
  await t.query(`update messages set client_id = null where client_id like 'seed-%'`);
  const mid = (i: number) => messageIds[i] as number;

  // threads
  const replies = specs.map((s, i) => ({ i, root: rootOf(s) })).filter((r): r is { i: number; root: number } => r.root !== null);
  for (const r of replies) {
    const root = specs[r.root] as Spec;
    const reply = specs[r.i] as Spec;
    if (root.ch !== reply.ch || root.at >= reply.at || root.re) throw new Error(`Demo reply does not follow its message: ${reply.body.slice(0, 40)}`);
  }
  if (replies.length) {
    await t.query(`update messages m set thread_root_id = r.root from unnest($1::bigint[], $2::bigint[]) as r(id, root) where m.id = r.id`, [replies.map((r) => mid(r.i)), replies.map((r) => mid(r.root))]);
    await t.query(
      `update messages m set reply_count = s.n, last_reply_at = s.last
         from (select thread_root_id, count(*) as n, max(created_at) as last from messages where thread_root_id is not null group by thread_root_id) s
        where m.id = s.thread_root_id`,
    );
  }
  await t.query(`update channels ch set last_message_at = (select max(m.created_at) from messages m where m.channel_id = ch.id and m.kind <> 'system')`);

  // reactions, saved messages, read confirmations
  const reactions = specs.flatMap((s, i) => Object.entries(s.react ?? {}).flatMap(([emoji, who]) => people(who).map((user, k) => ({ message: mid(i), user, emoji, at: new Date(s.at.getTime() + (3 + k * 2) * 60_000) }))));
  if (reactions.length) {
    await t.query(`insert into reactions (message_id, user_id, emoji, created_at) select * from unnest($1::bigint[], $2::bigint[], $3::text[], $4::timestamptz[])`, [
      reactions.map((r) => r.message),
      reactions.map((r) => r.user),
      reactions.map((r) => r.emoji),
      reactions.map((r) => r.at),
    ]);
  }
  const saved = specs.flatMap((s, i) => people(s.save ?? '').map((user) => ({ user, message: mid(i), at: new Date(s.at.getTime() + 45 * 60_000) })));
  if (saved.length) {
    await t.query(`insert into saved_messages (user_id, message_id, created_at) select * from unnest($1::bigint[], $2::bigint[], $3::timestamptz[])`, [saved.map((s) => s.user), saved.map((s) => s.message), saved.map((s) => s.at)]);
  }
  const acks = specs.flatMap((s, i) => people(s.acks ?? '').map((user, k) => ({ message: mid(i), user, at: new Date(Math.min(s.at.getTime() + (18 + k * 41) * 60_000, now.getTime() - 60_000)) })));
  if (acks.length) {
    await t.query(`insert into message_acks (message_id, user_id, acked_at) select * from unnest($1::bigint[], $2::bigint[], $3::timestamptz[])`, [acks.map((a) => a.message), acks.map((a) => a.user), acks.map((a) => a.at)]);
  }

  // polls
  for (const [i, s] of specs.entries()) {
    if (!s.poll) continue;
    await t.query('insert into polls (message_id, question, multiple) values ($1, $2, $3)', [mid(i), s.body, s.poll.multiple ?? false]);
    const options = await t.many<{ id: number; position: number }>(
      `insert into poll_options (message_id, position, text) select $1, ord - 1, txt from unnest($2::text[]) with ordinality as o(txt, ord) returning id, position`,
      [mid(i), s.poll.options],
    );
    const optionId = new Map(options.map((o) => [o.position, o.id]));
    const votes = Object.entries(s.poll.votes).flatMap(([who, picks], k) => picks.map((p) => ({ option: optionId.get(p) as number, user: uid(who), at: new Date(s.at.getTime() + (6 + k * 9) * 60_000) })));
    await t.query(`insert into poll_votes (option_id, user_id, message_id, created_at) select v.option_id, v.user_id, $1, v.voted_at from unnest($2::bigint[], $3::bigint[], $4::timestamptz[]) as v(option_id, user_id, voted_at)`, [
      mid(i),
      votes.map((v) => v.option),
      votes.map((v) => v.user),
      votes.map((v) => v.at),
    ]);
  }

  // attachments (checked by the same code that checks real uploads)
  for (const [i, s] of specs.entries()) {
    if (!s.file) continue;
    const file = prep.files[s.file];
    if (!file) throw new Error(`Unknown demo file: ${s.file}`);
    const info = inspectUpload(file.data, file.name, 5 * 1024 * 1024);
    await t.query(
      `insert into files (uploader_id, channel_id, message_id, name, ext, mime, kind, size, width, height, sha256, data, content_text, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [uid(s.by), chan(s.ch).id, mid(i), info.name, info.ext, info.mime, info.kind, info.size, info.width, info.height, info.sha256, file.data, info.contentText, s.at],
    );
  }

  // what each person has read: everything, except the newest few messages for the demo logins
  await t.query(`update channel_members cm set last_read_id = coalesce((select max(m.id) from messages m where m.channel_id = cm.channel_id and m.thread_root_id is null), 0)`);
  for (const [who, channel, count] of UNREAD) {
    const user = uid(who);
    const candidates = specs.map((s, i) => ({ s, i })).filter(({ s }) => s.ch === channel && !s.re && !s.system && uid(s.by) !== user);
    const oldestUnread = candidates[candidates.length - count];
    if (!oldestUnread) continue;
    await t.query('update channel_members set last_read_id = $3 where channel_id = $1 and user_id = $2', [chan(channel).id, user, mid(oldestUnread.i) - 1]);
  }

  // notifications: the same rules as for live messages
  const participants = new Map<number, Set<number>>();
  const notes: { user: number; kind: NotificationKind; message: number; channel: number; root: number | null; actor: number }[] = [];
  specs.forEach((s, i) => {
    if (s.system) return;
    const ch = chan(s.ch);
    const root = rootOf(s);
    const author = uid(s.by);
    let thread: number[] = [];
    if (root !== null) {
      const set = participants.get(root) ?? new Set([uid((specs[root] as Spec).by)]);
      thread = [...set];
      set.add(author);
      participants.set(root, set);
    }
    const mention = mentions[i] ?? { ids: [], scope: null };
    const recipients = pickRecipients({
      authorId: author,
      isAnnouncement: ch.announcement && root === null,
      members: ch.members.map((userId) => ({ userId, notify: 'default' as const })),
      threadParticipants: thread,
      mentionIds: mention.ids,
      scope: mention.scope === 'here' ? null : mention.scope,
      onlineIds: [],
    });
    for (const r of recipients) notes.push({ user: r.userId, kind: r.kind, message: mid(i), channel: ch.id, root: root === null ? null : mid(root), actor: author });
  });
  if (notes.length) {
    await t.query(
      `insert into notifications (user_id, kind, message_id, channel_id, thread_root_id, actor_id)
       select * from unnest($1::bigint[], $2::text[], $3::bigint[], $4::bigint[], $5::bigint[], $6::bigint[])`,
      [notes.map((x) => x.user), notes.map((x) => x.kind), notes.map((x) => x.message), notes.map((x) => x.channel), notes.map((x) => x.root), notes.map((x) => x.actor)],
    );
    // A notification is already read when its message has been read; thread replies count as read after a day.
    await t.query(
      `update notifications n set created_at = m.created_at,
              read_at = case
                when n.thread_root_id is null and m.id <= coalesce((select cm.last_read_id from channel_members cm where cm.channel_id = n.channel_id and cm.user_id = n.user_id), 0)
                  then m.created_at + interval '10 minutes'
                when n.thread_root_id is not null and m.created_at < $1::timestamptz - interval '24 hours' then m.created_at + interval '10 minutes'
              end
         from messages m where m.id = n.message_id`,
      [now],
    );
  }

  // scheduled messages waiting to be sent
  const scheduled = [
    { who: 'maya', ch: 'general', at: c.ahead(2, '09:00'), body: 'Reminder: design review today at 3 pm in the big room. Bring your open questions.' },
    { who: 'arjun', ch: 'tech', at: c.ahead(1, '10:00'), body: 'Deploying the search update at 11. Expect a short blip of about two minutes.' },
    { who: 'priya', ch: 'announcements', at: c.ahead(3, '09:30'), body: '**Monthly all-hands this Thursday at 4 pm**\n\nAgenda: quarter in review, release 1.4, questions. Add your topics to the shared document before Wednesday evening.' },
  ];
  await t.query(`insert into scheduled_messages (user_id, channel_id, body, send_at) select * from unnest($1::bigint[], $2::bigint[], $3::text[], $4::timestamptz[])`, [
    scheduled.map((s) => uid(s.who)),
    scheduled.map((s) => chan(s.ch).id),
    scheduled.map((s) => s.body),
    scheduled.map((s) => s.at),
  ]);

  const links = specs.map((s, i) => ({ id: mid(i), body: s.body })).filter((m) => m.body.includes('http'));
  return { users: PEOPLE.length, channels: chans.size, messages: specs.length, links };
}

/**
 * Prepares an empty database: with `seedDemo` it loads the demo workspace, otherwise it only makes sure
 * #general and #announcements exist. Does nothing when the database already has users.
 */
export async function seedIfEmpty(seedDemo: boolean, now = new Date()): Promise<SeedResult | null> {
  if (await db.one('select 1 from users limit 1')) return null;
  const prep = seedDemo ? await prepare() : null;
  return tx(async (t) => {
    // The lock stops two servers that start at the same moment from both loading the data.
    await t.query('select pg_advisory_xact_lock($1)', [SEED_LOCK]);
    if (await t.one('select 1 from users limit 1')) return null;
    if (!prep) {
      await ensureDefaultChannels(t);
      return null;
    }
    return seedDemoData(t, prep, now);
  });
}

/**
 * Deletes everything and loads the demo workspace again (demo mode only).
 * HTTP callers must supply their actor; the optional argument preserves trusted internal use.
 */
export async function resetDemo(now = new Date(), actor?: AuthUser): Promise<SeedResult> {
  const prep = await prepare();
  return tx(async (t) => {
    // Preparation may outlive the middleware snapshot. Recheck under the exclusive account gate
    // FIRST, before the seed advisory lock or any TRUNCATE/table locks are acquired.
    if (actor) await lockAdminMutation(t, actor);
    await t.query('select pg_advisory_xact_lock($1)', [SEED_LOCK]);
    await t.query(
      `truncate table users, sessions, channels, channel_members, messages, reactions, saved_messages, message_acks, files,
                      polls, poll_options, poll_votes, notifications, scheduled_messages, link_previews restart identity cascade`,
    );
    return seedDemoData(t, prep, now);
  });
}

/** Upgrades older demo hashes (or a changed host secret) without touching real accounts or data. */
export async function syncDemoCredentials(): Promise<void> {
  if (!cfg().demoMode) return;
  for (const login of demoLogins()) {
    const row = await db.one<{ id: number; password_hash: string }>('select id, password_hash from users where is_demo and email = $1', [login.email]);
    if (row && !(await verifyPassword(login.password, row.password_hash))) {
      const hash = await hashPassword(login.password);
      await db.query('update users set password_hash = $1 where id = $2 and is_demo and password_hash = $3', [hash, row.id, row.password_hash]);
    }
  }
}

/** The demo logins that really exist in the database (used by the sign-in buttons). */
export async function availableDemoLogins(): Promise<DemoLoginDto[]> {
  const logins = demoLogins();
  const rows = await db.many<{ email: string }>('select email from users where is_demo and is_active and email = any($1::text[])', [logins.map((d) => d.email)]);
  const found = new Set(rows.map((r) => r.email));
  return logins.filter((d) => found.has(d.email));
}
