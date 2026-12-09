// The app's data and everything that changes it. Components read with `useApp(selector)` and call
// the exported functions below. Live events from the server go through `reducer.ts`.
import { create } from 'zustand';
import { api, ApiError, errorMessage, onServerStatus, setAuth } from '../lib/api.ts';
import { channelTitle, isDndActive, messageSummary, newClientId, shouldAlert, type AlertKind } from '../lib/format.ts';
import { playPing, showDesktopNotification } from '../lib/notify.ts';
import { LiveSocket, type ConnState } from '../lib/socket.ts';
import { emitCollaborationEvent } from '../lib/collaboration-events.ts';
import { emitTaskEvent } from '../lib/task-events.ts';
import { emitWorkspaceAccessEvent } from '../lib/workspace-events.ts';
import type {
  AckResponse,
  AuthResponse,
  BootstrapResponse,
  ChannelDto,
  ChannelMembersResponse,
  ChannelNotify,
  ChannelOpenedResponse,
  ChannelResponse,
  CreateChannelRequest,
  CreatePollRequest,
  DeleteMessageResponse,
  EmailVerificationResponse,
  EmailVerifiedResponse,
  FileDto,
  FileTokenDto,
  LimitsDto,
  MembersAddedResponse,
  MembershipResponse,
  MeResponse,
  MessageDto,
  MessagePage,
  MessageResponse,
  MessagesResponse,
  OtpProofResponse,
  PollVoteResponse,
  ReactionsResponse,
  ReadResponse,
  ScheduledDto,
  ServerEvent,
  SettingsDto,
  SettingsResponse,
  SignupResponse,
  ThreadResponse,
  UpdateChannelRequest,
  WorkspaceDto,
} from '../types.ts';
import { applyEvent, emptyLive, emptyThread, emptyView, mergeIds, mergeLatestPage, mergeOwn, sweepTyping, attentionCount, type ChannelView, type Live, type Pending } from './reducer.ts';

export type Phase = 'boot' | 'signedOut' | 'loading' | 'failed' | 'ready';
export type Theme = 'system' | 'light' | 'dark';
export type Prefs = { theme: Theme; sound: boolean; desktop: boolean; enterSends: boolean };
export type DetailsTab = 'about' | 'members' | 'pins' | 'files';
export type SettingsTab = 'profile' | 'notifications' | 'appearance' | 'password';
export type Panel =
  | { kind: 'thread'; rootId: number }
  | { kind: 'details'; tab: DetailsTab }
  | { kind: 'search'; channelId?: number; initialType?: 'messages' | 'files' }
  | { kind: 'activity' }
  | { kind: 'saved' }
  | { kind: 'scheduled' }
  | null;
export type Modal =
  | { kind: 'createChannel' }
  | { kind: 'browse' }
  | { kind: 'newDm' }
  | { kind: 'addMembers'; channelId: number }
  | { kind: 'editChannel'; channelId: number }
  | { kind: 'poll'; channelId: number }
  | { kind: 'schedule'; channelId: number; body: string; edit?: ScheduledDto }
  | { kind: 'settings'; tab: SettingsTab }
  | { kind: 'acks'; messageId: number }
  | { kind: 'image'; file: FileDto }
  | { kind: 'profile'; userId: number }
  | null;
export type Toast = { id: number; kind: 'info' | 'success' | 'error'; title?: string; text: string; onClick?: () => void };
export type ConfirmRequest = { title: string; body: string; confirmLabel: string; danger?: boolean; resolve: (ok: boolean) => void };
export type Attachment = { key: string; name: string; size: number; status: 'uploading' | 'done' | 'error'; error?: string; file?: FileDto; preview?: string };
/** Asks a message box to do something: put text or a file into it, or start editing a message. */
export type ComposerRequest = { nonce: number; key: string; text?: string; files?: File[]; editId?: number };

export type AppState = Live & {
  phase: Phase;
  token: string | null;
  workspace: WorkspaceDto | null;
  limits: LimitsDto | null;
  fileToken: FileTokenDto | null;
  bootError: string | null;
  /** Shown on the sign-in page after being signed out by the server. */
  notice: string | null;
  conn: ConnState;
  connAttempts: number;
  /** When the live connection last came back after being lost (for the "Connected again" message). */
  reconnectedAt: number;
  /** True while a request is slow or failing because the server is waking up. */
  apiWaking: boolean;
  prefs: Prefs;
  activeChannelId: number | null;
  /** "New messages" starts after this message id, per channel. */
  markers: Record<number, number>;
  /** A channel the person marked as unread: it is not marked as read again until they leave it. */
  readHold: number | null;
  /** True while the open conversation is scrolled up, away from its newest messages. */
  scrolledUp: boolean;
  /** The message to scroll to and flash. */
  highlight: { id: number; nonce: number } | null;
  panel: Panel;
  modal: Modal;
  confirm: ConfirmRequest | null;
  toasts: Toast[];
  drafts: Record<string, string>;
  attachments: Record<string, Attachment[]>;
  /** The message being edited, if any. Only one message is edited at a time. */
  editingId: number | null;
  composerRequest: ComposerRequest | null;
};

// ---- saved settings (this browser only) -----------------------------------------------------

const TOKEN_KEY = 'teamtalk.token';
const PREFS_KEY = 'teamtalk.prefs';
const LAST_KEY = 'teamtalk.last';
const DEFAULT_PREFS: Prefs = { theme: 'system', sound: true, desktop: false, enterSends: true };

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // storage is blocked (private mode): the app still works, it just forgets on reload
  }
}
function store(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // see above
  }
}
function loadPrefs(): Prefs {
  try {
    const raw = JSON.parse(stored(PREFS_KEY) ?? '{}') as Partial<Prefs>;
    return {
      theme: raw.theme === 'light' || raw.theme === 'dark' ? raw.theme : 'system',
      sound: typeof raw.sound === 'boolean' ? raw.sound : DEFAULT_PREFS.sound,
      desktop: typeof raw.desktop === 'boolean' ? raw.desktop : DEFAULT_PREFS.desktop,
      enterSends: typeof raw.enterSends === 'boolean' ? raw.enterSends : DEFAULT_PREFS.enterSends,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

const freshUi = () => ({
  activeChannelId: null,
  markers: {},
  readHold: null,
  scrolledUp: false,
  highlight: null,
  panel: null,
  modal: null,
  confirm: null,
  drafts: {},
  attachments: {},
  editingId: null,
  composerRequest: null,
});

export const useApp = create<AppState>()(() => ({
  ...emptyLive(),
  ...freshUi(),
  phase: 'boot',
  token: null,
  workspace: null,
  limits: null,
  fileToken: null,
  bootError: null,
  notice: null,
  conn: 'stopped',
  connAttempts: 0,
  reconnectedAt: 0,
  apiWaking: false,
  prefs: loadPrefs(),
  toasts: [],
}));

const get = useApp.getState;
const set = useApp.setState;

// ---- navigation (set by the app once the router exists) -----------------------------------------

let navigate: (to: string, options?: { replace?: boolean }) => void = () => undefined;
export function setNavigator(fn: typeof navigate): void {
  navigate = fn;
}
export const go = (to: string, options?: { replace?: boolean }) => navigate(to, options);

/**
 * The conversation this person had open last. It is remembered per person, so someone else who
 * signs in on the same browser starts at their own home conversation.
 */
export const lastChannelId = (): number | null => {
  const me = get().me;
  const [userId, channelId = 0] = (stored(LAST_KEY) ?? '').split(':').map(Number);
  return me && userId === me.id && Number.isSafeInteger(channelId) && channelId > 0 ? channelId : null;
};

/** Where to land when no conversation is chosen: the last one opened, else #general. */
export function homeChannelId(): number | null {
  const s = get();
  const last = lastChannelId();
  const lastChannel = last !== null ? s.channels[last] : undefined;
  const lastMembership = last !== null ? s.memberships[last] : undefined;
  // A direct conversation that was closed is not a place to come back to.
  if (lastChannel && (lastMembership ? !lastMembership.hidden : lastChannel.visibility === 'public')) return last;
  const joined = Object.values(s.channels).filter((c) => c.kind === 'channel' && !c.archivedAt && s.memberships[c.id]);
  return (joined.find((c) => c.name === 'general') ?? joined.find((c) => c.isDefault) ?? joined[0])?.id ?? null;
}

// ---- toasts and dialogs ---------------------------------------------------------------------------

let toastSeq = 0;
export function toast(kind: Toast['kind'], text: string, extra: { title?: string; onClick?: () => void; ms?: number } = {}): void {
  const id = ++toastSeq;
  set((s) => ({ toasts: [...s.toasts.slice(-3), { id, kind, text, title: extra.title, onClick: extra.onClick }] }));
  setTimeout(() => dismissToast(id), extra.ms ?? (kind === 'error' ? 7000 : 4500));
}
export function dismissToast(id: number): void {
  set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

/** Runs an action and shows its error, if any, as a toast. Returns true when it worked. */
export async function attempt(action: Promise<unknown>, fallback?: string): Promise<boolean> {
  try {
    await action;
    return true;
  } catch (err) {
    toast('error', errorMessage(err, fallback));
    return false;
  }
}

export function askConfirm(request: Omit<ConfirmRequest, 'resolve'>): Promise<boolean> {
  return new Promise((resolve) => set({ confirm: { ...request, resolve } }));
}
export function answerConfirm(ok: boolean): void {
  const request = get().confirm;
  set({ confirm: null });
  request?.resolve(ok);
}

export const setPanel = (panel: Panel) => set({ panel });
export const setModal = (modal: Modal) => set({ modal });
export const setDraft = (key: string, text: string) => set((s) => ({ drafts: { ...s.drafts, [key]: text } }));
export const draftKey = (channelId: number, threadRootId: number | null) => (threadRootId === null ? `c:${channelId}` : `t:${threadRootId}`);

export function setAttachments(key: string, change: (list: Attachment[]) => Attachment[]): void {
  set((s) => ({ attachments: { ...s.attachments, [key]: change(s.attachments[key] ?? []) } }));
}

export const setEditing = (id: number | null) => set({ editingId: id });

let requestSeq = 0;
/** Hands text or files to the message box of a conversation (files dropped on the list, a retried message). */
export function askComposer(key: string, request: { text?: string; files?: File[] }): void {
  set({ composerRequest: { nonce: ++requestSeq, key, ...request } });
}
export const clearComposerRequest = () => set({ composerRequest: null });

export function setPrefs(patch: Partial<Prefs>): void {
  const prefs = { ...get().prefs, ...patch };
  set({ prefs });
  store(PREFS_KEY, JSON.stringify(prefs));
  applyTheme();
}

export function isDark(): boolean {
  const { theme } = get().prefs;
  return theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
}
function applyTheme(): void {
  const dark = isDark();
  document.documentElement.classList.toggle('dark', dark);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0f1015' : '#1d1b33');
}

// ---- signing in and out ---------------------------------------------------------------------------

function fromBootstrap(boot: BootstrapResponse): Partial<AppState> {
  const online: Record<number, true> = {};
  for (const id of boot.online) online[id] = true;
  const savedIds: Record<number, true> = {};
  for (const id of boot.savedIds) savedIds[id] = true;
  return {
    me: boot.me,
    workspace: boot.workspace,
    limits: boot.limits,
    fileToken: boot.fileToken,
    users: Object.fromEntries(boot.users.map((u) => [u.id, u])),
    channels: Object.fromEntries(boot.channels.map((c) => [c.id, c])),
    memberships: Object.fromEntries(boot.memberships.map((m) => [m.channelId, m])),
    online,
    savedIds,
    notificationsUnread: boot.notificationsUnread,
    scheduledPending: boot.scheduledPending,
  };
}

async function loadWorkspace(): Promise<void> {
  const token = get().token;
  set({ phase: 'loading', bootError: null });
  try {
    const boot = await api.get<BootstrapResponse>('/api/bootstrap');
    if (!token || get().token !== token) return; // signed out/replaced while this was loading
    set({ ...fromBootstrap(boot), phase: 'ready' });
    socket.start();
  } catch (err) {
    if (get().token !== token) return; // an older failure cannot replace the new account's screen
    if (err instanceof ApiError && err.status === 401) return; // already signed out by the API client
    if (get().token) set({ phase: 'failed', bootError: errorMessage(err, 'TeamTalk could not load. Please try again.') });
  }
}

let bootStarted = false;
export async function boot({ restoreSession = true }: { restoreSession?: boolean } = {}): Promise<void> {
  // Public verification uses the saved theme, but must not open a previous person's workspace.
  if (!restoreSession) {
    applyTheme();
    return;
  }
  if (bootStarted) return;
  bootStarted = true;
  applyTheme();
  const token = stored(TOKEN_KEY);
  if (!token) {
    set({ phase: 'signedOut' });
    return;
  }
  set({ token });
  await loadWorkspace();
}
export const retryBoot = () => loadWorkspace();

function acceptSession(auth: AuthResponse): Promise<void> {
  store(TOKEN_KEY, auth.token);
  set({ ...emptyLive(), ...freshUi(), token: auth.token, notice: null });
  return loadWorkspace();
}

export async function signIn(email: string, password: string): Promise<void> {
  await acceptSession(await api.post<AuthResponse>('/api/auth/login', { email, password }, { anonymous: true }));
}
export async function signUp(name: string, email: string, password?: string): Promise<EmailVerificationResponse | null> {
  const body = password === undefined ? { name, email } : { name, email, password };
  // Verification operations are not replayed automatically: provider failure can occur after
  // a durable send reservation, and successful completion consumes a one-use mailbox link.
  const response = await api.post<SignupResponse>('/api/auth/signup', body, { anonymous: true, ...(password === undefined ? { patienceMs: 0 } : {}) });
  if ('verificationRequired' in response) return response;
  await acceptSession(response);
  return null;
}

export const resendEmailVerification = (email: string): Promise<EmailVerificationResponse> =>
  api.post<EmailVerificationResponse>('/api/auth/verification/resend', { email }, { anonymous: true, patienceMs: 0 });

export const checkVerificationOtp = (email: string, code: string): Promise<OtpProofResponse> =>
  api.post<OtpProofResponse>('/api/auth/verification/otp/check', { email, code }, { anonymous: true, patienceMs: 0 });

export const completeEmailVerification = (token: string, password: string): Promise<EmailVerifiedResponse> =>
  api.post<EmailVerifiedResponse>('/api/auth/verification/complete', { token, password }, { anonymous: true, patienceMs: 0 });

function clearSession(notice: string | null): void {
  socket.stop();
  store(TOKEN_KEY, null);
  alerted.clear();
  deletedIds.clear();
  set({ ...emptyLive(), ...freshUi(), phase: 'signedOut', token: null, fileToken: null, toasts: [], notice });
  // The next person to sign in starts at their own home conversation, not at this one's address.
  go('/', { replace: true });
}

/** The server ended the session (signed out elsewhere, password reset, account deactivated, demo reset). */
export function forceSignOut(notice: string): void {
  if (get().phase === 'signedOut' || get().phase === 'boot') return;
  clearSession(notice);
}

export async function signOut(): Promise<void> {
  // Public verification may have a saved session without booting workspace data. Capture that
  // exact token, then clear local/shared auth now; media teardown must never wait on HTTP.
  const token = get().token ?? stored(TOKEN_KEY);
  clearSession(null);
  if (!token) return;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  try {
    const { API_URL } = await import('../lib/config.ts');
    if (controller.signal.aborted) return;
    // Deliberately not the retrying API client: a late 401 or retry for this old token must
    // not sign out (or revoke) a newer sign-in. No local state changes after this request.
    await fetch(`${API_URL}/api/auth/logout`, { method: 'POST', keepalive: true, cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
  } catch { /* local/shared signout is already complete if the server cannot be reached */ }
  finally { clearTimeout(timeout); }
}

// ---- the live connection ---------------------------------------------------------------------------

const socket = new LiveSocket({
  getToken: () => get().token,
  onEvent: (event) => handleEvent(event),
  onState: (conn, attempts) => {
    const before = get().conn;
    const cameBack = conn === 'online' && (before === 'reconnecting' || before === 'offline' || before === 'paused' || before === 'replaced');
    set({ conn, connAttempts: attempts, ...(cameBack ? { reconnectedAt: Date.now() } : {}) });
  },
  onReady: (again) => {
    if (again) void resync();
    else syncReading();
  },
  onUnauthorized: () => forceSignOut('You have been signed out. Please sign in again.'),
});

export const reconnectNow = () => socket.retryNow();

setAuth({
  getToken: () => get().token,
  onUnauthorized: () => forceSignOut('Your session has ended. Please sign in again.'),
});
onServerStatus((apiWaking) => set({ apiWaking }));

let lastTypingSent = 0;
let lastTypingKey = '';
/** Tells the others that this person is typing (at most once every 2.5 seconds per conversation). */
export function sendTyping(channelId: number, threadRootId: number | null): void {
  const key = draftKey(channelId, threadRootId);
  const now = Date.now();
  if (key === lastTypingKey && now - lastTypingSent < 2500) return;
  if (socket.send({ t: 'typing', channelId, threadRootId })) {
    lastTypingSent = now;
    lastTypingKey = key;
  }
}

// ---- live events -----------------------------------------------------------------------------------

const alerted = new Set<number>();
/** Delete events already applied. This person's own delete arrives twice: as the API answer and as a live event. */
const deletedIds = new Set<string>();

function handleEvent(event: ServerEvent): void {
  emitCollaborationEvent(event);
  emitTaskEvent(event);
  if (event.t === 'demo.reset') {
    forceSignOut('The demo workspace was just reset to its starting state. Please sign in again.');
    return;
  }
  if (event.t === 'message.deleted') {
    // A message can be deleted twice: first it becomes a placeholder (it had replies), later the placeholder goes.
    const key = `${event.id}:${event.tombstone ? 'placeholder' : 'gone'}`;
    if (deletedIds.has(key)) return;
    deletedIds.add(key);
  }
  const before = get();
  const patch = applyEvent(before, event, Date.now());
  if (patch) set(patch);
  emitWorkspaceAccessEvent(event);
  afterEvent(event, before);
}

function afterEvent(event: ServerEvent, before: AppState): void {
  const s = get();
  const me = s.me;
  if (!me) return;
  switch (event.t) {
    case 'message.created': {
      const m = event.message;
      if (m.userId === me.id || m.kind === 'system') return;
      if (m.threadRootId === null && s.reading === m.channelId) scheduleMarkRead(m.channelId);
      // The conversation is open but the person is not looking: the "New messages" line starts here.
      if (m.threadRootId === null && s.activeChannelId === m.channelId && s.reading !== m.channelId && s.markers[m.channelId] === undefined) {
        const lastRead = before.memberships[m.channelId]?.lastReadId;
        if (lastRead !== undefined) set((st) => ({ markers: { ...st.markers, [m.channelId]: lastRead } }));
      }
      if (m.threadRootId !== null && s.panel?.kind === 'thread' && s.panel.rootId === m.threadRootId && isLooking()) scheduleThreadRead(m.threadRootId);
      const membership = s.memberships[m.channelId];
      if (!membership) return;
      const byName = m.mentions.includes(me.id);
      if (membership.notify === 'muted' && !byName) return;
      let kind: AlertKind = 'message';
      if (byName || m.mentionScope !== null) kind = 'mention';
      else if (m.announcement) kind = 'announcement';
      // A plain reply only alerts the people in that thread. The server knows who they are and sends
      // them a notification, which is handled below.
      else if (m.threadRootId !== null) return;
      alertFor(kind, m.id, m.channelId, m.threadRootId, m.userId, messageSummary(m, 120));
      return;
    }
    case 'notification.created': {
      const n = event.notification;
      alertFor(n.kind, n.messageId, n.channelId, n.threadRootId, n.actorId, n.excerpt);
      return;
    }
    case 'message.deleted':
      if (!event.tombstone && s.panel?.kind === 'thread' && s.panel.rootId === event.id) set({ panel: null });
      return;
    case 'channel.left': {
      const channel = before.channels[event.channelId];
      if (channel && !s.channels[event.channelId] && before.activeChannelId === event.channelId) {
        // Someone else took this person out. When they leave by themselves, they already know.
        if (!isLeavingChannel(event.channelId)) toast('info', `You are no longer a member of ${channelTitle(channel, s.users, me.id)}.`);
        set({ panel: null });
        go('/', { replace: true });
      }
      return;
    }
    case 'channel.joined':
      syncReading();
      return;
    default:
      return;
  }
}

/** True when the person is looking at TeamTalk right now. */
function isLooking(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus();
}

function alertFor(kind: AlertKind, messageId: number, channelId: number, threadRootId: number | null, actorId: number, text: string): void {
  if (alerted.has(messageId)) return;
  const s = get();
  const me = s.me;
  const channel = s.channels[channelId];
  if (!me || !channel) return;
  const viewing = isLooking() && (threadRootId === null ? s.activeChannelId === channelId && s.views[channelId]?.hasMoreAfter !== true : s.panel?.kind === 'thread' && s.panel.rootId === threadRootId);
  if (viewing) return;
  const direct = channel.kind !== 'channel';
  if (!shouldAlert({ kind, channelNotify: s.memberships[channelId]?.notify ?? 'default', globalMode: me.settings.notifyMode, direct, dnd: me.availability === 'dnd' || isDndActive(me.settings) })) return;

  alerted.add(messageId);
  if (alerted.size > 500) alerted.delete(alerted.values().next().value as number);

  const actor = s.users[actorId]?.name ?? 'Someone';
  const where = channelTitle(channel, s.users, me.id);
  const title =
    kind === 'mention'
      ? `${actor} mentioned you in ${where}`
      : kind === 'thread_reply'
        ? `${actor} replied in a thread in ${where}`
        : kind === 'announcement'
          ? `New announcement in ${where}`
          : direct
            ? actor
            : `${actor} in ${where}`;
  const open = () => goToMessage(channelId, messageId, threadRootId);
  if (s.prefs.sound) playPing();
  if (document.visibilityState === 'visible') toast('info', text || 'New message', { title, onClick: open, ms: 6000 });
  else if (s.prefs.desktop) showDesktopNotification(title, text, open);
}

// ---- which conversation is on screen, and marking it as read -------------------------------------------

type ChannelReadState = {
  generation: number;
  timer?: ReturnType<typeof setTimeout>;
  flight?: Promise<void>;
  followUp: boolean;
  leave?: Promise<void>;
};
type ChannelReadSession = { token: string; userId: number; channels: Map<number, ChannelReadState> };
let readSession: ChannelReadSession | null = null;

function cancelQueuedRead(read: ChannelReadState): void {
  clearTimeout(read.timer);
  read.timer = undefined;
  read.followUp = false;
  // Never abort a dispatched write: cancellation does not imply server rollback.
}

// Observe all identity/membership replacements (bootstrap, live events and join responses alike).
// A fresh owner also distinguishes signing away and back in with the same token. A generation
// distinguishes removal/rejoin even if joinedAt is reused; counter/notify updates are not rejoins.
useApp.subscribe((s, before) => {
  if (s.token !== before.token || s.me?.id !== before.me?.id) {
    for (const read of readSession?.channels.values() ?? []) cancelQueuedRead(read);
    readSession = s.token && s.me ? { token: s.token, userId: s.me.id, channels: new Map() } : null;
  } else if (s.memberships !== before.memberships) {
    for (const [id, read] of readSession?.channels ?? []) {
      if (s.memberships[id]?.joinedAt !== before.memberships[id]?.joinedAt) {
        read.generation += 1;
        cancelQueuedRead(read);
      }
    }
  }
});

function currentReadSession(session: ChannelReadSession): boolean {
  return readSession === session && get().token === session.token && get().me?.id === session.userId;
}
function channelReadState(session: ChannelReadSession, channelId: number): ChannelReadState {
  let read = session.channels.get(channelId);
  if (!read) {
    read = { generation: 0, followUp: false };
    session.channels.set(channelId, read);
  }
  return read;
}
function isLeavingChannel(channelId: number): boolean {
  return readSession?.channels.get(channelId)?.leave !== undefined;
}
function channelReadCancelled(): DOMException {
  return new DOMException('The action was cancelled because the session or channel membership changed.', 'AbortError');
}

function scheduleMarkRead(channelId: number): void {
  const session = readSession;
  if (!session || get().phase !== 'ready' || !get().memberships[channelId]) return;
  const read = channelReadState(session, channelId);
  if (read.leave || read.timer !== undefined) return;
  if (read.flight) {
    read.followUp = true; // Coalesce messages/focus during this flight; recheck eligibility afterwards.
    return;
  }
  const generation = read.generation;
  read.timer = setTimeout(() => {
    read.timer = undefined;
    read.flight = markRead(channelId, session, read, generation).finally(() => {
      read.flight = undefined;
      const followUp = read.followUp;
      read.followUp = false;
      if (followUp && currentReadSession(session)) scheduleMarkRead(channelId);
    });
  }, 350);
}

async function markRead(channelId: number, session: ChannelReadSession, read: ChannelReadState, generation: number): Promise<void> {
  const s = get();
  const membership = s.memberships[channelId];
  const current = () => currentReadSession(session) && read.generation === generation && !read.leave;
  if (!current() || !membership || s.phase !== 'ready' || s.reading !== channelId) return;
  const ids = s.views[channelId]?.ids ?? [];
  const newest = ids[ids.length - 1] ?? 0;
  if (membership.unread === 0 && membership.mentions === 0 && membership.lastReadId >= newest) return;
  try {
    const res = await api.post<ReadResponse>(`/api/channels/${channelId}/read`, {}, { idempotent: true, patienceMs: 20_000 });
    if (!current() || !get().memberships[channelId]) return;
    set((st) => ({ memberships: { ...st.memberships, [channelId]: res.membership }, notificationsUnread: res.notificationsUnread }));
  } catch {
    // it is tried again when the next message arrives or the window gets focus
  }
}

/** Works out whether the open conversation counts as "being read" and, if so, marks it as read. */
export function syncReading(): void {
  const s = get();
  const id = s.activeChannelId;
  const view = id !== null ? s.views[id] : undefined;
  const visible = isLooking() && !s.scrolledUp && view?.loaded === true && !view.hasMoreAfter;
  const reading = id !== null && s.phase === 'ready' && visible && s.memberships[id] !== undefined && s.readHold !== id && !isLeavingChannel(id) ? id : null;
  if (reading !== s.reading) set({ reading });
  if (reading !== null) scheduleMarkRead(reading);
}

/** The message list reports whether its newest messages are on screen. */
export function setScrolledUp(up: boolean): void {
  if (get().scrolledUp === up) return;
  set({ scrolledUp: up });
  syncReading();
}

/** Called when a conversation is opened on screen. */
export function enterChannel(channelId: number): void {
  const s = get();
  const membership = s.memberships[channelId];
  const markers = { ...s.markers };
  if (membership && membership.unread > 0) markers[channelId] = membership.lastReadId;
  else delete markers[channelId];
  // A thread that belongs to another conversation is closed; other side panels stay open.
  const root = s.panel?.kind === 'thread' ? s.messages[s.panel.rootId] : undefined;
  const panel = root && root.channelId !== channelId ? null : s.panel;
  set({ activeChannelId: channelId, markers, readHold: s.readHold === channelId ? channelId : null, panel, scrolledUp: false });
  if (s.me) store(LAST_KEY, `${s.me.id}:${channelId}`);
  void ensureChannel(channelId);
  syncReading();
}

/** Called when the conversation leaves the screen. */
export function leaveChannelView(channelId: number): void {
  const s = get();
  const patch: Partial<AppState> = {};
  if (s.activeChannelId === channelId) {
    patch.activeChannelId = null;
    patch.reading = null;
  }
  if (s.readHold === channelId) patch.readHold = null;
  // A list that was showing an older part of the history starts again at the newest messages next time.
  if (s.views[channelId]?.hasMoreAfter) {
    const views = { ...s.views };
    delete views[channelId];
    patch.views = views;
  }
  if (s.markers[channelId] !== undefined) {
    const markers = { ...s.markers };
    delete markers[channelId];
    patch.markers = markers;
  }
  set(patch);
}

export async function markUnreadFrom(message: MessageDto): Promise<void> {
  const res = await api.post<ReadResponse>(`/api/channels/${message.channelId}/unread`, { messageId: message.id });
  set((s) => ({
    memberships: { ...s.memberships, [message.channelId]: res.membership },
    notificationsUnread: res.notificationsUnread,
    markers: { ...s.markers, [message.channelId]: message.id - 1 },
    readHold: message.channelId,
    reading: s.reading === message.channelId ? null : s.reading,
  }));
}

// ---- loading messages ------------------------------------------------------------------------------------

const PAGE = 40;
const loadSeq = new Map<number, number>();

function putMessages(list: MessageDto[]): Record<number, MessageDto> {
  const messages = { ...get().messages };
  for (const m of list) messages[m.id] = m;
  return messages;
}

function setView(channelId: number, change: (view: ChannelView) => ChannelView, extra: Partial<AppState> = {}): void {
  set((s) => ({ ...extra, views: { ...s.views, [channelId]: change(s.views[channelId] ?? emptyView) } }));
}

async function loadPage(channelId: number, around: number | null): Promise<void> {
  const seq = (loadSeq.get(channelId) ?? 0) + 1;
  loadSeq.set(channelId, seq);
  setView(channelId, (v) => ({ ...v, loading: true, error: null, loadingOlder: false, loadingNewer: false, queued: around === null ? v.queued : [] }));
  try {
    const page = await api.get<MessagePage>(`/api/channels/${channelId}/messages`, around === null ? { limit: PAGE } : { around, limit: PAGE });
    if (loadSeq.get(channelId) !== seq) return; // a newer request replaced this one
    const ids = page.messages.map((m) => m.id);
    const newest = ids[ids.length - 1] ?? 0;
    setView(
      channelId,
      (v) => ({
        ...emptyView,
        // Messages that arrived while this page was on its way are newer than everything in it.
        ids: page.hasMoreAfter ? ids : mergeIds(ids, [...v.queued, ...v.ids].filter((id) => id > newest)),
        queued: page.hasMoreAfter ? v.queued : [],
        loaded: true,
        hasMoreBefore: page.hasMoreBefore,
        hasMoreAfter: page.hasMoreAfter,
      }),
      { messages: putMessages(page.messages) },
    );
    syncReading();
  } catch (err) {
    if (loadSeq.get(channelId) !== seq) return;
    setView(channelId, (v) => ({ ...v, loading: false, error: errorMessage(err, 'These messages could not be loaded.') }));
  }
}

/** Loads the newest messages of a conversation unless they are already loaded or loading. */
export async function ensureChannel(channelId: number): Promise<void> {
  const view = get().views[channelId];
  if (view?.loaded || view?.loading) return;
  await loadPage(channelId, null);
}
export const reloadChannel = (channelId: number) => loadPage(channelId, null);

export async function loadOlder(channelId: number): Promise<void> {
  const view = get().views[channelId];
  const first = view?.ids[0];
  if (!view?.loaded || view.loading || view.loadingOlder || !view.hasMoreBefore || first === undefined) return;
  const seq = loadSeq.get(channelId) ?? 0;
  setView(channelId, (v) => ({ ...v, loadingOlder: true }));
  try {
    const page = await api.get<MessagePage>(`/api/channels/${channelId}/messages`, { before: first, limit: PAGE });
    if (loadSeq.get(channelId) !== seq) return;
    setView(channelId, (v) => ({ ...v, ids: mergeIds(page.messages.map((m) => m.id), v.ids), hasMoreBefore: page.hasMoreBefore, loadingOlder: false }), { messages: putMessages(page.messages) });
  } catch (err) {
    if (loadSeq.get(channelId) !== seq) return;
    setView(channelId, (v) => ({ ...v, loadingOlder: false }));
    toast('error', errorMessage(err, 'Older messages could not be loaded.'));
  }
}

export async function loadNewer(channelId: number): Promise<void> {
  const view = get().views[channelId];
  const last = view?.ids[view.ids.length - 1];
  if (!view?.loaded || view.loading || view.loadingNewer || !view.hasMoreAfter || last === undefined) return;
  const seq = loadSeq.get(channelId) ?? 0;
  setView(channelId, (v) => ({ ...v, loadingNewer: true }));
  try {
    const page = await api.get<MessagePage>(`/api/channels/${channelId}/messages`, { after: last, limit: PAGE });
    if (loadSeq.get(channelId) !== seq) return;
    const ids = page.messages.map((m) => m.id);
    setView(
      channelId,
      (v) => ({
        ...v,
        // Once the newest page is reached, messages that arrived in the meantime are added too.
        ids: page.hasMoreAfter ? mergeIds(v.ids, ids) : mergeIds(mergeIds(v.ids, ids), v.queued),
        queued: page.hasMoreAfter ? v.queued : [],
        hasMoreAfter: page.hasMoreAfter,
        loadingNewer: false,
      }),
      { messages: putMessages(page.messages) },
    );
    syncReading();
  } catch (err) {
    if (loadSeq.get(channelId) !== seq) return;
    setView(channelId, (v) => ({ ...v, loadingNewer: false }));
    toast('error', errorMessage(err, 'Newer messages could not be loaded.'));
  }
}

let highlightSeq = 0;
/** Scrolls to a message and highlights it for a moment. */
export function flashMessage(id: number): void {
  const nonce = ++highlightSeq;
  set({ highlight: { id, nonce } });
  setTimeout(() => {
    if (get().highlight?.nonce === nonce) set({ highlight: null });
  }, 2600);
}

/** Opens a conversation at one message (from search, notifications, saved items or pins). */
export function goToMessage(channelId: number, messageId: number, threadRootId: number | null): void {
  const s = get();
  if (!s.channels[channelId]) {
    toast('error', 'That conversation is no longer available.');
    return;
  }
  if (threadRootId !== null) {
    void ensureChannel(channelId);
    go(`/c/${channelId}`);
    openThread(threadRootId);
    flashMessage(messageId);
    return;
  }
  const view = s.views[channelId];
  if (view?.loaded && view.ids.includes(messageId)) flashMessage(messageId);
  else void loadPage(channelId, messageId).then(() => flashMessage(messageId));
  if (window.matchMedia('(max-width: 767px)').matches) set({ panel: null });
  go(`/c/${channelId}`);
}

/** Opens the conversation at a message known only by its id (the message a file belongs to, for example). */
export async function jumpToMessageId(messageId: number): Promise<void> {
  let message = get().messages[messageId];
  if (!message) {
    message = (await api.get<MessageResponse>(`/api/messages/${messageId}`)).message;
    set({ messages: putMessages([message]) });
  }
  goToMessage(message.channelId, message.id, message.threadRootId);
}

// ---- threads -----------------------------------------------------------------------------------------------

const threadReadTimers = new Map<number, ReturnType<typeof setTimeout>>();
function scheduleThreadRead(rootId: number): void {
  if (threadReadTimers.has(rootId)) return;
  threadReadTimers.set(
    rootId,
    setTimeout(() => {
      threadReadTimers.delete(rootId);
      void api.post('/api/notifications/read', { threadRootId: rootId }, { idempotent: true, patienceMs: 15_000 }).catch(() => undefined);
    }, 400),
  );
}

export function openThread(rootId: number): void {
  set({ panel: { kind: 'thread', rootId } });
  void loadThread(rootId);
}

export async function loadThread(rootId: number): Promise<void> {
  const current = get().threads[rootId];
  if (current?.loading) return;
  set((s) => ({ threads: { ...s.threads, [rootId]: { ...(s.threads[rootId] ?? emptyThread), loading: true, error: null } } }));
  try {
    const res = await api.get<ThreadResponse>(`/api/messages/${rootId}/thread`, { limit: 50 });
    const ids = res.replies.map((m) => m.id);
    set((s) => ({
      messages: putMessages([res.root, ...res.replies]),
      threads: { ...s.threads, [rootId]: { ...emptyThread, ids: mergeIds(ids, (s.threads[rootId]?.queued ?? []).filter((id) => id > (ids[0] ?? 0))), loaded: true, hasMoreBefore: res.hasMoreBefore } },
    }));
    if (get().notificationsUnread > 0) scheduleThreadRead(rootId);
  } catch (err) {
    const gone = err instanceof ApiError && err.status === 404;
    set((s) => ({ threads: { ...s.threads, [rootId]: { ...(s.threads[rootId] ?? emptyThread), loading: false, error: gone ? 'This thread no longer exists.' : errorMessage(err, 'This thread could not be loaded.') } } }));
  }
}

export async function loadOlderReplies(rootId: number): Promise<void> {
  const thread = get().threads[rootId];
  const first = thread?.ids[0];
  if (!thread?.loaded || thread.loadingOlder || !thread.hasMoreBefore || first === undefined) return;
  set((s) => ({ threads: { ...s.threads, [rootId]: { ...thread, loadingOlder: true } } }));
  try {
    const res = await api.get<ThreadResponse>(`/api/messages/${rootId}/thread`, { before: first, limit: 50 });
    set((s) => {
      const now = s.threads[rootId] ?? emptyThread;
      return { messages: putMessages([res.root, ...res.replies]), threads: { ...s.threads, [rootId]: { ...now, ids: mergeIds(res.replies.map((m) => m.id), now.ids), hasMoreBefore: res.hasMoreBefore, loadingOlder: false } } };
    });
  } catch (err) {
    set((s) => ({ threads: { ...s.threads, [rootId]: { ...(s.threads[rootId] ?? emptyThread), loadingOlder: false } } }));
    toast('error', errorMessage(err, 'Earlier replies could not be loaded.'));
  }
}

// ---- catching up after the connection was lost ----------------------------------------------------------------

export async function resync(): Promise<void> {
  try {
    const boot = await api.get<BootstrapResponse>('/api/bootstrap');
    if (!get().token) return;
    const s = get();
    const active = s.activeChannelId;
    const keep = active !== null ? s.views[active] : undefined;
    const openRoot = s.panel?.kind === 'thread' ? s.panel.rootId : null;
    // Lists that are not on screen are dropped, so they load fresh when they are opened again.
    set({
      ...fromBootstrap(boot),
      views: active !== null && keep?.loaded ? { [active]: keep } : {},
      threads: {},
      pins: {},
      members: {},
      typing: {},
      rev: { activity: s.rev.activity + 1, saved: s.rev.saved + 1, scheduled: s.rev.scheduled + 1, files: s.rev.files + 1, sync: s.rev.sync + 1 },
    });
    if (active !== null && !get().channels[active]) go('/', { replace: true });
    else if (active !== null && keep?.loaded) await refreshLatest(active);
    if (openRoot !== null) await loadThread(openRoot);
    syncReading();
  } catch {
    // the next reconnect tries again
  }
}

/** Fetches the newest page again and merges it into the list on screen. */
async function refreshLatest(channelId: number): Promise<void> {
  const before = get().views[channelId];
  if (!before?.loaded || before.hasMoreAfter) return;
  const seq = loadSeq.get(channelId) ?? 0;
  try {
    const page = await api.get<MessagePage>(`/api/channels/${channelId}/messages`, { limit: PAGE });
    if (loadSeq.get(channelId) !== seq) return;
    const ids = page.messages.map((m) => m.id);
    // A message that arrived live while this page was on its way is known already, and what is known
    // is at least as new as its copy in the page (a link preview may have been added since). For
    // those, the page only adds what live events never carry.
    const fetched: Record<number, MessageDto> = {};
    const live = get().messages;
    const newestBefore = before.ids[before.ids.length - 1] ?? 0;
    for (const m of page.messages) fetched[m.id] = m.id > newestBefore ? mergeOwn(live[m.id], m) : m;
    setView(
      channelId,
      (v) => {
        const merged = mergeLatestPage(v.ids, ids);
        return merged.restarted ? { ...v, ids: merged.ids, hasMoreBefore: page.hasMoreBefore } : { ...v, ids: merged.ids };
      },
      { messages: { ...get().messages, ...fetched } },
    );
  } catch {
    // keep what is on screen
  }
}

// ---- sending ------------------------------------------------------------------------------------------------

/** Adds this person's own new message to the lists (the live event does the same, whichever comes first). */
function acceptOwn(message: MessageDto): void {
  const s = get();
  const before = s.messages[message.id];
  const known = before !== undefined;
  const patch = applyEvent(s, { t: 'message.created', message }, Date.now()) ?? {};
  // The live events may have arrived first and may know more by now (a link preview): see mergeOwn.
  const messages = { ...(patch.messages ?? s.messages), [message.id]: mergeOwn(before, message) };
  if (!known && message.threadRootId !== null) {
    const root = messages[message.threadRootId];
    if (root) {
      messages[root.id] = {
        ...root,
        replyCount: root.replyCount + 1,
        lastReplyAt: message.createdAt,
        replyUserIds: root.replyUserIds.includes(message.userId) || root.replyUserIds.length >= 4 ? root.replyUserIds : [...root.replyUserIds, message.userId],
      };
    }
  }
  set({ ...patch, messages });
}

async function deliver(clientId: string): Promise<void> {
  const pending = get().pending.find((p) => p.clientId === clientId);
  if (!pending) return;
  set((s) => ({ pending: s.pending.map((p) => (p.clientId === clientId ? { ...p, status: 'sending' as const, error: null } : p)) }));
  try {
    // The client id makes a repeated send harmless, so this request may be retried while the server wakes up.
    const res = await api.post<MessageResponse>(
      `/api/channels/${pending.channelId}/messages`,
      { body: pending.body, clientId, threadRootId: pending.threadRootId, fileIds: pending.files.map((f) => f.id) },
      { idempotent: true },
    );
    acceptOwn(res.message);
  } catch (err) {
    set((s) => ({ pending: s.pending.map((p) => (p.clientId === clientId ? { ...p, status: 'failed' as const, error: errorMessage(err, 'This message could not be sent.') } : p)) }));
  }
}

export function sendMessage(input: { channelId: number; threadRootId: number | null; body: string; files: FileDto[] }): void {
  const pending: Pending = { clientId: newClientId(), ...input, createdAt: new Date().toISOString(), status: 'sending', error: null };
  set((s) => {
    // Posting in a conversation means its "New messages" line is no longer needed.
    const markers = { ...s.markers };
    if (input.threadRootId === null) delete markers[input.channelId];
    return { pending: [...s.pending, pending], markers, readHold: s.readHold === input.channelId ? null : s.readHold };
  });
  void deliver(pending.clientId);
}
export const retryPending = (clientId: string) => void deliver(clientId);
export function discardPending(clientId: string): void {
  const pending = get().pending.find((p) => p.clientId === clientId);
  set((s) => ({ pending: s.pending.filter((p) => p.clientId !== clientId) }));
  // Uploads that were waiting for this message are removed from the server too.
  for (const file of pending?.files ?? []) void api.del(`/api/files/${file.id}`).catch(() => undefined);
}

export async function createPoll(channelId: number, input: Omit<CreatePollRequest, 'clientId'>): Promise<void> {
  const res = await api.post<MessageResponse>(`/api/channels/${channelId}/polls`, { ...input, clientId: newClientId() }, { idempotent: true });
  acceptOwn(res.message);
}

// ---- actions on a message --------------------------------------------------------------------------------------

function replaceMessage(message: MessageDto): void {
  const patch = applyEvent(get(), { t: 'message.updated', message }, Date.now()) ?? {};
  set({ ...patch, messages: { ...(patch.messages ?? get().messages), [message.id]: message } });
}
function patchMessage(id: number, change: (m: MessageDto) => MessageDto): void {
  set((s) => (s.messages[id] ? { messages: { ...s.messages, [id]: change(s.messages[id]) } } : s));
}

export async function editMessage(id: number, body: string): Promise<void> {
  replaceMessage((await api.patch<MessageResponse>(`/api/messages/${id}`, { body })).message);
}

export async function deleteMessage(message: MessageDto): Promise<void> {
  const res = await api.del<DeleteMessageResponse>(`/api/messages/${message.id}`);
  handleEvent({ t: 'message.deleted', id: message.id, channelId: message.channelId, threadRootId: message.threadRootId, userId: message.userId, tombstone: res.tombstone });
}

export async function toggleReaction(message: MessageDto, emoji: string): Promise<void> {
  const meId = get().me?.id ?? 0;
  const mine = message.reactions.some((r) => r.emoji === emoji && r.userIds.includes(meId));
  const res = await api.post<ReactionsResponse>(`/api/messages/${message.id}/reactions`, { emoji, on: !mine }, { idempotent: true });
  patchMessage(message.id, (m) => ({ ...m, reactions: res.reactions }));
}

export async function setPinned(id: number, on: boolean): Promise<void> {
  const res = on ? await api.post<MessageResponse>(`/api/messages/${id}/pin`, undefined, { idempotent: true }) : await api.del<MessageResponse>(`/api/messages/${id}/pin`);
  replaceMessage(res.message);
}

export async function setSaved(id: number, on: boolean): Promise<void> {
  if (on) await api.post(`/api/messages/${id}/save`, undefined, { idempotent: true });
  else await api.del(`/api/messages/${id}/save`);
  const patch = applyEvent(get(), { t: 'saved.updated', messageId: id, saved: on }, Date.now());
  if (patch) set(patch);
}

export async function acknowledge(id: number): Promise<void> {
  const res = await api.post<AckResponse>(`/api/messages/${id}/ack`, undefined, { idempotent: true });
  patchMessage(id, (m) => ({ ...m, viewer: { ...m.viewer, acked: true }, ...(res.ack ? { ack: res.ack } : {}) }));
}

export async function votePoll(id: number, optionIds: number[]): Promise<void> {
  const res = await api.post<PollVoteResponse>(`/api/messages/${id}/poll/vote`, { optionIds }, { idempotent: true });
  patchMessage(id, (m) => ({ ...m, poll: res.poll, viewer: { ...m.viewer, pollVotes: res.votes } }));
}
export async function closePoll(id: number): Promise<void> {
  const res = await api.post<PollVoteResponse>(`/api/messages/${id}/poll/close`, undefined, { idempotent: true });
  patchMessage(id, (m) => ({ ...m, poll: res.poll, viewer: { ...m.viewer, pollVotes: res.votes } }));
}
export async function removePreviews(id: number): Promise<void> {
  replaceMessage((await api.del<MessageResponse>(`/api/messages/${id}/previews`)).message);
}

// ---- channels and direct messages ---------------------------------------------------------------------------------

function acceptOpened(opened: ChannelOpenedResponse): void {
  set((s) => ({ channels: { ...s.channels, [opened.channel.id]: opened.channel }, memberships: { ...s.memberships, [opened.channel.id]: opened.membership } }));
}
function acceptChannel(channel: ChannelDto): ChannelDto {
  set((s) => ({ channels: { ...s.channels, [channel.id]: channel } }));
  return channel;
}

export async function createChannel(input: CreateChannelRequest): Promise<void> {
  const opened = await api.post<ChannelOpenedResponse>('/api/channels', input);
  acceptOpened(opened);
  go(`/c/${opened.channel.id}`);
}
export async function joinChannel(channelId: number): Promise<void> {
  acceptOpened(await api.post<ChannelOpenedResponse>(`/api/channels/${channelId}/join`, undefined, { idempotent: true }));
  syncReading();
}
export function leaveChannel(channelId: number): Promise<void> {
  const session = readSession;
  if (!session) return Promise.reject(channelReadCancelled());
  const read = channelReadState(session, channelId);
  // Duplicates share the same outcome, including failure/cancellation, never a retargeted leave.
  if (read.leave) return read.leave;
  const generation = read.generation;
  cancelQueuedRead(read);
  read.leave = (async () => {
    try {
      // Includes the complete body/retries and failed reads. The API already bounds each attempt.
      // Await even when absent so the leaving guard is installed before any request can start.
      await read.flight;
      if (!currentReadSession(session) || read.generation !== generation) throw channelReadCancelled();
      // No yield between the identity check and dispatch: api.post pins this same token for retries.
      await api.post(`/api/channels/${channelId}/leave`);
      // Our own channel.left may arrive first. Absence is safe; a new membership is not ours to remove.
      if (!currentReadSession(session) || (read.generation !== generation && get().memberships[channelId])) throw channelReadCancelled();
      // A channel that was just left is not the place to return to: "home" is #general again.
      if (lastChannelId() === channelId) store(LAST_KEY, null);
      handleEvent({ t: 'channel.left', channelId });
      if (get().activeChannelId === channelId || get().activeChannelId === null) go('/', { replace: true });
    } finally {
      read.leave = undefined;
      // On failure, reading and later leave attempts work again. An old owner cannot unblock a new one.
      if (currentReadSession(session)) syncReading();
    }
  })();
  syncReading();
  return read.leave;
}
export async function updateChannel(channelId: number, patch: UpdateChannelRequest): Promise<void> {
  acceptChannel((await api.patch<ChannelResponse>(`/api/channels/${channelId}`, patch)).channel);
}
type AdminArchiveResponse = import('../types.ts').AdminChannelResponse;
export function setArchived(channelId: number, archived: boolean, asAdmin: true): Promise<AdminArchiveResponse['channel']>;
export function setArchived(channelId: number, archived: boolean, asAdmin?: false): Promise<ChannelDto>;
export function setArchived(channelId: number, archived: boolean, asAdmin: boolean): Promise<ChannelDto | AdminArchiveResponse['channel']>;
export async function setArchived(channelId: number, archived: boolean, asAdmin = false): Promise<ChannelDto | AdminArchiveResponse['channel']> {
  const action = archived ? 'archive' : 'unarchive';
  if (asAdmin) {
    const { channel } = await api.post<AdminArchiveResponse>(`/api/admin/channels/${channelId}/${action}`, undefined, { idempotent: true });
    // A management-only summary must never enter the ordinary readable-channel cache, even when
    // the channel was known before membership was revoked. Reuse the existing departure cleanup.
    if (channel.canRead) {
      if (get().channels[channelId]) acceptChannel(channel);
    } else if (get().channels[channelId]) handleEvent({ t: 'channel.left', channelId });
    return channel;
  }
  const res = await api.post<ChannelResponse>(`/api/channels/${channelId}/${action}`, undefined, { idempotent: true });
  if (get().channels[channelId]) acceptChannel(res.channel);
  return res.channel;
}
export async function addMembers(channelId: number, userIds: number[]): Promise<number[]> {
  return (await api.post<MembersAddedResponse>(`/api/channels/${channelId}/members`, { userIds })).added;
}
export async function removeMember(channelId: number, userId: number): Promise<void> {
  await api.del(`/api/channels/${channelId}/members/${userId}`);
  set((s) => (s.members[channelId] ? { members: { ...s.members, [channelId]: s.members[channelId].filter((id) => id !== userId) } } : s));
}
export async function setNotify(channelId: number, notify: ChannelNotify): Promise<void> {
  const res = await api.put<MembershipResponse>(`/api/channels/${channelId}/notify`, { notify });
  set((s) => ({ memberships: { ...s.memberships, [channelId]: res.membership } }));
}
export async function openDm(userIds: number[]): Promise<void> {
  const opened = await api.post<ChannelOpenedResponse>('/api/dms', { userIds }, { idempotent: true });
  acceptOpened(opened);
  go(`/c/${opened.channel.id}`);
}
export async function hideDm(channelId: number): Promise<void> {
  const res = await api.post<MembershipResponse>(`/api/channels/${channelId}/hide`, undefined, { idempotent: true });
  set((s) => ({ memberships: { ...s.memberships, [channelId]: res.membership } }));
  if (get().activeChannelId === channelId) go('/', { replace: true });
}

export async function loadPins(channelId: number): Promise<void> {
  const res = await api.get<MessagesResponse>(`/api/channels/${channelId}/pins`);
  set((s) => ({ messages: putMessages(res.messages), pins: { ...s.pins, [channelId]: res.messages.map((m) => m.id) } }));
}
export async function loadMembers(channelId: number): Promise<void> {
  const res = await api.get<ChannelMembersResponse>(`/api/channels/${channelId}/members`);
  set((s) => ({ members: { ...s.members, [channelId]: res.members.map((m) => m.userId) } }));
}

// ---- the signed-in person's own settings ---------------------------------------------------------------------------

export async function updateSettings(patch: Partial<SettingsDto>): Promise<void> {
  const res = await api.put<SettingsResponse>('/api/me/settings', patch);
  set((s) => (s.me ? { me: { ...s.me, settings: res.settings } } : s));
}
export async function updateProfile(patch: { name?: string; title?: string }): Promise<void> {
  const res = await api.patch<MeResponse>('/api/me', patch);
  set((s) => ({ me: res.user, users: { ...s.users, [res.user.id]: { ...s.users[res.user.id], ...res.user } } }));
}
export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  await api.post('/api/auth/password', { currentPassword, newPassword });
}

/** File links carry a token that lasts one to two hours; it is renewed while the app is open. */
async function refreshFileToken(): Promise<void> {
  const s = get();
  if (s.phase !== 'ready' || !s.fileToken || Date.parse(s.fileToken.expiresAt) - Date.now() > 5 * 60_000) return;
  try {
    set({ fileToken: await api.get<FileTokenDto>('/api/files/token', undefined, { patienceMs: 10_000 }) });
  } catch {
    // tried again in a minute; the old token keeps working for up to an hour more
  }
}

// ---- things that run for as long as the page is open -------------------------------------------------------------------

let started = false;
/** Starts timers and browser listeners. Call once when the app starts. */
export function startBackground(): void {
  if (started) return;
  started = true;
  setInterval(() => {
    const typing = sweepTyping(get().typing, Date.now());
    if (typing) set({ typing });
  }, 1000);
  setInterval(() => void refreshFileToken(), 60_000);
  window.addEventListener('focus', syncReading);
  window.addEventListener('blur', syncReading);
  document.addEventListener('visibilitychange', () => {
    syncReading();
    if (document.visibilityState === 'visible') void refreshFileToken();
  });
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  // Signing in or out in one tab does the same in the others.
  window.addEventListener('storage', (event) => {
    if (event.key !== TOKEN_KEY) return;
    if (!event.newValue) forceSignOut('You signed out in another tab.');
    else if (event.newValue !== get().token) {
      socket.stop();
      set({ ...emptyLive(), ...freshUi(), token: event.newValue, notice: null });
      void loadWorkspace();
    }
  });
  // The number of things waiting for this person is shown in the tab title.
  let shown = '';
  useApp.subscribe((s) => {
    const count = s.phase === 'ready' ? attentionCount(s) : 0;
    const title = `${count > 0 ? `(${count > 99 ? '99+' : count}) ` : ''}TeamTalk`;
    if (title !== shown) {
      shown = title;
      document.title = title;
    }
  });
}
