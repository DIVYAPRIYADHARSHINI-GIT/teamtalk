// Pieces that several screens share and that read from the app's data.
import { Hash, Lock, Megaphone, Users, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { channelLabel, channelTitle, dmPeers, formatShortDate, formatTime, messageSummary, splitSnippet } from '../lib/format.ts';
import { effectivePresence, presenceConnection, presenceLabel } from '../lib/presence.ts';
import { setPanel, useApp } from '../store/store.ts';
import type { ChannelDto, MessageDto, UserDto } from '../types.ts';
import { Avatar, cx, IconButton, PresenceDot, Tag } from './ui.tsx';

export function ChannelIcon({ channel, size = 16, className }: { channel: ChannelDto; size?: number; className?: string }) {
  const Icon = channel.kind !== 'channel' ? Users : channel.isAnnouncement ? Megaphone : channel.visibility === 'private' ? Lock : Hash;
  return <Icon size={size} className={cx('shrink-0', className)} aria-hidden="true" />;
}

/** What a conversation is called for the signed-in person. */
export function useChannelLabel(channel: ChannelDto | undefined): string {
  const users = useApp((s) => s.users);
  const meId = useApp((s) => s.me?.id ?? 0);
  return channel ? channelLabel(channel, users, meId) : '';
}

/** The picture in front of a conversation: the other person's avatar, or an icon. */
export function ConversationMark({ channel, size = 20, surface = 'bg-bg', iconClass, presenceLabelled = false }: { channel: ChannelDto; size?: number; surface?: string; iconClass?: string; presenceLabelled?: boolean }) {
  const users = useApp((s) => s.users);
  const meId = useApp((s) => s.me?.id ?? 0);
  const online = useApp((s) => s.online);
  const connected = useApp((s) => s.conn === 'online');
  if (channel.kind === 'dm') {
    const peer = dmPeers(channel, users, meId)[0];
    const connection = peer ? presenceConnection({ connected, online: online[peer.id] === true, active: peer.isActive }) : 'unknown';
    return (
      <span className="relative inline-flex shrink-0">
        <Avatar user={peer} size={size} />
        <PresenceDot online={connection === 'online'} unknown={connection === 'unknown'} availability={peer?.availability} decorative={presenceLabelled} surface={surface} className="absolute -bottom-1 -right-1" />
      </span>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center justify-center" style={{ width: size, height: size }}>
      <ChannelIcon channel={channel} size={Math.round(size * 0.8)} className={iconClass} />
    </span>
  );
}

export function PanelHeader({ title, subtitle, children }: { title: string; subtitle?: string; children?: ReactNode }) {
  return (
    <header className="safe-top flex min-h-14 shrink-0 items-center gap-2 border-b border-line pl-4 pr-2">
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-[15px] font-bold">{title}</h2>
        {subtitle && <p className="truncate text-xs text-fg-mute">{subtitle}</p>}
      </div>
      {children}
      <IconButton label="Close panel" onClick={() => setPanel(null)}>
        <X size={18} />
      </IconButton>
    </header>
  );
}

/** One person: avatar, name, handle and title, with a presence dot. */
export function PersonLine({ user, online, you = false, size = 32 }: { user: UserDto; online: boolean; you?: boolean; size?: number }) {
  const meId = useApp((s) => s.me?.id);
  const connected = useApp((s) => s.conn === 'online');
  const connection = presenceConnection({ connected, online, self: user.id === meId, active: user.isActive });
  const status = presenceLabel(effectivePresence(connection, user.availability));
  return (
    <span className="flex min-w-0 flex-1 items-center gap-3">
      <span className="relative inline-flex shrink-0">
        <Avatar user={user} size={size} />
        <PresenceDot online={connection === 'online'} unknown={connection === 'unknown'} availability={user.availability} decorative className="absolute -bottom-1 -right-1" />
      </span>
      <span className="min-w-0">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-sm font-semibold">{user.name}</span>
          {you && <span className="shrink-0 text-xs text-fg-mute">(you)</span>}
          {user.role === 'admin' && <Tag tone="accent">Admin</Tag>}
          {!user.isActive && <Tag>Deactivated</Tag>}
        </span>
        <span className="block truncate text-xs text-fg-mute">
          @{user.handle}
          {user.title ? ` · ${user.title}` : ''}
          <span className="sr-only">{`, ${status.toLowerCase()}`}</span>
        </span>
      </span>
    </span>
  );
}

/** A message shown as a card in a list (pins, saved items, search results). */
export function MessageCard({ message, snippet, onOpen, actions, showChannel = true }: { message: MessageDto; snippet?: string; onOpen: () => void; actions?: ReactNode; showChannel?: boolean }) {
  const users = useApp((s) => s.users);
  const channels = useApp((s) => s.channels);
  const meId = useApp((s) => s.me?.id ?? 0);
  const author = users[message.userId];
  const channel = channels[message.channelId];
  return (
    <div className="rounded-xl border border-line bg-bg p-3 hover:border-line-strong">
      <button type="button" onClick={onOpen} className="block w-full rounded-md text-left">
        <span className="flex items-center gap-2 text-xs text-fg-mute">
          <Avatar user={author} size={20} />
          <span className="truncate font-semibold text-fg">{author?.name ?? 'Someone'}</span>
          {showChannel && channel && <span className="truncate">in {channelTitle(channel, users, meId)}</span>}
          <span className="ml-auto shrink-0">
            {formatShortDate(message.createdAt)}, {formatTime(message.createdAt)}
          </span>
        </span>
        <span className="line-clamp-3 mt-1.5 text-sm text-fg-soft [overflow-wrap:anywhere]">{snippet !== undefined && snippet !== '' ? <Snippet text={snippet} /> : messageSummary(message, 240) || 'Shared a file'}</span>
      </button>
      {actions && <div className="mt-2 flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

/** Search result text with the matching words highlighted. */
export function Snippet({ text }: { text: string }) {
  return (
    <>
      {splitSnippet(text).map((part, i) => (part.hit ? <mark key={i}>{part.text}</mark> : <span key={i}>{part.text}</span>))}
    </>
  );
}

export function LoadState({ loading, error, onRetry, what }: { loading: boolean; error: boolean; onRetry: () => void; what: string }) {
  if (error) {
    return (
      <div role="alert" className="px-4 py-6 text-center text-sm text-fg-soft">
        {what} could not be loaded.{' '}
        <button type="button" className="font-semibold text-accent-text underline" onClick={onRetry}>
          Try again
        </button>
      </div>
    );
  }
  if (loading) return <p className="px-4 py-6 text-center text-sm text-fg-mute">Loading…</p>;
  return null;
}
