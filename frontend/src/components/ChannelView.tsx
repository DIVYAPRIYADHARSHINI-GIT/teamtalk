// The middle pane: one conversation with its header, messages and message box.
import { Archive, Bell, BellOff, Check, Info, Menu, Pin, Search, Upload, Users } from 'lucide-react';
import { useEffect, useState, type DragEvent } from 'react';
import { useParams } from 'react-router';
import { dmPeers, effectiveNotify, plural, postBlocker } from '../lib/format.ts';
import { effectivePresence, presenceConnection, presenceLabel } from '../lib/presence.ts';
import { setDrawer } from '../store/drawer.ts';
import { askComposer, attempt, draftKey, enterChannel, go, homeChannelId, joinChannel, leaveChannelView, setModal, setNotify, setPanel, useApp } from '../store/store.ts';
import type { ChannelDto, ChannelNotify } from '../types.ts';
import { ConversationMark, useChannelLabel } from './common.tsx';
import { Composer } from './Composer.tsx';
import { CallActions } from './Collaboration.tsx';
import { MessageList } from './MessageList.tsx';
import { Button, cx, Empty, IconButton, MenuItem, Popover } from './ui.tsx';

const NOTIFY_OPTIONS: { value: ChannelNotify; label: string; hint: string }[] = [
  { value: 'default', label: 'Use my general setting', hint: '' },
  { value: 'all', label: 'Every new message', hint: 'Alert me for everything here' },
  { value: 'mentions', label: 'Mentions only', hint: 'Only when I am mentioned or replied to' },
  { value: 'muted', label: 'Muted', hint: 'No alerts, except a mention by name' },
];

export function NotifyMenu({ channel, anchor, onClose }: { channel: ChannelDto; anchor: HTMLElement; onClose: () => void }) {
  const current = useApp((s) => s.memberships[channel.id]?.notify ?? 'default');
  const mode = useApp((s) => s.me?.settings.notifyMode ?? 'all');
  return (
    <Popover anchor={anchor} onClose={onClose} label="Notifications for this conversation" className="w-72 p-1">
      {NOTIFY_OPTIONS.map((option) => (
        <MenuItem
          key={option.value}
          icon={option.value === current ? <Check size={16} className="text-accent-text" /> : <span className="inline-block w-4" />}
          onClick={() => {
            onClose();
            void attempt(setNotify(channel.id, option.value), 'The notification setting could not be changed.');
          }}
        >
          <span className="block font-medium">{option.label}</span>
          <span className="block text-xs text-fg-mute">{option.value === 'default' ? `Currently: ${mode === 'all' ? 'every new message' : 'mentions only'}` : option.hint}</span>
        </MenuItem>
      ))}
    </Popover>
  );
}

function Header({ channel }: { channel: ChannelDto }) {
  const label = useChannelLabel(channel);
  const membership = useApp((s) => s.memberships[channel.id]);
  const mode = useApp((s) => s.me?.settings.notifyMode ?? 'all');
  const users = useApp((s) => s.users);
  const meId = useApp((s) => s.me?.id ?? 0);
  const online = useApp((s) => s.online);
  const connected = useApp((s) => s.conn === 'online');
  const [bell, setBell] = useState<HTMLElement | null>(null);

  const peer = channel.kind === 'dm' ? dmPeers(channel, users, meId)[0] : undefined;
  const connection = peer ? presenceConnection({ connected, online: online[peer.id] === true, active: peer.isActive }) : 'unknown';
  const subtitle =
    channel.kind === 'channel'
      ? channel.topic || channel.description
      : channel.kind === 'dm'
        ? [peer?.title, peer && !peer.isActive ? 'Deactivated' : presenceLabel(effectivePresence(connection, peer?.availability))].filter(Boolean).join(' · ')
        : plural(channel.memberIds?.length ?? 0, 'person', 'people');
  const notify = membership ? effectiveNotify(membership.notify, mode) : 'all';

  return (
    <header className="safe-top flex min-h-14 shrink-0 items-center gap-1 border-b border-line pl-2 pr-2 md:pl-4">
      <IconButton label="Open the list of conversations" className="md:hidden" onClick={() => setDrawer(true)}>
        <Menu size={20} />
      </IconButton>
      <button type="button" onClick={() => setPanel({ kind: 'details', tab: 'about' })} className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-1.5 py-1 text-left hover:bg-soft" title="Show details">
        <ConversationMark channel={channel} size={22} iconClass="text-fg-soft" presenceLabelled />
        <span className="min-w-0">
          <span className="flex items-center gap-2">
            <h1 className="truncate text-[15px] font-bold">{label}</h1>
            {channel.archivedAt && <span className="shrink-0 rounded-full bg-warn-soft px-2 py-0.5 text-[11px] font-semibold text-warn">Archived</span>}
          </span>
          {subtitle && <span className="block truncate text-xs text-fg-mute">{subtitle}</span>}
        </span>
      </button>
      {channel.kind === 'channel' && (
        <button
          type="button"
          onClick={() => setPanel({ kind: 'details', tab: 'members' })}
          aria-label={`${plural(channel.memberCount, 'member')}. Show members`}
          title="Show members"
          className="hidden h-9 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium text-fg-soft hover:bg-mute hover:text-fg sm:inline-flex"
        >
          <Users size={16} aria-hidden="true" />
          <span className="tabular-nums">{channel.memberCount}</span>
        </button>
      )}
      <CallActions channel={channel} />
      <IconButton label="Pinned messages" className="hidden sm:inline-flex" onClick={() => setPanel({ kind: 'details', tab: 'pins' })}>
        <Pin size={18} />
      </IconButton>
      {membership && (
        <IconButton label={`Notifications: ${notify === 'muted' ? 'muted' : notify === 'mentions' ? 'mentions only' : 'every new message'}`} aria-haspopup="dialog" aria-expanded={bell !== null} onClick={(event) => setBell(bell ? null : event.currentTarget)}>
          {notify === 'muted' ? <BellOff size={18} /> : <Bell size={18} />}
        </IconButton>
      )}
      <IconButton label="Search in this conversation" onClick={() => setPanel({ kind: 'search', channelId: channel.id })}>
        <Search size={18} />
      </IconButton>
      <IconButton label="Details, members and files" onClick={() => setPanel({ kind: 'details', tab: 'about' })}>
        <Info size={18} />
      </IconButton>
      {bell && <NotifyMenu channel={channel} anchor={bell} onClose={() => setBell(null)} />}
    </header>
  );
}

/** Shown instead of the message box when this person cannot write here. */
function Blocked({ channel, reason, canJoin }: { channel: ChannelDto; reason: string; canJoin: boolean }) {
  const [busy, setBusy] = useState(false);
  const join = async () => {
    setBusy(true);
    await attempt(joinChannel(channel.id), 'You could not join this channel.');
    setBusy(false);
  };
  return (
    <div className="safe-bottom shrink-0">
      <div className="mx-3 mb-3 mt-1 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-soft px-4 py-3 md:mx-4">
        <p className="flex min-w-0 items-center gap-2 text-sm text-fg-soft">
          {channel.archivedAt && <Archive size={16} className="shrink-0" aria-hidden="true" />}
          <span>{canJoin ? `You are looking at #${channel.name}. Join to take part.` : reason}</span>
        </p>
        {canJoin && (
          <Button variant="primary" busy={busy} onClick={() => void join()}>
            Join channel
          </Button>
        )}
      </div>
    </div>
  );
}

function Conversation({ channel }: { channel: ChannelDto }) {
  const member = useApp((s) => s.memberships[channel.id] !== undefined);
  const role = useApp((s) => s.me?.role ?? 'member');
  const users = useApp((s) => s.users);
  const meId = useApp((s) => s.me?.id ?? 0);
  const label = useChannelLabel(channel);
  const [dragging, setDragging] = useState(false);

  const peer = channel.kind === 'dm' ? dmPeers(channel, users, meId)[0] : undefined;
  const blocker = postBlocker({ channel, member, role, reply: false, peer });
  const canJoin = !member && !channel.archivedAt && channel.kind === 'channel' && channel.visibility === 'public';

  const hasFiles = (event: DragEvent) => [...event.dataTransfer.types].includes('Files');
  const onDrop = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    setDragging(false);
    if (!blocker) askComposer(draftKey(channel.id, null), { files: [...event.dataTransfer.files] });
  };

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      onDragOver={(event) => {
        if (!hasFiles(event) || blocker) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={onDrop}
    >
      <Header channel={channel} />
      <MessageList key={channel.id} channelId={channel.id} />
      {blocker ? (
        <Blocked channel={channel} reason={blocker} canJoin={canJoin} />
      ) : (
        <div className="safe-bottom">
          <Composer key={channel.id} channelId={channel.id} threadRootId={null} label={channel.kind === 'channel' ? `Message #${label}` : `Message ${label}`} autoFocus />
        </div>
      )}
      {dragging && (
        <div className={cx('pointer-events-none absolute inset-2 z-20 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-accent bg-accent-soft text-accent-text')}>
          <Upload size={28} aria-hidden="true" />
          <p className="font-semibold">Drop files to attach them</p>
        </div>
      )}
    </div>
  );
}

export function ChannelView() {
  const id = Number(useParams().id);
  const channel = useApp((s) => s.channels[id]);
  const known = channel !== undefined;

  useEffect(() => {
    if (!known) return;
    enterChannel(id);
    return () => leaveChannelView(id);
  }, [id, known]);

  if (!channel) {
    const home = homeChannelId();
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <header className="flex min-h-14 shrink-0 items-center border-b border-line px-2 md:hidden">
          <IconButton label="Open the list of conversations" onClick={() => setDrawer(true)}>
            <Menu size={20} />
          </IconButton>
        </header>
        <div className="flex flex-1 items-center justify-center">
          <Empty heading icon={<Info size={22} />} title="This conversation is not available">
            <p>It may be private, or it no longer exists.</p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              {home !== null && (
                <Button variant="primary" onClick={() => go(`/c/${home}`, { replace: true })}>
                  Go to your channels
                </Button>
              )}
              <Button onClick={() => setModal({ kind: 'browse' })}>Browse channels</Button>
            </div>
          </Empty>
        </div>
      </div>
    );
  }
  return <Conversation channel={channel} />;
}
