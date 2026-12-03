// The right pane for one thread: the first message, its replies and a reply box.
import { useEffect, useLayoutEffect, useRef } from 'react';
import { continuesRun, dmPeers, plural, postBlocker } from '../lib/format.ts';
import { emptyThread } from '../store/reducer.ts';
import { loadOlderReplies, loadThread, useApp } from '../store/store.ts';
import type { MessageDto } from '../types.ts';
import { PanelHeader, useChannelLabel } from './common.tsx';
import { Composer } from './Composer.tsx';
import { MessageRow, useMessageCtx } from './Message.tsx';
import { PendingRow } from './MessageList.tsx';
import { Button, Spinner } from './ui.tsx';

function Thread({ root }: { root: MessageDto }) {
  const rootId = root.id;
  const thread = useApp((s) => s.threads[rootId] ?? emptyThread);
  const messages = useApp((s) => s.messages);
  const allPending = useApp((s) => s.pending);
  const channel = useApp((s) => s.channels[root.channelId]);
  const member = useApp((s) => s.memberships[root.channelId] !== undefined);
  const role = useApp((s) => s.me?.role ?? 'member');
  const users = useApp((s) => s.users);
  const meId = useApp((s) => s.me?.id ?? 0);
  const highlight = useApp((s) => s.highlight);
  const ctx = useMessageCtx(root.channelId);
  const label = useChannelLabel(channel);

  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const shownNonce = useRef(0);
  const before = useRef<{ height: number; first: number | undefined }>({ height: 0, first: undefined });

  const replies = thread.ids.flatMap((id) => (messages[id] ? [messages[id]] : []));
  const pending = allPending.filter((p) => p.threadRootId === rootId);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const target = highlight && highlight.nonce !== shownNonce.current ? el.querySelector<HTMLElement>(`[data-mid="${highlight.id}"]`) : null;
    if (highlight && target) {
      shownNonce.current = highlight.nonce;
      target.scrollIntoView({ block: 'center' });
      stick.current = false;
    } else if (before.current.first !== undefined && thread.ids[0] !== undefined && thread.ids[0] < before.current.first) {
      // Earlier replies were added above: keep what was on screen where it was.
      el.scrollTop += el.scrollHeight - before.current.height;
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
    }
    before.current = { height: el.scrollHeight, first: thread.ids[0] };
  });

  if (!channel) return null;
  const peer = channel.kind === 'dm' ? dmPeers(channel, users, meId)[0] : undefined;
  const blocker = root.deleted && root.replyCount === 0 ? 'This message was deleted.' : postBlocker({ channel, member, role, reply: true, peer });

  return (
    <>
      <PanelHeader title="Thread" subtitle={channel.kind === 'channel' ? `#${label}` : label} />
      <div
        ref={scroller}
        tabIndex={0}
        role="region"
        aria-label="Thread messages"
        className="scroll no-anchor min-h-0 flex-1 pb-1 pt-3"
        onScroll={(event) => {
          const el = event.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
      >
        <MessageRow message={root} compact={false} inThread ctx={ctx} />
        <div role="separator" className="my-2 flex items-center gap-3 px-4 text-xs font-semibold text-fg-mute">
          <span>{root.replyCount === 0 ? 'No replies yet' : plural(root.replyCount, 'reply', 'replies')}</span>
          <span className="h-px flex-1 bg-line" />
        </div>
        {thread.hasMoreBefore && (
          <div className="px-4 pb-2">
            <Button size="sm" busy={thread.loadingOlder} onClick={() => void loadOlderReplies(rootId)}>
              Show earlier replies
            </Button>
          </div>
        )}
        {!thread.loaded && !thread.error && (
          <p className="flex items-center justify-center gap-2 py-4 text-sm text-fg-mute">
            <Spinner size={14} /> Loading replies…
          </p>
        )}
        {thread.error && (
          <div role="alert" className="px-4 py-3 text-center text-sm text-fg-soft">
            <p className="mb-2">{thread.error}</p>
            <Button size="sm" onClick={() => void loadThread(rootId)}>
              Try again
            </Button>
          </div>
        )}
        {replies.map((reply, i) => (
          <MessageRow key={reply.id} message={reply} compact={continuesRun(replies[i - 1], reply)} inThread ctx={ctx} />
        ))}
        {pending.map((p) => (
          <PendingRow key={p.clientId} pending={p} />
        ))}
      </div>
      {blocker ? (
        <div className="safe-bottom shrink-0 border-t border-line bg-soft">
          <p className="px-4 py-3 text-sm text-fg-soft">{blocker}</p>
        </div>
      ) : (
        <div className="safe-bottom shrink-0">
          <Composer key={rootId} channelId={root.channelId} threadRootId={rootId} label="Reply in thread" autoFocus />
        </div>
      )}
    </>
  );
}

export function ThreadPanel({ rootId }: { rootId: number }) {
  const root = useApp((s) => s.messages[rootId]);
  const thread = useApp((s) => s.threads[rootId]);

  // Opened from somewhere that only knows the id (a notification): the thread is loaded here.
  useEffect(() => {
    const current = useApp.getState().threads[rootId];
    if (!current?.loaded && !current?.loading) void loadThread(rootId);
  }, [rootId]);

  if (root) return <Thread key={rootId} root={root} />;
  return (
    <>
      <PanelHeader title="Thread" />
      <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-fg-mute">
        {thread?.error ? (
          <div role="alert">
            <p className="mb-3 text-fg-soft">{thread.error}</p>
            <Button onClick={() => void loadThread(rootId)}>Try again</Button>
          </div>
        ) : (
          <span className="inline-flex items-center gap-2">
            <Spinner /> Loading thread…
          </span>
        )}
      </div>
    </>
  );
}
