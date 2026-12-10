// The left pane: the workspace, quick links, channels, direct messages and the signed-in person.
import { AtSign, BellOff, Bookmark, CalendarClock, Check, ChevronDown, ClipboardList, Compass, Ellipsis, ExternalLink, Files, LogOut, Megaphone, MessageSquareText, Monitor, Moon, Phone, Plus, Search, Settings, ShieldCheck, Sparkles, Star, Sun, Users, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { api } from '../lib/api.ts';
import { useAdminAppearance, workspaceAppearanceLabel } from '../lib/admin-appearance.tsx';
import { channelLabel } from '../lib/format.ts';
import { AVAILABILITY_OPTIONS, availabilityLabel } from '../lib/presence.ts';
import { setDrawer, useDrawer } from '../store/drawer.ts';
import { attempt, hideDm, setModal, setPanel, setPrefs, signOut, useApp, type Panel, type Theme } from '../store/store.ts';
import type { Availability, ChannelDto, MembershipDto, MeResponse } from '../types.ts';
import { ConversationMark } from './common.tsx';
import { openMeetings } from './Collaboration.tsx';
import { Avatar, CountBadge, cx, IconButton, MenuItem, Popover, PresenceDot, trapTab, useDialogFocus, useMedia } from './ui.tsx';

const ROW = 'flex h-8 min-w-0 items-center gap-2 rounded-md px-2 text-sm';
const IDLE = 'text-side-mute hover:bg-side-hover hover:text-side-fg';

function QuickLink({ icon, label, active, count, plainCount, onClick, large = false, hint }: { icon: ReactNode; label: string; active: boolean; count?: number; plainCount?: number; onClick: () => void; large?: boolean; hint?: string }) {
  return (
    <li>
      <button type="button" aria-pressed={active} aria-label={hint ? label : undefined} aria-description={hint} title={hint} onClick={onClick} className={cx(ROW, 'w-full text-left', large && 'min-h-11', active ? 'bg-side-hover text-side-fg' : IDLE)}>
        <span className="shrink-0" aria-hidden="true">
          {icon}
        </span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {count !== undefined && <CountBadge count={count} label="unread" />}
        {plainCount !== undefined && plainCount > 0 && <span className="text-xs tabular-nums text-side-mute">{plainCount}</span>}
      </button>
    </li>
  );
}

function SectionLink({ icon, label, to, active, current = active, onNavigate, hint, external = false }: { icon: ReactNode; label: string; to: string; active: boolean; current?: boolean; onNavigate: () => void; hint?: string; external?: boolean }) {
  return <li><Link to={to} onClick={() => { setPanel(null); onNavigate(); }} aria-current={current ? 'page' : undefined} title={hint} aria-description={hint} className={cx(ROW, 'min-h-11', active ? 'bg-side-hover font-medium text-side-fg' : IDLE)}>
    <span className="shrink-0" aria-hidden="true">{icon}</span><span className="min-w-0 flex-1 truncate">{label}</span>
    {external && <span aria-hidden="true" className="inline-flex shrink-0 items-center gap-1 text-xs">External<ExternalLink size={14} /></span>}
  </Link></li>;
}

function ConversationRow({ channel, membership, label, active, onNavigate, preview = false }: { channel: ChannelDto; membership: MembershipDto | undefined; label: string; active: boolean; onNavigate: () => void; preview?: boolean }) {
  const direct = channel.kind !== 'channel';
  const muted = membership?.notify === 'muted';
  const unread = membership?.unread ?? 0;
  const mentions = membership?.mentions ?? 0;
  // Red badge: messages waiting in a direct conversation, or mentions in a channel.
  // Quiet badge: the number of unread messages in a channel where nobody mentioned you.
  const attention = muted ? mentions : direct ? Math.max(unread, mentions) : mentions;
  const plain = !muted && attention === 0 ? unread : 0;
  const strong = !active && (attention > 0 || plain > 0);
  return (
    <li className="group relative">
      <Link
        to={`/c/${channel.id}`}
        onClick={onNavigate}
        aria-current={active ? 'page' : undefined}
        className={cx(ROW, direct && 'pr-8', active ? 'bg-side-active font-medium text-white' : strong ? 'font-bold text-side-fg hover:bg-side-hover' : IDLE)}
      >
        {/* The presence dot keeps its dark ring on the selected row too: green on the indigo row is too faint. */}
        <ConversationMark channel={channel} size={20} surface="bg-side" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {preview && <span className="shrink-0 text-xs font-normal">preview</span>}
        {muted && <BellOff size={13} className="shrink-0" aria-label="Muted" />}
        <CountBadge count={attention} label={direct ? 'unread messages' : 'unread mentions'} />
        <CountBadge count={plain} tone={active ? 'selected' : 'quiet'} label="unread messages" />
      </Link>
      {direct && (
        <button
          type="button"
          aria-label={`Close the conversation with ${label}`}
          title="Close conversation"
          onClick={() => void attempt(hideDm(channel.id), 'The conversation could not be closed.')}
          className={cx('touch-show absolute right-1 top-1 inline-flex h-6 w-6 items-center justify-center rounded opacity-0 focus-visible:opacity-100 group-hover:opacity-100', active ? 'text-white hover:bg-white/20' : 'text-side-mute hover:bg-side hover:text-side-fg')}
        >
          <X size={14} aria-hidden="true" />
        </button>
      )}
    </li>
  );
}

function SectionTitle({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mt-4 flex h-8 items-center justify-between pl-2 pr-0.5">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-side-mute">{children}</h2>
      {action}
    </div>
  );
}

const THEMES: { id: Theme; label: string; icon: ReactNode }[] = [
  { id: 'system', label: 'Same as my device', icon: <Monitor size={16} /> },
  { id: 'light', label: 'Light', icon: <Sun size={16} /> },
  { id: 'dark', label: 'Dark', icon: <Moon size={16} /> },
];

function Content({ onNavigate }: { onNavigate: () => void }) {
  const adminAppearance = useAdminAppearance();
  const desktop = useMedia('(min-width: 768px)');
  const me = useApp((s) => s.me);
  const workspace = useApp((s) => s.workspace);
  const channels = useApp((s) => s.channels);
  const memberships = useApp((s) => s.memberships);
  const users = useApp((s) => s.users);
  const connected = useApp((s) => s.conn === 'online');
  const activeId = useApp((s) => s.activeChannelId);
  const panel = useApp((s) => s.panel);
  const notificationsUnread = useApp((s) => s.notificationsUnread);
  const scheduledPending = useApp((s) => s.scheduledPending);
  const theme = useApp((s) => s.prefs.theme);
  const pathname = useLocation().pathname;
  const onAdmin = pathname.startsWith('/admin');
  const onTasks = pathname.startsWith('/tasks');
  const onChats = pathname === '/' || pathname.startsWith('/c/');
  const browsing = useApp((s) => s.modal?.kind === 'browse');
  const [moreMenu, setMoreMenu] = useState<HTMLElement | null>(null);
  const mobileStarred = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (!desktop && moreMenu) mobileStarred.current?.focus(); }, [desktop, moreMenu]);
  const [channelMenu, setChannelMenu] = useState<HTMLElement | null>(null);
  const [userMenu, setUserMenu] = useState<HTMLElement | null>(null);
  const [availabilityBusy, setAvailabilityBusy] = useState(false);
  const availabilityPending = useRef(false);
  const meId = me?.id ?? 0;
  const chosenAvailability = me?.availability ?? 'available';
  const chosenLabel = availabilityLabel(chosenAvailability);

  const chooseAvailability = async (availability: Availability) => {
    const before = useApp.getState();
    if (availabilityPending.current || !before.me || before.conn !== 'online' || (before.me.availability ?? 'available') === availability) return;
    const id = before.me.id;
    availabilityPending.current = true;
    setAvailabilityBusy(true);
    try {
      await attempt((async () => {
        // One attempt: do not queue an old choice for automatic retries across a sign-out/sign-in.
        const result = await api.put<MeResponse>('/api/me/availability', { availability }, { patienceMs: 0 });
        useApp.setState((current) => {
          if (current.token !== before.token || current.me?.id !== id) return current;
          const saved = result.user.availability ?? 'available';
          // Only merge this field; another settings/profile update may have arrived meanwhile.
          return { me: { ...current.me, availability: saved }, users: { ...current.users, [id]: { ...(current.users[id] ?? current.me), availability: saved } } };
        });
      })(), 'Your availability could not be changed. Please try again.');
    } finally {
      availabilityPending.current = false;
      setAvailabilityBusy(false);
    }
  };

  const lists = useMemo(() => {
    const all = Object.values(channels);
    const byName = (a: ChannelDto, b: ChannelDto) => (a.name ?? '').localeCompare(b.name ?? '');
    const joined = all.filter((c) => c.kind === 'channel' && memberships[c.id] && !c.archivedAt).sort(byName);
    const archived = all.filter((c) => c.kind === 'channel' && memberships[c.id] && c.archivedAt).sort(byName);
    const direct = all
      .filter((c) => c.kind !== 'channel' && memberships[c.id] && !memberships[c.id]?.hidden)
      .sort((a, b) => (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? '') || b.id - a.id);
    return { joined, archived, direct };
  }, [channels, memberships]);

  // A public channel that is being looked at without having joined it.
  const active = activeId !== null ? channels[activeId] : undefined;
  const preview = active && active.kind === 'channel' && !memberships[active.id] ? active : undefined;

  const openPanel = (next: NonNullable<Panel>) => {
    const same = panel?.kind === next.kind && (next.kind !== 'search' || (panel?.kind === 'search' && (panel.initialType ?? 'messages') === (next.initialType ?? 'messages')));
    setPanel(same ? null : next);
    onNavigate();
  };
  const openModal = (modal: Parameters<typeof setModal>[0]) => {
    setMoreMenu(null);
    setChannelMenu(null);
    setUserMenu(null);
    onNavigate();
    setModal(modal);
  };

  return (
    <>
      <div className="safe-top flex min-h-14 shrink-0 items-center gap-2.5 border-b border-white/10 px-4">
        <img src="/favicon.svg" alt="" width={28} height={28} className="shrink-0 rounded-lg" />
        <div className="min-w-0">
          <p className="truncate text-[15px] font-bold leading-tight">{workspace?.name ?? 'TeamTalk'}</p>
          <p className="truncate text-xs text-side-mute">{workspaceAppearanceLabel(adminAppearance, workspace?.demoMode === true)}</p>
        </div>
      </div>

      <div className="scroll min-h-0 flex-1 px-2 pb-3 pt-2">
        <ul aria-label="Workspace sections">
          {/* Chats is the conversation group; the actual channel retains the sole current-page link. */}
          <SectionLink icon={<MessageSquareText size={18} />} label="Chats" to="/" active={onChats && panel === null} current={pathname === '/'} hint="Open your last TeamTalk conversation" onNavigate={onNavigate} />
          <SectionLink icon={<Megaphone size={18} />} label="Updates" to="/updates" active={pathname === '/updates'} hint="Existing announcement channels, not status posts" onNavigate={onNavigate} />
          <QuickLink large icon={<Users size={18} />} label="Communities" hint="Browse existing channels" active={browsing} onClick={() => openModal({ kind: 'browse' })} />
          <SectionLink icon={<Phone size={18} />} label="Calls" to="/calls" active={pathname === '/calls'} hint="Your existing one-to-one call history" onNavigate={onNavigate} />
          <QuickLink large icon={<Files size={18} />} label="Media" active={panel?.kind === 'search' && panel.initialType === 'files'} onClick={() => openPanel({ kind: 'search', initialType: 'files' })} />
          <SectionLink external icon={<Sparkles size={18} />} label="Meta AI" to="/meta-ai" active={pathname === '/meta-ai'} hint="External service · read the disclosure before opening" onNavigate={onNavigate} />
          <li><button type="button" aria-haspopup={desktop ? 'dialog' : undefined} aria-controls={!desktop && moreMenu ? 'mobile-workspace-more' : undefined} aria-expanded={moreMenu !== null} onClick={(event) => { setChannelMenu(null); setUserMenu(null); setMoreMenu(moreMenu ? null : event.currentTarget); }} className={cx(ROW, 'min-h-11 w-full text-left', moreMenu ? 'bg-side-hover text-side-fg' : IDLE)}>
            <Ellipsis size={18} className="shrink-0" aria-hidden="true" /><span className="min-w-0 flex-1 truncate">More</span><ChevronDown size={14} aria-hidden="true" />
          </button>
            {!desktop && moreMenu && <div id="mobile-workspace-more" role="group" aria-label="More workspace sections" className="ml-3 border-l border-white/10 pl-2" onKeyDown={(event) => {
              if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setMoreMenu(null); moreMenu.focus(); }
            }}>
              <button ref={mobileStarred} type="button" onClick={() => { setMoreMenu(null); setPanel({ kind: 'saved' }); onNavigate(); }} className={cx(ROW, 'min-h-11 w-full text-left', IDLE)}><Star size={17} aria-hidden="true" />Starred</button>
              <p className="px-2 pb-2 text-xs text-side-mute">Starred opens your existing saved messages. The Saved messages shortcut remains available.</p>
            </div>}
          </li>
        </ul>
        <ul aria-label="Workspace tools" className="mt-2 border-t border-white/10 pt-2">
          <QuickLink icon={<Search size={16} />} label="Search" active={panel?.kind === 'search' && panel.initialType !== 'files'} onClick={() => openPanel({ kind: 'search' })} />
          <QuickLink icon={<AtSign size={16} />} label="Mentions and replies" active={panel?.kind === 'activity'} count={notificationsUnread} onClick={() => openPanel({ kind: 'activity' })} />
          <QuickLink icon={<Bookmark size={16} />} label="Saved messages" active={panel?.kind === 'saved'} onClick={() => openPanel({ kind: 'saved' })} />
          <QuickLink icon={<CalendarClock size={16} />} label="Scheduled messages" active={panel?.kind === 'scheduled'} plainCount={scheduledPending} onClick={() => openPanel({ kind: 'scheduled' })} />
          <QuickLink icon={<CalendarClock size={16} />} label="Meetings" active={false} onClick={() => { openMeetings(); onNavigate(); }} />
          <li>
            <Link to="/tasks" onClick={() => { setPanel(null); onNavigate(); }} aria-current={onTasks ? 'page' : undefined} className={cx(ROW, onTasks ? 'bg-side-active font-medium text-white' : IDLE)}>
              <ClipboardList size={16} className="shrink-0" aria-hidden="true" />
              <span className="truncate">Task Management</span>
            </Link>
          </li>
          {me?.role === 'admin' && (
            <li>
              <Link to="/admin" onClick={onNavigate} aria-current={onAdmin ? 'page' : undefined} className={cx(ROW, onAdmin ? 'bg-side-active font-medium text-white' : IDLE)}>
                <ShieldCheck size={16} className="shrink-0" aria-hidden="true" />
                <span className="truncate">Admin panel</span>
              </Link>
            </li>
          )}
        </ul>

        <SectionTitle
          action={
            <IconButton size="sm" tone="side" label="Add a channel" aria-haspopup="dialog" aria-expanded={channelMenu !== null} onClick={(event) => setChannelMenu(channelMenu ? null : event.currentTarget)}>
              <Plus size={16} />
            </IconButton>
          }
        >
          Channels
        </SectionTitle>
        <ul>
          {lists.joined.map((c) => (
            <ConversationRow key={c.id} channel={c} membership={memberships[c.id]} label={c.name ?? ''} active={c.id === activeId} onNavigate={onNavigate} />
          ))}
          {preview && <ConversationRow channel={preview} membership={undefined} label={preview.name ?? ''} active onNavigate={onNavigate} preview />}
          <li>
            <button type="button" onClick={() => openModal({ kind: 'browse' })} className={cx(ROW, 'w-full text-left', IDLE)}>
              <Compass size={16} className="shrink-0" aria-hidden="true" />
              <span className="truncate">Browse channels</span>
            </button>
          </li>
        </ul>

        {lists.archived.length > 0 && (
          <details className="group/arch mt-1">
            <summary className={cx(ROW, 'list-none', IDLE, '[&::-webkit-details-marker]:hidden')}>
              <ChevronDown size={14} className="shrink-0 -rotate-90 transition-transform group-open/arch:rotate-0" aria-hidden="true" />
              <span className="truncate">Archived ({lists.archived.length})</span>
            </summary>
            <ul>
              {lists.archived.map((c) => (
                <ConversationRow key={c.id} channel={c} membership={memberships[c.id]} label={c.name ?? ''} active={c.id === activeId} onNavigate={onNavigate} />
              ))}
            </ul>
          </details>
        )}

        <SectionTitle
          action={
            <IconButton size="sm" tone="side" label="Start a direct message" onClick={() => openModal({ kind: 'newDm' })}>
              <Plus size={16} />
            </IconButton>
          }
        >
          Direct messages
        </SectionTitle>
        <ul>
          {lists.direct.map((c) => (
            <ConversationRow key={c.id} channel={c} membership={memberships[c.id]} label={channelLabel(c, users, meId)} active={c.id === activeId} onNavigate={onNavigate} />
          ))}
          {lists.direct.length === 0 && <li className="px-2 py-1 text-[13px] text-side-mute">No conversations yet. Use + to start one.</li>}
        </ul>
      </div>

      <div className="safe-bottom shrink-0 border-t border-white/10">
        <button
          type="button"
          aria-haspopup="dialog"
          aria-expanded={userMenu !== null}
          onClick={(event) => setUserMenu(userMenu ? null : event.currentTarget)}
          className="m-2 flex w-[calc(100%-1rem)] items-center gap-2.5 rounded-lg p-1.5 text-left hover:bg-side-hover"
        >
          <span className="relative inline-flex shrink-0">
            <Avatar user={me ?? undefined} size={34} />
            <PresenceDot online={connected} availability={chosenAvailability} decorative surface="bg-side" className="absolute -bottom-1 -right-1" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-semibold">{me?.name}</span>
            <span className="block truncate text-xs text-side-mute">{me?.title || `@${me?.handle ?? ''}`}</span>
            <span className="block text-xs text-side-mute" title={`Chosen availability: ${chosenLabel}${connected ? '' : '. You are offline.'}`}>
              {connected ? chosenLabel : `Offline · Chosen: ${chosenLabel}`}
            </span>
            {/* The spoken name is what is written on the button, followed by what it opens. */}
            <span className="sr-only">, account menu</span>
          </span>
          <Settings size={16} className="shrink-0 text-side-mute" aria-hidden="true" />
        </button>
      </div>

      {moreMenu && desktop && (
        <Popover anchor={moreMenu} onClose={() => setMoreMenu(null)} label="More workspace sections" align="start" className="w-64 p-1">
          <button type="button" onClick={() => { setMoreMenu(null); setPanel({ kind: 'saved' }); onNavigate(); }} className="flex min-h-11 w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm hover:bg-mute">
            <Star size={17} aria-hidden="true" className="shrink-0 text-fg-mute" />Starred
          </button>
          <p className="px-2.5 pb-2 text-xs text-fg-mute">Starred opens your existing saved messages. The Saved messages shortcut remains available.</p>
        </Popover>
      )}
      {channelMenu && (
        <Popover anchor={channelMenu} onClose={() => setChannelMenu(null)} label="Add a channel" align="start" className="w-56 p-1">
          <MenuItem icon={<Plus size={16} />} onClick={() => openModal({ kind: 'createChannel' })}>
            Create a channel
          </MenuItem>
          <MenuItem icon={<Compass size={16} />} onClick={() => openModal({ kind: 'browse' })}>
            Browse channels
          </MenuItem>
        </Popover>
      )}
      {userMenu && (
        <Popover anchor={userMenu} onClose={() => setUserMenu(null)} label="Account" align="start" className="scroll max-h-[calc(100dvh-1rem)] w-64 p-1">
          <MenuItem icon={<Settings size={16} />} onClick={() => openModal({ kind: 'settings', tab: 'profile' })}>
            Profile and settings
          </MenuItem>
          <p id="account-availability-title" className="px-2.5 pb-1 pt-2 text-xs font-semibold text-fg-mute">
            Availability
          </p>
          <div role="group" aria-labelledby="account-availability-title" aria-busy={availabilityBusy}>
            {AVAILABILITY_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={chosenAvailability === option.value}
                disabled={availabilityBusy || !connected}
                onClick={() => void chooseAvailability(option.value)}
                className={cx('flex min-h-10 w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm disabled:cursor-not-allowed', chosenAvailability === option.value ? 'bg-accent-soft font-semibold text-accent-text' : 'hover:bg-mute')}
              >
                <PresenceDot online availability={option.value} decorative />
                <span className="min-w-0 flex-1">{option.label}</span>
                {chosenAvailability === option.value && (
                  <span className="inline-flex shrink-0 items-center gap-1 text-xs" aria-hidden="true">
                    <Check size={14} /> Selected
                  </span>
                )}
              </button>
            ))}
          </div>
          <p role="status" className="px-2.5 py-1 text-xs text-fg-mute">
            {availabilityBusy ? 'Saving availability…' : !connected ? 'Reconnect to change your availability.' : 'Your choice is saved. Offline is shown when disconnected.'}
          </p>
          <p id="account-theme-title" className="px-2.5 pb-1 pt-2 text-xs font-semibold text-fg-mute">
            Theme
          </p>
          <div role="group" aria-labelledby="account-theme-title">
            {THEMES.map((t) => (
              <button
                key={t.id}
                type="button"
                aria-pressed={theme === t.id}
                onClick={() => setPrefs({ theme: t.id })}
                className={cx('flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm', theme === t.id ? 'bg-accent-soft font-semibold text-accent-text' : 'hover:bg-mute')}
              >
                <span className="shrink-0" aria-hidden="true">
                  {t.icon}
                </span>
                {t.label}
              </button>
            ))}
          </div>
          <div className="my-1 h-px bg-line" />
          <MenuItem
            icon={<LogOut size={16} />}
            onClick={() => {
              setUserMenu(null);
              void signOut();
            }}
          >
            Sign out
          </MenuItem>
        </Popover>
      )}
    </>
  );
}

function Drawer() {
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(ref);
  return (
    <div className="fixed inset-0 z-40 flex md:hidden">
      <div className="anim-fade absolute inset-0 bg-overlay" onClick={() => setDrawer(false)} />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label="List of conversations"
        tabIndex={-1}
        onKeyDown={(event) => {
          // Portalled popovers own their own focus/keys; don't pull their Tab back into the drawer.
          if (event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return;
          if (event.key === 'Escape') { event.stopPropagation(); setDrawer(false); }
          else trapTab(event, ref.current);
        }}
        className="on-side relative flex w-[85%] max-w-xs flex-col bg-side text-side-fg shadow-pop outline-none"
      >
        <nav aria-label="Conversations" className="flex min-h-0 flex-1 flex-col">
          <Content onNavigate={() => setDrawer(false)} />
        </nav>
      </div>
    </div>
  );
}

export function Sidebar() {
  const desktop = useMedia('(min-width: 768px)');
  const open = useDrawer((s) => s.open);
  if (desktop) {
    return (
      <nav aria-label="Conversations" className="on-side flex w-64 shrink-0 flex-col bg-side text-side-fg">
        <Content onNavigate={() => undefined} />
      </nav>
    );
  }
  return open ? <Drawer /> : null;
}
