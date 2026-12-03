// The scrolling list of messages in a conversation. It keeps your place when older messages load
// above, stays at the newest message while you are there, and opens at the "New messages" line.
import { ArrowDown } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { continuesRun, dayKey, dayLabel, messageSummary, plural } from '../lib/format.ts';
import { emptyView, type Pending } from '../store/reducer.ts';
import { discardPending, loadNewer, loadOlder, reloadChannel, retryPending, setScrolledUp, useApp } from '../store/store.ts';
import type { ChannelDto, MessageDto } from '../types.ts';
import { ChannelIcon, useChannelLabel } from './common.tsx';
import { Markdown } from './Markdown.tsx';
import { MessageRow, useMessageCtx } from './Message.tsx';
import { Avatar, Button, cx, Spinner, useNow } from './ui.tsx';

/** A message this person sent that the server has not confirmed yet. */
export function PendingRow({ pending }: { pending: Pending }) {
  const me = useApp((s) => s.me);
  const failed = pending.status === 'failed';
  return (
    <div className="mt-1.5 flex gap-3 px-4 pb-0.5 pt-1" data-pending={pending.clientId}>
      <div className="w-9 shrink-0">
        <Avatar user={me ?? undefined} size={36} className={failed ? 'mt-0.5' : 'mt-0.5 opacity-60'} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="font-bold">{me?.name}</span>
          <span className={cx('text-xs', failed ? 'font-semibold text-danger' : 'text-fg-mute')}>{failed ? 'Not sent' : 'Sending…'}</span>
        </div>
        <div className={failed ? '' : 'text-fg-soft'}>
          {pending.body && <Markdown text={pending.body} />}
          {pending.files.length > 0 && <p className="text-[13px] text-fg-mute">{pending.files.map((f) => f.name).join(', ')}</p>}
        </div>
        {failed && (
          <div role="alert" className="mt-1 flex flex-wrap items-center gap-2 text-[13px]">
            <span className="text-danger">{pending.error}</span>
            <Button size="sm" onClick={() => retryPending(pending.clientId)}>
              Try again
            </Button>
            <Button size="sm" variant="ghost" onClick={() => discardPending(pending.clientId)}>
              Discard
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Shown above the first message of a conversation. */
function Beginning({ channel }: { channel: ChannelDto }) {
  const label = useChannelLabel(channel);
  return (
    <div className="px-4 pb-3 pt-8">
      <div className="mb-2 flex h-12 w-12 items-center justify-center rounded-xl bg-accent-soft text-accent-text">
        <ChannelIcon channel={channel} size={24} />
      </div>
      {channel.kind === 'channel' ? (
        <>
          <h2 className="text-xl font-bold">Welcome to #{label}</h2>
          <p className="mt-0.5 max-w-xl text-sm text-fg-soft">{channel.description || 'This is the very beginning of this channel.'}</p>
        </>
      ) : (
        <>
          <h2 className="text-xl font-bold">{label}</h2>
          <p className="mt-0.5 max-w-xl text-sm text-fg-soft">
            {channel.kind === 'dm' ? `This is the start of your direct messages with ${label}.` : 'This is the start of this group conversation.'} Only the people in it can read it.
          </p>
        </>
      )}
    </div>
  );
}

function Divider({ label }: { label: string }) {
  return (
    <div role="separator" aria-label={label} className="my-2 flex items-center px-4">
      <span className="h-px flex-1 bg-line" />
      <span className="mx-3 rounded-full border border-line bg-bg px-3 py-0.5 text-xs font-semibold text-fg-soft">{label}</span>
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}

type Item = { kind: 'day'; key: string; label: string } | { kind: 'new'; key: string } | { kind: 'message'; key: string; message: MessageDto; compact: boolean };

export function MessageList({ channelId }: { channelId: number }) {
  const view = useApp((s) => s.views[channelId] ?? emptyView);
  const messages = useApp((s) => s.messages);
  const allPending = useApp((s) => s.pending);
  const marker = useApp((s) => s.markers[channelId]);
  const highlight = useApp((s) => s.highlight);
  const active = useApp((s) => s.activeChannelId === channelId);
  const scrolledUp = useApp((s) => s.scrolledUp);
  const unread = useApp((s) => s.memberships[channelId]?.unread ?? 0);
  const channel = useApp((s) => s.channels[channelId]);
  const label = useChannelLabel(channel);
  const ctx = useMessageCtx(channelId);
  const today = dayKey(useNow());

  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  /** True while the newest message is on screen: the list then follows new messages. */
  const stick = useRef(true);
  const toBottom = useRef(false);
  const shownNonce = useRef(0);
  const pendingBefore = useRef(0);
  /** A message on screen and where it was, so it can be kept in place when the list changes above it. */
  const anchor = useRef<{ id: string; top: number; scrollTop: number } | null>(null);
  const lastSeenId = useRef<number | undefined>(undefined);
  const [positioned, setPositioned] = useState(false);
  const [announce, setAnnounce] = useState('');

  const items = useMemo(() => {
    const out: Item[] = [];
    const now = new Date();
    let previous: MessageDto | undefined;
    let day = '';
    let lineDone = marker === undefined;
    for (const id of view.ids) {
      const message = messages[id];
      if (!message) continue;
      let broke = false;
      const key = dayKey(new Date(message.createdAt));
      if (key !== day) {
        out.push({ kind: 'day', key: `d${key}`, label: dayLabel(message.createdAt, now) });
        day = key;
        broke = true;
      }
      if (!lineDone && marker !== undefined && id > marker && message.userId !== ctx.meId && message.kind !== 'system') {
        out.push({ kind: 'new', key: 'new' });
        lineDone = true;
        broke = true;
      }
      out.push({ kind: 'message', key: `m${id}`, message, compact: !broke && continuesRun(previous, message) });
      previous = message;
    }
    return out;
    // `today` is listed so "Today" and "Yesterday" labels change at midnight.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.ids, messages, marker, ctx.meId, today]);

  const pending = allPending.filter((p) => p.channelId === channelId && p.threadRootId === null);
  const gap = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight;

  const recordAnchor = () => {
    const el = scroller.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + 80, box.top + 48)?.closest<HTMLElement>('[data-mid]');
    // When something covers the list (a dialog, the mobile sidebar) the earlier anchor is kept; it stays valid.
    if (hit?.dataset.mid && el.contains(hit)) anchor.current = { id: hit.dataset.mid, top: hit.getBoundingClientRect().top - box.top, scrollTop: el.scrollTop };
  };

  /** Puts the anchored message back where it was, allowing for any scrolling the person did since. */
  const restoreAnchor = () => {
    const el = scroller.current;
    const a = anchor.current;
    if (!el || !a) return;
    const target = el.querySelector<HTMLElement>(`[data-mid="${a.id}"]`);
    if (!target) return;
    const expected = a.top - (el.scrollTop - a.scrollTop);
    const shift = target.getBoundingClientRect().top - el.getBoundingClientRect().top - expected;
    if (Math.abs(shift) > 1) el.scrollTop += shift;
  };

  // Runs after every change to the list, before the browser paints.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !view.loaded || !active) return;
    // Sending a message brings the newest messages back into view.
    if (pending.length > pendingBefore.current) {
      if (view.hasMoreAfter) {
        toBottom.current = true;
        void reloadChannel(channelId);
      } else stick.current = true;
    }
    pendingBefore.current = pending.length;
    const target = highlight && highlight.nonce !== shownNonce.current ? el.querySelector<HTMLElement>(`[data-mid="${highlight.id}"]`) : null;
    if (highlight && target) {
      // A message opened from search, a notification or a pin: bring it to the middle once.
      shownNonce.current = highlight.nonce;
      target.scrollIntoView({ block: 'center' });
      stick.current = gap(el) < 60;
      if (!positioned) setPositioned(true);
    } else if (!positioned) {
      // First time this conversation is on screen: start at the "New messages" line, or at the newest message.
      const line = el.querySelector<HTMLElement>('[data-new-line]');
      el.scrollTop = line ? Math.max(0, line.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 80) : el.scrollHeight;
      stick.current = gap(el) < 60;
      setPositioned(true);
    } else if (toBottom.current) {
      if (!view.hasMoreAfter && !view.loading) {
        toBottom.current = false;
        stick.current = true;
        el.scrollTop = el.scrollHeight;
      }
    } else if (stick.current && !view.hasMoreAfter) {
      el.scrollTop = el.scrollHeight;
    } else {
      restoreAnchor();
    }
    recordAnchor();
    setScrolledUp(gap(el) > 150);
  });

  // Pictures loading, a link preview arriving or the message box growing all change the heights.
  useEffect(() => {
    const el = scroller.current;
    const inner = content.current;
    if (!el || !inner) return;
    const observer = new ResizeObserver(() => {
      if (stick.current && !useApp.getState().views[channelId]?.hasMoreAfter) el.scrollTop = el.scrollHeight;
      else restoreAnchor();
      recordAnchor();
    });
    observer.observe(el);
    observer.observe(inner);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channelId]);

  // A page that does not fill the screen cannot be scrolled, so the next older page is fetched right away.
  useEffect(() => {
    const el = scroller.current;
    if (el && positioned && view.hasMoreBefore && el.scrollTop < 400) void loadOlder(channelId);
  }, [positioned, view.ids.length, view.hasMoreBefore, channelId]);

  // New messages from other people are announced to screen readers.
  const lastId = view.ids[view.ids.length - 1];
  useEffect(() => {
    if (lastId === undefined || !view.loaded) return;
    const before = lastSeenId.current;
    lastSeenId.current = lastId;
    if (before === undefined || lastId <= before || view.hasMoreAfter) return;
    const s = useApp.getState();
    const message = s.messages[lastId];
    if (message && message.userId !== s.me?.id && message.kind !== 'system') setAnnounce(`${s.users[message.userId]?.name ?? 'Someone'}: ${messageSummary(message, 160)}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastId, view.loaded]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el || !positioned) return;
    const fromBottom = gap(el);
    stick.current = fromBottom < 60;
    recordAnchor();
    setScrolledUp(fromBottom > 150);
    if (el.scrollTop < 400) void loadOlder(channelId);
    if (fromBottom < 400) void loadNewer(channelId);
  };

  const jumpToLatest = () => {
    const el = scroller.current;
    if (!el) return;
    if (view.hasMoreAfter) {
      toBottom.current = true;
      void reloadChannel(channelId);
    } else {
      stick.current = true;
      el.scrollTop = el.scrollHeight;
    }
  };

  const title = channel?.kind === 'channel' ? `#${label}` : label;
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scroller} onScroll={onScroll} tabIndex={0} role="region" aria-label={`Messages in ${title}`} className={cx('scroll no-anchor min-h-0 flex-1', !positioned && 'invisible')}>
        <div ref={content} className="flex min-h-full flex-col justify-end pb-1">
          {view.hasMoreBefore ? (
            <div className="flex h-10 shrink-0 items-center justify-center gap-2 text-xs text-fg-mute">
              {view.loadingOlder && (
                <>
                  <Spinner size={14} /> Loading older messages…
                </>
              )}
            </div>
          ) : (
            channel && <Beginning channel={channel} />
          )}
          {items.map((item) =>
            item.kind === 'day' ? (
              <Divider key={item.key} label={item.label} />
            ) : item.kind === 'new' ? (
              <div key={item.key} data-new-line role="separator" aria-label="New messages" className="my-1 flex items-center px-4">
                <span className="h-px flex-1 bg-badge" />
                <span className="ml-2 text-xs font-bold text-danger">New messages</span>
              </div>
            ) : (
              <MessageRow key={item.key} message={item.message} compact={item.compact} inThread={false} ctx={ctx} />
            ),
          )}
          {view.hasMoreAfter ? (
            <div className="flex h-10 shrink-0 items-center justify-center gap-2 text-xs text-fg-mute">
              {view.loadingNewer && (
                <>
                  <Spinner size={14} /> Loading newer messages…
                </>
              )}
            </div>
          ) : (
            pending.map((p) => <PendingRow key={p.clientId} pending={p} />)
          )}
        </div>
      </div>

      {!view.loaded && (
        <div className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-fg-mute">
          {view.error ? (
            <div role="alert">
              <p className="mb-3 text-fg-soft">{view.error}</p>
              <Button onClick={() => void reloadChannel(channelId)}>Try again</Button>
            </div>
          ) : (
            <span className="inline-flex items-center gap-2">
              <Spinner /> Loading messages…
            </span>
          )}
        </div>
      )}

      {positioned && (scrolledUp || view.hasMoreAfter) && (
        <button
          type="button"
          onClick={jumpToLatest}
          className="anim-pop absolute bottom-3 left-1/2 inline-flex h-9 -translate-x-1/2 items-center gap-1.5 rounded-full border border-line bg-bg px-4 text-[13px] font-semibold text-fg shadow-pop hover:bg-soft"
        >
          <ArrowDown size={15} aria-hidden="true" />
          {unread > 0 ? `${plural(unread, 'new message')}` : 'Jump to latest'}
        </button>
      )}
      <div className="sr-only" aria-live="polite">
        {announce}
      </div>
    </div>
  );
}
