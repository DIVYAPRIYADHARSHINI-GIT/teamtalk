// The message box: text, @mention suggestions, emoji, formatting help and file uploads.
import { Bold, CalendarClock, ChartBar, Code, FileText, Italic, Paperclip, SendHorizontal, Smile, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent, type RefObject } from 'react';
import { api, errorMessage } from '../lib/api.ts';
import { extensionOf, fileProblem, firstName, formatBytes, mentionQuery, newClientId } from '../lib/format.ts';
import { makeThumb } from '../lib/images.ts';
import { typingKey } from '../store/reducer.ts';
import { clearComposerRequest, draftKey, sendMessage, sendTyping, setAttachments, setDraft, setModal, toast, useApp, type Attachment } from '../store/store.ts';
import type { FileResponse, UserDto } from '../types.ts';
import { EmojiPicker } from './EmojiPicker.tsx';
import { Avatar, cx, IconButton, Popover, Spinner } from './ui.tsx';

const NONE: Attachment[] = [];
type Suggestion = { handle: string; name: string; user?: UserDto };
const SPECIAL: Suggestion[] = [
  { handle: 'channel', name: 'Notify everyone in this channel' },
  { handle: 'here', name: 'Notify everyone who is online now' },
];

/** Makes a text area as tall as its text, up to a limit. */
export function useAutoGrow(ref: RefObject<HTMLTextAreaElement | null>, value: string, maxPx = 220): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, maxPx)}px`;
  }, [ref, value, maxPx]);
}

/** "Maya is typing…" under a message box. Keeps its height so the page does not jump. */
export function TypingLine({ channelId, threadRootId }: { channelId: number; threadRootId: number | null }) {
  const typers = useApp((s) => s.typing[typingKey(channelId, threadRootId)]);
  const users = useApp((s) => s.users);
  const now = Date.now();
  const names = Object.entries(typers ?? {})
    .filter(([, until]) => until > now)
    .sort((a, b) => a[1] - b[1])
    .map(([id]) => firstName(users[Number(id)]?.name ?? 'Someone'));
  const text =
    names.length === 0 ? '' : names.length === 1 ? `${names[0]} is typing` : names.length === 2 ? `${names[0]} and ${names[1]} are typing` : `${names[0]}, ${names[1]} and ${names.length - 2} more are typing`;
  return (
    <div className="flex h-5 items-center gap-1.5 px-1 text-xs text-fg-mute" aria-live="polite">
      {text && (
        <>
          <span className="inline-flex gap-0.5" aria-hidden="true">
            <span className="typing-dot h-1 w-1 rounded-full bg-fg-mute" />
            <span className="typing-dot h-1 w-1 rounded-full bg-fg-mute" />
            <span className="typing-dot h-1 w-1 rounded-full bg-fg-mute" />
          </span>
          <span>{text}…</span>
        </>
      )}
    </div>
  );
}

export function Composer({ channelId, threadRootId, label, autoFocus = false }: { channelId: number; threadRootId: number | null; label: string; autoFocus?: boolean }) {
  const key = draftKey(channelId, threadRootId);
  const text = useApp((s) => s.drafts[key] ?? '');
  const attachments = useApp((s) => s.attachments[key] ?? NONE);
  const limits = useApp((s) => s.limits);
  const enterSends = useApp((s) => s.prefs.enterSends);
  const users = useApp((s) => s.users);
  const meId = useApp((s) => s.me?.id ?? 0);
  const channel = useApp((s) => s.channels[channelId]);
  const knownMembers = useApp((s) => s.members[channelId]);
  const request = useApp((s) => s.composerRequest);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [cursor, setCursor] = useState(0);
  const [pick, setPick] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [emojiAnchor, setEmojiAnchor] = useState<HTMLElement | null>(null);
  useAutoGrow(ref, text);

  const maxLength = limits?.messageMaxLength ?? 4000;
  const uploading = attachments.some((a) => a.status === 'uploading');
  const ready = attachments.flatMap((a) => (a.status === 'done' && a.file ? [a.file] : []));
  const length = text.trim().length;
  const tooLong = length > maxLength;
  const canSend = !uploading && !tooLong && (length > 0 || ready.length > 0);

  /** Sets the text and, when given, puts the cursor at `caret`. */
  const change = (next: string, caret?: number) => {
    setDraft(key, next);
    if (caret === undefined) return;
    setCursor(caret);
    requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(caret, caret);
    });
  };

  // ---- files ---------------------------------------------------------------------------

  const upload = async (attachmentKey: string, file: File, image: boolean) => {
    const patch = (change: Partial<Attachment>) => setAttachments(key, (list) => list.map((a) => (a.key === attachmentKey ? { ...a, ...change } : a)));
    try {
      const form = new FormData();
      form.append('file', file, file.name);
      const thumb = image ? await makeThumb(file) : null;
      if (thumb) form.append('thumb', thumb, 'thumb.jpg');
      const res = await api.upload<FileResponse>(`/api/channels/${channelId}/files`, form);
      // The person may have removed the file while it was uploading.
      const still = (useApp.getState().attachments[key] ?? []).some((a) => a.key === attachmentKey);
      if (!still) void api.del(`/api/files/${res.file.id}`).catch(() => undefined);
      else patch({ status: 'done', file: res.file });
    } catch (err) {
      patch({ status: 'error', error: errorMessage(err, 'The upload failed. Remove it and try again.') });
    }
  };

  const addFiles = (files: File[]) => {
    if (!limits) return;
    for (const file of files) {
      const current = useApp.getState().attachments[key] ?? [];
      if (current.length >= limits.filesPerMessage) {
        toast('error', `A message can have at most ${limits.filesPerMessage} files.`);
        break;
      }
      const problem = fileProblem(file, limits);
      if (problem) {
        toast('error', problem);
        continue;
      }
      const image = limits.imageExtensions.includes(extensionOf(file.name));
      const attachmentKey = newClientId();
      setAttachments(key, (list) => [...list, { key: attachmentKey, name: file.name, size: file.size, status: 'uploading', preview: image ? URL.createObjectURL(file) : undefined }]);
      void upload(attachmentKey, file, image);
    }
  };

  const removeAttachment = (attachment: Attachment) => {
    setAttachments(key, (list) => list.filter((a) => a.key !== attachment.key));
    if (attachment.preview) URL.revokeObjectURL(attachment.preview);
    if (attachment.file) void api.del(`/api/files/${attachment.file.id}`).catch(() => undefined);
  };

  // Text or files handed over from elsewhere (files dropped on the conversation).
  useEffect(() => {
    if (!request || request.key !== key) return;
    clearComposerRequest();
    if (request.text !== undefined) change(request.text, request.text.length);
    if (request.files) addFiles(request.files);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  // On a computer the message box is ready to type in; on a phone that would open the keyboard.
  useEffect(() => {
    if (autoFocus && window.matchMedia('(hover: hover)').matches) ref.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  // ---- sending -------------------------------------------------------------------------

  const send = () => {
    if (!canSend) return;
    sendMessage({ channelId, threadRootId, body: text.trim(), files: ready });
    for (const a of attachments) if (a.preview) URL.revokeObjectURL(a.preview);
    setAttachments(key, () => []);
    setDraft(key, '');
    setCursor(0);
    ref.current?.focus();
  };

  // ---- formatting and emoji ---------------------------------------------------------------

  const wrap = (before: string, after = before, placeholder = 'text') => {
    const el = ref.current;
    if (!el) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const chosen = text.slice(start, end) || placeholder;
    setDraft(key, text.slice(0, start) + before + chosen + after + text.slice(end));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + before.length, start + before.length + chosen.length);
    });
  };

  const insert = (piece: string) => {
    const el = ref.current;
    const start = el?.selectionStart ?? text.length;
    const end = el?.selectionEnd ?? text.length;
    change(text.slice(0, start) + piece + text.slice(end), start + piece.length);
  };

  // ---- @mention suggestions -----------------------------------------------------------------

  const query = dismissed === text ? null : mentionQuery(text, Math.min(cursor, text.length));
  let suggestions: Suggestion[] = [];
  if (query) {
    const q = query.query;
    // Only people who can read the conversation can be mentioned.
    const allowed = channel && channel.kind !== 'channel' ? new Set(channel.memberIds ?? []) : channel?.visibility === 'private' && knownMembers ? new Set(knownMembers) : null;
    const people = Object.values(users)
      .filter((u) => u.isActive && u.id !== meId && (!allowed || allowed.has(u.id)))
      .filter((u) => u.handle.startsWith(q) || u.name.toLowerCase().split(/\s+/).some((word) => word.startsWith(q)))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 6)
      .map((u): Suggestion => ({ handle: u.handle, name: u.name, user: u }));
    suggestions = [...people, ...(channel?.kind === 'channel' ? SPECIAL.filter((s) => s.handle.startsWith(q)) : [])];
  }
  const picked = Math.min(pick, Math.max(0, suggestions.length - 1));

  const choose = (suggestion: Suggestion | undefined) => {
    if (!query || !suggestion) return;
    change(`${text.slice(0, query.start)}@${suggestion.handle} ${text.slice(cursor)}`, query.start + suggestion.handle.length + 2);
    setPick(0);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (suggestions.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setPick((picked + (event.key === 'ArrowDown' ? 1 : suggestions.length - 1)) % suggestions.length);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        choose(suggestions[picked]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setDismissed(text);
        return;
      }
    }
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === 'b') {
      event.preventDefault();
      wrap('**');
    } else if (mod && event.key.toLowerCase() === 'i') {
      event.preventDefault();
      wrap('_');
    } else if (event.key === 'Enter' && (mod || (enterSends && !event.shiftKey))) {
      event.preventDefault();
      send();
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.files];
    if (files.length === 0) return;
    event.preventDefault();
    addFiles(files);
  };

  const accept = limits ? [...limits.imageExtensions, ...limits.documentExtensions].map((ext) => `.${ext}`).join(',') : undefined;

  return (
    <div className="shrink-0 px-3 pt-1 md:px-4">
      <div className="composer-box relative">
        {suggestions.length > 0 && (
          <ul role="listbox" aria-label="People you can mention" className="absolute bottom-full left-0 z-20 mb-1 w-80 max-w-full rounded-xl border border-line bg-bg p-1 shadow-pop">
            {suggestions.map((s, i) => (
              <li
                key={s.handle}
                role="option"
                aria-selected={i === picked}
                // Keeps the text area focused while choosing with the mouse.
                onMouseDown={(event) => {
                  event.preventDefault();
                  choose(s);
                }}
                onMouseEnter={() => setPick(i)}
                className={cx('flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm', i === picked ? 'bg-accent-soft' : '')}
              >
                {s.user ? <Avatar user={s.user} size={24} /> : <span className="flex h-6 w-6 items-center justify-center rounded bg-me-bg text-xs font-bold text-me-fg">@</span>}
                <span className="shrink-0 font-semibold">@{s.handle}</span>
                <span className="min-w-0 truncate text-fg-mute">{s.name}</span>
              </li>
            ))}
          </ul>
        )}

        {attachments.length > 0 && (
          <ul aria-label="Files to send" className="flex flex-wrap gap-2 px-2 pt-2">
            {attachments.map((a) => (
              <li key={a.key} className={cx('flex max-w-full items-center gap-2 rounded-lg border py-1 pl-1.5 pr-1 text-[13px]', a.status === 'error' ? 'border-danger bg-danger-soft' : 'border-line bg-soft')}>
                {a.preview ? (
                  <img src={a.preview} alt="" className="h-8 w-8 shrink-0 rounded object-cover" />
                ) : (
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-mute text-fg-mute">
                    <FileText size={16} aria-hidden="true" />
                  </span>
                )}
                <span className="min-w-0">
                  <span className="block max-w-44 truncate font-medium">{a.name}</span>
                  <span className={cx('block text-xs', a.status === 'error' ? 'text-danger' : 'text-fg-mute')}>{a.status === 'uploading' ? 'Uploading…' : a.status === 'error' ? a.error : formatBytes(a.size)}</span>
                </span>
                {a.status === 'uploading' && <Spinner size={14} />}
                <IconButton size="sm" label={`Remove ${a.name}`} onClick={() => removeAttachment(a)}>
                  <X size={14} />
                </IconButton>
              </li>
            ))}
          </ul>
        )}

        <textarea
          ref={ref}
          rows={1}
          aria-label={label}
          placeholder={label}
          value={text}
          onChange={(event) => {
            setDraft(key, event.target.value);
            setCursor(event.target.selectionStart);
            if (event.target.value.trim()) sendTyping(channelId, threadRootId);
          }}
          onSelect={(event) => setCursor(event.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          className="no-outline block w-full resize-none bg-transparent px-3 pb-1 pt-2.5 text-[15px] placeholder:text-fg-mute"
        />

        <div className="flex items-center gap-0.5 px-1.5 pb-1.5">
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            accept={accept}
            aria-label="Choose files to attach"
            onChange={(event) => {
              addFiles([...(event.target.files ?? [])]);
              event.target.value = '';
            }}
          />
          <IconButton size="sm" label="Attach files" onClick={() => fileInput.current?.click()}>
            <Paperclip size={16} />
          </IconButton>
          <IconButton size="sm" label="Add emoji" aria-expanded={emojiAnchor !== null} onClick={(event) => setEmojiAnchor(emojiAnchor ? null : event.currentTarget)}>
            <Smile size={16} />
          </IconButton>
          <span className="hidden items-center gap-0.5 sm:flex">
            <span className="mx-1 h-4 w-px bg-line" aria-hidden="true" />
            <IconButton size="sm" label="Bold" onClick={() => wrap('**')}>
              <Bold size={16} />
            </IconButton>
            <IconButton size="sm" label="Italic" onClick={() => wrap('_')}>
              <Italic size={16} />
            </IconButton>
            <IconButton size="sm" label="Code" onClick={() => (text.slice(ref.current?.selectionStart ?? 0, ref.current?.selectionEnd ?? 0).includes('\n') ? wrap('```\n', '\n```', 'code') : wrap('`', '`', 'code'))}>
              <Code size={16} />
            </IconButton>
          </span>
          {threadRootId === null && (
            <>
              <span className="mx-1 h-4 w-px bg-line" aria-hidden="true" />
              <IconButton size="sm" label="Create a poll" onClick={() => setModal({ kind: 'poll', channelId })}>
                <ChartBar size={16} />
              </IconButton>
              <IconButton size="sm" label="Schedule this message for later" onClick={() => setModal({ kind: 'schedule', channelId, body: text.trim() })}>
                <CalendarClock size={16} />
              </IconButton>
            </>
          )}
          <span className="flex-1" />
          {length > maxLength - 500 && (
            <span className={cx('px-1 text-xs tabular-nums', tooLong ? 'font-semibold text-danger' : 'text-fg-mute')} role={tooLong ? 'alert' : undefined}>
              {tooLong ? `${length - maxLength} characters too long` : `${maxLength - length} left`}
            </span>
          )}
          <button
            type="button"
            aria-label="Send message"
            title={enterSends ? 'Send (Enter). Shift+Enter starts a new line.' : 'Send (Ctrl+Enter)'}
            disabled={!canSend}
            onClick={send}
            className={cx('inline-flex h-8 w-10 shrink-0 items-center justify-center rounded-lg transition-colors', canSend ? 'bg-accent text-accent-fg hover:bg-accent-hover' : 'cursor-not-allowed bg-mute text-fg-mute')}
          >
            <SendHorizontal size={16} aria-hidden="true" />
          </button>
        </div>
      </div>
      <TypingLine channelId={channelId} threadRootId={threadRootId} />

      {emojiAnchor && (
        <Popover anchor={emojiAnchor} onClose={() => setEmojiAnchor(null)} label="Choose an emoji" align="start">
          <EmojiPicker
            onPick={(emoji) => {
              setEmojiAnchor(null);
              insert(emoji);
            }}
          />
        </Popover>
      )}
    </div>
  );
}
