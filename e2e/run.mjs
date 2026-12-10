// Browser tests for TeamTalk. Real people (one Chrome window each) use the built web app against a
// real API and database, all on this computer. Nothing is left running afterwards.
//
//   npm run e2e                   the real run: failure pictures go to reports/screenshots/bugs
//   node e2e/run.mjs --scratch    while working on the tests: pictures go to reports/screenshots/scratch
//   --quiet                       print only failures and the result (everything is still saved)
//   --only=search,phone           with --scratch: run only the parts whose title has one of these words
//   --repeat=search:40            with --scratch: run the part with this word in its title that many times
//                                 (to hunt a failure that shows up only now and then)
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import {
  API,
  SITE,
  WEB,
  absent,
  apiCall,
  apiLogin,
  attach,
  attachments,
  axeReport,
  boxText,
  choose,
  clearBox,
  clearToasts,
  click,
  clickIn,
  clickLike,
  closeBrowser,
  closeDm,
  count,
  downloadNames,
  downloaded,
  draft,
  enabled,
  eventually,
  exists,
  expectApiError,
  fieldDisabled,
  fieldValue,
  fill,
  goneIn,
  gotoApp,
  has,
  hasBox,
  hasField,
  hasIn,
  hasSoon,
  heading,
  headingIs,
  inSidebar,
  inWorkspace,
  isTicked,
  istNow,
  live,
  makeChecker,
  makePng,
  messageControl,
  messageCount,
  messageGone,
  messageHas,
  messageId,
  messageLacks,
  messageShows,
  messageText,
  noBox,
  nonce,
  notInSidebar,
  onMessage,
  onMessageLike,
  onSignIn,
  openBrowser,
  openConversation,
  openTab,
  openToast,
  parseCsv,
  pause,
  pollOptions,
  popupBox,
  popupCovers,
  pressed,
  quickCount,
  root,
  scratchRun,
  sees,
  seesAnyCase,
  seesIn,
  send,
  sendMention,
  setScheme,
  setValue,
  shot,
  sidebarNameWith,
  sidebarNames,
  sidebarRow,
  sideways,
  signIn,
  stamp,
  startStack,
  staysWithout,
  testFile,
  textOf,
  tick,
  tidy,
  toastShown,
  typeMessage,
  until,
  uploadsDone,
  waitPoll,
  waitQuick,
  waitReaction,
  waitRow,
} from './lib.mjs';

// Everything printed is also kept, so the whole run can be saved as a text file at the end.
const output = [];
const print = console.log.bind(console);
const quiet = process.argv.includes('--quiet');
let failuresPrinted = 0;
console.log = (...args) => {
  const text = args.map(String).join(' ');
  output.push(text);
  if (!quiet) return print(text);
  // Quiet: failures and the result only. The saved output still has every line.
  for (const line of text.split('\n')) {
    if (line.startsWith('PASS') || line.startsWith('      screenshots:') || line.startsWith('  FAILED')) continue;
    if (line.startsWith('FAIL') && ++failuresPrinted > 40) continue;
    print(line.length > 300 ? `${line.slice(0, 300)} …` : line);
  }
};

const only = (process.argv.find((a) => a.startsWith('--only=')) ?? '').slice(7).toLowerCase().split(',').filter(Boolean);
if (only.length > 0 && !scratchRun) {
  print('--only is for working on the tests and needs --scratch. A real run always runs everything.');
  process.exit(1);
}
const [repeatWord = '', repeatTimes = '1'] = (process.argv.find((a) => a.startsWith('--repeat=')) ?? '').slice(9).toLowerCase().split(':');
if (repeatWord && !scratchRun) {
  print('--repeat is for working on the tests and needs --scratch. A real run runs every part once.');
  process.exit(1);
}

const runId = `${stamp()}${scratchRun ? '-scratch' : ''}`;
console.log(`TeamTalk browser tests · run ${runId} · started ${istNow()}${scratchRun ? ' · scratch run' : ''}`);

let stack;
try {
  stack = await startStack({ limitSeconds: 1500 });
} catch (err) {
  console.log(`FAIL  the test setup did not start: ${err?.message ?? err}`);
  process.exit(1);
}
const { check, group, results, folder, shotDir, elapsed } = makeChecker(stack, runId);
if (repeatWord) {
  // One part is about to be run many times, far more often than a person would: the server's limits
  // on requests per minute are switched off for this scratch run only.
  await stack.stopApi();
  await stack.startApi({ RATE_LIMITS: 'false' });
}
/** One part of the run. With --only, parts that were not asked for are left out; with --repeat, one part runs many times. */
async function part(title, fn) {
  if (only.length > 0 && !only.some((word) => title.toLowerCase().includes(word))) return;
  const times = repeatWord && title.toLowerCase().includes(repeatWord) ? Math.max(1, Number(repeatTimes) || 1) : 1;
  for (let round = 1; round <= times; round++) await group(times > 1 ? `${title} · round ${round} of ${times}` : title, fn);
}

const publicConfig = await (await fetch(`${API}/api/config`)).json();
const PEOPLE = Object.fromEntries(publicConfig.demoLogins.map((person) => [person.name.split(' ')[0], person]));
const randomPassword = () => `T1-${randomBytes(24).toString('base64url')}`;
const PANEL = '[aria-label="Side panel"]';
/** A form or a question that is laid over the page (not the side panel or the list of conversations). */
const SHEET = '[role="dialog"][aria-labelledby]';
const TABLE_ROW = '[role="tabpanel"] tbody tr';

// ---- small helpers for this file --------------------------------------------------------------------

/** A picture for the report (not taken in a scratch run). */
const picture = (page, name) => (scratchRun ? Promise.resolve() : shot(page, name));
/** Waits for an error answer of the API that a test caused on purpose, and marks it as expected. */
const expected = (method, pattern, status, who) => eventually(() => expectApiError(stack, method, pattern, status, who), 3000);
const dialogOpen = (page, title, timeout = 6000) => until(page, (t) => [...document.querySelectorAll('[role="dialog"] h2')].some((h) => h.textContent.trim() === t), timeout, title).then(Boolean);
async function needDialog(page, title) {
  if (!(await dialogOpen(page, title))) throw new Error(`${page.who} does not see the dialog "${title}"`);
}
/** Answers an "are you sure?" box by pressing its button. */
async function confirm(page, title, label) {
  await needDialog(page, title);
  await click(page, label);
}
/** Signs a person in through the form and waits until live updates are flowing. */
async function enter(page) {
  const person = PEOPLE[page.who.split(' ')[0]];
  await signIn(page, person.email, person.password);
  if (!(await inWorkspace(page))) throw new Error(`${page.who} could not sign in`);
  // On a phone the sidebar, with the person's own dot, stays closed until it is asked for.
  if (!page.touch && !(await live(page))) throw new Error(`${page.who} has no live connection`);
}
/** Opens the details of the conversation on screen, on its "About" tab. */
async function openDetails(page) {
  const open = await page.evaluate((panel) => Boolean(document.querySelector(`${panel} [role="tablist"][aria-label="Details"]`)), PANEL);
  if (!open) await click(page, 'Details, members and files');
  await click(page, 'About');
}
async function openCreateChannel(page) {
  await click(page, 'Add a channel');
  await click(page, 'Create a channel');
  await needDialog(page, 'Create a channel');
}
/** The people offered by the people picker of the open dialog. */
const pickerNames = (page) => page.evaluate(() => [...document.querySelectorAll('[role="dialog"] fieldset ul li label')].map((label) => label.querySelector('span.truncate')?.textContent.trim() ?? ''));
const pickerShows = (page, wanted, timeout = 5000) => eventually(async () => (await pickerNames(page)).length === wanted, timeout);
/** Votes for one option of a poll, once the poll accepts a click. */
async function vote(page, pid, option) {
  await until(
    page,
    (id) => {
      const buttons = [...document.querySelectorAll(`main [data-poll="${id}"] button[aria-pressed]`)];
      return buttons.length > 0 && buttons.every((b) => !b.disabled);
    },
    5000,
    pid,
  );
  await clickIn(page, `main [data-poll="${pid}"] li`, option, null);
}
/** The number next to "Mentions and replies", once it has stopped changing. */
async function settledCount(page, label) {
  let last = await quickCount(page, label);
  for (let i = 0; i < 6; i++) {
    await pause(400);
    const now = await quickCount(page, label);
    if (now === last) return now;
    last = now;
  }
  return last;
}
const tableRow = (page, text) => boxText(page, TABLE_ROW, text, { exact: true }).then((t) => String(t ?? ''));

const PHONE = { width: 390, height: 844, mobile: true };
const tokenOf = (page) => page.evaluate(() => localStorage.getItem('teamtalk.token'));
/** The ids of the channels by name, as the server gives them to this person. */
async function channelIds(token) {
  const boot = await apiCall('GET', '/api/bootstrap', token);
  return Object.fromEntries(boot.body.channels.filter((c) => c.name).map((c) => [c.name, c.id]));
}
/** Makes sure these people are signed in (they may not be when only some parts are run). */
async function ready(...pages) {
  for (const page of pages) {
    if (!page.url().startsWith('about:') && (await inWorkspace(page, 2500))) continue;
    await enter(page);
  }
}
/** On a phone the list of conversations is a drawer that has to be opened first. */
async function sidebar(page) {
  if (page.touch && (await count(page, 'nav[aria-label="Conversations"]')) === 0) await click(page, 'Open the list of conversations');
  if (!(await exists(page, 'nav[aria-label="Conversations"]', 5000))) throw new Error(`${page.who} has no list of conversations`);
}
async function goTo(page, name) {
  await sidebar(page);
  await openConversation(page, name);
}
/** Presses something in the sidebar: a quick link, a button, the link to the admin panel. */
async function side(page, label) {
  await sidebar(page);
  await click(page, label);
}
async function goArchived(page, name) {
  await sidebar(page);
  const unfolded = await page.evaluate(() => document.querySelector('nav[aria-label="Conversations"] details')?.open === true);
  if (!unfolded) await clickLike(page, '^Archived \\(');
  await openConversation(page, name);
}
async function details(page, name) {
  await goTo(page, name);
  await click(page, 'Details, members and files');
  if (!(await exists(page, `${PANEL} [role="tablist"][aria-label="Details"]`))) throw new Error(`${page.who} does not see the details of ${name}`);
}
/** Opens the menu behind the person's own name, at the bottom of the list of conversations. */
async function accountMenu(page) {
  await sidebar(page);
  await clickLike(page, 'account menu$');
}
async function settings(page, tab) {
  await accountMenu(page);
  await click(page, 'Profile and settings');
  await needDialog(page, 'Settings');
  if (!tab) return;
  await click(page, tab);
  await exists(page, `[role="dialog"] [role="tabpanel"][aria-label="${tab}"]`);
}
async function admin(page, tab) {
  await side(page, 'Admin panel');
  if (!(await headingIs(page, 'Admin panel'))) throw new Error(`${page.who} did not get to the admin panel`);
  if (tab) await click(page, tab);
}
/** The id of the newest message on screen with this text; fails when there is none. */
async function need(page, text) {
  const id = await messageId(page, text);
  if (!id) throw new Error(`${page.who} does not see a message with "${text}"`);
  return id;
}

// What the accessibility checks found, by rule: serious or critical, and smaller (moderate or minor).
const serious = new Map();
const lesser = new Map();
// What axe-core could not decide by itself and the measurement after it could not settle as fine.
const undecided = new Map();
let settledByMeasuring = 0;
// Text that axe-core could not decide because an open dialog lay over it: behind its dimmed layer
// (with the lowest contrast seen while dimmed), or fully covered.
const behindDialog = { dimmed: 0, lowest: null, hidden: 0 };
const remember = (map, lines, where) => {
  for (const line of lines) {
    const rule = line.split(' ')[0];
    const entry = map.get(rule) ?? { where: new Set(), example: line };
    entry.where.add(where);
    map.set(rule, entry);
  }
};
let auditedViews = 0;

const PREVIEWS = { LINK_PREVIEWS: 'true', LINK_PREVIEW_ALLOW_PRIVATE: 'true' };
let previewsOn = false;
/** True once the page has its live connection (again): the line about the connection is gone, or says it is back. */
const connected = (page, timeout = 40_000) =>
  until(
    page,
    () => {
      const line = document.querySelector('[data-conn]');
      return !line || line.dataset.conn === 'online';
    },
    timeout,
  ).then(Boolean);
/** Stops the server and starts it again with link previews on. The open pages reconnect by themselves. */
async function restartWithPreviews() {
  stack.tolerate = 'the server is restarted on purpose';
  await stack.stopApi();
  await stack.startApi(PREVIEWS);
  previewsOn = true;
  for (const page of [...stack.pages]) await connected(page);
  stack.tolerate = null;
}

let phonePage = null;
/** A second window for Priya, the size of a phone and with a touch screen. Opened when first needed. */
async function getPhone() {
  phonePage ??= await openBrowser(stack, 'Priya (phone)', PHONE);
  return phonePage;
}

let nudger = null;
/** Arjun sends Priya a short direct message, straight through the API, so that a pop-up appears on her screens. */
async function nudge() {
  if (!nudger) {
    const token = await apiLogin(PEOPLE.Arjun.email, PEOPLE.Arjun.password);
    const boot = (await apiCall('GET', '/api/bootstrap', token)).body;
    const priyaId = boot.users.find((u) => u.name === PEOPLE.Priya.name)?.id;
    const dm = boot.channels.find((c) => c.kind === 'dm' && c.memberIds?.includes(priyaId));
    if (!dm) throw new Error('Arjun has no direct conversation with Priya to send a test message through');
    nudger = { token, channelId: dm.id, sent: 0 };
  }
  const text = `Quick question number ${++nudger.sent}`;
  const res = await apiCall('POST', `/api/channels/${nudger.channelId}/messages`, nudger.token, { body: text });
  if (res.status !== 201) throw new Error(`the test message was not accepted (${res.status})`);
  return text;
}

/** Puts a page back to following the device, in case its person chose a theme earlier. */
async function followDevice(page) {
  const theme = await page.evaluate(() => JSON.parse(localStorage.getItem('teamtalk.prefs') ?? '{}').theme ?? 'system');
  if (theme === 'system') return;
  await accountMenu(page);
  await click(page, 'Same as my device');
  await page.keyboard.press('Escape');
}

// Names made up during the run and used again by later parts.
const made = { chan: null, secret: null, adminChan: null, liveChan: null, doc: null, nikhil: null };

let left = [];
try {
  const maya = await openBrowser(stack, 'Maya');
  const arjun = await openBrowser(stack, 'Arjun');
  const priya = await openBrowser(stack, 'Priya');

  // ---- 1. signing in and out -----------------------------------------------------------------------
  await part('Signing in and out', async () => {
    await gotoApp(maya);
    await check('Maya is shown the sign-in page of the workspace', (await onSignIn(maya)) && (await sees(maya, 'Sign in to Sunbird Studio')), await heading(maya));
    const logins = await until(maya, () => document.querySelectorAll('section[aria-labelledby="demo-title"] li button').length, 6000);
    await check('Maya is offered the three demo logins', logins === 3, `${logins} shown`);
    await picture(maya, '01-sign-in');
    const pageFile = await (await fetch(`${WEB}/`)).text();
    const barColour = await maya.evaluate(() => document.querySelector('meta[name="theme-color"]')?.getAttribute('content') ?? null);
    await check('Maya gets the same browser bar colour from the page file and from the running app', /<meta name="theme-color" content="#1d1b33"/.test(pageFile) && barColour === '#1d1b33', `the running app sets ${barColour}`);

    await click(maya, 'Sign in');
    await check('Maya is told what is missing when she presses Sign in with an empty form', (await sees(maya, 'Enter a valid email address.', 4000)) && (await sees(maya, 'Enter your password.', 2000)));

    await fill(maya, 'Email', PEOPLE.Maya.email);
    await fill(maya, 'Password', randomPassword());
    await maya.keyboard.press('Enter');
    const refused = await sees(maya, 'That email and password do not match.', 8000);
    await check('Maya is refused with a wrong password and stays on the sign-in page', refused && (await onSignIn(maya, 2000)) && (await expected('POST', /^\/api\/auth\/login$/, 401, 'Maya')) === 1);

    await fill(maya, 'Password', PEOPLE.Maya.password);
    await maya.keyboard.press('Enter');
    await check('Maya signs in with the form and lands in #general', (await inWorkspace(maya)) && (await headingIs(maya, 'general')), await heading(maya));
    await check('Maya has a live connection (her own dot is green)', await live(maya));
    const token = await maya.evaluate(() => localStorage.getItem('teamtalk.token'));

    const titled = await until(maya, () => document.title === '(3) TeamTalk', 6000);
    await check('Maya sees in the tab title how much is waiting for her', titled, await maya.title());
    await waitRow(maya, 'tech', { alert: 1 }, 6000);
    const rows = Object.fromEntries(await Promise.all(['tech', 'announcements', 'random', 'Arjun Mehta', 'general'].map(async (name) => [name, await sidebarRow(maya, name)])));
    await check(
      'Maya sees the right badges in the sidebar',
      rows.tech?.alert === 1 && rows.announcements?.alert === 1 && rows.random?.quiet === 2 && rows.random?.alert === 0 && rows['Arjun Mehta']?.alert === 1 && rows.general?.alert === 0 && rows.general?.quiet === 0,
      `tech ${rows.tech?.alert} red, announcements ${rows.announcements?.alert} red, random ${rows.random?.quiet} grey, Arjun ${rows['Arjun Mehta']?.alert} red, general ${rows.general?.alert}/${rows.general?.quiet}`,
    );

    await gotoApp(maya);
    await check('Maya is still signed in after reloading the page', (await inWorkspace(maya)) && (await live(maya)));

    const tab = await openTab(stack, maya, 'Maya (second tab)');
    await gotoApp(tab);
    await check('Maya (second tab) opens already signed in', (await inWorkspace(tab)) && (await live(tab)));

    await openConversation(maya, 'random'); // the last conversation Maya had open before signing out
    await accountMenu(maya);
    await click(maya, 'Sign out');
    await check('Maya signs out and is back on the sign-in page', (await onSignIn(maya)) && (await maya.evaluate(() => localStorage.getItem('teamtalk.token'))) === null);
    const followed = await onSignIn(tab, 8000);
    const notice = await until(tab, () => document.querySelector('main [role="status"]')?.textContent.trim() || false, 3000);
    await check('Maya (second tab) is signed out too and is told why', followed && notice === 'You signed out in another tab.', String(notice));
    const after = await apiCall('GET', '/api/auth/me', token);
    await check('Maya has no working session left on the server after signing out', after.status === 401, `the old session answers ${after.status}`);
    await tab.close();

    await gotoApp(maya);
    await check('Maya is still signed out after reloading the page', await onSignIn(maya));
    // A colleague uses the same browser next (Arjun's demo login).
    await clickIn(maya, 'section[aria-labelledby="demo-title"] li', PEOPLE.Arjun.name, null);
    const landed = (await inWorkspace(maya)) && (await until(maya, () => document.querySelector('main h1')?.textContent.trim() || false, 8000));
    await check("Maya's browser is used by a colleague next: he starts in his own #general, not where Maya was", landed === 'general', `he starts in "${landed}"`);
    await accountMenu(maya);
    await click(maya, 'Sign out');
    await onSignIn(maya);
    await clickIn(maya, 'section[aria-labelledby="demo-title"] li', PEOPLE.Maya.name, null);
    await check('Maya signs in again with one click on her demo login', (await inWorkspace(maya)) && (await live(maya)));
    await openConversation(maya, 'general');
  });

  // ---- 2. channels -----------------------------------------------------------------------------------
  await part('Channels', async () => {
    await ready(maya, arjun);
    const id = nonce();
    const chan = `team-lunch-${id}`;

    await openCreateChannel(maya);
    await fill(maya, 'Name', '!');
    await click(maya, 'Create channel');
    await check('Maya is told when a channel name cannot be used', await sees(maya, 'Use 2 to 40 letters, numbers, dashes or underscores.', 4000));
    await fill(maya, 'Name', 'General');
    await click(maya, 'Create channel');
    await check('Maya is told when a channel name is already taken', (await sees(maya, 'This name is already taken', 6000)) && (await expected('POST', /^\/api\/channels$/, 409, 'Maya')) === 1);
    await fill(maya, 'Name', `Team Lunch ${id}`);
    await check('Maya sees how the name she typed will be written', await sees(maya, `Will be created as #${chan}`, 4000));
    await picture(maya, '02a-create-channel');
    await fill(maya, 'Description', 'Where we plan the weekly team lunch.');
    await click(maya, 'Create channel');
    made.chan = chan;
    await check('Maya creates a public channel and is taken to it', (await headingIs(maya, chan)) && (await inSidebar(maya, chan)) && (await toastShown(maya, `#${chan} was created.`)), await heading(maya));
    await check('Maya sees the channel start with a line about who created it', await sees(maya, 'Maya Fernandes created this channel', 5000));

    await click(arjun, 'Browse channels');
    await needDialog(arjun, 'Browse channels');
    await check('Arjun finds the new channel in the channel list without reloading', await hasBox(arjun, '[role="dialog"] li', chan, { exact: true }));
    await clickIn(arjun, '[role="dialog"] li', chan, 'Join', { exact: true });
    await check('Arjun joins the channel and can write in it', (await headingIs(arjun, chan)) && (await inSidebar(arjun, chan)) && (await exists(arjun, `main textarea[aria-label="Message #${chan}"]`)), await heading(arjun));
    await check('Maya sees at once that Arjun joined', (await sees(maya, 'Arjun Mehta joined', 6000)) && (await hasSoon(maya, '2 members. Show members')));

    await openDetails(maya);
    await click(maya, 'Edit channel');
    await needDialog(maya, `Edit #${chan}`);
    await fill(maya, 'Topic', 'Friday at 1 pm');
    await click(maya, 'Save changes');
    await check('Maya sets a topic and it shows under the channel name', await seesIn(maya, 'main header', 'Friday at 1 pm', 6000));
    await check('Arjun sees the new topic announced in the channel', await sees(arjun, 'Maya Fernandes set the topic: Friday at 1 pm', 6000));

    await click(maya, 'Members');
    await check('Maya sees both members in the member list, both online', (await seesIn(maya, PANEL, '2 members · 2 online', 6000)) && (await seesIn(maya, PANEL, 'Arjun Mehta', 2000)));

    await openDetails(arjun);
    await click(arjun, 'Leave channel');
    await confirm(arjun, `Leave #${chan}?`, 'Leave channel');
    await check('Arjun leaves the channel and it is gone from his sidebar', await notInSidebar(arjun, chan, 6000), (await sidebarRow(arjun, chan))?.preview ? 'it is still listed, as a preview' : '');
    await check('Arjun is taken to #general after leaving', await headingIs(arjun, 'general', 6000), await heading(arjun));
    await picture(arjun, '02c-after-leaving-a-channel');
    await check('Maya sees at once that Arjun left', (await sees(maya, 'Arjun Mehta left', 6000)) && (await hasSoon(maya, '1 member. Show members')));

    await openDetails(maya);
    await click(maya, 'Archive channel');
    await confirm(maya, `Archive #${chan}?`, 'Archive channel');
    await check(
      'Maya archives her channel: it becomes read-only and moves to the archived list',
      (await seesIn(maya, 'main header', 'Archived', 6000)) && (await sees(maya, 'This channel is archived, so it is read-only.', 4000)) && (await absent(maya, 'main textarea[aria-label^="Message"]', 3000)) && (await hasSoon(maya, 'Archived (2)')),
    );
    await openDetails(maya);
    await click(maya, 'Restore channel');
    await confirm(maya, `Restore #${chan}?`, 'Restore channel');
    await check('Maya restores the channel and can write in it again', (await exists(maya, `main textarea[aria-label="Message #${chan}"]`)) && (await sees(maya, 'Maya Fernandes restored this channel', 5000)));

    await tidy(arjun);
    await click(arjun, 'Browse channels');
    await needDialog(arjun, 'Browse channels');
    await clickIn(arjun, '[role="dialog"] li', 'marketing', 'Preview', { exact: true });
    await check(
      'Arjun previews #marketing without joining: he can read but not write',
      (await headingIs(arjun, 'marketing')) && (await sees(arjun, 'You are looking at #marketing. Join to take part.', 5000)) && (await sees(arjun, 'The newsletter goes out on Monday.', 5000)) && (await sidebarRow(arjun, 'marketing'))?.preview === true,
    );
    await click(arjun, 'Join channel');
    await check('Arjun joins #marketing from the preview and gets the message box', (await exists(arjun, 'main textarea[aria-label="Message #marketing"]')) && (await eventually(async () => (await sidebarRow(arjun, 'marketing'))?.preview === false, 4000)));
    await tidy(maya);
    await tidy(arjun);
  });

  // ---- 3. messages and reactions ---------------------------------------------------------------------
  await part('Messages and reactions', async () => {
    await ready(maya, arjun);
    await tidy(maya);
    await tidy(arjun);
    await openConversation(maya, 'tech');
    await check('Maya opens #tech and sees where the new messages start', await exists(maya, 'main [data-new-line]', 5000));
    await check('Maya no longer has a badge on #tech once she has read it', await waitRow(maya, 'tech', { alert: 0, quiet: 0 }, 6000), JSON.stringify(await sidebarRow(maya, 'tech')));
    await openConversation(arjun, 'tech');

    const hello = `Lunch is on me today ${nonce()}`;
    await send(maya, hello);
    const mid = await messageId(arjun, hello, { timeout: 5000 });
    await check('Arjun sees the message Maya sent, without reloading', mid !== null);
    await check('Maya sees her own message once, and nothing is left "sending"', (await messageId(maya, hello)) === mid && (await messageCount(maya, hello)) === 1 && (await absent(maya, 'main [data-pending]', 4000)));
    if (!mid) throw new Error('the message did not arrive, so the rest of this part cannot run');

    await typeMessage(arjun, 'Let me think about that', { keys: true });
    await check('Maya sees that Arjun is typing', await seesIn(maya, 'main', 'Arjun is typing', 5000));
    await clearBox(arjun);
    await check('Maya stops seeing "typing" once Arjun has stopped', await goneIn(maya, 'main', 'is typing', 9000));

    const tag = nonce();
    await send(maya, '**Bold plan** with `inline code` ' + tag);
    const formatted = await messageId(arjun, tag);
    const shown = formatted
      ? await arjun.evaluate((m) => {
          const row = document.querySelector(`main [data-mid="${m}"] .md`);
          return { bold: row?.querySelector('strong')?.textContent ?? null, code: row?.querySelector('code')?.textContent ?? null, raw: row?.textContent.includes('**') ?? null };
        }, formatted)
      : {};
    await check('Arjun sees bold text and code formatted, not as typed symbols', shown.bold === 'Bold plan' && shown.code === 'inline code' && shown.raw === false, JSON.stringify(shown));

    await openConversation(arjun, 'general');
    const second = `The menu for Friday is up ${nonce()}`;
    await send(maya, second);
    await check('Arjun, reading another channel, gets a pop-up about the new message', (await toastShown(arjun, second)) && (await toastShown(arjun, 'Maya Fernandes in #tech', 1000)));
    await check('Arjun gets a grey unread badge on #tech', await waitRow(arjun, 'tech', { quiet: 1, alert: 0 }, 6000), JSON.stringify(await sidebarRow(arjun, 'tech')));

    const before = await settledCount(arjun, 'Mentions and replies');
    const tail = `please look at the menu ${nonce()}`;
    const offered = await sendMention(maya, 'Hey ', 'arj', 'arjun', tail);
    await check('Maya is offered Arjun when she types "@arj"', offered);
    await check('Arjun gets a pop-up saying Maya mentioned him', await toastShown(arjun, 'Maya Fernandes mentioned you in #tech'));
    await check('Arjun gets a red badge on #tech and one more under "Mentions and replies"', (await waitRow(arjun, 'tech', { alert: 1 }, 6000)) && (await waitQuick(arjun, 'Mentions and replies', before + 1)), `before ${before}, now ${await quickCount(arjun, 'Mentions and replies')}; ${JSON.stringify(await sidebarRow(arjun, 'tech'))}`);
    await openToast(arjun, tail);
    const mention = await messageId(arjun, tail);
    await check('Arjun presses the pop-up and is taken to the message that mentions him', (await headingIs(arjun, 'tech')) && mention !== null && (await messageHas(arjun, mention, '@arjun', { timeout: 3000 })));
    await check('Arjun has no badges left once he has read it', (await waitRow(arjun, 'tech', { alert: 0, quiet: 0 }, 6000)) && (await waitQuick(arjun, 'Mentions and replies', before)), `${JSON.stringify(await sidebarRow(arjun, 'tech'))}; mentions ${await quickCount(arjun, 'Mentions and replies')}`);

    await tidy(arjun);
    await onMessage(arjun, mid, 'React with thumbs up');
    await check('Arjun reacts with a thumbs up and Maya sees it at once', (await waitReaction(maya, mid, 'thumbs up', 1)) && (await waitReaction(arjun, mid, 'thumbs up', 1)));
    await onMessageLike(maya, mid, '^thumbs up:');
    const both = (await waitReaction(arjun, mid, 'thumbs up', 2)) && (await waitReaction(maya, mid, 'thumbs up', 2));
    const spoken = String(await messageControl(maya, mid, '^thumbs up:'));
    await check('Maya adds her own thumbs up by pressing the reaction', both && /^thumbs up: 2, /.test(spoken) && spoken.includes('You') && spoken.includes('Arjun Mehta'), spoken);
    await onMessageLike(arjun, mid, '^thumbs up:');
    await check('Arjun takes his thumbs up back', (await waitReaction(maya, mid, 'thumbs up', 1)) && (await waitReaction(arjun, mid, 'thumbs up', 1)));
    await onMessage(maya, mid, 'Add reaction');
    await fill(maya, 'Search emoji', 'rocket');
    await click(maya, 'rocket ship');
    await check('Maya picks another emoji from the emoji picker', (await waitReaction(arjun, mid, 'rocket ship', 1)) && (await waitReaction(maya, mid, 'rocket ship', 1)));
    await onMessageLike(maya, mid, '^thumbs up:');
    await check('Maya takes her thumbs up back and that reaction disappears', (await waitReaction(arjun, mid, 'thumbs up', 0)) && (await waitReaction(maya, mid, 'thumbs up', 0)) && (await waitReaction(arjun, mid, 'rocket ship', 1)));
    await picture(maya, '02-conversation');

    const edited = `Lunch is on me on Friday ${nonce()}`;
    await onMessage(maya, mid, 'More actions');
    await click(maya, 'Edit message');
    await fill(maya, 'Edit message', edited);
    await click(maya, 'Save changes');
    await check('Maya edits her message and both see the new text marked as edited', (await messageShows(maya, mid, edited)) && (await messageShows(maya, mid, '(edited)')) && (await messageShows(arjun, mid, edited)) && (await messageShows(arjun, mid, '(edited)')));

    await onMessage(arjun, mid, 'More actions');
    const menu = { copy: await hasSoon(arjun, 'Copy text', 4000), edit: await has(arjun, 'Edit message'), remove: await has(arjun, 'Delete message') };
    await arjun.keyboard.press('Escape');
    await check('Arjun is not offered to edit or delete a message that Maya wrote', menu.copy && !menu.edit && !menu.remove, JSON.stringify(menu));

    await onMessage(arjun, mid, 'Reply in thread');
    const reply = `Count me in ${nonce()}`;
    await send(arjun, reply, { scope: PANEL });
    await check('Arjun replies in a thread', (await messageId(arjun, reply, { scope: PANEL })) !== null);
    await check('Maya sees "1 reply" under her message and gets a pop-up about it', (await messageShows(maya, mid, '1 reply')) && (await toastShown(maya, 'Arjun Mehta replied in a thread in #tech')));
    await onMessageLike(maya, mid, '1 reply');
    await check('Maya opens the thread and reads the reply', (await messageId(maya, reply, { scope: PANEL })) !== null);

    const temp = `Please ignore this one ${nonce()}`;
    await send(maya, temp);
    const gone = await messageId(arjun, temp);
    if (!gone) throw new Error('the message to delete did not arrive');
    await onMessage(maya, gone, 'More actions');
    await click(maya, 'Delete message');
    await confirm(maya, 'Delete this message?', 'Delete message');
    await check('Maya deletes a message and it disappears for both', (await messageGone(maya, gone)) && (await messageGone(arjun, gone)));

    await onMessage(maya, mid, 'More actions');
    await click(maya, 'Delete message');
    await confirm(maya, 'Delete this message?', 'Delete message');
    await check('Maya deletes a message that has a thread: a placeholder stays and the reply is kept', (await messageShows(arjun, mid, 'This message was deleted.')) && (await messageShows(arjun, mid, '1 reply')) && (await messageShows(maya, mid, 'This message was deleted.')));
    await tidy(maya);
    await tidy(arjun);

    // New messages that arrive while the reader has scrolled up are counted, not skipped.
    await openConversation(maya, 'standup');
    await openConversation(arjun, 'standup');
    await maya.evaluate(() => {
      document.querySelector('main [role="region"]').scrollTop = 0;
    });
    await check('Maya scrolls up in #standup and is offered a way back to the newest messages', await hasSoon(maya, 'Jump to latest', 5000));
    const news = `Stand-up moves to 10:15 today ${nonce()}`;
    await send(arjun, news);
    await check('Maya, still scrolled up, is told that one new message is waiting', await hasSoon(maya, '1 new message', 6000));
    const pill = await until(
      maya,
      () => {
        const link = document.querySelector('nav[aria-label="Conversations"] a[aria-current="page"]');
        const badge = link?.querySelector('span.rounded-full.tabular-nums');
        if (!badge) return false;
        return { row: link.querySelector('span.truncate')?.textContent ?? '', count: badge.querySelector('[aria-hidden]')?.textContent ?? '', darker: badge.classList.contains('bg-black/25'), red: badge.classList.contains('bg-badge') };
      },
      5000,
    );
    await check('Maya sees the count on the selected sidebar row, in the darker tone made for that row', Boolean(pill) && pill.row === 'standup' && pill.count === '1' && pill.darker && !pill.red, JSON.stringify(pill));
    await picture(maya, '02b-unread-while-scrolled-up');
    await click(maya, '1 new message');
    const newsId = await messageId(maya, news);
    const inView =
      newsId &&
      (await until(
        maya,
        (id) => {
          const row = document.querySelector(`main [data-mid="${id}"]`)?.getBoundingClientRect();
          const box = document.querySelector('main [role="region"]')?.getBoundingClientRect();
          return Boolean(row && box && row.top >= box.top - 1 && row.bottom <= box.bottom + 1);
        },
        4000,
        newsId,
      ));
    await check('Maya presses it: the new message is on screen and the count is gone', Boolean(inView) && (await waitRow(maya, 'standup', { quiet: 0, alert: 0 }, 6000)), JSON.stringify(await sidebarRow(maya, 'standup')));
    await tidy(maya);
    await tidy(arjun);
  });

  // ---- 4. polls ----------------------------------------------------------------------------------------
  await part('Polls', async () => {
    await ready(maya, arjun);
    await tidy(maya);
    await tidy(arjun);
    await openConversation(maya, 'tech');
    await openConversation(arjun, 'tech');

    await click(maya, 'Create a poll');
    await needDialog(maya, 'Create a poll');
    await click(maya, 'Post poll');
    await check('Maya is asked for a question when she posts an empty poll', await sees(maya, 'Ask a question.', 4000));
    const question = `Where should we eat on Friday ${nonce()}?`;
    await fill(maya, 'Question', question);
    await fill(maya, 'Option 1', 'Dosa corner');
    await fill(maya, 'Option 2', 'Dosa corner');
    await click(maya, 'Post poll');
    await check('Maya is told that two options cannot be the same', await sees(maya, 'Each option must be different.', 4000));
    await fill(maya, 'Option 2', 'Noodle bar');
    await click(maya, 'Add option');
    await fill(maya, 'Option 3', 'Salad place');
    await click(maya, 'Post poll');
    const pid = await messageId(maya, question);
    await check('Maya posts a poll and Arjun sees it at once', pid !== null && (await exists(arjun, `main [data-poll="${pid}"]`)) && (await messageShows(arjun, pid, 'choose one')));
    if (!pid) throw new Error('the poll was not posted, so the rest of this part cannot run');
    const start = await pollOptions(arjun, pid);
    await check('Arjun sees the three options, with no votes yet', start.length === 3 && start.every((o) => o.tally === '0 votes · 0%' && !o.chosen && !o.disabled), start.map((o) => `${o.text}: ${o.tally}`).join('; '));
    await check('Arjun is not offered to close a poll that Maya created', !(await messageHas(arjun, pid, 'Close poll')) && (await messageHas(maya, pid, 'Close poll')));

    await vote(arjun, pid, 'Dosa corner');
    let seen = await waitPoll(maya, pid, { 'Dosa corner': '1 vote · 100%', 'Noodle bar': '0 votes · 0%', 'Salad place': '0 votes · 0%' });
    await check('Maya sees the result change the moment Arjun votes', seen.ok, seen.shown);
    const own = await eventually(async () => (await pollOptions(arjun, pid)).find((o) => o.text === 'Dosa corner' && o.chosen), 4000);
    await check('Arjun sees his own choice marked, with his name under it', Boolean(own) && own.voters.includes('Arjun Mehta'), own ? own.voters : 'not marked');

    await vote(maya, pid, 'Noodle bar');
    seen = await waitPoll(arjun, pid, { 'Dosa corner': '1 vote · 50%', 'Noodle bar': '1 vote · 50%' });
    await check('Arjun sees Maya vote for another option', seen.ok, seen.shown);

    await vote(arjun, pid, 'Salad place');
    seen = await waitPoll(maya, pid, { 'Dosa corner': '0 votes · 0%', 'Noodle bar': '1 vote · 50%', 'Salad place': '1 vote · 50%' });
    await check('Arjun changes his mind: in a single-choice poll his vote moves', seen.ok, seen.shown);

    await vote(arjun, pid, 'Salad place');
    seen = await waitPoll(maya, pid, { 'Noodle bar': '1 vote · 100%', 'Salad place': '0 votes · 0%' });
    await check('Arjun takes his vote back by pressing his choice again', seen.ok && (await messageShows(maya, pid, '1 person has voted')), seen.shown);
    await picture(maya, '03-poll');

    await onMessage(maya, pid, 'Close poll');
    await confirm(maya, 'Close this poll?', 'Close poll');
    const closed = (await messageShows(arjun, pid, '· closed')) && (await eventually(async () => (await pollOptions(arjun, pid)).every((o) => o.disabled), 4000));
    await check('Maya closes the poll and Arjun can no longer vote', Boolean(closed) && !(await messageHas(maya, pid, 'Close poll')));

    const second = `Which days suit the review ${nonce()}?`;
    await click(maya, 'Create a poll');
    await needDialog(maya, 'Create a poll');
    await fill(maya, 'Question', second);
    await fill(maya, 'Option 1', 'Monday');
    await fill(maya, 'Option 2', 'Tuesday');
    await tick(maya, 'Allow several choices');
    await tick(maya, 'Anonymous votes');
    await click(maya, 'Post poll');
    const pid2 = await messageId(arjun, second);
    await check('Maya posts a poll with several choices and anonymous votes', pid2 !== null && (await messageShows(arjun, pid2, 'choose one or more')) && (await messageShows(arjun, pid2, 'anonymous')));
    if (!pid2) throw new Error('the second poll was not posted');
    await vote(arjun, pid2, 'Monday');
    await waitPoll(arjun, pid2, { Monday: '1 vote · 100%' });
    await vote(arjun, pid2, 'Tuesday');
    seen = await waitPoll(maya, pid2, { Monday: '1 vote · 100%', Tuesday: '1 vote · 100%' });
    const both = await eventually(async () => (await pollOptions(arjun, pid2)).every((o) => o.chosen), 4000);
    const names = (await pollOptions(maya, pid2)).map((o) => o.voters).join('');
    await check('Arjun chooses two options and both count', seen.ok && Boolean(both), seen.shown);
    await check('Maya cannot see who voted in an anonymous poll', names === '', names);
    await tidy(maya);
    await tidy(arjun);
  });

  // ---- 5. the people picker ---------------------------------------------------------------------------
  await part('The people picker', async () => {
    await ready(maya, arjun);
    await tidy(maya);
    await tidy(arjun);
    await click(maya, 'Start a direct message');
    await needDialog(maya, 'New direct message');
    await check('Maya is shown the seven other people, not herself', (await pickerShows(maya, 7)) && !(await pickerNames(maya)).includes('Maya Fernandes'), (await pickerNames(maya)).join(', '));
    await check('Maya cannot start a conversation before choosing someone', (await enabled(maya, 'Start conversation')) === false);
    await fill(maya, 'Search people', 'sana');
    await check('Maya searches the list by name', (await pickerShows(maya, 1)) && (await pickerNames(maya))[0] === 'Sana Qureshi', (await pickerNames(maya)).join(', '));
    await fill(maya, 'Search people', 'zzz');
    await check('Maya is told when nobody matches her search', await sees(maya, 'Nobody matches "zzz".', 4000));
    await fill(maya, 'Search people', '');
    await pickerShows(maya, 7);

    await tick(maya, 'Sana Qureshi');
    await check('Maya ticks one person: the count and the button follow', (await sees(maya, '1 selected (up to 7)', 3000)) && (await enabled(maya, 'Start conversation')) === true);
    await tick(maya, 'Arjun Mehta');
    await check('Maya ticks a second person: it becomes a group conversation', (await sees(maya, '2 selected (up to 7)', 3000)) && (await hasSoon(maya, 'Start group conversation', 3000)));
    await picture(maya, '04-people-picker');
    await tick(maya, 'Arjun Mehta');
    await check('Maya unticks a person again', (await sees(maya, '1 selected (up to 7)', 3000)) && !(await isTicked(maya, 'Arjun Mehta')) && (await isTicked(maya, 'Sana Qureshi')));
    await click(maya, 'Start conversation');
    await check('Maya starts a direct conversation with the person she ticked', (await headingIs(maya, 'Sana Qureshi')) && (await inSidebar(maya, 'Sana Qureshi')), await heading(maya));
    await closeDm(maya, 'Sana Qureshi');
    await check('Maya closes the conversation she has open: it leaves her sidebar', await notInSidebar(maya, 'Sana Qureshi', 6000));
    await check('Maya is taken to #general after closing that conversation', await headingIs(maya, 'general', 6000), await heading(maya));

    await click(maya, 'Start a direct message');
    await needDialog(maya, 'New direct message');
    await tick(maya, 'Arjun Mehta');
    await tick(maya, 'Sana Qureshi');
    await click(maya, 'Start group conversation');
    const groupName = await sidebarNameWith(maya, ['Arjun', 'Sana']);
    await check('Maya opens the group with Arjun and Sana: the existing conversation is reused', groupName !== null && (await headingIs(maya, groupName)) && (await sees(maya, 'Launch checklist', 5000)), String(groupName));

    const secret = `quiet-plans-${nonce()}`;
    await openCreateChannel(maya);
    await fill(maya, 'Name', secret);
    await tick(maya, 'Private');
    await check('Maya chooses "Private" and is asked whom to add', await until(maya, () => [...document.querySelectorAll('[role="dialog"] legend')].some((l) => l.textContent.trim() === 'Add people'), 3000));
    await tick(maya, 'Arjun Mehta');
    await click(maya, 'Create channel');
    made.secret = secret;
    await check('Maya creates a private channel with the person she picked', await headingIs(maya, secret), await heading(maya));
    await check('Arjun gets the private channel in his sidebar at once', await inSidebar(arjun, secret, 6000));

    await openDetails(maya);
    await click(maya, 'Add people');
    await needDialog(maya, `Add people to #${secret}`);
    const offered = (await pickerShows(maya, 6)) ? await pickerNames(maya) : await pickerNames(maya);
    await check('Maya is offered only people who are not in the channel yet', offered.length === 6 && !offered.includes('Arjun Mehta') && !offered.includes('Maya Fernandes'), offered.join(', '));
    await tick(maya, 'Sana Qureshi');
    await click(maya, 'Add 1 person');
    await check('Maya adds one more person and the member count goes up', (await toastShown(maya, `1 person was added to #${secret}.`)) && (await hasSoon(maya, '3 members. Show members')));

    await openConversation(arjun, secret);
    await openDetails(arjun);
    await click(arjun, 'Leave channel');
    await confirm(arjun, `Leave #${secret}?`, 'Leave channel');
    // Watched from this moment on, because such a pop-up disappears again after a few seconds.
    const toldOff = toastShown(arjun, 'You are no longer a member', 3000);
    await check('Arjun leaves the private channel himself: it is gone and he is taken to #general', (await notInSidebar(arjun, secret, 6000)) && (await headingIs(arjun, 'general', 6000)) && (await hasSoon(maya, '2 members. Show members')), await heading(arjun));
    await check('Arjun, who left on his own, is not told about it as if someone had removed him', !(await toldOff), (await toldOff) ? 'a pop-up said "You are no longer a member of ..."' : '');
    await tidy(maya);
    await tidy(arjun);
  });

  // ---- 6. the admin panel -------------------------------------------------------------------------------
  await part('The admin panel', async () => {
    await ready(maya);
    await tidy(maya);
    await check('Maya, a member, has no link to the admin panel', !(await has(maya, 'Admin panel')));
    await gotoApp(maya, '/admin');
    await inWorkspace(maya);
    await check('Maya is sent away when she opens the address of the admin panel', (await until(maya, () => location.pathname.startsWith('/c/'), 8000)) && (await heading(maya)) !== 'Admin panel', await heading(maya));
    await live(maya);

    await ready(priya);
    await click(priya, 'Admin panel');
    await check('Priya, an admin, opens the admin panel on its Overview tab', (await headingIs(priya, 'Admin panel')) && (await pressed(priya, 'Overview')) === true && (await exists(priya, '[role="tabpanel"][aria-label="Overview"]')));
    const stat = (label) =>
      priya.evaluate((l) => {
        const p = [...document.querySelectorAll('[role="tabpanel"] p')].find((x) => x.textContent.trim() === l);
        return p?.nextElementSibling?.textContent.trim() ?? null;
      }, label);
    const online = await eventually(async () => (await stat('Online now')) === '3', 8000);
    await check('Priya sees the overview: eight members, three of them online, and the file storage', Boolean(online) && (await stat('Members')) === '8' && (await seesAnyCase(priya, 'File storage')) && (await sees(priya, 'Reset demo data')), `members ${await stat('Members')}, online ${await stat('Online now')}`);
    const adminToken = await priya.evaluate(() => localStorage.getItem('teamtalk.token'));
    const roleOf = async (name) => (await apiCall('GET', '/api/admin/users', adminToken)).body.users.find((u) => u.name === name)?.role;
    const login = async (email, password) => (await apiCall('POST', '/api/auth/login', null, { email, password })).status;

    // -- Members
    await click(priya, 'Members');
    const eight = await until(priya, (s) => document.querySelectorAll(s).length === 8, 8000, TABLE_ROW);
    await check('Priya opens the Members tab and sees all eight people', (await pressed(priya, 'Members')) === true && Boolean(eight), `${await count(priya, TABLE_ROW)} rows`);
    await check(
      'Priya cannot change her own role or the shared demo logins, but can change other people',
      (await fieldDisabled(priya, 'Role of Priya Raman')) && (await fieldDisabled(priya, 'Role of Maya Fernandes')) && !(await fieldDisabled(priya, 'Role of Sana Qureshi')),
    );
    await fill(priya, 'Find a member', 'rohan');
    const one = await until(priya, (s) => document.querySelectorAll(s).length === 1, 4000, TABLE_ROW);
    await fill(priya, 'Find a member', '');
    await check('Priya filters the member list by name', Boolean(one) && Boolean(await until(priya, (s) => document.querySelectorAll(s).length === 8, 4000, TABLE_ROW)));

    await choose(priya, 'Role of Sana Qureshi', 'Admin');
    const promoted = await eventually(async () => (await roleOf('Sana Qureshi')) === 'admin', 5000);
    // The page must show the new role before it is changed again, or the second change is not a change.
    await eventually(async () => (await fieldValue(priya, 'Role of Sana Qureshi')) === 'admin' && !(await fieldDisabled(priya, 'Role of Sana Qureshi')), 5000);
    await choose(priya, 'Role of Sana Qureshi', 'Member');
    const demoted = await eventually(async () => (await roleOf('Sana Qureshi')) === 'member', 5000);
    await check('Priya makes a member an admin and back again', Boolean(promoted) && Boolean(demoted), `admin ${Boolean(promoted)}, member again ${Boolean(demoted)}`);

    await click(priya, 'Add member');
    await needDialog(priya, 'Add a member');
    await click(priya, 'Create account');
    await check('Priya is told what is missing when she adds a member without a name or email', (await sees(priya, 'Enter the person’s name.', 4000)) && (await sees(priya, 'Enter a valid email address.', 2000)));
    await fill(priya, 'Name', 'Kavya Iyer');
    await fill(priya, 'Email', PEOPLE.Maya.email);
    await click(priya, 'Create account');
    await check('Priya is told when the email already belongs to an account', (await sees(priya, 'An account with this email already exists', 6000)) && (await expected('POST', /^\/api\/admin\/users$/, 409, 'Priya')) === 1);
    const email = `kavya.${nonce()}@teamtalk.example`;
    await fill(priya, 'Email', email);
    await check('Priya no longer sees that message once she types another email', await goneIn(priya, '[role="dialog"]', 'An account with this email already exists', 3000));
    await fill(priya, 'Job title', 'Support Lead');
    await click(priya, 'Create account');
    await needDialog(priya, 'Account created');
    const first = String(await textOf(priya, '[role="dialog"] code')).trim();
    await click(priya, 'Done');
    const nine = await until(priya, (s) => document.querySelectorAll(s).length === 9, 5000, TABLE_ROW);
    await check('Priya adds a member and gets a temporary password that really works', Boolean(nine) && (await tableRow(priya, 'Kavya Iyer')) !== '' && first.length >= 8 && (await login(email, first)) === 200, `${await count(priya, TABLE_ROW)} rows`);
    await picture(priya, '05-admin-members');

    await click(priya, 'Deactivate Kavya Iyer');
    await confirm(priya, 'Deactivate Kavya Iyer?', 'Deactivate');
    const off = await eventually(async () => (await tableRow(priya, 'Kavya Iyer')).includes('Deactivated'), 5000);
    await check('Priya deactivates the account and it can no longer sign in', Boolean(off) && (await login(email, first)) === 403);
    await click(priya, 'Reactivate Kavya Iyer');
    const on = await eventually(async () => !(await tableRow(priya, 'Kavya Iyer')).includes('Deactivated'), 5000);
    await check('Priya reactivates the account and it can sign in again', Boolean(on) && (await login(email, first)) === 200);

    await click(priya, 'Reset the password of Kavya Iyer');
    await confirm(priya, 'Reset the password of Kavya Iyer?', 'Reset password');
    await needDialog(priya, 'Password reset');
    const fresh = String(await textOf(priya, '[role="dialog"] code')).trim();
    await click(priya, 'Done');
    await check('Priya resets a password: the old one stops working and the new one works', fresh !== first && (await login(email, first)) === 401 && (await login(email, fresh)) === 200);

    // A person who creates their own account while Priya has the list open.
    const newcomer = { name: 'Nikhil Rao', email: `nikhil.${nonce()}@teamtalk.example`, password: randomPassword() };
    const joined = await apiCall('POST', '/api/auth/signup', null, newcomer);
    if (joined.status === 201) made.nikhil = newcomer;
    const ten = await until(priya, (s) => document.querySelectorAll(s).length === 10, 6000, TABLE_ROW);
    await check('Priya, with the Members tab open, sees a person who creates an account meanwhile', joined.status === 201 && Boolean(ten) && (await tableRow(priya, 'Nikhil Rao')) !== '', `sign-up answered ${joined.status}; ${await count(priya, TABLE_ROW)} rows`);

    // -- Channels
    await click(priya, 'Channels');
    await check(
      'Priya opens the Channels tab and sees the channels with their kind',
      (await pressed(priya, 'Channels')) === true && (await hasBox(priya, TABLE_ROW, 'general', { exact: true })) && (await tableRow(priya, 'general')).includes('Default') && (await tableRow(priya, 'office-move')).includes('Archived'),
    );
    const hidden = made.secret ? await tableRow(priya, made.secret) : '';
    await check(
      'Priya sees the private channel she is not in by name only: she can archive it but not open or export it',
      Boolean(made.secret) && hidden.includes('You are not a member') && !(await hasIn(priya, TABLE_ROW, made.secret, 'Open', { exact: true })) && !(await hasIn(priya, TABLE_ROW, made.secret, 'Export', { exact: true })) && (await hasIn(priya, TABLE_ROW, made.secret, 'Archive', { exact: true })),
      made.secret ? hidden.replace(/\s+/g, ' ') : 'no private channel was created earlier in the run',
    );

    const adminChan = `ops-desk-${nonce()}`;
    await click(priya, 'Create channel');
    await needDialog(priya, 'Create a channel');
    await fill(priya, 'Name', adminChan);
    await click(priya, 'Create channel');
    made.adminChan = adminChan;
    await check('Priya creates a channel from the admin panel and is taken to it', await headingIs(priya, adminChan), await heading(priya));
    await click(priya, 'Admin panel');
    await click(priya, 'Channels');
    await check('Priya finds the channel she just created in the Channels tab', await hasBox(priya, TABLE_ROW, adminChan, { exact: true }));

    const liveChan = `book-club-${nonce()}`;
    await tidy(maya);
    await openCreateChannel(maya);
    await fill(maya, 'Name', liveChan);
    await click(maya, 'Create channel');
    await headingIs(maya, liveChan);
    made.liveChan = liveChan;
    const appeared = await hasBox(priya, TABLE_ROW, liveChan, { exact: true, timeout: 6000 });
    await check('Priya, with the Channels tab open, sees a channel that Maya creates meanwhile', appeared, appeared ? '' : 'the list was not reloaded');
    await picture(priya, '06-admin-channels');

    await clickIn(priya, TABLE_ROW, adminChan, 'Archive', { exact: true });
    await confirm(priya, `Archive #${adminChan}?`, 'Archive channel');
    const archived = await eventually(async () => (await tableRow(priya, adminChan)).includes('Archived') && (await hasIn(priya, TABLE_ROW, adminChan, 'Restore', { exact: true })), 5000);
    await check('Priya archives a channel from the list', Boolean(archived));
    await clickIn(priya, TABLE_ROW, adminChan, 'Restore', { exact: true });
    await confirm(priya, `Restore #${adminChan}?`, 'Restore channel');
    const restored = await eventually(async () => !(await tableRow(priya, adminChan)).includes('Archived') && (await hasIn(priya, TABLE_ROW, adminChan, 'Archive', { exact: true })), 5000);
    await check('Priya restores it again', Boolean(restored));

    // -- Export history
    await clickIn(priya, TABLE_ROW, 'general', 'Export', { exact: true });
    const chosen = await eventually(async () => (await pressed(priya, 'Export history')) === true && (await fieldValue(priya, 'Channel')) !== '', 5000);
    await check('Priya presses Export on a channel and lands on the Export tab with that channel chosen', Boolean(chosen));
    const fileShown = (ending) => until(priya, (e) => { const name = document.querySelector('[role="tabpanel"] [role="status"] strong')?.textContent ?? ''; return name.endsWith(e) ? name : false; }, 20_000, ending);
    await click(priya, 'Download CSV');
    const csvName = await fileShown('.csv');
    const said = String((await textOf(priya, '[role="tabpanel"] [role="status"]')) ?? '');
    const csv = csvName ? await downloaded(stack, csvName) : null;
    const table = csv ? parseCsv(csv.toString('utf8').replace(/^\uFEFF/, '')) : [];
    const told = Number((/with ([\d,]+) message/.exec(said)?.[1] ?? '-1').replace(/,/g, ''));
    await check(
      'Priya downloads the history of #general as CSV: one row per message under the right headings',
      /^teamtalk-general-\d{4}-\d{2}-\d{2}\.csv$/.test(String(csvName)) && table.length > 1 && table[0].length === 13 && table[0][0] === 'Message ID' && table[0][8] === 'Message' && table.length - 1 === told,
      `${csvName}: ${table.length - 1} rows, the page says ${told}`,
    );
    await click(priya, 'Download PDF');
    const pdfName = await fileShown('.pdf');
    const pdf = pdfName ? await downloaded(stack, pdfName) : null;
    await check('Priya downloads the same history as a PDF', pdf !== null && pdf.subarray(0, 5).toString('latin1') === '%PDF-' && pdf.length > 2000, `${pdfName}: ${pdf ? pdf.length : 0} bytes`);
    await picture(priya, '07-admin-export');
    await choose(priya, 'Channel', 'Choose a channel');
    await click(priya, 'Download CSV');
    await check('Priya is asked to choose a channel when none is chosen', await sees(priya, 'Choose a channel to export.', 4000));
    await tidy(priya);
  });

  // ---- 7. sending later: the day shortcut buttons -----------------------------------------------------
  // TeamTalk has no week view. Its buttons that stand for days are these shortcuts in "Send later".
  await part('Sending later: the day shortcut buttons', async () => {
    await ready(maya);
    await tidy(maya);
    await openConversation(maya, 'general');
    const later = `Please book the table ${nonce()}`;
    await typeMessage(maya, later);
    await click(maya, 'Schedule this message for later');
    await needDialog(maya, 'Send later');
    await check('Maya opens "Send later" and the text she typed is carried over', (await fieldValue(maya, 'Message')) === later);
    const shortcuts = await maya.evaluate(() => [...document.querySelectorAll('[role="dialog"] button')].map((b) => b.textContent.trim()).filter((t) => /^(In 30 minutes|Today at |Tomorrow at |Monday at )/.test(t)));
    await check('Maya is offered shortcut buttons for the usual times', shortcuts.includes('In 30 minutes') && shortcuts.includes('Tomorrow at 9:00 am'), shortcuts.join(', '));
    // What a button should put into the date field, worked out with the clock of Maya's own browser.
    const local = (days, hour) =>
      maya.evaluate(
        (d, h) => {
          const date = new Date();
          date.setDate(date.getDate() + d);
          const two = (n) => String(n).padStart(2, '0');
          return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(h)}:00`;
        },
        days,
        hour,
      );
    const about = (value) =>
      maya.evaluate((v) => {
        const date = new Date(v);
        return { day: date.getDay(), hour: date.getHours(), minute: date.getMinutes(), daysAhead: (date.getTime() - Date.now()) / 86_400_000, minutesAhead: (date.getTime() - Date.now()) / 60_000 };
      }, value);

    await click(maya, 'Tomorrow at 9:00 am');
    const tomorrow = await local(1, 9);
    const setTomorrow = await eventually(async () => (await fieldValue(maya, 'Date and time')) === tomorrow, 3000);
    await check('Maya presses "Tomorrow at 9:00 am": the date field shows tomorrow at 9:00', Boolean(setTomorrow) && (await sees(maya, 'tomorrow at 9:00 am', 3000)), `${await fieldValue(maya, 'Date and time')} (expected ${tomorrow})`);
    if (shortcuts.includes('Monday at 9:00 am')) {
      await click(maya, 'Monday at 9:00 am');
      const value = await eventually(async () => {
        const v = await fieldValue(maya, 'Date and time');
        return v !== tomorrow && v;
      }, 3000);
      const info = value ? await about(value) : {};
      await check('Maya presses "Monday at 9:00 am": the date field shows the coming Monday at 9:00', info.day === 1 && info.hour === 9 && info.minute === 0 && info.daysAhead > 1 && info.daysAhead <= 7, String(value));
    } else {
      // A Sunday run must prove that Tomorrow already covers Monday, not silently skip coverage.
      const day = await maya.evaluate(() => new Date().getDay());
      const info = await about(await fieldValue(maya, 'Date and time'));
      await check('Maya is not offered a duplicate Monday shortcut when Tomorrow already means Monday', day === 0 && info.day === 1 && info.hour === 9 && info.minute === 0, `browser weekday ${day}; tomorrow weekday ${info.day}`);
    }
    if (shortcuts.includes('Today at 2:00 pm')) {
      await click(maya, 'Today at 2:00 pm');
      const today = await local(0, 14);
      const setToday = await eventually(async () => (await fieldValue(maya, 'Date and time')) === today, 3000);
      await check('Maya presses "Today at 2:00 pm": the date field shows today at 14:00', Boolean(setToday), `${await fieldValue(maya, 'Date and time')} (expected ${today})`);
    } else {
      // The app stops offering this shortcut at 13:00. Keep an assertion on evening runs too;
      // a missing morning shortcut must still fail rather than reduce the recorded check count.
      const hour = await maya.evaluate(() => new Date().getHours());
      await check('Maya is not offered Today at 2:00 pm after its 1:00 pm cutoff', hour >= 13, `browser hour ${hour}`);
    }
    await click(maya, 'In 30 minutes');
    const soon = await eventually(async () => {
      const info = await about(await fieldValue(maya, 'Date and time'));
      return info.minutesAhead > 28 && info.minutesAhead <= 30.5;
    }, 3000);
    await check('Maya presses "In 30 minutes": the date field shows half an hour from now', Boolean(soon), await fieldValue(maya, 'Date and time'));
    await picture(maya, '08-send-later');

    await click(maya, 'Schedule message');
    const told = await until(maya, () => [...document.querySelectorAll('[data-toast="success"]')].map((t) => t.innerText.replace(/\s+/g, ' ').trim())[0] || false, 6000);
    await picture(maya, '09-message-scheduled');
    await check('Maya schedules the message and is told so', Boolean(told) && (await waitQuick(maya, 'Scheduled messages', 2)) && (await draft(maya)) === '', `"${told}"; ${await quickCount(maya, 'Scheduled messages')} waiting`);
    await check('Maya is told when it will be sent in a sentence that reads properly', /^Your message will be sent in (28|29|30) min\.$/.test(String(told)), `"${told}"`);
    await click(maya, 'Scheduled messages');
    await check('Maya finds it in her list of scheduled messages, marked as waiting', (await hasBox(maya, `${PANEL} li`, later)) && String(await boxText(maya, `${PANEL} li`, later)).includes('Waiting'));
    await clickIn(maya, `${PANEL} li`, later, 'Cancel');
    await confirm(maya, 'Cancel this scheduled message?', 'Cancel message');
    await check('Maya cancels it and it is gone from the list', (await noBox(maya, `${PANEL} li`, later)) && (await waitQuick(maya, 'Scheduled messages', 1)));
    await tidy(maya);
  });

  // ---- 8. uploads and the files tab -----------------------------------------------------------------------
  await part('Uploads and the files tab', async () => {
    await ready(maya, arjun);
    await tidy(maya);
    await tidy(arjun);
    await goTo(maya, 'tech');
    await goTo(arjun, 'tech');
    const id = nonce();
    const word = nonce();
    const picName = `team-photo-${id}.png`;
    const docName = `meeting-notes-${id}.txt`;
    const docText = `Meeting notes\nThe keyword for the budget is ${word}.\nNext review on Friday.\n`;
    await attach(maya, [testFile(stack, picName, makePng(900, 600)), testFile(stack, docName, docText)]);
    const uploaded = await uploadsDone(maya, 2);
    const waiting = await attachments(maya);
    await check(
      'Maya attaches a picture and a document: both are uploaded and wait in the message box',
      uploaded && waiting.length === 2 && waiting.every((a) => !a.failed) && waiting.some((a) => a.name === picName) && waiting.some((a) => a.name === docName),
      waiting.map((a) => `${a.name}: ${a.note}`).join('; '),
    );
    const caption = `Photo and notes from the offsite ${id}`;
    await send(maya, caption);
    const mid = await messageId(arjun, caption);
    if (!mid) throw new Error('the message with the files did not arrive');
    made.doc = { id, word, name: docName, picture: picName };
    await check('Maya sends them with a message: the message box is empty again', (await absent(maya, 'main [data-pending]', 6000)) && (await attachments(maya)).length === 0 && (await draft(maya)) === '');
    await check('Arjun gets the message with the picture and the document', (await messageHas(arjun, mid, `Open picture ${picName}`, { timeout: 5000 })) && (await messageShows(arjun, mid, docName)));
    const thumb = await until(
      arjun,
      (m, n) => {
        const img = document.querySelector(`main [data-mid="${m}"] img[alt="${n}"]`);
        return img && img.complete && img.naturalWidth > 0 ? { width: img.naturalWidth, height: img.naturalHeight, shownWidth: img.width, shownHeight: img.height } : false;
      },
      8000,
      mid,
      picName,
    );
    await check('Arjun is shown a small preview of the picture, not the whole file', Boolean(thumb) && Math.max(thumb.width, thumb.height) === 640 && thumb.shownWidth === 320 && thumb.shownHeight === 213, JSON.stringify(thumb));

    await onMessage(arjun, mid, `Open picture ${picName}`);
    const viewer = `[role="dialog"][aria-label="Picture: ${picName}"]`;
    const full = await until(
      arjun,
      (sel) => {
        const img = document.querySelector(`${sel} img`);
        return img && img.complete && img.naturalWidth > 0 ? img.naturalWidth : false;
      },
      8000,
      viewer,
    );
    await check('Arjun opens the picture: the full picture is shown, with its size', full === 900 && (await seesIn(arjun, viewer, '900 × 600', 2000)), `the picture shown is ${full} wide`);
    await picture(arjun, '13-picture-viewer');
    await click(arjun, 'Close picture');
    await check('Arjun closes the picture and is back in the conversation', await absent(arjun, viewer, 3000));

    await onMessageLike(arjun, mid, docName.replace(/\./g, '\\.'));
    const got = await downloaded(stack, docName);
    await check('Arjun downloads the document and gets exactly what Maya shared', got !== null && got.toString('utf8') === docText, got ? `${got.length} bytes` : 'nothing was downloaded');

    const LIST = `${PANEL} [role="tabpanel"] li`;
    await click(maya, 'Details, members and files');
    await click(maya, 'Files');
    await check('Maya finds both in the Files tab of the channel', (await hasBox(maya, LIST, picName)) && (await hasBox(maya, LIST, docName)));
    await click(maya, 'Pictures');
    await check('Maya narrows the Files tab to pictures', (await hasBox(maya, LIST, picName)) && (await noBox(maya, LIST, docName, { timeout: 3000 })));
    await click(maya, 'Documents');
    await check('Maya narrows the Files tab to documents', (await hasBox(maya, LIST, docName)) && (await noBox(maya, LIST, picName, { timeout: 3000 })) && (await hasBox(maya, LIST, 'release-checklist.md', { timeout: 3000 })));
    await click(maya, 'All files');
    await hasBox(maya, LIST, picName);
    await picture(maya, '14-files-tab');
    await click(maya, `Show ${docName} in the conversation`);
    await check('Maya presses "show in the conversation" next to a file and is taken to its message', await exists(maya, `main [data-mid="${mid}"] .anim-flash`, 4000));
    await tidy(maya);

    const fakeName = `not-really-a-picture-${id}.png`;
    await attach(maya, [testFile(stack, fakeName, 'This is plain text, not a picture.\n')]);
    const refused = await eventually(async () => (await attachments(maya)).find((a) => a.failed), 8000);
    await check(
      'Maya attaches a text file that was renamed to .png: the server refuses it and she is told why',
      Boolean(refused) && refused.note.includes('does not look like a real .png file') && (await expected('POST', /^\/api\/channels\/\d+\/files$/, 415, 'Maya')) === 1,
      refused ? refused.note : 'no reason was shown',
    );
    await check('Maya cannot send a message that has only the refused file', (await enabled(maya, 'Send message')) === false);
    await click(maya, `Remove ${fakeName}`);
    await check('Maya removes the refused file from the message box', Boolean(await eventually(async () => (await attachments(maya)).length === 0, 3000)));

    await attach(maya, [testFile(stack, `setup-${id}.exe`, 'MZ this is not really a program')]);
    const program = await toastShown(maya, `"setup-${id}.exe" is not a supported type.`);
    await clearToasts(maya);
    await attach(maya, [testFile(stack, `huge-${id}.png`, Buffer.alloc(Math.round(5.4 * 1024 * 1024), 7))]);
    const tooBig = await toastShown(maya, 'The limit is 5.0 MB per file.');
    await clearToasts(maya);
    await attach(maya, [testFile(stack, `empty-${id}.txt`, '')]);
    const nothing = await toastShown(maya, `"empty-${id}.txt" is empty.`);
    await clearToasts(maya);
    await check(
      'Maya is told at once when a file is of a kind that cannot be shared, is over 5 MB or is empty, and none of them is attached',
      program && tooBig && nothing && (await attachments(maya)).length === 0,
      `program file: ${program}, over 5 MB: ${tooBig}, empty: ${nothing}; ${(await attachments(maya)).length} attached`,
    );
    await tidy(maya);
    await tidy(arjun);
  });

  // ---- 9. search --------------------------------------------------------------------------------------------
  await part('Search', async () => {
    await ready(maya, arjun);
    await tidy(maya);
    await tidy(arjun);
    const word = nonce();
    const inTech = `The ${word} report is ready for review`;
    const inGeneral = `Thanks, I will read the ${word} report tonight`;
    await goTo(maya, 'tech');
    await goTo(arjun, 'general');
    await send(maya, inTech);
    await send(arjun, inGeneral);
    await need(maya, inTech);
    await need(arjun, inGeneral);
    const BOX = 'Search messages and files';
    const RESULT = `${PANEL} li`;
    const says = (page, text, timeout = 6000) => seesIn(page, PANEL, text, timeout);
    /** What the search panel says right now: "2 results", "Nothing found", "Search TeamTalk", "Searching…", or the error it shows. */
    const panelSays = (page) =>
      page.evaluate((sel) => {
        const panel = document.querySelector(sel);
        if (!panel) return 'the panel is not open';
        const alert = panel.querySelector('[role="alert"]')?.textContent.trim();
        if (alert) return alert;
        const lines = [...panel.querySelectorAll('p')].filter((p) => !p.classList.contains('sr-only')).map((p) => p.textContent.replace(/\s+/g, ' ').trim());
        return lines.find((t) => /^\d+ results?$|^Nothing found$|^Search TeamTalk$|^Searching/.test(t)) ?? 'nothing';
      }, PANEL);
    /**
     * Types a search and waits until the app has asked the server for exactly that text and shows
     * the answer to it. So a result left on screen by an earlier search can never count, and when
     * something goes wrong the detail says what the page really asked for.
     */
    async function searchFor(page, text, wanted) {
      const started = Date.now();
      const asked = [];
      const isSearch = (url, method) => method === 'GET' && url.startsWith(`${API}/api/search`);
      const onRequest = (req) => {
        if (isSearch(req.url(), req.method())) asked.push(`${JSON.stringify(new URL(req.url()).searchParams.get('q') ?? '')} after ${Date.now() - started} ms`);
      };
      page.on('request', onRequest);
      const answered = page
        .waitForResponse((res) => isSearch(res.url(), res.request().method()) && (new URL(res.url()).searchParams.get('q') ?? '') === text.trim(), { timeout: 6000 })
        .then(
          (res) => res.status(),
          () => null,
        );
      await fill(page, BOX, text);
      const typed = Date.now() - started;
      const status = await answered;
      const shown = status === 200 && Boolean(await eventually(async () => (await panelSays(page)) === wanted, 3000, 40));
      page.off('request', onRequest);
      if (shown) return { ok: true, detail: '' };
      const state = await page.evaluate((label) => ({ box: document.querySelector(`input[aria-label="${label}"]`)?.value ?? null, focus: document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName ?? null }), BOX);
      return {
        ok: false,
        detail: `typed ${JSON.stringify(text)} in ${typed} ms; the page asked the server for ${asked.join(', ') || 'nothing'}; ${status === null ? 'no answer to that exact search within 6 s' : `the answer had status ${status}`}; the box holds ${JSON.stringify(state.box)}; the cursor is in "${state.focus}"; the panel says "${await panelSays(page)}"`,
      };
    }

    await maya.keyboard.down('Control');
    await maya.keyboard.press('k');
    await maya.keyboard.up('Control');
    const opened = await exists(maya, `${PANEL} input[aria-label="${BOX}"]`, 4000);
    const cursor = Boolean(await until(maya, (label) => document.activeElement?.getAttribute('aria-label') === label, 2000, BOX));
    await check('Maya presses Ctrl+K: the search opens with the cursor in the search box', opened && cursor, opened && cursor ? '' : opened ? 'the search opened, but the cursor is not in its box' : 'the search did not open');
    await click(maya, 'Messages');
    await maya.keyboard.down('Control');
    await maya.keyboard.press('k');
    await maya.keyboard.up('Control');
    await check('Maya presses Ctrl+K again while the search is open: the cursor goes back into the search box', Boolean(await until(maya, (label) => document.activeElement?.getAttribute('aria-label') === label, 2000, BOX)));

    const both = await searchFor(maya, word, '2 results');
    const marks = await maya.evaluate((sel) => [...document.querySelectorAll(`${sel} mark`)].map((m) => m.textContent.toLowerCase()), RESULT);
    await check('Maya searches for a word used in two conversations: both messages are found, with the word marked', both.ok && marks.length === 2 && marks.every((m) => m === word), both.ok ? `marked: ${marks.join(', ') || 'nothing'}` : both.detail);
    await picture(maya, '22-search');

    await choose(maya, 'In', '#tech');
    await check('Maya narrows the search to one channel', (await says(maya, '1 result')) && (await hasBox(maya, RESULT, 'report is ready for review', { timeout: 3000 })) && (await noBox(maya, RESULT, 'I will read', { timeout: 3000 })));
    await click(maya, 'Clear filters');
    await says(maya, '2 results');
    await choose(maya, 'From person', PEOPLE.Arjun.name);
    await check('Maya narrows the search to one person', (await says(maya, '1 result')) && (await hasBox(maya, RESULT, 'I will read', { timeout: 3000 })) && (await noBox(maya, RESULT, 'report is ready for review', { timeout: 3000 })));
    await click(maya, 'Clear filters');
    await says(maya, '2 results');

    const day = (offset) =>
      maya.evaluate((o) => {
        const d = new Date();
        d.setDate(d.getDate() + o);
        const two = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
      }, offset);
    await setValue(maya, 'On or after', await day(1));
    const fromTomorrow = await says(maya, 'Nothing found');
    await setValue(maya, 'On or after', await day(0));
    const fromToday = await says(maya, '2 results');
    await check('Maya filters by a start date: nothing from tomorrow on, both messages from today on', fromTomorrow && fromToday, `from tomorrow nothing: ${fromTomorrow}; from today both: ${fromToday}`);
    await setValue(maya, 'On or before', await day(-1));
    await check('Maya is told when the start date is after the end date', await says(maya, 'The start date must be on or before the end date.', 3000));
    await click(maya, 'Clear filters');
    await says(maya, '2 results');
    await setValue(maya, 'On or before', await day(-1));
    const toYesterday = await says(maya, 'Nothing found');
    await setValue(maya, 'On or before', await day(0));
    const toToday = await says(maya, '2 results');
    await check('Maya filters by an end date: the end day itself is included', toYesterday && toToday, `up to yesterday nothing: ${toYesterday}; up to today both: ${toToday}`);
    await click(maya, 'Clear filters');
    await says(maya, '2 results');

    const kinds = [
      ['words in the wrong order find nothing', `"report ${word}"`, 'Nothing found'],
      ['the first letters of the word find both', word.slice(0, 5), '2 results'],
      ['words that are not next to each other find nothing', `"${word} tonight"`, 'Nothing found'],
      ['the exact phrase finds both', `"${word} report"`, '2 results'],
    ];
    const missed = [];
    for (const [what, text, wanted] of kinds) {
      const outcome = await searchFor(maya, text, wanted);
      if (!outcome.ok) missed.push(`${what}: ${outcome.detail}`);
    }
    await check('Maya finds the messages by the first letters of the word and by an exact phrase in quotes, but not by words in another order', missed.length === 0, missed.join(' || '));

    await clickIn(maya, RESULT, 'I will read', null);
    const target = await messageId(maya, inGeneral);
    await check('Maya presses a result: she is taken to that message in its conversation', (await headingIs(maya, 'general')) && target !== null && (await exists(maya, `main [data-mid="${target}"] .anim-flash`, 4000)), await heading(maya));
    await click(maya, 'Search in this conversation');
    const preset = await until(
      maya,
      (sel) => {
        const select = document.querySelector(`${sel} label select`);
        return Boolean(select) && select.selectedOptions[0]?.textContent.trim() === '#general';
      },
      4000,
      PANEL,
    );
    await check('Maya presses "Search in this conversation": the search is set to that conversation', Boolean(preset));

    await click(maya, 'Clear filters');
    await click(maya, 'Files');
    await check('Maya switches the search to files: the filter for a person now asks who shared the file', await hasField(maya, 'Shared by'));
    if (made.doc) {
      await fill(maya, BOX, made.doc.word);
      const byContent = (await says(maya, '1 result')) && (await hasBox(maya, RESULT, made.doc.name, { timeout: 3000 }));
      await check('Maya finds a document by a word that is written inside it', byContent);
      await fill(maya, BOX, made.doc.id);
      const byName = (await says(maya, '2 results')) && (await hasBox(maya, RESULT, made.doc.name, { timeout: 3000 })) && (await hasBox(maya, RESULT, made.doc.picture, { timeout: 3000 }));
      await check('Maya finds the picture and the document by a part of their file names', byName);
    }

    await side(arjun, 'Search');
    const offered = await until(
      arjun,
      (sel) => {
        const select = document.querySelector(`${sel} label select`);
        return select ? [...select.options].map((o) => o.textContent.trim()) : false;
      },
      4000,
      PANEL,
    );
    await fill(arjun, BOX, 'onboarding');
    await until(arjun, (sel) => /\d+ results?|Nothing found/.test(document.querySelector(sel)?.innerText ?? ''), 6000, PANEL);
    const shown = String(await textOf(arjun, PANEL));
    await check(
      'Arjun cannot search a private channel he is not in: it is not offered to him and its messages are not found',
      Array.isArray(offered) && offered.includes('#general') && !offered.includes('#design-crit') && !shown.includes('design-crit') && !shown.includes('three screens instead of five'),
      Array.isArray(offered) ? `${offered.length} conversations offered` : 'the list of conversations was not shown',
    );
    await tidy(maya);
    await side(maya, 'Search');
    await fill(maya, BOX, 'onboarding');
    await choose(maya, 'In', '#design-crit');
    await check('Maya, who is in that private channel, does find its messages', await hasBox(maya, RESULT, 'three screens instead of five', { timeout: 6000 }));
    await tidy(maya);
    await tidy(arjun);
  });

  // ---- 10. announcements ------------------------------------------------------------------------------------
  await part('Announcements', async () => {
    await ready(maya, arjun, priya);
    for (const page of [maya, arjun, priya]) await tidy(page);
    await goTo(maya, 'announcements');
    await check(
      'Maya, a member, can read the announcement channel but has no message box there',
      (await sees(maya, 'Only admins can post in this channel. You can still react, or reply in a thread.', 5000)) && (await absent(maya, 'main textarea[aria-label^="Message"]', 2000)),
    );
    const mayaToken = await tokenOf(maya);
    const ids = await channelIds(mayaToken);
    const direct = await apiCall('POST', `/api/channels/${ids.announcements}/messages`, mayaToken, { body: 'A member tries to post here' });
    await check('Maya cannot post there by going around the page either: the server refuses', direct.status === 403, `the server answered ${direct.status}`);
    await waitRow(maya, 'announcements', { alert: 0 }, 6000);
    await goTo(maya, 'general');
    await goTo(arjun, 'general');
    await goTo(priya, 'announcements');

    const news = `Fire drill on Friday at 11 am ${nonce()}`;
    await send(priya, news);
    const mid = await messageId(priya, news);
    if (!mid) throw new Error('the announcement was not posted');
    const readBy = () => messageControl(priya, mid, '^Read by \\d+ of \\d+$');
    const readIs = (n, total) => eventually(async () => (await readBy()) === `Read by ${n} of ${total}`, 6000).then(Boolean);
    const start = await eventually(readBy, 5000);
    const total = start ? Number(/of (\d+)$/.exec(start)[1]) : 0;
    await check('Priya, an admin, posts an announcement and sees that nobody has read it yet', Boolean(start) && start.startsWith('Read by 0 of ') && total >= 7, String(start));
    await check('Maya, reading another channel, gets a pop-up about the announcement and a red badge on the channel', (await toastShown(maya, 'New announcement in #announcements')) && (await waitRow(maya, 'announcements', { alert: 1 }, 6000)), JSON.stringify(await sidebarRow(maya, 'announcements')));

    await goTo(maya, 'announcements');
    await check('Maya opens the channel: the announcement asks her to mark it as read, and she is not shown who has read it', (await messageHas(maya, mid, 'Mark as read', { timeout: 5000 })) && (await messageControl(maya, mid, '^Read by')) === null);
    await onMessage(maya, mid, 'Mark as read');
    await check('Maya marks it as read: her page says so and Priya sees the count go up at once', (await messageShows(maya, mid, 'You marked this as read')) && !(await messageHas(maya, mid, 'Mark as read')) && (await readIs(1, total)), String(await readBy()));
    await goTo(arjun, 'announcements');
    await onMessage(arjun, mid, 'Mark as read');
    await check('Arjun marks it as read too: Priya sees two', await readIs(2, total), String(await readBy()));

    await onMessageLike(priya, mid, '^Read by');
    await needDialog(priya, 'Who has read this announcement');
    const lists = () =>
      priya.evaluate(() => ({
        summary: document.querySelector('[role="dialog"] p')?.textContent.replace(/\s+/g, ' ').trim() ?? '',
        read: document.querySelector('[role="dialog"] section[aria-label="Read"]')?.textContent ?? '',
        unread: document.querySelector('[role="dialog"] section[aria-label="Not read yet"]')?.textContent ?? '',
      }));
    const two = await eventually(async () => {
      const l = await lists();
      return l.read.includes('Read (2)') && l;
    }, 6000);
    await check(
      'Priya opens the read list: it names the two who have read it and counts the rest',
      Boolean(two) && two.summary.startsWith(`2 of ${total} people have marked it as read`) && two.read.includes(PEOPLE.Maya.name) && two.read.includes(PEOPLE.Arjun.name) && two.unread.includes(`Not read yet (${total - 2})`),
      two ? two.summary : 'the list did not show two readers',
    );
    if (made.nikhil) {
      const token = await apiLogin(made.nikhil.email, made.nikhil.password);
      const ack = await apiCall('POST', `/api/messages/${mid}/ack`, token);
      const three = await eventually(async () => {
        const l = await lists();
        return l.read.includes('Read (3)') && l.read.includes(made.nikhil.name) && l.summary.startsWith(`3 of ${total}`);
      }, 6000);
      await check('Priya keeps the read list open while a third person confirms: the list updates by itself', ack.status === 200 && Boolean(three), `the confirmation was answered with ${ack.status}`);
    }
    await picture(priya, '15-who-has-read');
    await click(priya, 'Close');

    await onMessage(maya, mid, 'More actions');
    const offered = { thread: await hasSoon(maya, 'Reply in thread', 3000), pin: await has(maya, 'Pin to this conversation') };
    await maya.keyboard.press('Escape');
    await check('Maya may reply in a thread, but is not offered to pin a message in the announcement channel', offered.thread && !offered.pin, JSON.stringify(offered));
    await onMessage(priya, mid, 'More actions');
    await click(priya, 'Pin to this conversation');
    await check('Priya pins the announcement and Maya sees it marked as pinned', await messageShows(maya, mid, 'Pinned by Priya Raman'));
    await onMessage(maya, mid, 'Reply in thread');
    const reply = `Which exit should the third floor use ${nonce()}?`;
    await send(maya, reply, { scope: PANEL });
    await check('Maya asks a question in a thread under the announcement and Priya sees the reply', (await messageId(maya, reply, { scope: PANEL })) !== null && (await messageShows(priya, mid, '1 reply')));

    await gotoApp(maya);
    const reloaded = (await inWorkspace(maya)) && (await live(maya)) && (await headingIs(maya, 'announcements'));
    await check('Maya reloads the page: it still shows that she has marked the announcement as read', reloaded && (await messageShows(maya, mid, 'You marked this as read')) && !(await messageHas(maya, mid, 'Mark as read')), await heading(maya));
    for (const page of [maya, arjun, priya]) await tidy(page);
  });

  // ---- 11. losing the connection and getting it back -------------------------------------------------------
  await part('Reconnecting', async () => {
    await ready(maya, arjun);
    await tidy(maya);
    await tidy(arjun);
    await goTo(maya, 'general');
    await goTo(arjun, 'general');
    const line = (page) =>
      page.evaluate(() => {
        const el = document.querySelector('[data-conn]');
        return el ? { state: el.dataset.conn, text: el.innerText.replace(/\s+/g, ' ').trim() } : null;
      });
    const lineIs = (page, states, timeout) => until(page, (wanted) => wanted.includes(document.querySelector('[data-conn]')?.dataset.conn ?? ''), timeout, states).then(Boolean);
    const backAgain = (page, timeout) => until(page, () => (document.querySelector('[data-conn]')?.innerText ?? '').includes('Connected again'), timeout).then(Boolean);

    // One person's own connection drops.
    stack.tolerate = (who) => (who.startsWith('Maya') ? 'Maya is offline on purpose' : null);
    await maya.setOfflineMode(true);
    const offline = await lineIs(maya, ['offline'], 8000);
    await check('Maya loses her internet connection: a line at the top tells her that she is offline', offline && String((await line(maya))?.text).startsWith('You are offline.'), JSON.stringify(await line(maya)));
    await picture(maya, '23-offline');
    const missed = `Has everyone seen the new seating plan ${nonce()}?`;
    await send(arjun, missed);
    await need(arjun, missed);
    await check('Maya, offline, does not get the message that Arjun sends meanwhile', await staysWithout(maya, missed, 1500));
    await maya.setOfflineMode(false);
    await check('Maya is online again: TeamTalk reconnects by itself and says so', await backAgain(maya, 20_000), JSON.stringify(await line(maya)));
    await check('Maya now has the message she missed, once', (await messageId(maya, missed, { timeout: 8000 })) !== null && (await messageCount(maya, missed)) === 1);
    await connected(maya);
    stack.tolerate = null;

    // The server stops and comes back.
    stack.tolerate = 'the server is stopped on purpose';
    // Every try to reconnect opens a new live connection, so the tries can be counted.
    const tries = () => stack.sockets.filter((s) => s.who === 'Maya').length;
    const triesBefore = tries();
    await stack.stopApi();
    const lostMaya = await lineIs(maya, ['reconnecting'], 8000);
    const lostArjun = await lineIs(arjun, ['reconnecting'], 8000);
    const said = await line(maya);
    await check(
      'The server stops: Maya and Arjun are both told that the connection is lost and that TeamTalk is reconnecting',
      lostMaya && lostArjun && /Reconnecting|Waking up the server/.test(String(said?.text)) && String(said?.text).includes('Try now'),
      JSON.stringify(said),
    );
    const queued = `Written while the server was away ${nonce()}`;
    await send(maya, queued);
    const waiting = (await exists(maya, 'main [data-pending]', 4000)) && (await seesIn(maya, 'main [data-pending]', queued, 2000)) && (await seesIn(maya, 'main [data-pending]', 'Sending', 2000));
    await check('Maya writes a message meanwhile: it is kept on her page and shown as still being sent', waiting, String(await textOf(maya, 'main [data-pending]')).replace(/\s+/g, ' '));
    // After a few failed tries the line says what is probably going on: on free hosting the server sleeps.
    const explained = await until(maya, () => (document.querySelector('[data-conn]')?.innerText ?? '').includes('Waking up the server'), 20_000);
    const told = await line(maya);
    await check(
      'Maya is told, after a few tries, that the server is probably waking up, that this can take a minute and that her messages are safe',
      Boolean(explained) && String(told?.text).includes('On free hosting this can take up to a minute.') && String(told?.text).includes('Your messages are safe.') && String(told?.text).includes('Try now'),
      JSON.stringify(told),
    );
    await picture(maya, '24-reconnecting');
    // TeamTalk waits longer after each failed try (1, 2, 4, 8, then 15 seconds). After the fourth try
    // the next one is more than ten seconds away, which leaves time to bring the server back and
    // press "Try now" before TeamTalk would have tried again by itself.
    const fourTries = await eventually(() => tries() - triesBefore >= 4, 40_000, 100);
    await pause(400);
    await stack.startApi(PREVIEWS);
    previewsOn = true;
    const arjunBack = backAgain(arjun, 60_000);
    const stillWaiting = Boolean(fourTries) && (await has(maya, 'Try now'));
    if (stillWaiting) await click(maya, 'Try now');
    await check(
      'The server is back and Maya presses "Try now": she is connected again at once, without waiting for the next automatic try',
      stillWaiting && (await backAgain(maya, 4000)),
      stillWaiting ? JSON.stringify(await line(maya)) : `"Try now" was not on screen any more after ${tries() - triesBefore} tries: TeamTalk had already reconnected by itself, so the button was not tried`,
    );
    const sent = (await messageId(maya, queued, { timeout: 20_000 })) !== null && (await absent(maya, 'main [data-pending]', 10_000));
    await check('Maya does nothing more: the message that was waiting is sent by itself, once', sent && (await messageCount(maya, queued)) === 1, `${await messageCount(maya, queued)} on her page`);
    await picture(maya, '24b-after-reconnecting');
    await check('Arjun does nothing at all: TeamTalk reconnects by itself and tells him', await arjunBack, JSON.stringify(await line(arjun)));
    await check('Arjun has the message that Maya wrote while the server was away, once', (await messageId(arjun, queued, { timeout: 8000 })) !== null && (await messageCount(arjun, queued)) === 1);
    for (const page of [...stack.pages]) await connected(page);
    stack.tolerate = null;
    const after = `Good, we are all back ${nonce()}`;
    await send(arjun, after);
    await check('Maya and Arjun can talk again right away', (await messageId(maya, after, { timeout: 6000 })) !== null);
  });

  // ---- 12. link previews --------------------------------------------------------------------------------------
  // The server makes previews only in this part of the run, and the only link posted points at the
  // test website on this computer.
  await part('Link previews', async () => {
    await ready(maya, arjun);
    if (!previewsOn) await restartWithPreviews();
    await tidy(maya);
    await tidy(arjun);
    await goTo(maya, 'tech');
    await goTo(arjun, 'tech');
    const hits = stack.siteHits;
    const address = `${SITE}/release-notes-${nonce()}`;
    await send(maya, `The release notes are up: ${address}`);
    const mid = await messageId(arjun, address);
    if (!mid) throw new Error('the message with the link did not arrive');
    const previewOn = async (page) =>
      (await messageShows(page, mid, 'Release notes for version 1.4', { timeout: 12_000 })) && (await messageShows(page, mid, 'Sunbird Blog', { timeout: 2000 })) && (await messageShows(page, mid, 'Everything that changed in this release.', { timeout: 2000 }));
    await check('Maya posts a link: a preview with the title, the site and a description appears for Arjun and for her', (await previewOn(arjun)) && (await previewOn(maya)), String(await messageText(arjun, mid)).replace(/\s+/g, ' ').slice(0, 200));
    await check('The server fetched the linked page once to make that preview', stack.siteHits === hits + 1, `${stack.siteHits - hits} request(s) to the test website`);
    const link = await arjun.evaluate((m) => {
      const a = [...document.querySelectorAll(`main [data-mid="${m}"] a`)].find((x) => x.textContent.includes('Release notes for version 1.4'));
      return a ? { href: a.getAttribute('href'), target: a.target, rel: a.rel } : null;
    }, mid);
    await check(
      'Arjun sees the title as a link that opens in a new tab and does not tell the other site where he came from',
      link !== null && link.href === address && link.target === '_blank' && /noopener/.test(link.rel) && /noreferrer/.test(link.rel),
      JSON.stringify(link),
    );
    await check('Arjun does not see the message marked as edited because of the preview', !String(await messageText(arjun, mid)).includes('(edited)'));
    await picture(arjun, '25-link-preview');
    await picture(maya, '25b-link-preview-for-the-person-who-posted');
    await send(arjun, `Same link once more: ${address}`);
    const second = await messageId(maya, 'Same link once more');
    const again = second !== null && (await messageShows(maya, second, 'Release notes for version 1.4', { timeout: 12_000 }));
    await check('Arjun posts the same link again: Maya sees the preview, and the page was not fetched a second time', again && stack.siteHits === hits + 1, `${stack.siteHits - hits} request(s) to the test website in all`);
    await check('Arjun is not offered to remove the preview from a message that Maya wrote', !(await messageHas(arjun, mid, 'Remove link preview')) && (await messageHas(maya, mid, 'Remove link preview')));
    await onMessage(maya, mid, 'Remove link preview');
    await check(
      'Maya removes the preview from her message: it disappears for both of them and the link itself stays',
      (await messageLacks(arjun, mid, 'Sunbird Blog')) && (await messageLacks(maya, mid, 'Sunbird Blog')) && (await messageShows(arjun, mid, address, { timeout: 2000 })),
    );
    await tidy(maya);
    await tidy(arjun);
  });

  // ---- 13. dark mode ------------------------------------------------------------------------------------------
  await part('Dark mode', async () => {
    await ready(maya);
    await tidy(maya);
    await goTo(maya, 'general');
    const look = () =>
      maya.evaluate(() => ({
        dark: document.documentElement.classList.contains('dark'),
        page: getComputedStyle(document.body).backgroundColor,
        bar: document.querySelector('meta[name="theme-color"]')?.getAttribute('content') ?? null,
        saved: JSON.parse(localStorage.getItem('teamtalk.prefs') ?? '{}').theme ?? 'system',
      }));
    const isDark = (want, timeout = 3000) => until(maya, (w) => document.documentElement.classList.contains('dark') === w, timeout, want).then(Boolean);
    const choose1 = async (choice) => {
      await accountMenu(maya);
      await click(maya, choice);
      const ticked = await pressed(maya, choice);
      await maya.keyboard.press('Escape');
      return ticked;
    };
    const LIGHT = 'rgb(255, 255, 255)';
    const DARK = 'rgb(20, 21, 26)';

    const start = await look();
    await check('Maya starts in the light theme, like her device', !start.dark && start.page === LIGHT && start.saved === 'system', JSON.stringify(start));
    const ticked = await choose1('Dark');
    await isDark(true);
    const dark = await look();
    await check('Maya chooses "Dark" in her account menu: the whole page turns dark at once', ticked === true && dark.dark && dark.page === DARK && dark.bar === '#0f1015' && dark.saved === 'dark', JSON.stringify(dark));
    await picture(maya, '21-dark-mode');
    await gotoApp(maya);
    const early = await maya.evaluate(() => document.documentElement.classList.contains('dark'));
    const loaded = (await inWorkspace(maya)) && (await live(maya));
    const after = await look();
    await check('Maya reloads the page: it is dark from the first moment and stays dark', early && loaded && after.dark && after.page === DARK && after.saved === 'dark', `dark before the app had loaded: ${early}; ${JSON.stringify(after)}`);

    await choose1('Light');
    await isDark(false);
    await maya.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await pause(500);
    const kept = await look();
    await check('Maya chooses "Light": the page stays light even when her device switches to dark', !kept.dark && kept.page === LIGHT && kept.saved === 'light', JSON.stringify(kept));
    await choose1('Same as my device');
    const followed = await isDark(true);
    await check('Maya chooses "Same as my device": the page follows the device, which is dark now', followed && (await look()).saved === 'system', JSON.stringify(await look()));
    await maya.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
    await check('Maya\'s device goes back to light: the page follows without a reload', await isDark(false));

    await settings(maya, 'Appearance');
    const shown = await isTicked(maya, 'Same as my device');
    await tick(maya, 'Dark');
    const viaSettings = await isDark(true);
    await tick(maya, 'Same as my device');
    const backToDevice = await isDark(false);
    await check('Maya finds the same choice in Settings, under Appearance, and it works there too', shown && viaSettings && backToDevice, `shown as chosen: ${shown}; dark: ${viaSettings}; back to the device: ${backToDevice}`);
    await tidy(maya);
  });

  // ---- 14. on a phone ------------------------------------------------------------------------------------------
  await part('Phone layout', async () => {
    await ready(maya);
    const phone = await getPhone();
    const fits = async (what) => {
      const out = await sideways(phone);
      await check(`Priya (phone) sees ${what} without anything sticking out sideways`, out.length === 0, out.join(' | '));
    };
    await gotoApp(phone);
    if (await onSignIn(phone, 8000)) {
      const size = await phone.evaluate(() => ({ width: window.innerWidth, narrow: matchMedia('(max-width: 767px)').matches, touch: matchMedia('(hover: none)').matches }));
      await check('Priya (phone) gets the page at the width of her phone, not a shrunken desktop page', size.width === 390 && size.narrow && size.touch, JSON.stringify(size));
      await sees(phone, 'Try the demo', 6000);
      await fits('the sign-in page');
      await picture(phone, '16-phone-sign-in');
      await clickIn(phone, 'section[aria-labelledby="demo-title"] li', PEOPLE.Priya.name, null);
    }
    await check('Priya (phone) signs in with a tap and lands in a conversation', (await inWorkspace(phone)) && (await exists(phone, 'main [role="region"]', 8000)), await heading(phone));
    await tidy(phone);
    await goTo(phone, 'general');
    const shape = await phone.evaluate(() => {
      const main = document.querySelector('main').getBoundingClientRect();
      const box = document.querySelector('main textarea[aria-label^="Message"]')?.getBoundingClientRect();
      return { lists: document.querySelectorAll('nav[aria-label="Conversations"]').length, main: Math.round(main.width), boxBottom: box ? Math.round(box.bottom) : null, height: window.innerHeight };
    });
    await check(
      'Priya (phone) sees the conversation across the whole screen, with the message box in view and the list of conversations tucked away',
      shape.lists === 0 && shape.main === 390 && shape.boxBottom !== null && shape.boxBottom <= shape.height,
      JSON.stringify(shape),
    );
    await fits('a conversation');
    await picture(phone, '17-phone-conversation');

    await click(phone, 'Open the list of conversations');
    const drawer = await until(
      phone,
      () => {
        const box = document.querySelector('nav[aria-label="Conversations"]')?.closest('[role="dialog"]');
        if (!box) return false;
        const r = box.getBoundingClientRect();
        return { left: Math.round(r.left), right: Math.round(r.right) };
      },
      4000,
    );
    await check('Priya (phone) opens the list of conversations: it slides over the page and leaves its edge in view', Boolean(drawer) && drawer.left === 0 && drawer.right < 390, JSON.stringify(drawer));
    await fits('the list of conversations');
    await picture(phone, '18-phone-drawer');
    await openConversation(phone, 'random');
    await check('Priya (phone) taps a conversation: it opens and the list closes', (await headingIs(phone, 'random')) && (await absent(phone, 'nav[aria-label="Conversations"]', 3000)), await heading(phone));

    const hello = `Sent from my phone ${nonce()}`;
    await typeMessage(phone, hello);
    await click(phone, 'Send message');
    const mid = await messageId(phone, hello);
    if (!mid) throw new Error('the message from the phone was not sent');
    await goTo(maya, 'random');
    await check('Priya (phone) writes a message and sends it with the Send button: Maya gets it', (await messageCount(phone, hello)) === 1 && (await absent(phone, 'main [data-pending]', 5000)) && (await messageId(maya, hello)) === mid);
    const tools = await phone.evaluate((m) => [...document.querySelectorAll(`main [data-mid="${m}"] .msg-tools button`)].filter((b) => getComputedStyle(b).display !== 'none').map((b) => b.getAttribute('aria-label')), mid);
    await check('Priya (phone) sees one "More actions" button on a message, in place of the tools that need a mouse', tools.length === 1 && tools[0] === 'More actions', tools.join(', '));
    await onMessage(phone, mid, 'More actions');
    const menu = [];
    for (const item of ['Add reaction', 'Reply in thread', 'Save for later', 'Pin to this conversation', 'Edit message', 'Delete message']) if (!(await hasSoon(phone, item, 1500))) menu.push(item);
    await check('Priya (phone) finds every action for a message in that menu', menu.length === 0, menu.length ? `missing: ${menu.join(', ')}` : '');
    await fits('the menu of a message');
    await click(phone, 'Reply in thread');
    const panel = await until(
      phone,
      (sel) => {
        const aside = document.querySelector(sel);
        if (!aside) return false;
        const r = aside.getBoundingClientRect();
        return { role: aside.getAttribute('role'), left: Math.round(r.left), width: Math.round(r.width) };
      },
      4000,
      PANEL,
    );
    await check('Priya (phone) opens a thread: it covers the whole screen', Boolean(panel) && panel.role === 'dialog' && panel.left === 0 && panel.width === 390, JSON.stringify(panel));
    const reply = `And a reply from my phone ${nonce()}`;
    await send(phone, reply, { scope: PANEL });
    await check('Priya (phone) replies in the thread', (await messageId(phone, reply, { scope: PANEL })) !== null);
    await fits('a thread');
    await picture(phone, '19-phone-thread');
    await click(phone, 'Close panel');
    await check('Priya (phone) closes the thread and is back in the conversation, which now shows one reply', (await absent(phone, PANEL, 3000)) && (await messageShows(phone, mid, '1 reply')));

    await admin(phone, 'Members');
    const table = await until(
      phone,
      () => {
        const wrap = document.querySelector('[role="tabpanel"] .overflow-x-auto');
        if (!wrap || !wrap.querySelector('tbody tr')) return false;
        return { right: Math.round(wrap.getBoundingClientRect().right), inner: wrap.scrollWidth, shown: wrap.clientWidth };
      },
      8000,
    );
    await check('Priya (phone) opens the admin panel: the wide table of members scrolls inside its own box and the page does not', Boolean(table) && table.right <= 390 && table.inner > table.shown, JSON.stringify(table));
    await fits('the admin panel');
    await picture(phone, '20-phone-admin');
    await settings(phone, 'Notifications');
    const sheet = await until(
      phone,
      (sel) => {
        const el = document.querySelector(sel);
        // Measured once it has finished sliding in.
        if (!el || el.getAnimations().some((a) => a.playState === 'running')) return false;
        const r = el.getBoundingClientRect();
        return { left: Math.round(r.left), width: Math.round(r.width), top: Math.round(r.top), bottom: Math.round(r.bottom), height: window.innerHeight };
      },
      4000,
      SHEET,
    );
    await check('Priya (phone) opens the settings: they come up from the bottom, as wide as the screen', Boolean(sheet) && sheet.left === 0 && sheet.width === 390 && sheet.bottom === sheet.height && sheet.top > 0, JSON.stringify(sheet));
    await fits('the settings');
    await picture(phone, '20b-phone-settings');
    await tidy(phone);
    await tidy(maya);
  });

  // ---- 15. pop-up messages ------------------------------------------------------------------------------------
  // BUG-12: a pop-up message used to lie on the row of tabs of the admin panel.
  await part('Pop-up messages keep clear of the controls', async () => {
    const phone = await getPhone();
    await ready(priya, phone);
    for (const page of [priya, phone]) {
      await tidy(page);
      await clearToasts(page);
      // Three independently asserted returns, including mobile drawer -> Admin transitions.
      // No retry, toast-lifetime extension or dismissal before inspection: any overlap fails.
      for (let cycle = 1; cycle <= 3; cycle += 1) {
        await admin(page, 'Channels');
        await click(page, 'Create channel');
        await needDialog(page, 'Create a channel');
        const name = `quick-notes-${nonce()}`;
        await fill(page, 'Name', name);
        await click(page, 'Create channel');
        if (!(await headingIs(page, name))) throw new Error(`${page.who} could not create a channel`);
        await admin(page, 'Channels');
        await pause(350);
        const seen = await page.evaluate(() => {
          const tabs = document.querySelector('[role="tablist"][aria-label="Admin sections"]')?.getBoundingClientRect();
          return { tabsBottom: tabs ? Math.round(tabs.bottom) : null, width: window.innerWidth };
        });
        const box = await popupBox(page);
        const covers = await popupCovers(page);
        await check(
          `${page.who} creates a channel and goes straight back to the admin panel: the pop-up message is below the row of tabs and lies on no button${cycle > 1 ? ` (return ${cycle})` : ''}`,
          box !== null && seen.tabsBottom !== null && box.top >= seen.tabsBottom && box.left >= 0 && box.right <= seen.width && covers.length === 0,
          box ? `the pop-up reaches from ${box.top} to ${box.bottom}, the tabs end at ${seen.tabsBottom}; it lies on: ${covers.join(', ') || 'nothing'}` : 'the pop-up was gone before it could be looked at',
        );
        if (cycle === 1) await picture(page, page.touch ? '10b-popup-clear-of-the-tabs-phone' : '10-popup-clear-of-the-tabs');
        await clearToasts(page);
      }
      await click(page, 'Members');
      await exists(page, TABLE_ROW, 8000);
      const text = await nudge();
      const came = await toastShown(page, text, 5000);
      await pause(350);
      const onBar = await popupCovers(page);
      const bar = await page.evaluate(() => Math.round(document.querySelector('[role="tabpanel"] [data-keep-clear]')?.getBoundingClientRect().bottom ?? -1));
      const second = await popupBox(page);
      await check(
        `${page.who} gets a pop-up while on the Members tab: it stays below the search box and the "Add member" button`,
        came && second !== null && bar > 0 && second.top >= bar && onBar.length === 0,
        second ? `the pop-up starts at ${second.top}, the bar ends at ${bar}; it lies on: ${onBar.join(', ') || 'nothing'}` : 'no pop-up appeared',
      );
      await clearToasts(page);
      await click(page, 'Add member');
      await needDialog(page, 'Add a member');
      const third = await nudge();
      const cameAgain = await toastShown(page, third, 5000);
      await pause(350);
      const onDialog = await popupCovers(page);
      const place = await page.evaluate((sel) => {
        const dialog = document.querySelector(sel)?.getBoundingClientRect();
        const toast = document.querySelector('[data-toast]')?.getBoundingClientRect();
        return dialog && toast ? { dialogTop: Math.round(dialog.top), popupTop: Math.round(toast.top), popupBottom: Math.round(toast.bottom) } : null;
      }, SHEET);
      await check(
        `${page.who} gets a pop-up while a form is open: it is shown above the form and lies on none of its buttons`,
        cameAgain && place !== null && place.popupTop >= 0 && place.popupBottom <= place.dialogTop && onDialog.length === 0,
        place ? `the pop-up reaches from ${place.popupTop} to ${place.popupBottom}, the form starts at ${place.dialogTop}; it lies on: ${onDialog.join(', ') || 'nothing'}` : 'no pop-up appeared',
      );
      await picture(page, page.touch ? '10d-popup-above-a-form-phone' : '10c-popup-above-a-form');
      await clearToasts(page);
      await tidy(page);
    }
  });

  // ---- 16. accessibility and layout, screen by screen ----------------------------------------------------------
  // Every screen is opened on a desktop window and on a phone. On each one: nothing may stick out
  // sideways, axe-core runs with every rule it has on by default in the light and in the dark theme,
  // and a pop-up message is made to appear to see where it lands.
  await part('Accessibility and layout on every screen', async () => {
    const phone = await getPhone();
    await ready(priya, phone, maya);
    await followDevice(maya);
    const must = async (ok, what) => {
      if (!(await ok)) throw new Error(what);
    };
    const general = (page) => goTo(page, 'general');
    const SCREENS = [
      { name: 'a conversation', open: general },
      { name: 'a conversation with a poll', open: (page) => goTo(page, 'random') },
      { name: 'the announcement channel', open: (page) => goTo(page, 'announcements') },
      { name: 'a direct conversation', open: (page) => goTo(page, PEOPLE.Maya.name) },
      { name: 'an archived channel', open: (page) => goArchived(page, 'office-move') },
      {
        name: 'a channel that has not been joined',
        open: async (page) => {
          await side(page, 'Browse channels');
          await needDialog(page, 'Browse channels');
          await clickIn(page, '[role="dialog"] li', 'tech', 'Preview', { exact: true });
          await must(headingIs(page, 'tech'), 'the preview of #tech did not open');
        },
      },
      {
        name: 'a thread',
        open: async (page) => {
          await general(page);
          await onMessageLike(page, await need(page, 'Weekly active users for the last seven weeks'), '\\d+ repl(y|ies)');
          await must(until(page, (sel) => document.querySelectorAll(`${sel} [data-mid]`).length >= 3, 6000, PANEL), 'the thread did not open');
        },
      },
      ...['About', 'Members', 'Pinned', 'Files'].map((tab) => ({
        name: `the details of a channel: ${tab}`,
        open: async (page) => {
          await details(page, 'general');
          await click(page, tab);
          await must(exists(page, `${PANEL} [role="tabpanel"][aria-label="${tab}"]`), `the ${tab} tab did not open`);
          await pause(300);
        },
      })),
      {
        name: 'search results',
        open: async (page) => {
          await general(page);
          await side(page, 'Search');
          await fill(page, 'Search messages and files', 'welcome');
          await must(seesIn(page, PANEL, 'result', 6000), 'the search showed no results');
        },
      },
      {
        name: 'search results for files',
        open: async (page) => {
          await general(page);
          await side(page, 'Search');
          await click(page, 'Files');
          await fill(page, 'Search messages and files', 'handbook');
          await must(seesIn(page, PANEL, 'team-handbook.pdf', 6000), 'the search for files showed no results');
        },
      },
      { name: 'mentions and replies', open: async (page) => { await side(page, 'Mentions and replies'); await must(seesIn(page, PANEL, 'Unread only', 5000), 'the list did not open'); await pause(400); } },
      { name: 'saved messages', open: async (page) => { await side(page, 'Saved messages'); await must(seesIn(page, PANEL, 'Only you can see this list', 5000), 'the list did not open'); await pause(400); } },
      { name: 'scheduled messages', open: async (page) => { await side(page, 'Scheduled messages'); await must(seesIn(page, PANEL, 'Sent for you at the time you choose', 5000), 'the list did not open'); await pause(400); } },
      ...['Profile', 'Notifications', 'Appearance', 'Password'].map((tab) => ({ name: `the settings: ${tab}`, open: (page) => settings(page, tab) })),
      { name: 'the form for a new channel', open: async (page) => { await side(page, 'Add a channel'); await click(page, 'Create a channel'); await needDialog(page, 'Create a channel'); } },
      { name: 'the list of all channels', open: async (page) => { await side(page, 'Browse channels'); await needDialog(page, 'Browse channels'); } },
      { name: 'the form for a new direct message', open: async (page) => { await side(page, 'Start a direct message'); await needDialog(page, 'New direct message'); } },
      { name: 'the form for a poll', open: async (page) => { await general(page); await click(page, 'Create a poll'); await needDialog(page, 'Create a poll'); } },
      { name: 'the form for sending a message later', open: async (page) => { await general(page); await click(page, 'Schedule this message for later'); await needDialog(page, 'Send later'); } },
      {
        name: 'the profile of a person',
        open: async (page) => {
          await general(page);
          await onMessage(page, await need(page, 'Glad we finally have everything in one place'), PEOPLE.Maya.name);
          await needDialog(page, 'Profile');
        },
      },
      {
        name: 'a picture',
        open: async (page) => {
          await general(page);
          await clickLike(page, '^Open picture weekly-active-users');
          await must(
            until(page, () => {
              const img = document.querySelector('[role="dialog"][aria-label^="Picture:"] img');
              return Boolean(img && img.complete && img.naturalWidth > 0);
            }, 8000),
            'the picture did not open',
          );
        },
      },
      {
        name: 'the list of who has read an announcement',
        open: async (page) => {
          await goTo(page, 'announcements');
          await clickLike(page, '^Read by \\d+ of \\d+$');
          await needDialog(page, 'Who has read this announcement');
          await must(seesIn(page, '[role="dialog"]', 'marked it as read', 5000), 'the read list did not load');
        },
      },
      { name: 'the emoji picker', open: async (page) => { await general(page); await click(page, 'Add emoji'); await must(exists(page, '[data-popover] input[aria-label="Search emoji"]'), 'the emoji picker did not open'); } },
      {
        name: 'the menu of a message',
        open: async (page) => {
          await general(page);
          await onMessage(page, await need(page, 'Glad we finally have everything in one place'), 'More actions');
          await must(exists(page, '[data-popover][aria-label="Message actions"]'), 'the menu did not open');
        },
      },
      { name: 'the notification choices of a conversation', open: async (page) => { await general(page); await clickLike(page, '^Notifications: '); await must(exists(page, '[data-popover]'), 'the choices did not open'); } },
      { name: 'the account menu', open: async (page) => { await accountMenu(page); await must(exists(page, '[data-popover][aria-label="Account"]'), 'the account menu did not open'); } },
      { name: 'the menu for adding a channel', open: async (page) => { await side(page, 'Add a channel'); await must(exists(page, '[data-popover][aria-label="Add a channel"]'), 'the menu did not open'); } },
      {
        name: 'the emoji picker for a reaction',
        open: async (page) => {
          await general(page);
          const mid = await need(page, 'Glad we finally have everything in one place');
          if (page.touch) {
            await onMessage(page, mid, 'More actions');
            await click(page, 'Add reaction');
          } else await onMessage(page, mid, 'Add reaction');
          await must(exists(page, '[data-popover][aria-label="Choose a reaction"]'), 'the emoji picker did not open');
        },
      },
      {
        name: 'a message being edited',
        open: async (page) => {
          await general(page);
          await onMessage(page, await need(page, 'timesheets are due every Friday'), 'More actions');
          await click(page, 'Edit message');
          await must(exists(page, 'textarea[aria-label="Edit message"]'), 'the edit box did not open');
        },
      },
      {
        name: 'the question before a message is deleted',
        open: async (page) => {
          await general(page);
          await onMessage(page, await need(page, 'timesheets are due every Friday'), 'More actions');
          await click(page, 'Delete message');
          await needDialog(page, 'Delete this message?');
        },
      },
      {
        name: 'the list of people to mention',
        open: async (page) => {
          await general(page);
          await typeMessage(page, 'Hello @a', { keys: true });
          await must(exists(page, 'ul[role="listbox"][aria-label="People you can mention"]'), 'the list of people did not appear');
        },
        close: (page) => clearBox(page),
      },
      { name: 'the admin panel: Overview', open: async (page) => { await admin(page, 'Overview'); await must(sees(page, 'Reset demo data', 8000), 'the overview did not load'); } },
      { name: 'the admin panel: Members', open: async (page) => { await admin(page, 'Members'); await must(exists(page, TABLE_ROW, 8000), 'the members did not load'); } },
      { name: 'the admin panel: Channels', open: async (page) => { await admin(page, 'Channels'); await must(exists(page, TABLE_ROW, 8000), 'the channels did not load'); } },
      { name: 'the admin panel: Export history', open: async (page) => { await admin(page, 'Export history'); await must(sees(page, 'Download CSV', 8000), 'the export tab did not load'); } },
      { name: 'the form for a new member', open: async (page) => { await admin(page, 'Members'); await click(page, 'Add member'); await needDialog(page, 'Add a member'); } },
      { name: 'a conversation that is not available', open: async (page) => { await gotoApp(page, '/c/999999'); await must(sees(page, 'This conversation is not available', 12_000), 'the page did not load'); } },
    ];
    const MEMBER = [
      { name: 'the announcement channel, as a member', open: (page) => goTo(page, 'announcements') },
      { name: 'a channel with files, a code block and a poll, as a member', open: (page) => goTo(page, 'tech') },
    ];
    const VISITOR = [
      { name: 'the sign-in page', open: async (page) => { await gotoApp(page); await must(onSignIn(page), 'the sign-in page did not load'); await sees(page, 'Try the demo', 6000); } },
      {
        name: 'the form for a new account',
        open: async (page) => {
          await gotoApp(page);
          await must(onSignIn(page), 'the sign-in page did not load');
          await click(page, 'Create an account');
          await must(sees(page, 'Create your account', 4000), 'the form did not open');
        },
      },
    ];

    async function walk(page, label, screens, popups) {
      const t = { screens: screens.length, opened: 0, a11y: 0, layout: 0, popups: 0, covered: 0, rules: new Set(), light: 0, dark: 0, wrongTheme: 0 };
      await tidy(page).catch(() => undefined);
      await clearToasts(page).catch(() => undefined);
      for (const screen of screens) {
        try {
          await tidy(page);
          await screen.open(page);
          await pause(260);
        } catch (err) {
          await check(`${page.who} can open ${screen.name} for the checks (${label})`, false, String(err?.message ?? err).split('\n')[0]);
          continue;
        }
        t.opened += 1;
        const out = await sideways(page).catch((err) => [`the layout could not be measured: ${err?.message ?? err}`]);
        if (out.length > 0) {
          t.layout += 1;
          await check(`${page.who} sees ${screen.name} without anything sticking out sideways (${label})`, false, out.join(' | '));
        }
        for (let pass = 0; pass < 2; pass++) {
          if (pass === 1) await setScheme(page, (page.scheme = page.scheme === 'dark' ? 'light' : 'dark'));
          const scheme = page.scheme ?? 'light';
          // The page itself is asked which theme it shows, so that "dark" is never a second look at the light theme.
          const shows = await page.evaluate(() => (document.documentElement.classList.contains('dark') ? 'dark' : 'light')).catch(() => null);
          if (shows === scheme) t[scheme] += 1;
          else t.wrongTheme += 1;
          const found = await axeReport(page).catch((err) => ({ serious: [`axe-core could not run: ${String(err?.message ?? err).split('\n')[0]}`], lesser: [], settled: 0, dimmed: [], hidden: 0, undecided: [] }));
          auditedViews += 1;
          settledByMeasuring += found.settled;
          behindDialog.hidden += found.hidden;
          behindDialog.dimmed += found.dimmed.length;
          for (const value of found.dimmed) behindDialog.lowest = behindDialog.lowest === null ? value : Math.min(behindDialog.lowest, value);
          remember(lesser, found.lesser, `${screen.name} (${label}, ${scheme})`);
          if (found.undecided.length > 0) {
            t.open = (t.open ?? 0) + 1;
            for (const line of found.undecided) {
              const rule = line.split(':')[0];
              const entry = undecided.get(rule) ?? { where: new Set(), example: line };
              entry.where.add(`${screen.name} (${label}, ${scheme})`);
              undecided.set(rule, entry);
            }
            const fresh = found.undecided.filter((line) => !t.rules.has(`open:${line.split(':')[0]}`));
            for (const line of fresh) t.rules.add(`open:${line.split(':')[0]}`);
            if (fresh.length > 0) await check(`${page.who} meets nothing on ${screen.name} that axe-core could not decide and that measuring shows to be wrong (${label}, ${scheme})`, false, fresh.slice(0, 4).join(' || '));
          }
          if (found.serious.length > 0) {
            t.a11y += 1;
            remember(serious, found.serious, `${screen.name} (${label}, ${scheme})`);
            // One failed check, with a picture, for each kind of problem where it is first met. The
            // summary below counts every screen view, and the result lists every view by rule.
            const fresh = found.serious.filter((line) => !t.rules.has(line.split(' ')[0]));
            for (const line of fresh) t.rules.add(line.split(' ')[0]);
            if (fresh.length > 0) await check(`${page.who} meets no serious accessibility problem on ${screen.name} (${label}, ${scheme})`, false, `first met here: ${fresh.join(' || ')}`);
          }
        }
        if (popups) {
          try {
            const text = await nudge();
            if (await toastShown(page, text, 5000)) {
              t.popups += 1;
              await pause(350);
              const covers = await popupCovers(page);
              const box = await popupBox(page);
              const size = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
              const inside = box !== null && box.left >= 0 && box.right <= size.width && box.top >= 0 && box.bottom <= size.height;
              if (covers.length > 0 || !inside) {
                t.covered += 1;
                await check(
                  `${page.who} gets a pop-up message while on ${screen.name}: it lies on no header, row of tabs or tool bar and stays on the screen (${label})`,
                  false,
                  `${box ? `the pop-up reaches from ${box.left},${box.top} to ${box.right},${box.bottom}` : 'the pop-up was gone'}; it lies on: ${covers.join(', ') || 'nothing'}`,
                );
              }
            }
          } catch {
            // counted below: fewer pop-ups shown than screens opened
          }
          await clearToasts(page).catch(() => undefined);
        }
        if (screen.close) await screen.close(page).catch(() => undefined);
      }
      if (page.scheme === 'dark') await setScheme(page, (page.scheme = 'light'));
      await tidy(page).catch(() => undefined);
      await check(`${page.who} gets every screen open for the checks (${label})`, t.opened === t.screens, `${t.opened} of ${t.screens} screens`);
      await check(
        `${page.who} meets no serious or critical accessibility problem on any screen, in the light or in the dark theme (${label})`,
        t.a11y === 0 && (t.open ?? 0) === 0 && t.opened > 0 && t.wrongTheme === 0 && t.light === t.opened && t.dark === t.opened,
        `${t.opened} screens: ${t.light} looked at in the light theme and ${t.dark} in the dark theme, with every default rule of axe-core; ${t.a11y} screen view(s) with a problem, ${t.open ?? 0} with something left undecided${t.wrongTheme ? `; ${t.wrongTheme} time(s) the page did not show the theme that was asked for` : ''}`,
      );
      await check(`${page.who} sees nothing sticking out sideways on any screen (${label})`, t.layout === 0 && t.opened > 0, `${t.opened} screens; ${t.layout} with something sticking out`);
      if (popups) {
        await check(
          `${page.who} gets a pop-up message on every screen and it never lies on a header, a row of tabs or a tool bar (${label})`,
          t.popups === t.opened && t.covered === 0,
          `a pop-up was shown on ${t.popups} of ${t.opened} screens; ${t.covered} time(s) it lay on something`,
        );
      }
    }

    await walk(priya, 'desktop', SCREENS, true);
    await walk(phone, 'phone', SCREENS, true);
    await walk(maya, 'desktop', MEMBER, false);
    for (const [who, options, label] of [
      ['Visitor', {}, 'desktop'],
      ['Visitor (phone)', PHONE, 'phone'],
    ]) {
      const visitor = await openBrowser(stack, who, options);
      await walk(visitor, label, VISITOR, false);
      await closeBrowser(stack, visitor);
    }
  });

  // ---- 17. what happened behind the scenes ---------------------------------------------------------------
  await part('Behind the scenes', async () => {
    const errors = stack.problems.filter((p) => !p.tolerated);
    await check('No page reported an error while the tests ran', errors.length === 0, errors.slice(0, 6).map((p) => `${p.who}: ${p.kind}: ${p.text.split('\n')[0].slice(0, 160)}`).join(' | '));
    const refused = stack.apiErrors.filter((e) => !e.expected && !e.tolerated);
    await check('The server refused nothing except what the tests asked for on purpose', refused.length === 0, refused.slice(0, 8).map((e) => `${e.who}: ${e.status} ${e.method} ${e.path}`).join(' | '));
    await check('No page asked for anything outside this computer', stack.outside.length === 0, stack.outside.slice(0, 5).map((o) => `${o.who}: ${o.url}`).join(' | '));
    const sockets = [...new Set(stack.sockets.map((s) => s.url))];
    await check('Every live connection went to the test server', sockets.length === 1 && sockets[0] === `${API.replace('http', 'ws')}/ws`, sockets.join(', '));
    const guard = stack.guard();
    await check('The server process could reach only this computer and tried nothing else', guard.loaded >= 1 && guard.blocked.length === 0, `guard loaded ${guard.loaded} time(s), ${guard.blocked.length} attempt(s) blocked`);
    await check('No pop-up message lay on top of a button that was needed', stack.covered.length === 0, [...new Set(stack.covered)].slice(0, 8).join(' | '));
    await check('No pop-up message lay on a header, a row of tabs or a tool bar at any moment something was pressed', stack.coveredChrome.length === 0, [...new Set(stack.coveredChrome)].slice(0, 8).join(' | '));
    const logged = stack
      .serverLog()
      .split('\n')
      .filter((l) => /^\[error\]|unhandled rejection|\[ws\] message failed|could not be sent|could not start/.test(l));
    await check('The server logged no errors', logged.length === 0, logged.slice(0, 5).join(' | '));
  });
} catch (err) {
  await check('The test run got to the end', false, String(err?.stack ?? err).split('\n').slice(0, 3).join(' / '));
} finally {
  left = await stack.stop();
}
await check('Everything the tests started was stopped again', left.length === 0, left.join(', '));

// ---- the result -----------------------------------------------------------------------------------------
const failed = results.filter((r) => !r.pass);
console.log(`\n== Result  [${istNow()}]`);
console.log(`${results.length} checks: ${results.length - failed.length} passed, ${failed.length} failed, in ${elapsed()} s`);
for (const f of failed) console.log(`  FAILED  [${f.section}] ${f.name}${f.detail ? `  (${f.detail})` : ''}`);
const expectedErrors = stack.apiErrors.filter((e) => e.expected).length;
console.log(`Error answers caused on purpose: ${expectedErrors}. Pictures of failures: ${failed.some((f) => f.shots.length) ? `reports/screenshots/${scratchRun ? 'scratch' : 'bugs'}/${folder}/` : 'none'}`);
const findings = (map) => [...map].map(([rule, entry]) => ({ rule, views: [...entry.where], example: entry.example }));
if (auditedViews > 0) {
  console.log(`Accessibility: ${auditedViews} screen views checked with axe-core, every default rule on. Serious or critical: ${serious.size} rule(s). Smaller (moderate or minor, listed, not counted as failures): ${lesser.size} rule(s).`);
  for (const f of findings(serious)) console.log(`  serious  ${f.rule} on ${f.views.length} view(s), first on ${f.views[0]}: ${f.example}`);
  for (const f of findings(lesser)) console.log(`  smaller  ${f.rule} on ${f.views.length} view(s), first on ${f.views[0]}: ${f.example}`);
  console.log(`  Left undecided by axe-core (its "needs review" list) and then measured on the page: ${settledByMeasuring} item(s) found fine, ${undecided.size} kind(s) not fine.`);
  console.log(
    `  Not judged: ${behindDialog.dimmed} text(s) behind the dimmed layer of an open dialog (out of use while it is open; lowest contrast while dimmed ${behindDialog.lowest === null ? 'n/a' : `${behindDialog.lowest.toFixed(2)} to 1`}) and ${behindDialog.hidden} fully covered. The same texts are judged on the screens where they are in use.`,
  );
  for (const f of findings(undecided)) console.log(`  not fine  ${f.rule} on ${f.views.length} view(s), first on ${f.views[0]}: ${f.example.slice(0, 260)}`);
}

const runs = path.join(root, '.tmp', 'e2e-runs');
fs.mkdirSync(runs, { recursive: true });
fs.writeFileSync(path.join(runs, `${runId}.txt`), `${output.join('\n')}\n`);
// A real run with failures keeps its full output next to the pictures, as evidence for the bug log.
if (!scratchRun && failed.length > 0) {
  fs.mkdirSync(shotDir, { recursive: true });
  fs.writeFileSync(path.join(shotDir, 'run-output.txt'), `${output.join('\n')}\n`);
  // The server's own log of this run is kept too: the next run starts a new one. It holds one line
  // per request (method, path without its query, status, time taken) and the start-up lines.
  try {
    fs.writeFileSync(path.join(shotDir, 'server-log.txt'), stack.serverLog());
  } catch {
    // the pictures and the output are the main evidence
  }
}
if (!scratchRun) {
  fs.writeFileSync(
    path.join(root, 'reports', 'e2e-results.json'),
    `${JSON.stringify({ runId, finished: istNow(), seconds: elapsed(), passed: results.length - failed.length, failed: failed.length, accessibility: { screenViews: auditedViews, serious: findings(serious), smaller: findings(lesser), needsReviewSettledByMeasuring: settledByMeasuring, needsReviewNotFine: findings(undecided), notJudgedBehindAnOpenDialog: behindDialog }, checks: results }, null, 2)}\n`,
  );
}
process.exit(failed.length > 0 ? 1 : 0);
