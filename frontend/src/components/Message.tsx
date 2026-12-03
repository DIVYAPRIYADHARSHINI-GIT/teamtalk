// One message: its text, files, link previews, poll, reactions and the actions on it.
import { Bookmark, BookmarkCheck, ChartBar, Check, CircleCheck, Copy, Download, Ellipsis, Eye, FileText, MailOpen, MessageSquareText, Pencil, Pin, PinOff, Smile, Trash2, X } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { errorMessage, fileUrl } from '../lib/api.ts';
import { emojiName, QUICK_REACTIONS } from '../lib/emoji.ts';
import { formatBytes, formatClock, formatFull, formatTime, plural, relativeTime, systemText } from '../lib/format.ts';
import { copyText } from '../lib/images.ts';
import {
  acknowledge,
  askConfirm,
  attempt,
  closePoll,
  deleteMessage,
  editMessage,
  markUnreadFrom,
  openThread,
  removePreviews,
  setEditing,
  setModal,
  setPinned,
  setSaved,
  toast,
  toggleReaction,
  useApp,
  votePoll,
} from '../store/store.ts';
import type { FileDto, MessageDto, PollDto } from '../types.ts';
import { useAutoGrow } from './Composer.tsx';
import { EmojiPicker } from './EmojiPicker.tsx';
import { Markdown } from './Markdown.tsx';
import { Avatar, Button, cx, IconButton, MenuItem, Popover, useNow } from './ui.tsx';

/** What the signed-in person may do in the conversation a message belongs to. */
export type MessageCtx = {
  meId: number;
  admin: boolean;
  member: boolean;
  archived: boolean;
  /** A member of a conversation that is not archived: may react, vote, confirm and edit. */
  canInteract: boolean;
  announcements: boolean;
};

export function useMessageCtx(channelId: number): MessageCtx {
  const meId = useApp((s) => s.me?.id ?? 0);
  const admin = useApp((s) => s.me?.role === 'admin');
  const member = useApp((s) => s.memberships[channelId] !== undefined);
  const archived = useApp((s) => Boolean(s.channels[channelId]?.archivedAt));
  const announcements = useApp((s) => s.channels[channelId]?.isAnnouncement === true);
  return useMemo(() => ({ meId, admin, member, archived, canInteract: member && !archived, announcements }), [meId, admin, member, archived, announcements]);
}

// ---- files ---------------------------------------------------------------------------------

export function fileTypeLabel(file: FileDto): string {
  return `${file.ext.toUpperCase()} · ${formatBytes(file.size)}`;
}

function Files({ files }: { files: FileDto[] }) {
  const token = useApp((s) => s.fileToken?.token ?? '');
  if (files.length === 0) return null;
  const images = files.filter((f) => f.kind === 'image');
  const documents = files.filter((f) => f.kind !== 'image');
  return (
    <div className="mt-1.5 space-y-1.5">
      {images.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {images.map((file) => {
            // The size is set before the picture loads, so the list does not jump.
            const scale = file.width && file.height ? Math.min(1, 320 / file.width, 240 / file.height) : 0;
            const width = scale ? Math.max(48, Math.round((file.width ?? 0) * scale)) : 240;
            const height = scale ? Math.max(48, Math.round((file.height ?? 0) * scale)) : 180;
            return (
              <button key={file.id} type="button" aria-label={`Open picture ${file.name}`} onClick={() => setModal({ kind: 'image', file })} className="overflow-hidden rounded-lg border border-line bg-soft hover:border-line-strong">
                <img src={fileUrl(file.id, token, { thumb: true })} alt={file.name} width={width} height={height} loading="lazy" decoding="async" className="block max-w-full object-cover" style={{ width, height }} />
              </button>
            );
          })}
        </div>
      )}
      {documents.map((file) => (
        <a
          key={file.id}
          href={fileUrl(file.id, token, { download: true })}
          download={file.name}
          className="flex w-fit max-w-full items-center gap-3 rounded-lg border border-line bg-bg px-3 py-2 hover:border-line-strong hover:bg-soft"
        >
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-accent-soft text-accent-text">
            <FileText size={18} aria-hidden="true" />
          </span>
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold">{file.name}</span>
            <span className="block text-xs text-fg-mute">{fileTypeLabel(file)}</span>
          </span>
          <Download size={16} className="ml-2 shrink-0 text-fg-mute" aria-hidden="true" />
          <span className="sr-only">Download</span>
        </a>
      ))}
    </div>
  );
}

// ---- link previews ----------------------------------------------------------------------------

const isWebLink = (url: string) => /^https?:\/\//i.test(url);

function Previews({ message, canRemove }: { message: MessageDto; canRemove: boolean }) {
  const [hidden, setHidden] = useState<Record<string, true>>({});
  const previews = message.previews.filter((p) => isWebLink(p.url));
  if (previews.length === 0) return null;
  return (
    <div className="mt-1.5 space-y-1.5">
      {previews.map((preview, i) => (
        <div key={preview.url} className="flex max-w-xl items-start gap-3 border-l-4 border-line-strong pl-3">
          <div className="min-w-0 flex-1">
            {preview.siteName && <p className="truncate text-xs text-fg-mute">{preview.siteName}</p>}
            <a href={preview.url} target="_blank" rel="noopener noreferrer nofollow" className="line-clamp-2 text-sm font-semibold text-accent-text hover:underline">
              {preview.title || preview.url}
            </a>
            {preview.description && <p className="line-clamp-2 text-[13px] text-fg-soft">{preview.description}</p>}
          </div>
          {preview.image && isWebLink(preview.image) && !hidden[preview.image] && (
            <img
              src={preview.image}
              alt=""
              loading="lazy"
              referrerPolicy="no-referrer"
              width={64}
              height={64}
              onError={() => setHidden((h) => ({ ...h, [preview.image ?? '']: true }))}
              className="h-16 w-16 shrink-0 rounded-md border border-line object-cover"
            />
          )}
          {canRemove && i === 0 && (
            <IconButton size="sm" label={previews.length > 1 ? 'Remove link previews' : 'Remove link preview'} onClick={() => void attempt(removePreviews(message.id), 'The preview could not be removed.')}>
              <X size={14} />
            </IconButton>
          )}
        </div>
      ))}
    </div>
  );
}

// ---- polls ------------------------------------------------------------------------------------

function PollView({ message, poll, ctx }: { message: MessageDto; poll: PollDto; ctx: MessageCtx }) {
  const users = useApp((s) => s.users);
  const [busy, setBusy] = useState(false);
  const mine = message.viewer?.pollVotes ?? [];
  const closed = poll.closedAt !== null;
  const canVote = ctx.canInteract && !closed;
  const canClose = !closed && !ctx.archived && (message.userId === ctx.meId || ctx.admin);

  const vote = async (optionId: number) => {
    if (!canVote || busy) return;
    const has = mine.includes(optionId);
    const next = poll.multiple ? (has ? mine.filter((id) => id !== optionId) : [...mine, optionId]) : has ? [] : [optionId];
    setBusy(true);
    await attempt(votePoll(message.id, next), 'Your vote could not be saved.');
    setBusy(false);
  };
  const close = async () => {
    if (!(await askConfirm({ title: 'Close this poll?', body: 'Nobody will be able to vote or change their vote afterwards. The results stay visible.', confirmLabel: 'Close poll' }))) return;
    await attempt(closePoll(message.id), 'The poll could not be closed.');
  };

  return (
    <div className="mt-1 max-w-md rounded-xl border border-line bg-bg p-3" data-poll={message.id}>
      <p className="flex items-start gap-2 font-semibold">
        <ChartBar size={18} className="mt-0.5 shrink-0 text-accent-text" aria-hidden="true" />
        <span className="min-w-0 [overflow-wrap:anywhere]">{poll.question}</span>
      </p>
      <p className="mt-0.5 text-xs text-fg-mute">
        Poll · {poll.multiple ? 'choose one or more' : 'choose one'} · {poll.anonymous ? 'anonymous' : 'votes are visible'}
        {closed && ' · closed'}
      </p>
      <ul className="mt-2 space-y-1.5">
        {poll.options.map((option) => {
          const percent = poll.totalVoters > 0 ? Math.round((option.count / poll.totalVoters) * 100) : 0;
          const chosen = mine.includes(option.id);
          const voters = (option.voterIds ?? []).map((id) => users[id]?.name ?? 'Someone');
          return (
            <li key={option.id}>
              <button
                type="button"
                aria-pressed={chosen}
                disabled={!canVote || busy}
                onClick={() => void vote(option.id)}
                className={cx('relative block w-full overflow-hidden rounded-lg border text-left disabled:cursor-default', chosen ? 'border-accent' : 'border-line-strong', canVote && 'hover:bg-soft')}
              >
                <span aria-hidden="true" className="absolute inset-y-0 left-0 bg-accent-soft transition-[width] duration-300" style={{ width: `${percent}%` }} />
                <span className="relative flex items-center gap-2 px-3 py-2 text-sm">
                  <span aria-hidden="true" className={cx('flex h-4 w-4 shrink-0 items-center justify-center border', poll.multiple ? 'rounded' : 'rounded-full', chosen ? 'border-accent bg-accent text-accent-fg' : 'border-line-strong bg-bg')}>
                    {chosen && <Check size={12} strokeWidth={3} />}
                  </span>
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{option.text}</span>
                  <span className="shrink-0 tabular-nums text-fg-soft">
                    {plural(option.count, 'vote')} · {percent}%
                  </span>
                </span>
              </button>
              {voters.length > 0 && <p className="truncate px-1 pt-0.5 text-xs text-fg-mute">{voters.join(', ')}</p>}
            </li>
          );
        })}
      </ul>
      <div className="mt-2 flex items-center justify-between gap-2 text-xs text-fg-mute">
        <span>
          {plural(poll.totalVoters, 'person has', 'people have')} voted{mine.length > 0 && ' · you voted'}
        </span>
        {canClose && (
          <button type="button" className="rounded font-semibold text-accent-text hover:underline" onClick={() => void close()}>
            Close poll
          </button>
        )}
      </div>
    </div>
  );
}

// ---- announcements: "mark as read" ------------------------------------------------------------

function AckBar({ message, ctx }: { message: MessageDto; ctx: MessageCtx }) {
  const [busy, setBusy] = useState(false);
  const own = message.userId === ctx.meId;
  const acked = message.viewer?.acked === true;
  const confirm = async () => {
    setBusy(true);
    await attempt(acknowledge(message.id), 'This could not be marked as read.');
    setBusy(false);
  };
  if (own && !message.ack) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      {!own &&
        (acked ? (
          <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-success">
            <CircleCheck size={15} aria-hidden="true" /> You marked this as read
          </span>
        ) : (
          ctx.canInteract && (
            <Button size="sm" variant="primary" busy={busy} icon={<MailOpen size={14} aria-hidden="true" />} onClick={() => void confirm()}>
              Mark as read
            </Button>
          )
        ))}
      {ctx.admin && message.ack && (
        <Button size="sm" icon={<Eye size={14} aria-hidden="true" />} onClick={() => setModal({ kind: 'acks', messageId: message.id })}>
          Read by {message.ack.count} of {message.ack.total}
        </Button>
      )}
    </div>
  );
}

// ---- reactions --------------------------------------------------------------------------------

const react = (message: MessageDto, emoji: string) => void attempt(toggleReaction(message, emoji), 'Your reaction could not be saved.');

function Reactions({ message, ctx }: { message: MessageDto; ctx: MessageCtx }) {
  const users = useApp((s) => s.users);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  if (message.reactions.length === 0) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1">
      {message.reactions.map((reaction) => {
        const mine = reaction.userIds.includes(ctx.meId);
        const names = reaction.userIds.map((id) => (id === ctx.meId ? 'You' : (users[id]?.name ?? 'Someone'))).join(', ');
        return (
          <button
            key={reaction.emoji}
            type="button"
            aria-pressed={mine}
            // The count is part of the spoken name, because the count is what is written on the button.
            aria-label={`${emojiName(reaction.emoji)}: ${reaction.userIds.length}, ${names}`}
            title={names}
            disabled={!ctx.canInteract}
            onClick={() => react(message, reaction.emoji)}
            className={cx('inline-flex h-7 items-center gap-1 rounded-full border px-2 text-[13px] disabled:cursor-default', mine ? 'border-accent bg-accent-soft text-accent-text' : 'border-line bg-soft text-fg-soft', ctx.canInteract && 'hover:border-line-strong')}
          >
            <span aria-hidden="true">{reaction.emoji}</span>
            <span className="font-semibold tabular-nums">{reaction.userIds.length}</span>
          </button>
        );
      })}
      {ctx.canInteract && (
        <button type="button" aria-label="Add reaction" title="Add reaction" onClick={(event) => setAnchor(event.currentTarget)} className="inline-flex h-7 w-8 items-center justify-center rounded-full border border-line bg-soft text-fg-mute hover:border-line-strong hover:text-fg">
          <Smile size={15} aria-hidden="true" />
        </button>
      )}
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)} label="Choose a reaction" align="start">
          <EmojiPicker
            onPick={(emoji) => {
              setAnchor(null);
              react(message, emoji);
            }}
          />
        </Popover>
      )}
    </div>
  );
}

// ---- thread summary -----------------------------------------------------------------------------

function ThreadSummary({ message }: { message: MessageDto }) {
  const users = useApp((s) => s.users);
  const now = useNow();
  return (
    <button type="button" onClick={() => openThread(message.id)} className="-ml-1.5 mt-1 flex max-w-full items-center gap-2 rounded-lg border border-transparent px-1.5 py-1 text-left text-[13px] hover:border-line hover:bg-bg">
      <span className="flex shrink-0 -space-x-1">
        {message.replyUserIds.slice(0, 3).map((id) => (
          <Avatar key={id} user={users[id]} size={20} className="ring-2 ring-bg" />
        ))}
      </span>
      <span className="shrink-0 font-semibold text-accent-text">{plural(message.replyCount, 'reply', 'replies')}</span>
      {message.lastReplyAt && <span className="truncate text-fg-mute">Last reply {relativeTime(message.lastReplyAt, now)}</span>}
    </button>
  );
}

// ---- editing ------------------------------------------------------------------------------------

function EditBox({ message }: { message: MessageDto }) {
  const [text, setText] = useState(message.body);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const enterSends = useApp((s) => s.prefs.enterSends);
  const maxLength = useApp((s) => s.limits?.messageMaxLength ?? 4000);
  const ref = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(ref, text, 300);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  const save = async () => {
    if (busy) return;
    const next = text.trim();
    if (next === message.body) return setEditing(null);
    if (next.length > maxLength) return setError(`A message can have at most ${maxLength.toLocaleString('en-IN')} characters.`);
    setBusy(true);
    setError(null);
    try {
      await editMessage(message.id, next);
      setEditing(null);
    } catch (err) {
      setError(errorMessage(err, 'Your changes could not be saved.'));
      setBusy(false);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setEditing(null);
    } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey || (enterSends && !event.shiftKey))) {
      event.preventDefault();
      void save();
    }
  };

  return (
    <div className="mt-1">
      <div className="composer-box">
        <textarea ref={ref} rows={1} aria-label="Edit message" value={text} onChange={(event) => setText(event.target.value)} onKeyDown={onKeyDown} className="no-outline block w-full resize-none bg-transparent px-3 py-2 text-[15px]" />
      </div>
      {error && (
        <p role="alert" className="mt-1 text-[13px] text-danger">
          {error}
        </p>
      )}
      <div className="mt-1.5 flex items-center gap-2">
        <Button size="sm" variant="primary" busy={busy} onClick={() => void save()}>
          Save changes
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
          Cancel
        </Button>
        <span className="hidden text-xs text-fg-mute sm:inline">Esc to cancel</span>
      </div>
    </div>
  );
}

// ---- the tools that appear on a message -----------------------------------------------------------

function Tools({ message, ctx, inThread, saved }: { message: MessageDto; ctx: MessageCtx; inThread: boolean; saved: boolean }) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [picker, setPicker] = useState<HTMLElement | null>(null);
  const more = useRef<HTMLButtonElement>(null);

  const topLevel = message.threadRootId === null;
  const own = message.userId === ctx.meId;
  const canThread = topLevel && !inThread;
  const canPin = topLevel && ctx.canInteract && (!ctx.announcements || ctx.admin);
  const canEdit = own && message.kind === 'text' && ctx.canInteract;
  const canDelete = (own || ctx.admin) && !ctx.archived;
  const canMarkUnread = topLevel && !inThread && ctx.member;

  const run = (action: () => void) => {
    setMenu(null);
    action();
  };
  const toggleSaved = () => void attempt(setSaved(message.id, !saved), 'This could not be saved.');
  const remove = async () => {
    const ok = await askConfirm({
      title: 'Delete this message?',
      body: message.replyCount > 0 ? 'The message will be removed for everyone. Its replies stay in the thread.' : 'The message will be removed for everyone. This cannot be undone.',
      confirmLabel: 'Delete message',
      danger: true,
    });
    if (ok) await attempt(deleteMessage(message), 'The message could not be deleted.');
  };

  return (
    <>
      <div className="msg-tools absolute -top-3.5 right-3 z-10 flex items-center rounded-lg border border-line bg-bg p-0.5 shadow-sm" data-open={menu !== null || picker !== null}>
        {ctx.canInteract &&
          QUICK_REACTIONS.slice(0, 3).map((emoji) => (
            <button key={emoji} type="button" aria-label={`React with ${emojiName(emoji)}`} title={`React with ${emojiName(emoji)}`} onClick={() => react(message, emoji)} className="hover-only inline-flex h-7 w-7 items-center justify-center rounded-md text-base hover:bg-mute">
              <span aria-hidden="true">{emoji}</span>
            </button>
          ))}
        {ctx.canInteract && (
          <IconButton size="sm" label="Add reaction" className="hover-only" onClick={(event) => setPicker(event.currentTarget)}>
            <Smile size={16} />
          </IconButton>
        )}
        {canThread && (
          <IconButton size="sm" label="Reply in thread" className="hover-only" onClick={() => openThread(message.id)}>
            <MessageSquareText size={16} />
          </IconButton>
        )}
        <IconButton size="sm" label={saved ? 'Remove from saved' : 'Save for later'} className="hover-only" onClick={toggleSaved}>
          {saved ? <BookmarkCheck size={16} className="text-accent-text" /> : <Bookmark size={16} />}
        </IconButton>
        <IconButton ref={more} size="sm" label="More actions" aria-haspopup="dialog" aria-expanded={menu !== null} onClick={(event) => setMenu(menu ? null : event.currentTarget)}>
          <Ellipsis size={16} />
        </IconButton>
      </div>

      {menu && (
        <Popover anchor={menu} onClose={() => setMenu(null)} label="Message actions" className="w-60 p-1">
          {ctx.canInteract && (
            <MenuItem icon={<Smile size={16} />} onClick={() => run(() => setPicker(more.current))}>
              Add reaction
            </MenuItem>
          )}
          {canThread && (
            <MenuItem icon={<MessageSquareText size={16} />} onClick={() => run(() => openThread(message.id))}>
              Reply in thread
            </MenuItem>
          )}
          <MenuItem icon={saved ? <BookmarkCheck size={16} /> : <Bookmark size={16} />} onClick={() => run(toggleSaved)}>
            {saved ? 'Remove from saved' : 'Save for later'}
          </MenuItem>
          {canPin && (
            <MenuItem icon={message.pinned ? <PinOff size={16} /> : <Pin size={16} />} onClick={() => run(() => void attempt(setPinned(message.id, !message.pinned), 'The pin could not be changed.'))}>
              {message.pinned ? 'Unpin from this conversation' : 'Pin to this conversation'}
            </MenuItem>
          )}
          {canMarkUnread && (
            <MenuItem icon={<MailOpen size={16} />} onClick={() => run(() => void attempt(markUnreadFrom(message), 'This could not be marked as unread.'))}>
              Mark unread from here
            </MenuItem>
          )}
          {message.body && (
            <MenuItem
              icon={<Copy size={16} />}
              onClick={() =>
                run(() => {
                  void copyText(message.body).then((ok) => toast(ok ? 'success' : 'error', ok ? 'Message text copied.' : 'Your browser did not allow copying.'));
                })
              }
            >
              Copy text
            </MenuItem>
          )}
          {canEdit && (
            <MenuItem icon={<Pencil size={16} />} onClick={() => run(() => setEditing(message.id))}>
              Edit message
            </MenuItem>
          )}
          {canDelete && (
            <MenuItem danger icon={<Trash2 size={16} />} onClick={() => run(() => void remove())}>
              Delete message
            </MenuItem>
          )}
        </Popover>
      )}
      {picker && (
        <Popover anchor={picker} onClose={() => setPicker(null)} label="Choose a reaction">
          <EmojiPicker
            onPick={(emoji) => {
              setPicker(null);
              react(message, emoji);
            }}
          />
        </Popover>
      )}
    </>
  );
}

// ---- the row --------------------------------------------------------------------------------------

function SystemRow({ message }: { message: MessageDto }) {
  const users = useApp((s) => s.users);
  return (
    <div data-mid={message.id} className="px-4 py-1 text-center text-[13px] text-fg-mute">
      {systemText(message.system, users[message.userId]?.name ?? 'Someone', (id) => users[id]?.name ?? 'someone')}
      <span aria-hidden="true"> · </span>
      <time dateTime={message.createdAt} title={formatFull(message.createdAt)}>
        {formatTime(message.createdAt)}
      </time>
    </div>
  );
}

type RowProps = {
  message: MessageDto;
  /** Continues a run of messages by the same person, so the name and avatar are left out. */
  compact: boolean;
  /** Shown in the thread panel (no thread summary, no "reply in thread"). */
  inThread: boolean;
  ctx: MessageCtx;
};

export const MessageRow = memo(function MessageRow({ message, compact, inThread, ctx }: RowProps) {
  const author = useApp((s) => s.users[message.userId]);
  const saved = useApp((s) => s.savedIds[message.id] === true);
  const editing = useApp((s) => s.editingId === message.id);
  const flash = useApp((s) => (s.highlight?.id === message.id ? s.highlight.nonce : 0));
  const pinnedBy = useApp((s) => (message.pinned ? s.users[message.pinned.by]?.name : undefined));

  if (message.kind === 'system') return <SystemRow message={message} />;

  const name = author?.name ?? 'Someone';
  const openProfile = () => setModal({ kind: 'profile', userId: message.userId });
  const own = message.userId === ctx.meId;

  return (
    <div data-mid={message.id} className={cx('msg relative isolate flex gap-3 px-4 hover:bg-soft', compact ? 'py-0.5' : 'mt-1.5 pb-0.5 pt-1')}>
      {flash > 0 && <span key={flash} aria-hidden="true" className="anim-flash pointer-events-none absolute inset-0 -z-10" />}
      <div className="w-9 shrink-0 text-right">
        {compact ? (
          <time className="msg-time text-[11px] leading-6 text-fg-mute" dateTime={message.createdAt} title={formatFull(message.createdAt)}>
            {formatClock(message.createdAt)}
          </time>
        ) : (
          // The name next to it is the button for keyboard and screen-reader users.
          <span onClick={openProfile} className="mt-0.5 inline-block cursor-pointer">
            <Avatar user={author} size={36} />
          </span>
        )}
      </div>
      <div className="min-w-0 flex-1">
        {message.pinned && (
          <p className="flex items-center gap-1 text-xs font-medium text-warn">
            <Pin size={12} aria-hidden="true" /> Pinned{pinnedBy ? ` by ${pinnedBy}` : ''}
          </p>
        )}
        {!compact && (
          <div className="flex flex-wrap items-baseline gap-x-2">
            <button type="button" className="rounded font-bold hover:underline" onClick={openProfile}>
              {name}
            </button>
            {author && !author.isActive && <span className="text-xs text-fg-mute">deactivated</span>}
            <time className="text-xs text-fg-mute" dateTime={message.createdAt} title={formatFull(message.createdAt)}>
              {formatTime(message.createdAt)}
            </time>
          </div>
        )}

        {message.deleted ? (
          <p className="italic text-fg-mute">This message was deleted.</p>
        ) : editing ? (
          <EditBox message={message} />
        ) : (
          <>
            {message.kind === 'poll' && message.poll ? (
              <PollView message={message} poll={message.poll} ctx={ctx} />
            ) : (
              message.body && <Markdown text={message.body} />
            )}
            {(message.editedAt || saved) && (
              <p className="flex items-center gap-2 text-[11px] text-fg-mute">
                {message.editedAt && <span title={`Edited ${formatFull(message.editedAt)}`}>(edited)</span>}
                {saved && (
                  <span className="inline-flex items-center gap-1">
                    <Bookmark size={11} fill="currentColor" aria-hidden="true" /> Saved
                  </span>
                )}
              </p>
            )}
            <Files files={message.files} />
            <Previews message={message} canRemove={(own || ctx.admin) && !ctx.archived} />
            {message.announcement && <AckBar message={message} ctx={ctx} />}
            <Reactions message={message} ctx={ctx} />
          </>
        )}
        {!inThread && message.threadRootId === null && message.replyCount > 0 && <ThreadSummary message={message} />}
      </div>
      {!message.deleted && !editing && <Tools message={message} ctx={ctx} inThread={inThread} saved={saved} />}
    </div>
  );
});
