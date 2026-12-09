// Screenshot navigation mapped to existing TeamTalk features. Calls is a read-only history view.
import { ArrowUpRight, Compass, ExternalLink, Megaphone, Menu, Phone, PhoneIncoming, PhoneOutgoing, RefreshCw, Video } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { onCollaborationEvent } from '../lib/collaboration-events.ts';
import { onWorkspaceAccessEvent } from '../lib/workspace-events.ts';
import { formatFull, plural } from '../lib/format.ts';
import { readCallHistoryPage, useWorkspaceRead } from '../lib/workspace-requests.ts';
import { announcementChannels, callDirection, callHistoryReason, callHistoryStatus, canShowCallHistory, mergeCallHistory, META_AI_URL, recordedCallDuration, refreshesCallHistory } from '../lib/workspace-sections.ts';
import { setDrawer } from '../store/drawer.ts';
import { setModal, setPanel, useApp } from '../store/store.ts';
import type { CallHistoryDto, CallHistoryResponse, ChannelDto, MembershipDto, UserDto } from '../types.ts';
import { ChannelIcon } from './common.tsx';
import { Avatar, Button, Empty, IconButton, Notice, Spinner, Tag } from './ui.tsx';

const OPEN_LINK = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-line-strong bg-bg px-4 py-2 text-sm font-medium text-fg hover:bg-soft';

function SectionHeader({ title, subtitle, icon }: { title: string; subtitle: string; icon: ReactNode }) {
  return <header className="safe-top flex min-h-16 shrink-0 items-center gap-3 border-b border-line px-3 py-2 md:px-6">
    <IconButton label="Open the list of conversations" className="min-h-11 min-w-11 md:hidden" onClick={() => setDrawer(true)}><Menu size={20} /></IconButton>
    <span className="hidden h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent-text sm:inline-flex" aria-hidden="true">{icon}</span>
    <div className="min-w-0"><h1 className="text-lg font-bold">{title}</h1><p className="text-xs text-fg-mute">{subtitle}</p></div>
  </header>;
}

export function AnnouncementChannels({ channels, memberships }: { channels: ChannelDto[]; memberships: Record<number, MembershipDto> }) {
  return <ul aria-label="Announcement channels" className="space-y-3">
    {channels.map((channel) => <li key={channel.id} className="rounded-xl border border-line bg-bg p-4">
      <div className="flex items-start gap-3">
        <span className="mt-1 text-accent-text"><ChannelIcon channel={channel} size={20} /></span>
        <div className="min-w-0 flex-1">
          <h2 className="break-words font-semibold">#{channel.name}</h2>
          <div className="mt-1 flex flex-wrap gap-1.5">
            <Tag tone="accent">Announcements</Tag>
            <Tag>{memberships[channel.id] ? 'Joined' : 'Public preview'}</Tag>
            {channel.visibility === 'private' && <Tag tone="warn">Private</Tag>}
            {channel.archivedAt && <Tag>Archived · read-only</Tag>}
          </div>
          {(channel.description || channel.topic) && <p className="mt-3 whitespace-pre-wrap text-sm text-fg-soft [overflow-wrap:anywhere]">{channel.description || channel.topic}</p>}
          <Link to={`/c/${channel.id}`} onClick={() => setPanel(null)} className={`${OPEN_LINK} mt-3`} aria-label={`Open announcement channel ${channel.name}`}>
            Open announcement channel <ArrowUpRight size={15} aria-hidden="true" />
          </Link>
        </div>
      </div>
    </li>)}
  </ul>;
}

export function UpdatesPage() {
  const channels = useApp((state) => state.channels);
  const memberships = useApp((state) => state.memberships);
  const [showArchived, setShowArchived] = useState(false);
  const announcements = announcementChannels({ channels, memberships }, showArchived);
  return <>
    <SectionHeader title="Updates" subtitle="Existing announcement channels" icon={<Megaphone size={21} />} />
    <div role="region" aria-label="Updates content" tabIndex={0} className="scroll min-h-0 flex-1 p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent md:p-6">
      <div className="mx-auto max-w-3xl">
        <p className="text-sm text-fg-soft">Updates brings together TeamTalk’s announcement channels. These are lasting channel conversations, not disappearing status posts. Open a channel to read announcements or use its existing reply and read-confirmation controls.</p>
        <div data-keep-clear className="my-4 flex flex-wrap items-center justify-between gap-2">
          <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />Show archived</label>
          <Button className="min-h-11" icon={<Compass size={16} aria-hidden="true" />} onClick={() => setModal({ kind: 'browse' })}>Browse channels</Button>
        </div>
        <p role="status" className="mb-3 text-xs text-fg-mute">{plural(announcements.length, 'announcement channel')} shown · public channels and private channels you belong to.</p>
        {announcements.length ? <AnnouncementChannels channels={announcements} memberships={memberships} /> : <Empty icon={<Megaphone size={24} />} title="No announcement channels to show">Browse the existing channels, or include archived channels. No status posts are created here.</Empty>}
      </div>
    </div>
  </>;
}

/** Pure presentation: render only the history DTO's named fields, never a live call object. */
export function CallHistoryList({ calls, meId, users }: { calls: CallHistoryDto[]; meId: number; users: Record<number, UserDto> }) {
  return <ol aria-label="Call history" className="space-y-3">
    {calls.map((call) => {
      const direction = callDirection(call, meId);
      if (!direction) return null;
      const peerId = call.callerId === meId ? call.calleeId : call.callerId;
      const peer = users[peerId], name = peer?.name || 'Teammate';
      const Direction = direction === 'Incoming' ? PhoneIncoming : PhoneOutgoing;
      const Kind = call.kind === 'video' ? Video : Phone;
      const validTime = Number.isFinite(Date.parse(call.createdAt));
      const reason = callHistoryReason(call.reason);
      return <li key={call.id} data-call-history-id={call.id} className="rounded-xl border border-line bg-bg p-4">
        <div className="flex items-start gap-3">
          <Avatar user={peer} size={40} />
          <div className="min-w-0 flex-1">
            <h2 className="break-words font-semibold">{name}</h2>
            <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-fg-soft"><Direction size={15} aria-hidden="true" />{direction}<span aria-hidden="true">·</span><Kind size={15} aria-hidden="true" />{call.kind === 'video' ? 'Video call' : 'Voice call'}</p>
            <p className="mt-1 text-xs text-fg-mute">{validTime ? <time dateTime={call.createdAt}>{formatFull(call.createdAt)}</time> : 'Time unavailable'}</p>
            <div className="mt-3 flex flex-wrap items-center gap-2"><Tag tone={call.state === 'missed' || call.state === 'failed' ? 'warn' : call.state === 'active' ? 'accent' : 'neutral'}>{callHistoryStatus(call, meId)}</Tag>{reason && <span className="text-xs text-fg-mute">{reason}</span>}</div>
            <dl className="mt-3 text-sm"><div className="flex flex-wrap gap-x-2"><dt className="text-fg-mute">Recorded duration:</dt><dd className="tabular-nums">{recordedCallDuration(call)}</dd></div></dl>
            <Link className={`${OPEN_LINK} mt-3`} to={`/c/${call.channelId}`} onClick={() => setPanel(null)} aria-label={`Open conversation with ${name}`}>Open conversation <ArrowUpRight size={15} aria-hidden="true" /></Link>
          </div>
        </div>
      </li>;
    })}
  </ol>;
}

export function CallsPage() {
  const me = useApp((state) => state.me);
  const users = useApp((state) => state.users);
  const channels = useApp((state) => state.channels);
  const memberships = useApp((state) => state.memberships);
  const { data, error, loading, available, refresh, readMore } = useWorkspaceRead<CallHistoryResponse>('call-history',
    (signal) => readCallHistoryPage(signal), true, 'Call history could not be loaded. Refresh to try again.');
  useEffect(() => onCollaborationEvent((event) => {
    if (refreshesCallHistory(event, useApp.getState().me?.id ?? 0)) refresh();
  }), [refresh]);
  useEffect(() => onWorkspaceAccessEvent(refresh), [refresh]);
  const calls = (data?.calls ?? []).filter((call) => canShowCallHistory(call, { me, users, channels, memberships }));
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const loadMore = () => readMore(
    (previous, signal) => previous.nextCursor === null ? Promise.resolve(previous) : readCallHistoryPage(signal, previous.nextCursor),
    (previous, next) => ({ ...next, calls: mergeCallHistory(previous.calls, next.calls) }),
  );
  return <>
    <SectionHeader title="Calls" subtitle="Existing one-to-one call history" icon={<Phone size={21} />} />
    <div role="region" aria-label="Calls content" tabIndex={0} className="scroll min-h-0 flex-1 p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent md:p-6">
      <section className="mx-auto max-w-3xl" aria-label="Your call history" aria-busy={loading}>
        <div data-keep-clear className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <p className="max-w-lg text-sm text-fg-soft">Your incoming and outgoing calls in eligible two-person conversations you still belong to. Admins do not get access to other people’s calls.</p>
          <Button className="min-h-11" icon={<RefreshCw size={16} aria-hidden="true" />} disabled={!available || loading} onClick={refresh}>Refresh call history</Button>
        </div>
        <p className="mb-4 text-xs text-fg-mute">Newest first · times in {zone}. Duration uses stored start and end times only; no estimate is shown for unfinished or unconnected calls. Call updates and reconnects refresh this list.</p>
        {!available && <Notice tone="warn"><p role="status">Reconnect to view call history with your current access. Previously loaded calls are cleared while disconnected.</p></Notice>}
        {error && <Notice tone="danger" className="mb-4"><p role="alert">{error}</p><Button className="mt-2 min-h-11" onClick={refresh}>Try again</Button></Notice>}
        {loading && !data && <p role="status" className="flex items-center justify-center gap-2 py-8 text-sm text-fg-mute"><Spinner />Loading call history…</p>}
        {data && (calls.length ? <CallHistoryList calls={calls} meId={me?.id ?? 0} users={users} /> : <Empty icon={<Phone size={24} />} title="No calls to show">Only calls you participated in, in currently eligible direct conversations, appear here. No sample calls are invented.</Empty>)}
        {data && <p role="status" className="mt-4 text-sm text-fg-soft">{plural(calls.length, 'call')} shown{data.nextCursor === null ? ' · End of currently available history' : ''}.</p>}
        {data?.nextCursor && <Button className="mt-3 min-h-11" busy={loading} onClick={loadMore}>Load earlier calls</Button>}
        <p className="mt-5 text-xs text-fg-mute">Open a conversation to use its existing call controls. Viewing history never starts a call or requests your microphone or camera.</p>
      </section>
    </div>
  </>;
}

export function MetaAiDisclosure() {
  return <section aria-label="About Meta AI external service" className="rounded-xl border border-line bg-bg p-5">
    <h2 className="text-lg font-bold">A separate external service</h2>
    <p className="mt-3 text-sm text-fg-soft">Meta AI is not a native TeamTalk integration. TeamTalk is not affiliated with Meta AI or WhatsApp.</p>
    <p className="mt-3 text-sm text-fg-soft">No TeamTalk messages, files or conversation context are sent automatically. Nothing is embedded or prefetched here. The external site opens only when you choose the link below.</p>
    <p className="mt-3 text-sm text-fg-soft">Anything you choose to enter on Meta AI is handled by that service under its own terms and privacy policy. It may require a separate account and may not be available in every region.</p>
    <p className="mt-4 break-all text-xs text-fg-mute">Destination: {META_AI_URL}</p>
    <a href={META_AI_URL} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className={`${OPEN_LINK} mt-3`}>
      Open Meta AI <ExternalLink size={16} aria-hidden="true" /><span className="sr-only"> (external service, opens in a new tab)</span>
    </a>
  </section>;
}

export function MetaAiPage() {
  return <>
    <SectionHeader title="Meta AI" subtitle="External service · not a TeamTalk integration" icon={<ExternalLink size={21} />} />
    <div role="region" aria-label="Meta AI information" tabIndex={0} className="scroll min-h-0 flex-1 p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent md:p-6">
      <div className="mx-auto max-w-3xl"><MetaAiDisclosure /><Link to="/" className={`${OPEN_LINK} mt-4`} onClick={() => setPanel(null)}>Back to chats</Link></div>
    </div>
  </>;
}
