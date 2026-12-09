// The right pane when it is not showing a thread: conversation details (about, members, pins, files),
// search, mentions and replies, saved messages and scheduled messages.
import { Archive, ArchiveRestore, AtSign, Bookmark, CalendarClock, Download, FileText, LogOut, Megaphone, MessageSquareText, Pencil, Pin, Search, UserMinus, UserPlus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, fileUrl } from '../lib/api.ts';
import { channelTitle, formatFull, formatFuture, formatShortDate, plural, relativeTime, startOfLocalDay } from '../lib/format.ts';
import { useWorkspaceRead } from '../lib/workspace-requests.ts';
import { canReadWorkspaceChannel, searchContinuation } from '../lib/workspace-sections.ts';
import {
  askConfirm,
  attempt,
  goToMessage,
  jumpToMessageId,
  leaveChannel,
  loadMembers,
  loadPins,
  removeMember,
  setArchived,
  setModal,
  setPanel,
  setPinned,
  setSaved,
  toast,
  useApp,
  type DetailsTab,
} from '../store/store.ts';
import type { ChannelDto, FileDto, FilesPage, NotificationDto, NotificationsPage, SavedResponse, ScheduledDto, ScheduledListResponse, SearchResponse, SearchSort } from '../types.ts';
import { NotifyMenu } from './ChannelView.tsx';
import { LoadState, MessageCard, PanelHeader, PersonLine, Snippet, useChannelLabel } from './common.tsx';
import { fileTypeLabel } from './Message.tsx';
import { Avatar, Button, cx, Empty, IconButton, Notice, Spinner, Tabs, Tag, useLoader, useNow } from './ui.tsx';

/** True when this person may rename, archive or remove members: the creator (while a member) or an admin. */
function useCanManage(channel: ChannelDto): boolean {
  const me = useApp((s) => s.me);
  const member = useApp((s) => s.memberships[channel.id] !== undefined);
  return channel.kind === 'channel' && (me?.role === 'admin' || (member && channel.createdBy === me?.id));
}

// ---- details: about -------------------------------------------------------------------------

function AboutTab({ channel }: { channel: ChannelDto }) {
  const users = useApp((s) => s.users);
  const online = useApp((s) => s.online);
  const meId = useApp((s) => s.me?.id ?? 0);
  const membership = useApp((s) => s.memberships[channel.id]);
  const mode = useApp((s) => s.me?.settings.notifyMode ?? 'all');
  const canManage = useCanManage(channel);
  const [bell, setBell] = useState<HTMLElement | null>(null);
  const member = membership !== undefined;
  const archived = Boolean(channel.archivedAt);
  const creator = channel.createdBy !== null ? users[channel.createdBy] : undefined;
  const canEdit = member && !archived && channel.kind === 'channel' && (canManage || !channel.isAnnouncement);

  const leave = async () => {
    const privateNote = channel.visibility === 'private' ? ' This is a private channel: you will need to be added again to come back.' : ' You can join again at any time.';
    if (!(await askConfirm({ title: `Leave #${channel.name}?`, body: `You will stop getting its messages.${privateNote}`, confirmLabel: 'Leave channel', danger: channel.visibility === 'private' }))) return;
    if (await attempt(leaveChannel(channel.id), 'You could not leave this channel.')) setPanel(null);
  };
  const archive = async () => {
    const ok = archived
      ? await askConfirm({ title: `Restore #${channel.name}?`, body: 'People will be able to post in it again.', confirmLabel: 'Restore channel' })
      : await askConfirm({ title: `Archive #${channel.name}?`, body: 'The channel becomes read-only for everyone. Its history stays searchable, and it can be restored later.', confirmLabel: 'Archive channel', danger: true });
    if (ok) await attempt(setArchived(channel.id, !archived), archived ? 'The channel could not be restored.' : 'The channel could not be archived.');
  };

  if (channel.kind !== 'channel') {
    const people = (channel.memberIds ?? []).flatMap((id) => (users[id] ? [users[id]] : []));
    return (
      <div className="space-y-4 p-4">
        <p className="text-sm text-fg-soft">{channel.kind === 'dm' ? 'A direct conversation between two people.' : 'A group conversation.'} Only the people listed here can read it.</p>
        <ul className="space-y-3">
          {people.map((user) => (
            <li key={user.id}>
              <button type="button" className="flex w-full rounded-lg text-left hover:bg-soft" onClick={() => setModal({ kind: 'profile', userId: user.id })}>
                <PersonLine user={user} online={online[user.id] === true} you={user.id === meId} />
              </button>
            </li>
          ))}
        </ul>
        {membership && (
          <Button onClick={(event) => setBell(event.currentTarget)} aria-haspopup="dialog">
            Notifications: {membership.notify === 'default' ? 'general setting' : membership.notify === 'muted' ? 'muted' : membership.notify === 'mentions' ? 'mentions only' : 'every message'}
          </Button>
        )}
        {bell && <NotifyMenu channel={channel} anchor={bell} onClose={() => setBell(null)} />}
      </div>
    );
  }

  return (
    <div className="space-y-5 p-4">
      <div className="flex flex-wrap gap-1.5">
        <Tag tone={channel.visibility === 'private' ? 'warn' : 'neutral'}>{channel.visibility === 'private' ? 'Private' : 'Public'}</Tag>
        {channel.isAnnouncement && <Tag tone="accent">Announcements</Tag>}
        {channel.isDefault && <Tag>Everyone is a member</Tag>}
        {archived && <Tag tone="warn">Archived</Tag>}
      </div>
      {channel.isAnnouncement && (
        <Notice>
          <span className="flex items-start gap-2">
            <Megaphone size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>Only admins can post here. Everyone can react, reply in a thread, and confirm each announcement with "Mark as read".</span>
          </span>
        </Notice>
      )}
      <dl className="space-y-4 text-sm">
        <div>
          <dt className="text-xs font-semibold uppercase tracking-wide text-fg-mute">Topic</dt>
          <dd className="mt-0.5 [overflow-wrap:anywhere]">{channel.topic || <span className="text-fg-mute">No topic set</span>}</dd>
        </div>
        <div>
          <dt className="text-xs font-semibold uppercase tracking-wide text-fg-mute">Description</dt>
          <dd className="mt-0.5 [overflow-wrap:anywhere]">{channel.description || <span className="text-fg-mute">No description</span>}</dd>
        </div>
        <div>
          <dt className="text-xs font-semibold uppercase tracking-wide text-fg-mute">Created</dt>
          <dd className="mt-0.5">
            {creator ? `By ${creator.name} on ` : 'On '}
            {formatShortDate(channel.createdAt)}
          </dd>
        </div>
      </dl>
      <div className="flex flex-wrap gap-2">
        {canEdit && (
          <Button icon={<Pencil size={15} aria-hidden="true" />} onClick={() => setModal({ kind: 'editChannel', channelId: channel.id })}>
            {canManage ? 'Edit channel' : 'Edit topic'}
          </Button>
        )}
        {member && !archived && (
          <Button icon={<UserPlus size={15} aria-hidden="true" />} onClick={() => setModal({ kind: 'addMembers', channelId: channel.id })}>
            Add people
          </Button>
        )}
        {membership && (
          <Button onClick={(event) => setBell(event.currentTarget)} aria-haspopup="dialog">
            Notifications: {membership.notify === 'default' ? (mode === 'all' ? 'every message' : 'mentions only') : membership.notify === 'muted' ? 'muted' : membership.notify === 'mentions' ? 'mentions only' : 'every message'}
          </Button>
        )}
      </div>
      {(member || canManage) && !channel.isDefault && (
        <div className="flex flex-wrap gap-2 border-t border-line pt-4">
          {member && (
            <Button icon={<LogOut size={15} aria-hidden="true" />} onClick={() => void leave()}>
              Leave channel
            </Button>
          )}
          {canManage && (
            <Button icon={archived ? <ArchiveRestore size={15} aria-hidden="true" /> : <Archive size={15} aria-hidden="true" />} onClick={() => void archive()}>
              {archived ? 'Restore channel' : 'Archive channel'}
            </Button>
          )}
        </div>
      )}
      {channel.isDefault && <p className="text-[13px] text-fg-mute">Everyone stays in this channel, so it cannot be left or archived. You can mute it instead.</p>}
      {bell && <NotifyMenu channel={channel} anchor={bell} onClose={() => setBell(null)} />}
    </div>
  );
}

// ---- details: members -------------------------------------------------------------------------

function MembersTab({ channel }: { channel: ChannelDto }) {
  const ids = useApp((s) => s.members[channel.id]);
  const users = useApp((s) => s.users);
  const online = useApp((s) => s.online);
  const connected = useApp((s) => s.conn === 'online');
  const meId = useApp((s) => s.me?.id ?? 0);
  const member = useApp((s) => s.memberships[channel.id] !== undefined);
  const sync = useApp((s) => s.rev.sync);
  const canManage = useCanManage(channel);
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState('');

  const load = () => {
    setFailed(false);
    loadMembers(channel.id).catch(() => setFailed(true));
  };
  useEffect(load, [channel.id, sync]); // eslint-disable-line react-hooks/exhaustive-deps

  const people = (ids ?? [])
    .flatMap((id) => (users[id] ? [users[id]] : []))
    .filter((u) => !filter.trim() || u.name.toLowerCase().includes(filter.trim().toLowerCase()) || u.handle.includes(filter.trim().toLowerCase()))
    .sort((a, b) => Number(online[b.id] === true) - Number(online[a.id] === true) || a.name.localeCompare(b.name));

  const remove = async (userId: number, name: string) => {
    if (!(await askConfirm({ title: `Remove ${name}?`, body: `${name} will no longer be a member of #${channel.name}.`, confirmLabel: 'Remove', danger: true }))) return;
    await attempt(removeMember(channel.id, userId), 'That person could not be removed.');
  };

  return (
    <div className="p-4">
      <div data-keep-clear className="mb-3 flex items-center gap-2">
        <input type="search" className="field" placeholder="Find a member" aria-label="Find a member" value={filter} onChange={(event) => setFilter(event.target.value)} />
        {member && !channel.archivedAt && channel.kind === 'channel' && (
          <Button icon={<UserPlus size={15} aria-hidden="true" />} onClick={() => setModal({ kind: 'addMembers', channelId: channel.id })}>
            Add
          </Button>
        )}
      </div>
      {!ids && <LoadState loading={!failed} error={failed} onRetry={load} what="The member list" />}
      {ids && (
        <>
          <p className="mb-2 text-xs font-semibold text-fg-mute">
            {plural(ids.length, 'member')} · {connected ? `${ids.filter((id) => online[id]).length} online` : 'Live status unavailable'}
          </p>
          <ul className="space-y-1">
            {people.map((user) => (
              <li key={user.id} className="flex items-center gap-2 rounded-lg px-1 py-1.5 hover:bg-soft">
                <button type="button" className="flex min-w-0 flex-1 rounded-md text-left" onClick={() => setModal({ kind: 'profile', userId: user.id })}>
                  <PersonLine user={user} online={online[user.id] === true} you={user.id === meId} />
                </button>
                {canManage && !channel.isDefault && user.id !== meId && (
                  <IconButton size="sm" label={`Remove ${user.name} from this channel`} onClick={() => void remove(user.id, user.name)}>
                    <UserMinus size={15} />
                  </IconButton>
                )}
              </li>
            ))}
          </ul>
          {people.length === 0 && <p className="py-6 text-center text-sm text-fg-mute">Nobody matches "{filter.trim()}".</p>}
        </>
      )}
    </div>
  );
}

// ---- details: pins ------------------------------------------------------------------------------

function PinsTab({ channel }: { channel: ChannelDto }) {
  const ids = useApp((s) => s.pins[channel.id]);
  const messages = useApp((s) => s.messages);
  const sync = useApp((s) => s.rev.sync);
  const me = useApp((s) => s.me);
  const member = useApp((s) => s.memberships[channel.id] !== undefined);
  const [failed, setFailed] = useState(false);
  const canUnpin = member && !channel.archivedAt && (!channel.isAnnouncement || me?.role === 'admin');

  const load = () => {
    setFailed(false);
    loadPins(channel.id).catch(() => setFailed(true));
  };
  useEffect(load, [channel.id, sync]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!ids) return <LoadState loading={!failed} error={failed} onRetry={load} what="Pinned messages" />;
  const pinned = ids.flatMap((id) => (messages[id] ? [messages[id]] : []));
  if (pinned.length === 0) {
    return (
      <Empty icon={<Pin size={22} />} title="Nothing pinned yet">
        Pin an important message from its "More actions" menu so everyone can find it here.
      </Empty>
    );
  }
  return (
    <ul className="space-y-2 p-4">
      {pinned.map((message) => (
        <li key={message.id}>
          <MessageCard
            message={message}
            showChannel={false}
            onOpen={() => goToMessage(message.channelId, message.id, null)}
            actions={
              canUnpin && (
                <Button size="sm" onClick={() => void attempt(setPinned(message.id, false), 'The message could not be unpinned.')}>
                  Unpin
                </Button>
              )
            }
          />
        </li>
      ))}
    </ul>
  );
}

// ---- details: files ------------------------------------------------------------------------------

type FileFilter = 'all' | 'image' | 'document';

function FileRow({ file, showChannel = false, snippet, largeTargets = false }: { file: FileDto; showChannel?: boolean; snippet?: string; largeTargets?: boolean }) {
  const token = useApp((s) => s.fileToken?.token ?? '');
  const uploader = useApp((s) => s.users[file.uploaderId]);
  const channel = useApp((s) => s.channels[file.channelId]);
  const label = useChannelLabel(channel);
  const image = file.kind === 'image';
  return (
    <div className="flex items-center gap-3 rounded-xl border border-line bg-bg p-2.5">
      {image ? (
        <button type="button" aria-label={`Open picture ${file.name}`} onClick={() => setModal({ kind: 'image', file })} className="shrink-0 overflow-hidden rounded-lg border border-line">
          <img src={fileUrl(file.id, token, { thumb: true })} alt="" width={48} height={48} loading="lazy" className="h-12 w-12 object-cover" />
        </button>
      ) : (
        <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent-text">
          <FileText size={20} aria-hidden="true" />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold">{file.name}</p>
        <p className="truncate text-xs text-fg-mute">
          {fileTypeLabel(file)} · {uploader?.name ?? 'Someone'} · {formatShortDate(file.createdAt)}
          {showChannel && channel ? ` · ${channel.kind === 'channel' ? '#' : ''}${label}` : ''}
        </p>
        {snippet && (
          <p className="line-clamp-2 mt-0.5 text-xs text-fg-soft">
            <Snippet text={snippet} />
          </p>
        )}
      </div>
      {file.messageId !== null && (
        <IconButton size="sm" className={largeTargets ? 'min-h-11 min-w-11' : undefined} label={`Show ${file.name} in the conversation`} onClick={() => void attempt(jumpToMessageId(file.messageId as number), 'That message could not be opened.')}>
          <MessageSquareText size={15} />
        </IconButton>
      )}
      <a href={fileUrl(file.id, token, { download: true })} download={file.name} aria-label={`Download ${file.name}`} title="Download" className={cx('inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fg-soft hover:bg-mute hover:text-fg', largeTargets && 'min-h-11 min-w-11')}>
        <Download size={15} aria-hidden="true" />
      </a>
    </div>
  );
}

function FilesTab({ channel }: { channel: ChannelDto }) {
  const rev = useApp((s) => s.rev.files);
  const [filter, setFilter] = useState<FileFilter>('all');
  const [files, setFiles] = useState<FileDto[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const seq = useRef(0);

  const load = async (before?: number) => {
    const mine = ++seq.current;
    setBusy(true);
    setFailed(false);
    try {
      const page = await api.get<FilesPage>(`/api/channels/${channel.id}/files`, { limit: 30, before, kind: filter === 'all' ? undefined : filter });
      if (mine !== seq.current) return;
      setFiles((current) => (before === undefined ? page.files : [...(current ?? []), ...page.files]));
      setHasMore(page.hasMore);
    } catch {
      if (mine === seq.current) setFailed(true);
    } finally {
      if (mine === seq.current) setBusy(false);
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel.id, filter, rev]);

  return (
    <div className="p-4">
      <div data-keep-clear role="group" aria-label="File type" className="mb-3 flex gap-1.5">
        {(['all', 'image', 'document'] as const).map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={filter === value}
            onClick={() => {
              setFiles(null);
              setFilter(value);
            }}
            className={cx('h-8 rounded-full border px-3 text-[13px] font-medium', filter === value ? 'border-accent bg-accent-soft text-accent-text' : 'border-line text-fg-soft hover:bg-soft')}
          >
            {value === 'all' ? 'All files' : value === 'image' ? 'Pictures' : 'Documents'}
          </button>
        ))}
      </div>
      {files === null && <LoadState loading={!failed} error={failed} onRetry={() => void load()} what="The file list" />}
      {files !== null && files.length === 0 && (
        <Empty icon={<FileText size={22} />} title="No files here yet">
          Pictures and documents shared in this conversation are collected here.
        </Empty>
      )}
      {files !== null && files.length > 0 && (
        <>
          <ul className="space-y-2">
            {files.map((file) => (
              <li key={file.id}>
                <FileRow file={file} />
              </li>
            ))}
          </ul>
          {hasMore && (
            <div className="mt-3 text-center">
              <Button busy={busy} onClick={() => void load(files[files.length - 1]?.id)}>
                Show more files
              </Button>
            </div>
          )}
          {failed && (
            <p role="alert" className="mt-2 text-center text-sm text-danger">
              More files could not be loaded.
            </p>
          )}
        </>
      )}
    </div>
  );
}

function DetailsPanel({ tab }: { tab: DetailsTab }) {
  const channel = useApp((s) => (s.activeChannelId !== null ? s.channels[s.activeChannelId] : undefined));
  const label = useChannelLabel(channel);
  if (!channel) {
    return (
      <>
        <PanelHeader title="Details" />
        <p className="p-6 text-center text-sm text-fg-mute">Open a conversation to see its details.</p>
      </>
    );
  }
  const direct = channel.kind !== 'channel';
  const tabs: { id: DetailsTab; label: string; count?: number }[] = [
    { id: 'about', label: 'About' },
    ...(direct ? [] : [{ id: 'members' as const, label: 'Members', count: channel.memberCount }]),
    { id: 'pins', label: 'Pinned' },
    { id: 'files', label: 'Files' },
  ];
  const current = direct && tab === 'members' ? 'about' : tab;
  return (
    <>
      <PanelHeader title={direct ? label : `#${label}`} subtitle={direct ? 'Conversation details' : 'Channel details'} />
      <Tabs label="Details" tabs={tabs} value={current} onChange={(id) => setPanel({ kind: 'details', tab: id })} />
      <div className="scroll min-h-0 flex-1" role="tabpanel" aria-label={tabs.find((t) => t.id === current)?.label}>
        {current === 'about' && <AboutTab channel={channel} />}
        {current === 'members' && <MembersTab key={channel.id} channel={channel} />}
        {current === 'pins' && <PinsTab key={channel.id} channel={channel} />}
        {current === 'files' && <FilesTab key={channel.id} channel={channel} />}
      </div>
    </>
  );
}

// ---- search ----------------------------------------------------------------------------------------

const SEARCH_PAGE = 20;

function SearchPanel({ initialChannelId, initialType = 'messages' }: { initialChannelId?: number; initialType?: 'messages' | 'files' }) {
  const channels = useApp((s) => s.channels);
  const memberships = useApp((s) => s.memberships);
  const users = useApp((s) => s.users);
  const meId = useApp((s) => s.me?.id ?? 0);
  const fileRevision = useApp((s) => s.rev.files);
  const media = initialType === 'files';
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [type, setType] = useState<'messages' | 'files'>(initialType);
  const [channelId, setChannelId] = useState(initialChannelId ? String(initialChannelId) : '');
  const [userId, setUserId] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [sort, setSort] = useState<SearchSort | ''>('');
  const box = useRef<HTMLInputElement>(null);

  // The cursor starts in the search box, also when the panel sits beside the conversation.
  useEffect(() => box.current?.focus(), []);

  // The search runs a moment after typing stops, not on every key.
  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), 300);
    return () => clearTimeout(timer);
  }, [text]);

  const fromDate = startOfLocalDay(from);
  const toDate = startOfLocalDay(to, 1); // the end day is included
  const badRange = fromDate !== null && toDate !== null && fromDate >= toDate;
  const hasFilter = channelId !== '' || userId !== '' || fromDate !== null || toDate !== null;
  const ready = (query !== '' || hasFilter) && !badRange;

  const criteria = {
    q: query, type, channelId: channelId || undefined, userId: userId || undefined,
    from: fromDate?.toISOString(), to: toDate?.toISOString(), sort: sort || undefined,
  };
  const searchPage = (offset: number, signal: AbortSignal) => api.get<SearchResponse>('/api/search', { ...criteria, offset, limit: SEARCH_PAGE }, { signal });
  const { data: result, loading: busy, error, available, refresh, readMore } = useWorkspaceRead<SearchResponse>(
    `search:${JSON.stringify(criteria)}:${type === 'files' ? fileRevision : 0}`, (signal) => searchPage(0, signal), ready, 'The search could not be run. Please try again.',
  );
  const showMore = () => {
    if (!result || searchContinuation(type === 'messages' ? result.messages.length : result.files.length, result.total, result.hasMore) !== 'more') return;
    readMore(
      (previous, signal) => searchPage(type === 'messages' ? previous.messages.length : previous.files.length, signal),
      (previous, next) => ({ ...next, messages: [...previous.messages, ...next.messages], files: [...previous.files, ...next.files] }),
    );
  };

  const channelOptions = Object.values(channels)
    .filter((c) => canReadWorkspaceChannel(c, memberships))
    .map((c) => ({ id: c.id, label: channelTitle(c, users, meId) }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const people = Object.values(users).sort((a, b) => a.name.localeCompare(b.name));
  const shown = result ? (type === 'messages' ? result.messages.length : result.files.length) : 0;
  const continuation = searchContinuation(shown, result?.total ?? 0, result?.hasMore ?? false);
  const clear = () => {
    setChannelId('');
    setUserId('');
    setFrom('');
    setTo('');
    setSort('');
  };

  return (
    <>
      <PanelHeader title={media ? 'Media' : 'Search'} subtitle={media ? 'Shared file search · current access only' : undefined} />
      <div className="shrink-0 space-y-2 border-b border-line p-3">
        {media && <p className="text-xs text-fg-mute">Media reuses TeamTalk’s shared file search. Search pictures and documents in public channels and private conversations you can currently read.</p>}
        <div className="relative">
          <Search size={16} className="pointer-events-none absolute left-3 top-3 text-fg-mute" aria-hidden="true" />
          <input ref={box} data-autofocus type="search" className="field min-h-11 pl-9" placeholder={media ? 'Search shared files' : 'Search messages and files'} aria-label={media ? 'Search shared files' : 'Search messages and files'} value={text} onChange={(event) => setText(event.target.value)} />
        </div>
        <div className="flex items-center gap-2">
          {!media && <div role="group" aria-label="What to search" className="flex gap-1.5">
            {(['messages', 'files'] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={type === value}
                onClick={() => setType(value)}
                className={cx('min-h-11 rounded-full border px-3 text-[13px] font-medium', type === value ? 'border-accent bg-accent-soft text-accent-text' : 'border-line text-fg-soft hover:bg-soft')}
              >
                {value === 'messages' ? 'Messages' : 'Files'}
              </button>
            ))}
          </div>}
          {hasFilter && (
            <button type="button" className="ml-auto min-h-11 rounded text-[13px] font-semibold text-accent-text hover:underline" onClick={clear}>
              Clear filters
            </button>
          )}
        </div>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs font-medium text-fg-soft">
            In
            <select className="field mt-0.5 min-h-11" value={channelId} onChange={(event) => setChannelId(event.target.value)}>
              <option value="">Any conversation</option>
              {channelOptions.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs font-medium text-fg-soft">
            {type === 'messages' ? 'From person' : 'Shared by'}
            <select className="field mt-0.5 min-h-11" value={userId} onChange={(event) => setUserId(event.target.value)}>
              <option value="">Anyone</option>
              {people.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs font-medium text-fg-soft">
            On or after
            <input type="date" className="field mt-0.5 min-h-11" value={from} max={to || undefined} onChange={(event) => setFrom(event.target.value)} />
          </label>
          <label className="text-xs font-medium text-fg-soft">
            On or before
            <input type="date" className="field mt-0.5 min-h-11" value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)} />
          </label>
          <label className="col-span-2 text-xs font-medium text-fg-soft">
            Order
            <select className="field mt-0.5 min-h-11" value={sort} onChange={(event) => setSort(event.target.value as SearchSort | '')}>
              <option value="">{query ? 'Best match first' : 'Newest first'}</option>
              {query && <option value="newest">Newest first</option>}
            </select>
          </label>
        </div>
        {badRange && (
          <p role="alert" className="text-[13px] text-danger">
            The start date must be on or before the end date.
          </p>
        )}
      </div>

      <div role="region" aria-label={media ? 'Media results' : 'Search results'} tabIndex={0} className="scroll min-h-0 flex-1 p-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent" aria-busy={busy}>
        <p className="sr-only" role="status">
          {result && !busy ? `${plural(result.total, 'result')} found` : ''}
        </p>
        {error && (
          <Notice tone="danger">
            <span role="alert">{error}</span>
            <Button className="mt-2 min-h-11" disabled={busy} onClick={refresh}>Try again</Button>
          </Notice>
        )}
        {!available && <Notice tone="warn"><p role="status">Reconnect to search with your current access. Previously loaded results are cleared while disconnected.</p></Notice>}
        {!ready && !badRange && (
          <Empty icon={<Search size={22} />} title={media ? 'Find shared files' : 'Search TeamTalk'}>
            {media ? 'Enter a word, or choose a conversation, a person or dates to find files. This search needs a word or filter; it does not browse all files with a blank search.' : 'Type a word, or choose a conversation, a person or dates. Put words in "quotes" to find an exact phrase.'}
          </Empty>
        )}
        {ready && !result && busy && (
          <p className="flex items-center justify-center gap-2 py-8 text-sm text-fg-mute">
            <Spinner size={14} /> Searching…
          </p>
        )}
        {result && shown === 0 && !error && (
          <Empty icon={<Search size={22} />} title="Nothing found">
            Try fewer or different words, or remove a filter.
          </Empty>
        )}
        {result && shown > 0 && (
          <>
            <p className="mb-2 text-xs font-semibold text-fg-mute">{plural(result.total, 'result')}</p>
            <ul className="space-y-2">
              {type === 'messages'
                ? result.messages.map(({ message, snippet }) => (
                    <li key={message.id}>
                      <MessageCard message={message} snippet={snippet} onOpen={() => goToMessage(message.channelId, message.id, message.threadRootId)} />
                    </li>
                  ))
                : result.files.map(({ file, snippet }) => (
                    <li key={file.id}>
                      <FileRow file={file} showChannel snippet={snippet} largeTargets={media} />
                    </li>
                  ))}
            </ul>
            {continuation === 'limited' && <p role="status" className="mt-3 text-sm text-fg-soft">Showing the first {shown.toLocaleString()} matching results. Narrow your search or filters to see more; the current results have been kept.</p>}
            {continuation === 'more' && (
              <div className="mt-3 text-center">
                <Button className="min-h-11" busy={busy} onClick={showMore}>
                  Show more results
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
}

// ---- mentions and replies -----------------------------------------------------------------------------

function ActivityPanel() {
  const rev = useApp((s) => s.rev.activity);
  const users = useApp((s) => s.users);
  const channels = useApp((s) => s.channels);
  const meId = useApp((s) => s.me?.id ?? 0);
  const unreadTotal = useApp((s) => s.notificationsUnread);
  const now = useNow();
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [items, setItems] = useState<NotificationDto[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const seq = useRef(0);

  const load = async (before?: number) => {
    const mine = ++seq.current;
    setBusy(true);
    setFailed(false);
    try {
      const page = await api.get<NotificationsPage>('/api/notifications', { limit: 30, before, unread: unreadOnly ? 1 : undefined });
      if (mine !== seq.current) return;
      setItems((current) => (before === undefined ? page.items : [...(current ?? []), ...page.items]));
      setHasMore(page.hasMore);
    } catch {
      if (mine === seq.current) setFailed(true);
    } finally {
      if (mine === seq.current) setBusy(false);
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rev, unreadOnly]);

  const open = (n: NotificationDto) => {
    if (!n.readAt) void api.post('/api/notifications/read', { ids: [n.id] }, { idempotent: true }).catch(() => undefined);
    goToMessage(n.channelId, n.messageId, n.threadRootId);
  };
  const title = (n: NotificationDto) => {
    const actor = users[n.actorId]?.name ?? 'Someone';
    const channel = channels[n.channelId];
    const where = channel ? channelTitle(channel, users, meId) : 'a conversation';
    return n.kind === 'mention' ? `${actor} mentioned you in ${where}` : n.kind === 'thread_reply' ? `${actor} replied in a thread in ${where}` : `${actor} posted an announcement in ${where}`;
  };

  return (
    <>
      <PanelHeader title="Mentions and replies" subtitle={unreadTotal > 0 ? `${unreadTotal} unread` : 'All caught up'} />
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
        <label className="flex items-center gap-2 text-[13px]">
          <input type="checkbox" checked={unreadOnly} onChange={(event) => setUnreadOnly(event.target.checked)} /> Unread only
        </label>
        <Button size="sm" className="ml-auto" disabled={unreadTotal === 0} onClick={() => void attempt(api.post('/api/notifications/read', { all: true }, { idempotent: true }), 'These could not be marked as read.')}>
          Mark all as read
        </Button>
      </div>
      <div className="scroll min-h-0 flex-1">
        {items === null && <LoadState loading={!failed} error={failed} onRetry={() => void load()} what="Your mentions and replies" />}
        {items !== null && items.length === 0 && (
          <Empty icon={<AtSign size={22} />} title={unreadOnly ? 'Nothing unread' : 'Nothing here yet'}>
            When someone mentions you, replies in a thread you are part of, or posts an announcement, it shows up here.
          </Empty>
        )}
        {items !== null && items.length > 0 && (
          <ul>
            {items.map((n) => (
              <li key={n.id} className="border-b border-line">
                <button type="button" onClick={() => open(n)} className={cx('flex w-full gap-3 px-4 py-3 text-left hover:bg-soft', !n.readAt && 'bg-accent-soft')}>
                  <Avatar user={users[n.actorId]} size={32} />
                  <span className="min-w-0 flex-1">
                    <span className={cx('block text-sm', !n.readAt ? 'font-bold' : 'font-medium')}>
                      {title(n)}
                      {!n.readAt && <span className="sr-only"> (unread)</span>}
                    </span>
                    <span className="line-clamp-2 text-[13px] text-fg-soft [overflow-wrap:anywhere]">{n.excerpt || 'Shared a file'}</span>
                    <span className="mt-0.5 block text-xs text-fg-mute" title={formatFull(n.createdAt)}>
                      {relativeTime(n.createdAt, now)}
                    </span>
                  </span>
                  {!n.readAt && <span aria-hidden="true" className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full bg-badge" />}
                </button>
              </li>
            ))}
          </ul>
        )}
        {items !== null && hasMore && (
          <div className="p-3 text-center">
            <Button busy={busy} onClick={() => void load(items[items.length - 1]?.id)}>
              Show older
            </Button>
          </div>
        )}
      </div>
    </>
  );
}

// ---- saved messages ----------------------------------------------------------------------------------

function SavedPanel() {
  const rev = useApp((s) => s.rev.saved);
  const { data, loading, error, available, refresh } = useWorkspaceRead<SavedResponse>(`saved:${rev}`, (signal) => api.get('/api/saved', undefined, { signal }));
  return (
    <>
      <PanelHeader title="Saved messages" subtitle="Only you can see this list" />
      <div className="scroll min-h-0 flex-1 p-3">
        <p className="mb-3 text-xs text-fg-mute">Starred is a shortcut to this same saved-message list.</p>
        {!available && <Notice tone="warn">Reconnect to view saved messages with your current access.</Notice>}
        {!data && available && <LoadState loading={loading} error={error !== null} onRetry={refresh} what="Your saved messages" />}
        {data && data.items.length === 0 && (
          <Empty icon={<Bookmark size={22} />} title="Nothing saved yet">
            Use the bookmark on a message to keep it here for later.
          </Empty>
        )}
        {data && data.items.length > 0 && (
          <ul className="space-y-2">
            {data.items.map(({ message }) => (
              <li key={message.id}>
                <MessageCard
                  message={message}
                  onOpen={() => goToMessage(message.channelId, message.id, message.threadRootId)}
                  actions={
                    <Button size="sm" onClick={() => void attempt(setSaved(message.id, false), 'This could not be removed.')}>
                      Remove
                    </Button>
                  }
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

// ---- scheduled messages --------------------------------------------------------------------------------

function ScheduledPanel() {
  const rev = useApp((s) => s.rev.scheduled);
  const channels = useApp((s) => s.channels);
  const users = useApp((s) => s.users);
  const meId = useApp((s) => s.me?.id ?? 0);
  const now = useNow();
  const { data, loading, error, reload } = useLoader(() => api.get<ScheduledListResponse>('/api/scheduled'), [rev]);

  const where = (item: ScheduledDto) => {
    const channel = channels[item.channelId];
    return channel ? channelTitle(channel, users, meId) : 'a conversation you can no longer see';
  };
  const cancel = async (item: ScheduledDto) => {
    if (item.status === 'pending' && !(await askConfirm({ title: 'Cancel this scheduled message?', body: 'It will not be sent. This cannot be undone.', confirmLabel: 'Cancel message', danger: true }))) return;
    if (await attempt(api.del(`/api/scheduled/${item.id}`), 'The message could not be removed.')) reload();
  };
  const sendNow = async (item: ScheduledDto) => {
    if (await attempt(api.post(`/api/scheduled/${item.id}/send`, undefined, { idempotent: true }), 'The message could not be sent.')) {
      toast('success', 'Sending now.');
      reload();
    }
  };

  return (
    <>
      <PanelHeader title="Scheduled messages" subtitle="Sent for you at the time you choose" />
      <div className="scroll min-h-0 flex-1 p-3">
        {!data && <LoadState loading={loading} error={error} onRetry={reload} what="Your scheduled messages" />}
        {data && data.items.length === 0 && (
          <Empty icon={<CalendarClock size={22} />} title="Nothing scheduled">
            Write a message, then use the calendar button in the message box to send it later.
          </Empty>
        )}
        {data && data.items.length > 0 && (
          <ul className="space-y-2">
            {data.items.map((item) => (
              <li key={item.id} className="rounded-xl border border-line bg-bg p-3">
                <p className="flex flex-wrap items-center gap-2 text-xs text-fg-mute">
                  <Tag tone={item.status === 'pending' ? 'accent' : item.status === 'sent' ? 'success' : 'danger'}>{item.status === 'pending' ? 'Waiting' : item.status === 'sent' ? 'Sent' : 'Not sent'}</Tag>
                  <span className="font-semibold text-fg">{where(item)}</span>
                  <span title={formatFull(item.status === 'sent' && item.sentAt ? item.sentAt : item.sendAt)}>
                    {item.status === 'sent' && item.sentAt ? relativeTime(item.sentAt, now) : item.status === 'pending' ? formatFuture(item.sendAt, now) : `was due ${relativeTime(item.sendAt, now)}`}
                  </span>
                </p>
                <p className="line-clamp-3 mt-1.5 whitespace-pre-wrap text-sm text-fg-soft [overflow-wrap:anywhere]">{item.body}</p>
                {item.status === 'failed' && (
                  <p role="alert" className="mt-1.5 text-[13px] text-danger">
                    {item.error ?? 'This message could not be sent.'}
                  </p>
                )}
                <div className="mt-2 flex flex-wrap gap-2">
                  {item.status === 'pending' && (
                    <>
                      <Button size="sm" onClick={() => setModal({ kind: 'schedule', channelId: item.channelId, body: item.body, edit: item })}>
                        Edit
                      </Button>
                      <Button size="sm" onClick={() => void sendNow(item)}>
                        Send now
                      </Button>
                      <Button size="sm" onClick={() => void cancel(item)}>
                        Cancel
                      </Button>
                    </>
                  )}
                  {item.status === 'failed' && (
                    <>
                      <Button size="sm" onClick={() => setModal({ kind: 'schedule', channelId: item.channelId, body: item.body, edit: item })}>
                        Choose a new time
                      </Button>
                      <Button size="sm" onClick={() => void cancel(item)}>
                        Remove
                      </Button>
                    </>
                  )}
                  {item.status === 'sent' && (
                    <>
                      {item.sentMessageId !== null && channels[item.channelId] && (
                        <Button size="sm" onClick={() => goToMessage(item.channelId, item.sentMessageId as number, null)}>
                          Show message
                        </Button>
                      )}
                      <Button size="sm" onClick={() => void cancel(item)}>
                        Remove from list
                      </Button>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

export function SidePanel() {
  const panel = useApp((s) => s.panel);
  if (!panel || panel.kind === 'thread') return null;
  switch (panel.kind) {
    case 'details':
      return <DetailsPanel tab={panel.tab} />;
    case 'search':
      return <SearchPanel key={`${panel.channelId ?? 0}:${panel.initialType ?? 'messages'}`} initialChannelId={panel.channelId} initialType={panel.initialType} />;
    case 'activity':
      return <ActivityPanel />;
    case 'saved':
      return <SavedPanel />;
    case 'scheduled':
      return <ScheduledPanel />;
  }
}
