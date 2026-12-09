// Pure/SSR/request-race coverage only. Browser, media devices and real-DB authorization are NOT
// exercised here; the parent runs those regressions separately. All fixtures are synthetic.
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../src/lib/api.ts';
import { createScopedRead, readCallHistoryPage } from '../src/lib/workspace-requests.ts';
import { emitWorkspaceAccessEvent, onWorkspaceAccessEvent } from '../src/lib/workspace-events.ts';
import { announcementChannels, callDirection, callHistoryReason, callHistoryStatus, canReadWorkspaceChannel, canShowCallHistory, mergeCallHistory, META_AI_URL, recordedCallDuration, recordedCallSeconds, refreshesCallHistory, searchContinuation, workspaceReadScope } from '../src/lib/workspace-sections.ts';
import { AnnouncementChannels, CallHistoryList, CallsPage, MetaAiDisclosure, MetaAiPage, UpdatesPage } from '../src/components/WorkspaceSections.tsx';
import { Sidebar } from '../src/components/Sidebar.tsx';
import { SidePanel } from '../src/components/panels.tsx';
import { ModalHost } from '../src/components/modals.tsx';
import { useApp } from '../src/store/store.ts';
import type { CallDto, CallHistoryDto, CallHistoryResponse, CallState, ChannelDto, MeDto, MembershipDto, ServerEvent } from '../src/types.ts';

// SSR normally reads Zustand's initial snapshot. Use the current fixture for presentation tests;
// keep its actual getState/subscribe methods for the request guard. No fake browser is installed.
vi.mock('../src/store/store.ts', async (original) => {
  const actual = await original<typeof import('../src/store/store.ts')>();
  return { ...actual, useApp: Object.assign(<T>(selector: (state: ReturnType<typeof actual.useApp.getState>) => T) => selector(actual.useApp.getState()), actual.useApp) };
});
vi.mock('../src/components/ui.tsx', async (original) => ({
  ...await original<typeof import('../src/components/ui.tsx')>(), useMedia: () => true,
}));

const createdAt = '2026-12-07T06:00:00.000Z';
const startedAt = '2026-12-07T06:00:03.000Z';
const endedAt = '2026-12-07T06:01:06.000Z';
const callId = '00000000-0000-4000-8000-000000000101';
function person(id = 1, patch: Partial<MeDto> = {}): MeDto {
  return { id, name: `Fixture Person ${id}`, handle: `fixture-${id}`, title: '', role: 'member', avatarColor: 0,
    isActive: true, isDemo: false, lastSeenAt: null, email: `fixture-${id}@example.test`,
    settings: { notifyMode: 'all', dndEnabled: false, dndStart: 1320, dndEnd: 480 }, ...patch };
}
function channel(patch: Partial<ChannelDto> = {}): ChannelDto {
  return { id: 7, kind: 'dm', name: null, visibility: 'private', isAnnouncement: false, isDefault: false,
    description: '', topic: '', createdBy: 1, createdAt, archivedAt: null, memberCount: 2, memberIds: [1, 2], lastMessageAt: null, ...patch };
}
function membership(channelId = 7, patch: Partial<MembershipDto> = {}): MembershipDto {
  return { channelId, notify: 'default', lastReadId: 0, unread: 0, mentions: 0, hidden: false, joinedAt: createdAt, ...patch };
}
function call(patch: Partial<CallHistoryDto> = {}): CallHistoryDto {
  return { id: callId, channelId: 7, callerId: 1, calleeId: 2, kind: 'voice', state: 'ended', createdAt,
    answeredAt: '2026-12-07T06:00:01.000Z', startedAt, endedAt, reason: 'hangup', ...patch };
}
function access(): Parameters<typeof workspaceReadScope>[0] {
  return { me: person(), token: 'synthetic-owner-a', phase: 'ready', conn: 'online', rev: { sync: 0 },
    users: { 1: person(), 2: person(2) }, channels: { 7: channel() }, memberships: { 7: membership() } };
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const render = (node: ReactNode, path = '/') => renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [path] }, node));
const initial = useApp.getState();
beforeEach(() => { useApp.setState({ ...initial, ...access(), phase: 'ready', conn: 'online', rev: initial.rev, activeChannelId: 7 }); });
afterEach(() => { vi.restoreAllMocks(); useApp.setState(initial, true); });

describe('reuse-existing navigation and search presentation', () => {
  it('keeps the screenshot entrypoints plus every legacy quick link and real channel/DM behavior', () => {
    useApp.setState({ me: person(1, { role: 'admin' }), channels: { 7: channel(), 9: channel({ id: 9, kind: 'channel', name: 'fixture-news', visibility: 'public', memberIds: null, isAnnouncement: true }) }, memberships: { 7: membership(), 9: membership(9) } });
    const html = render(createElement(Sidebar), '/c/7');
    for (const label of ['Chats', 'Updates', 'Communities', 'Calls', 'Media', 'Meta AI', 'More', 'Search', 'Mentions and replies', 'Saved messages', 'Scheduled messages', 'Meetings', 'Task Management', 'Admin panel', 'Browse channels', 'Start a direct message', 'Add a channel']) expect(html).toContain(label);
    for (const path of ['/', '/updates', '/calls', '/meta-ai', '/tasks', '/admin', '/c/7', '/c/9']) expect(html).toContain(`href="${path}"`);
    expect(html).toContain('aria-label="Close the conversation with Fixture Person 2"');
    expect(html).toContain('aria-label="Conversations"');
    expect(html).toContain('Browse existing channels');
    expect(html).not.toContain('href="#"');
  });
  it('preserves the actual conversation as the only current-page link in Chats', () => {
    const html = render(createElement(Sidebar), '/c/7');
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toMatch(/<a[^>]+aria-current="page"[^>]+href="\/c\/7"/);
    expect(html).not.toContain('Admin panel');
  });
  it('does not add fabricated counts to the new primary navigation', () => {
    const html = render(createElement(Sidebar));
    const primary = html.split('aria-label="Workspace sections"')[1]!.split('</ul>')[0]!;
    expect(primary).not.toMatch(/unread|tabular-nums|bg-badge/);
  });
  it('retains the original Search label, initial Messages mode, filters and prompt', () => {
    useApp.setState({ panel: { kind: 'search' } });
    const html = render(createElement(SidePanel));
    expect(html).toContain('aria-label="Search messages and files"');
    expect(html).toContain('Search TeamTalk');
    expect(html).toMatch(/aria-pressed="true"[^>]*>Messages<\/button>/);
    expect(html).toContain('From person');
    expect(html).toContain('On or after');
    expect(html).toContain('On or before');
    expect(html).not.toContain('Find shared files');
  });
  it('opens Media in files-only search with an honest blank-query prompt', () => {
    useApp.setState({ panel: { kind: 'search', initialType: 'files' } });
    const get = vi.spyOn(api, 'get');
    const html = render(createElement(SidePanel));
    expect(html).toContain('Shared file search · current access only');
    expect(html).toContain('aria-label="Search shared files"');
    expect(html).toContain('Shared by');
    expect(html).toContain('does not browse all files with a blank search');
    expect(html).not.toMatch(/>Messages<\/button>/);
    expect(get).not.toHaveBeenCalled(); // SSR/prompt only, not a browser assertion.
  });
  it('keeps the Saved messages heading and privacy subtitle when adding the Starred alias', () => {
    useApp.setState({ panel: { kind: 'saved' } });
    const html = render(createElement(SidePanel));
    expect(html).toContain('Saved messages');
    expect(html).toContain('Only you can see this list');
    expect(html).toContain('Starred is a shortcut to this same saved-message list.');
  });
  it.each([UpdatesPage, CallsPage, MetaAiPage])('retains a mobile drawer opener and keyboard-focusable content on %s', (Page) => {
    const html = render(createElement(Page));
    expect(html).toContain('aria-label="Open the list of conversations"');
    expect(html).toMatch(/role="region" aria-label="[^"]+" tabindex="0"/);
    expect(html).toContain('min-h-11');
  });
  it('wires More/Starred and Communities to the existing saved and browse hosts, not new systems', () => {
    // Wiring check supplements SSR; actual clicks/keyboard focus are the parent's browser tests.
    const source = readFileSync(new URL('../src/components/Sidebar.tsx', import.meta.url), 'utf8');
    expect(source).toMatch(/label="Communities"[^\n]+openModal\(\{ kind: 'browse' \}\)/);
    expect(source).toMatch(/setMoreMenu\(null\); setPanel\(\{ kind: 'saved' \}\); onNavigate\(\)/);
    expect(source).toContain('>Starred');
    expect(source).toContain('label="Saved messages"');
  });
});

describe('Updates is announcement-channel browsing', () => {
  it('excludes normal channels, DMs and inaccessible private announcements', () => {
    const state = access();
    state.channels = {
      7: channel({ isAnnouncement: true }),
      8: channel({ id: 8, kind: 'channel', name: 'private-no-access', isAnnouncement: true, memberIds: null }),
      9: channel({ id: 9, kind: 'channel', name: 'news', visibility: 'public', isAnnouncement: true, memberIds: null }),
      10: channel({ id: 10, kind: 'channel', name: 'ordinary', visibility: 'public', memberIds: null }),
      11: channel({ id: 11, kind: 'channel', name: 'joined-news', isAnnouncement: true, memberIds: null }),
    };
    state.memberships[11] = membership(11);
    expect(announcementChannels(state).map(item => item.id)).toEqual([11, 9]);
    state.me = person(1, { role: 'admin' });
    expect(announcementChannels(state).map(item => item.id)).not.toContain(8);
  });
  it('includes archived announcements only on request and retains actual conversation links', () => {
    const archived = channel({ id: 9, kind: 'channel', name: 'old-news', visibility: 'public', isAnnouncement: true, memberIds: null, archivedAt: endedAt });
    const state = { channels: { 9: archived }, memberships: {} };
    expect(announcementChannels(state)).toEqual([]);
    const html = render(createElement(AnnouncementChannels, { channels: announcementChannels(state, true), memberships: {} }));
    expect(html).toContain('href="/c/9"');
    expect(html).toContain('Archived · read-only');
    expect(html).not.toMatch(/>Join<|>Post status</);
  });
  it('escapes real channel metadata rather than constructing announcement posts', () => {
    const html = render(createElement(AnnouncementChannels, { channels: [channel({ kind: 'channel', name: '<news>', description: '<b>Fixture description</b>', isAnnouncement: true })], memberships: { 7: membership() } }));
    expect(html).toContain('&lt;news&gt;');
    expect(html).toContain('&lt;b&gt;Fixture description&lt;/b&gt;');
    expect(html).not.toContain('<b>Fixture description</b>');
  });
  it('uses public-or-member read rules without a role override', () => {
    expect(canReadWorkspaceChannel(channel(), {})).toBe(false);
    expect(canReadWorkspaceChannel(channel(), { 7: membership() })).toBe(true);
    expect(canReadWorkspaceChannel(channel({ kind: 'channel', visibility: 'public' }), {})).toBe(true);
    expect(canReadWorkspaceChannel(channel({ visibility: 'public' }), {})).toBe(false);
  });
});

describe('bounded Search and Media continuation', () => {
  it('keeps the last allowed page but never offers a request beyond the shared server offset cap', () => {
    expect(searchContinuation(20, 2073, true)).toBe('more');
    expect(searchContinuation(2000, 2073, true)).toBe('more');
    expect(searchContinuation(2020, 2073, false)).toBe('limited');
    expect(searchContinuation(2020, 2073, true)).toBe('limited');
    expect(searchContinuation(2020, 2020, false)).toBe('complete');
    expect(searchContinuation(0, 0, false)).toBe('complete');
  });
});

describe('picture access after a workspace change', () => {
  const picture = { id: 99, channelId: 7, messageId: 8, uploaderId: 2, name: 'private-preview-fixture.png', ext: 'png', mime: 'image/png', kind: 'image' as const, size: 64, width: 1, height: 1, hasThumb: true, createdAt };
  it.each(['removed-membership', 'removed-channel', 'inactive-account'])('does not render a retained image modal after %s', (condition) => {
    const state = access();
    if (condition === 'removed-membership') state.memberships = {};
    if (condition === 'removed-channel') state.channels = {};
    if (condition === 'inactive-account') state.me = person(1, { isActive: false });
    useApp.setState({ ...state, phase: 'ready', conn: 'online', rev: initial.rev, modal: { kind: 'image', file: picture } });
    const html = render(createElement(ModalHost));
    expect(html.includes(picture.name)).toBe(false);
    expect(html.includes('<img')).toBe(false);
  });
  it('still renders an authorized private or readable public image', () => {
    useApp.setState({ modal: { kind: 'image', file: picture } });
    expect(render(createElement(ModalHost)).includes(picture.name)).toBe(true);
    useApp.setState({ channels: { 7: channel({ kind: 'channel', visibility: 'public' }) }, memberships: {} });
    expect(render(createElement(ModalHost)).includes(picture.name)).toBe(true);
  });
});

describe('call history identity, state, duration and pagination', () => {
  it('derives incoming/outgoing only for the current participant', () => {
    expect(callDirection(call(), 1)).toBe('Outgoing');
    expect(callDirection(call(), 2)).toBe('Incoming');
    expect(callDirection(call(), 3)).toBeNull();
  });
  it('requires current active two-person DM membership even for an admin', () => {
    const state = access();
    expect(canShowCallHistory(call(), state)).toBe(true);
    state.me = person(3, { role: 'admin' });
    expect(canShowCallHistory(call(), state)).toBe(false);
    state.me = person(1, { role: 'admin' }); state.memberships = {};
    expect(canShowCallHistory(call(), state)).toBe(false);
  });
  it.each(['inactive-peer', 'unknown-peer', 'inactive-self', 'archived', 'group', 'missing-member', 'wrong-pair', 'duplicate-pair'])("hides records after %s", (condition) => {
    const state = access();
    if (condition === 'inactive-peer') state.users[2] = person(2, { isActive: false });
    if (condition === 'unknown-peer') delete state.users[2];
    if (condition === 'inactive-self') state.me = person(1, { isActive: false });
    if (condition === 'archived') state.channels[7] = channel({ archivedAt: endedAt });
    if (condition === 'group') state.channels[7] = channel({ kind: 'group' });
    if (condition === 'missing-member') state.channels[7] = channel({ memberCount: 1, memberIds: [1] });
    if (condition === 'wrong-pair') state.channels[7] = channel({ memberIds: [1, 3] });
    if (condition === 'duplicate-pair') state.channels[7] = channel({ memberIds: [1, 1] });
    expect(canShowCallHistory(call(), state)).toBe(false);
  });
  it('does not mistake closing a DM for leaving it', () => {
    const state = access(); state.memberships[7] = membership(7, { hidden: true });
    expect(canShowCallHistory(call(), state)).toBe(true);
  });
  it('does not hide a freshly server-authorized history row solely because an empty DM is not locally indexed', () => {
    const state = access(); state.channels = {}; state.memberships = {};
    expect(canShowCallHistory(call(), state)).toBe(true);
    state.me = person(3, { role: 'admin' });
    expect(canShowCallHistory(call(), state)).toBe(false);
  });
  it('invalidates history on an access event even when the local index and owner scope did not change', async () => {
    const reader = createScopedRead<CallHistoryDto[]>(() => 'same-owner-and-incomplete-local-index');
    await reader.run('history', async () => [call()]);
    const next = deferred<CallHistoryDto[]>();
    let flight: Promise<void> | undefined;
    const remove = onWorkspaceAccessEvent(() => { flight = reader.run('history', () => next.promise); });
    try {
      emitWorkspaceAccessEvent({ t: 'channel.left', channelId: 7 });
      expect(reader.getSnapshot().data).toBeNull();
      expect(reader.getSnapshot().loading).toBe(true);
      next.resolve([]); await flight;
      expect(reader.getSnapshot().data).toEqual([]);
    } finally { remove(); reader.clear(); }
  });
  it('uses current participant eligibility after reactivation, not a stale active-member count', () => {
    const state = access();
    state.channels[7] = channel({ memberCount: 1 });
    state.users[2] = person(2, { isActive: false });
    expect(canShowCallHistory(call(), state)).toBe(false);
    state.users[2] = person(2, { isActive: true });
    expect(canShowCallHistory(call(), state)).toBe(true);
  });
  it.each<CallState>(['ringing', 'connecting', 'active', 'ended', 'declined', 'missed', 'failed'])('labels stored %s state without reconstructing a success', (state) => {
    expect(callHistoryStatus(call({ state }), 2)).not.toBe('Unknown status');
  });
  it('distinguishes an outgoing unanswered call from an incoming missed call', () => {
    expect(callHistoryStatus(call({ state: 'missed' }), 1)).toBe('No answer');
    expect(callHistoryStatus(call({ state: 'missed' }), 2)).toBe('Missed call');
    expect(callHistoryStatus(call({ state: 'constructor' as CallState }), 1)).toBe('Unknown status');
  });
  it('measures only stored media-start/end, not ringing or answered time', () => {
    expect(recordedCallSeconds(call())).toBe(63);
    expect(recordedCallDuration(call())).toBe('1m 3s');
    expect(recordedCallDuration(call({ endedAt: startedAt }))).toBe('0s');
    expect(recordedCallDuration(call({ endedAt: '2026-12-07T07:02:08.000Z' }))).toBe('1h 2m 5s');
  });
  it.each([
    { startedAt: null }, { endedAt: null, state: 'active' }, { startedAt: 'invalid-time' },
    { endedAt: 'invalid-time' }, { endedAt: createdAt }, { startedAt: null, endedAt: null, state: 'missed' },
  ] satisfies Partial<CallHistoryDto>[])('does not estimate missing/invalid timing %o', (patch) => {
    expect(recordedCallSeconds(call(patch))).toBeNull();
    expect(recordedCallDuration(call(patch))).toBe('Not recorded');
  });
  it('limits reason display to known fixed labels', () => {
    expect(callHistoryReason('media_failed')).toBe('Media connection failed');
    for (const reason of [null, 'constructor', '<script>fixture</script>', 'unexpected-fixture-string']) expect(callHistoryReason(reason)).toBeNull();
  });
  it('merges overlapping cursor pages once, newest first, with updated stored state', () => {
    const first = [call({ id: 'b', state: 'active', endedAt: null }), call({ id: 'a' })];
    const next = [call({ id: 'b' }), call({ id: 'c', createdAt: '2026-12-06T06:00:00.000Z' })];
    const result = mergeCallHistory(first, next);
    expect(result.map(item => item.id)).toEqual(['b', 'a', 'c']);
    expect(result[0]?.state).toBe('ended');
    expect(first[0]?.state).toBe('active');
    expect(next.map(item => item.id)).toEqual(['b', 'c']);
  });
  it('passes opaque cursors unchanged to a bounded GET, with cancellation', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({ calls: [], nextCursor: null });
    const controller = new AbortController(), cursor = 'opaque/fixture+cursor==?not-a-number';
    await readCallHistoryPage(controller.signal, cursor);
    expect(get).toHaveBeenCalledExactlyOnceWith('/api/calls/history', { limit: 25, before: cursor }, { signal: controller.signal });
  });
  it('uses call.updated only as invalidation, never call.signal payloads', () => {
    const live: CallDto = { ...call(), callerClientId: 'synthetic-tab', calleeClientId: null, meetingId: null, expiresAt: endedAt };
    expect(refreshesCallHistory({ t: 'call.updated', call: live }, 1)).toBe(true);
    expect(refreshesCallHistory({ t: 'call.updated', call: live }, 3)).toBe(false);
    const signal: ServerEvent = { t: 'call.signal', callId, fromUserId: 2, fromClientId: 'synthetic-peer-tab', toClientId: 'synthetic-tab', payload: { type: 'offer', sdp: 'synthetic-do-not-render' } };
    expect(refreshesCallHistory(signal, 1)).toBe(false);
  });
});

describe('call history safe rendering', () => {
  it('renders actual direction, state, time, duration and conversation without media actions', () => {
    const html = render(createElement(CallHistoryList, { calls: [call()], meId: 1, users: { 2: person(2) } }));
    for (const text of ['Outgoing', 'Voice call', 'Ended', '1m 3s', 'Open conversation']) expect(html).toContain(text);
    expect(html).toContain(`dateTime="${createdAt}"`);
    expect(html).toContain('href="/c/7"');
    expect(html).not.toMatch(/<(?:video|audio)\b|Start voice call|Start video call/);
  });
  it('escapes names and does not render unknown times, reason strings or accidental secret fields', () => {
    const extra = { ...call({ createdAt: 'invalid-time-fixture', reason: 'unapproved-fixture-reason' }), callerClientId: 'synthetic-client-marker', sessionId: 'synthetic-session-marker', sdp: 'synthetic-signal-marker' };
    const html = render(createElement(CallHistoryList, { calls: [extra], meId: 1, users: { 2: person(2, { name: '<Fixture & teammate>' }) } }));
    expect(html).toContain('&lt;Fixture &amp; teammate&gt;');
    expect(html).toContain('Time unavailable');
    for (const value of ['invalid-time-fixture', 'unapproved-fixture-reason', 'synthetic-client-marker', 'synthetic-session-marker', 'synthetic-signal-marker']) expect(html).not.toContain(value);
  });
  it('does not render another account’s call even if passed to the presentation component', () => {
    const html = render(createElement(CallHistoryList, { calls: [call()], meId: 3, users: { 2: person(2) } }));
    expect(html).not.toContain('data-call-history-id');
  });
  it('does not import capture/start logic or mutate calls in the new history section', () => {
    const source = readFileSync(new URL('../src/components/WorkspaceSections.tsx', import.meta.url), 'utf8');
    const requests = readFileSync(new URL('../src/lib/workspace-requests.ts', import.meta.url), 'utf8');
    expect(source + requests).not.toMatch(/getUserMedia|RTCPeerConnection|startCall\(|api\.(?:post|put|patch|del)\(/);
  });
});

describe('read ownership and abort/late-response lifecycle', () => {
  it('does not refetch for typing-related metadata, names, availability, unread counts or hidden DMs', () => {
    const state = access(), scope = workspaceReadScope(state);
    state.channels[7] = channel({ lastMessageAt: endedAt });
    state.users[2] = person(2, { name: 'Renamed fixture', availability: 'away', lastSeenAt: endedAt });
    state.memberships[7] = membership(7, { unread: 9, hidden: true, lastReadId: 42 });
    expect(workspaceReadScope(state)).toBe(scope);
  });
  it.each(['token', 'actor', 'role', 'membership', 'participants', 'member-count', 'visibility', 'archive', 'peer-active', 'resync'])('invalidates the scope on %s changes', (change) => {
    const state = access(), scope = workspaceReadScope(state);
    if (change === 'token') state.token = 'synthetic-owner-b';
    if (change === 'actor') state.me = person(2);
    if (change === 'role') state.me = person(1, { role: 'admin' });
    if (change === 'membership') state.memberships = {};
    if (change === 'participants') state.channels[7] = channel({ memberIds: [1, 3] });
    if (change === 'member-count') state.channels[7] = channel({ memberCount: 1 });
    if (change === 'visibility') state.channels[7] = channel({ visibility: 'public' });
    if (change === 'archive') state.channels[7] = channel({ archivedAt: endedAt });
    if (change === 'peer-active') state.users[2] = person(2, { isActive: false });
    if (change === 'resync') state.rev.sync += 1;
    expect(workspaceReadScope(state)).not.toBe(scope);
  });
  it.each(['signed-out', 'inactive', 'disconnected'])('disables current-authority reads when %s', (condition) => {
    const state = access();
    if (condition === 'signed-out') state.phase = 'signedOut';
    if (condition === 'inactive') state.me = person(1, { isActive: false });
    if (condition === 'disconnected') state.conn = 'reconnecting';
    expect(workspaceReadScope(state)).toBeNull();
  });
  it('aborts a replaced query and ignores its late success', async () => {
    const reader = createScopedRead<string>(() => 'owner-a'), old = deferred<string>();
    let signal!: AbortSignal;
    const pending = reader.run('old-query', (value) => { signal = value; return old.promise; });
    await reader.run('new-query', async () => 'new-result');
    expect(signal.aborted).toBe(true);
    old.resolve('old-result'); await pending;
    expect(reader.getSnapshot().data).toBe('new-result');
  });
  it('does not let an old failure replace a newer success', async () => {
    const reader = createScopedRead<string>(() => 'owner-a'), old = deferred<string>();
    const pending = reader.run('old-query', () => old.promise);
    await reader.run('new-query', async () => 'new-result');
    old.reject(new Error('old failure')); await pending;
    expect(reader.getSnapshot()).toMatchObject({ data: 'new-result', error: null });
  });
  it('checks ownership again even if an identity change beats the subscription cleanup', async () => {
    let scope: string | null = 'owner-a';
    const reader = createScopedRead<string>(() => scope), late = deferred<string>();
    const pending = reader.run('calls', () => late.promise);
    scope = 'owner-b'; late.resolve('owner-a-result'); await pending;
    expect(reader.getSnapshot().data).toBeNull();
    await reader.run('calls', async () => 'owner-b-result');
    expect(reader.getSnapshot().data).toBe('owner-b-result');
    scope = null; await reader.run('calls', async () => { throw new Error('Must not be called'); });
    expect(reader.getSnapshot()).toMatchObject({ data: null, error: null, loading: false });
  });
  it('clears loaded pages immediately on refresh and unmount/denial invalidation', async () => {
    const reader = createScopedRead<string>(() => 'owner-a'), late = deferred<string>();
    await reader.run('calls', async () => 'previous-results');
    const pending = reader.run('calls', () => late.promise);
    expect(reader.getSnapshot()).toMatchObject({ data: null, loading: true });
    reader.clear(); late.resolve('late-result'); await pending;
    expect(reader.getSnapshot()).toMatchObject({ data: null, error: null, loading: false });
  });
  it('merges one earlier page and prevents rapid duplicate pagination requests', async () => {
    const reader = createScopedRead<CallHistoryResponse>(() => 'owner-a');
    await reader.run('calls', async () => ({ calls: [call()], nextCursor: 'opaque-cursor' }));
    const next = deferred<CallHistoryResponse>();
    const request = vi.fn((previous: CallHistoryResponse) => { expect(previous.nextCursor).toBe('opaque-cursor'); return next.promise; });
    const merge = (previous: CallHistoryResponse, page: CallHistoryResponse) => ({ ...page, calls: mergeCallHistory(previous.calls, page.calls) });
    const pending = reader.more('calls', request, merge);
    await reader.more('calls', request, merge);
    expect(request).toHaveBeenCalledTimes(1);
    next.resolve({ calls: [call(), call({ id: 'earlier', createdAt: '2026-12-06T06:00:00.000Z' })], nextCursor: null }); await pending;
    expect(reader.getSnapshot().data?.calls).toHaveLength(2);
    expect(reader.getSnapshot().data?.nextCursor).toBeNull();
  });
  it('does not merge pages across identity/access changes or after refresh', async () => {
    let scope = 'owner-a';
    const reader = createScopedRead<string[]>(() => scope), late = deferred<string[]>();
    await reader.run('calls', async () => ['first']);
    const pending = reader.more('calls', () => late.promise, (left, right) => [...left, ...right]);
    scope = 'owner-b'; await reader.run('calls', async () => ['current']);
    late.resolve(['stale']); await pending;
    expect(reader.getSnapshot().data).toEqual(['current']);
    scope = 'owner-c'; const forbidden = vi.fn(async () => ['not-current']);
    await reader.more('calls', forbidden, (left, right) => [...left, ...right]);
    expect(forbidden).not.toHaveBeenCalled();
  });
  it('drops previous pages on an access-denied pagination response', async () => {
    const reader = createScopedRead<string[]>(() => 'owner-a');
    await reader.run('calls', async () => ['first']);
    await reader.more('calls', async () => { throw new ApiError(403, 'forbidden', 'Access changed.'); }, (left, right) => [...left, ...right]);
    expect(reader.getSnapshot()).toMatchObject({ data: null, error: 'Access changed.', loading: false });
  });
  it('unsubscribes listeners and never persists results', async () => {
    const reader = createScopedRead<string>(() => 'owner-a'), listener = vi.fn();
    const unsubscribe = reader.subscribe(listener);
    await reader.run('calls', async () => 'result');
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe(); reader.clear();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(reader.getSnapshot().data).toBeNull();
  });
});

describe('Meta AI external boundary', () => {
  it('discloses the boundary before one explicit, fixed-URL external link', () => {
    const html = renderToStaticMarkup(createElement(MetaAiDisclosure));
    expect(META_AI_URL).toBe('https://www.meta.ai/');
    expect(html).toContain('not a native TeamTalk integration');
    expect(html).toContain('No TeamTalk messages, files or conversation context are sent automatically.');
    expect(html).toContain('href="https://www.meta.ai/" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer"');
    expect(html.indexOf('A separate external service')).toBeLessThan(html.indexOf('<a '));
    expect(html).toContain('external service, opens in a new tab');
    expect(html).not.toMatch(/<(?:iframe|script|img|link)\b|\?(?:context|token|message)=/);
  });
});
