// Every dialog in the app: channels, direct messages, polls, scheduling, settings, profiles, pictures.
import { CircleCheck, Download, Plus, Trash2, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, errorMessage, fileUrl } from '../lib/api.ts';
import { CHANNEL_NAME_RE, formatBytes, formatFull, formatFuture, isDndActive, minutesLabel, minutesToTime, normaliseChannelName, plural, relativeTime, scheduledNotice, scheduleShortcuts, timeToMinutes, toLocalInput } from '../lib/format.ts';
import { askDesktopPermission, desktopPermission, playPing } from '../lib/notify.ts';
import { effectivePresence, presenceConnection, presenceLabel } from '../lib/presence.ts';
import { acceptablePassword, PASSWORD_RULE } from '../lib/password-policy.ts';
import { canViewWorkspaceFile } from '../lib/workspace-sections.ts';
import {
  addMembers,
  answerConfirm,
  attempt,
  changePassword,
  createChannel,
  createPoll,
  draftKey,
  go,
  joinChannel,
  loadMembers,
  setDraft,
  setModal,
  setPrefs,
  toast,
  updateChannel,
  updateProfile,
  updateSettings,
  useApp,
  openDm,
  type SettingsTab,
  type Theme,
} from '../store/store.ts';
import type { AckDetailDto, ChannelDto, FileDto, NotifyMode, ScheduledDto, UserDto, Visibility } from '../types.ts';
import { ChannelIcon, LoadState, PersonLine } from './common.tsx';
import { PasswordField } from './PasswordField.tsx';
import { Avatar, Button, cx, Dialog, Field, IconButton, Notice, PresenceDot, Tabs, Tag, Toggle, trapTab, useDialogFocus, useFieldErrors, useLoader, useNow } from './ui.tsx';

const close = () => setModal(null);
const fieldErrors = (err: unknown): Record<string, string> => (err instanceof ApiError ? err.fields : {});
type Errors = Record<string, string>;

function FormError({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <Notice tone="danger" className="mb-3">
      <span role="alert">{error}</span>
    </Notice>
  );
}

// ---- choosing people ----------------------------------------------------------------------

function PeoplePicker({ people, selected, onChange, max, label }: { people: UserDto[]; selected: number[]; onChange: (ids: number[]) => void; max?: number; label: string }) {
  const online = useApp((s) => s.online);
  const [filter, setFilter] = useState('');
  const q = filter.trim().toLowerCase();
  const shown = people.filter((u) => !q || u.name.toLowerCase().includes(q) || u.handle.includes(q));
  const full = max !== undefined && selected.length >= max;
  const toggle = (id: number) => onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  return (
    <fieldset>
      <legend className="mb-1 text-sm font-medium">{label}</legend>
      <input type="search" className="field mb-2" placeholder="Search people" aria-label="Search people" value={filter} onChange={(event) => setFilter(event.target.value)} />
      <ul className="scroll max-h-56 rounded-lg border border-line">
        {shown.map((user) => {
          const checked = selected.includes(user.id);
          const locked = !checked && full;
          return (
            <li key={user.id}>
              <label className={cx('flex items-center gap-3 px-3 py-2', locked ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-soft')}>
                <input type="checkbox" checked={checked} disabled={locked} onChange={() => toggle(user.id)} />
                <PersonLine user={user} online={online[user.id] === true} size={28} />
              </label>
            </li>
          );
        })}
        {shown.length === 0 && <li className="px-3 py-4 text-center text-sm text-fg-mute">{people.length === 0 ? 'There is nobody to add.' : `Nobody matches "${filter.trim()}".`}</li>}
      </ul>
      <p className="mt-1 text-xs text-fg-mute" aria-live="polite">
        {selected.length} selected{max !== undefined ? ` (up to ${max})` : ''}
      </p>
    </fieldset>
  );
}

function useOthers(): UserDto[] {
  const users = useApp((s) => s.users);
  const meId = useApp((s) => s.me?.id ?? 0);
  return Object.values(users)
    .filter((u) => u.isActive && u.id !== meId)
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ---- channels -------------------------------------------------------------------------------

function CreateChannelModal() {
  const admin = useApp((s) => s.me?.role === 'admin');
  const others = useOthers();
  const formId = useId();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<Visibility>('public');
  const [announcement, setAnnouncement] = useState(false);
  const [memberIds, setMemberIds] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors, forget] = useFieldErrors();
  const [error, setError] = useState<string | null>(null);
  const clean = normaliseChannelName(name);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!CHANNEL_NAME_RE.test(clean)) return setErrors({ name: 'Use 2 to 40 letters, numbers, dashes or underscores.' });
    setBusy(true);
    setErrors({});
    setError(null);
    try {
      await createChannel({ name: clean, visibility, description: description.trim(), isAnnouncement: announcement, memberIds });
      close();
      toast('success', `#${clean} was created.`);
    } catch (err) {
      const fields = fieldErrors(err);
      setErrors(fields);
      setError(Object.keys(fields).length > 0 ? null : errorMessage(err, 'The channel could not be created.'));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="Create a channel"
      onClose={close}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" type="submit" form={formId} busy={busy}>
            Create channel
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={(event) => void submit(event)} className="space-y-4" noValidate>
        <FormError error={error} />
        <Field label="Name" error={errors.name} hint={clean && clean !== name ? `Will be created as #${clean}` : 'For example: design-reviews'}>
          <input className="field" value={name} maxLength={80} aria-invalid={Boolean(errors.name)} onChange={(event) => { setName(event.target.value); forget('name'); }} autoComplete="off" />
        </Field>
        <Field label="Description" optional error={errors.description} hint="What is this channel for?">
          <input className="field" value={description} maxLength={250} onChange={(event) => { setDescription(event.target.value); forget('description'); }} />
        </Field>
        <fieldset>
          <legend className="mb-1 text-sm font-medium">Who can see it</legend>
          <div className="space-y-2">
            {(
              [
                ['public', 'Public', 'Anyone in the workspace can find it, read it and join.'],
                ['private', 'Private', 'Only people who are added can see it or know it exists.'],
              ] as const
            ).map(([value, title, hint]) => (
              <label key={value} className={cx('flex cursor-pointer items-start gap-3 rounded-lg border p-3', visibility === value ? 'border-accent bg-accent-soft' : 'border-line hover:bg-soft')}>
                <input type="radio" name="visibility" className="mt-1" checked={visibility === value} onChange={() => setVisibility(value)} />
                <span>
                  <span className="block text-sm font-semibold">{title}</span>
                  <span className="block text-[13px] text-fg-soft">{hint}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        {admin && (
          <label className="flex cursor-pointer items-start gap-3">
            <input type="checkbox" className="mt-1" checked={announcement} onChange={(event) => setAnnouncement(event.target.checked)} />
            <span>
              <span className="block text-sm font-semibold">Announcement channel</span>
              <span className="block text-[13px] text-fg-soft">Only admins can post. Members confirm each post with "Mark as read", and admins see who has read it.</span>
            </span>
          </label>
        )}
        <PeoplePicker label={visibility === 'private' ? 'Add people' : 'Add people (optional)'} people={others} selected={memberIds} onChange={setMemberIds} max={50} />
      </form>
    </Dialog>
  );
}

function BrowseModal() {
  const channels = useApp((s) => s.channels);
  const memberships = useApp((s) => s.memberships);
  const [filter, setFilter] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const q = filter.trim().toLowerCase().replace(/^#/, '');
  const all = Object.values(channels).filter((c) => c.kind === 'channel');
  const list = all
    .filter((c) => showArchived || !c.archivedAt)
    .filter((c) => !q || (c.name ?? '').includes(q) || c.description.toLowerCase().includes(q))
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));

  const open = (id: number) => {
    close();
    go(`/c/${id}`);
  };
  const join = async (channel: ChannelDto) => {
    setBusyId(channel.id);
    if (await attempt(joinChannel(channel.id), 'You could not join this channel.')) open(channel.id);
    setBusyId(null);
  };

  return (
    <Dialog
      title="Browse channels"
      onClose={close}
      wide
      footer={
        <Button
          variant="primary"
          icon={<Plus size={16} aria-hidden="true" />}
          onClick={() => setModal({ kind: 'createChannel' })}
        >
          Create a channel
        </Button>
      }
    >
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <input data-autofocus type="search" className="field min-w-0 flex-1" placeholder="Search channels" aria-label="Search channels" value={filter} onChange={(event) => setFilter(event.target.value)} />
        <label className="flex items-center gap-2 text-[13px]">
          <input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} /> Show archived
        </label>
      </div>
      <p className="mb-2 text-xs text-fg-mute">Public channels, and private channels you belong to.</p>
      <ul className="divide-y divide-line">
        {list.map((channel) => {
          const joined = memberships[channel.id] !== undefined;
          return (
            <li key={channel.id} className="flex items-center gap-3 py-2.5">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-mute text-fg-soft">
                <ChannelIcon channel={channel} size={18} />
              </span>
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-1.5">
                  <span className="truncate text-sm font-semibold">{channel.name}</span>
                  {joined && <Tag tone="success">Joined</Tag>}
                  {channel.visibility === 'private' && <Tag tone="warn">Private</Tag>}
                  {channel.isAnnouncement && <Tag tone="accent">Announcements</Tag>}
                  {channel.archivedAt && <Tag>Archived</Tag>}
                </p>
                <p className="truncate text-xs text-fg-mute">
                  {plural(channel.memberCount, 'member')}
                  {channel.description ? ` · ${channel.description}` : ''}
                </p>
              </div>
              {joined || channel.archivedAt ? (
                <Button size="sm" onClick={() => open(channel.id)}>
                  Open
                </Button>
              ) : (
                <>
                  <Button size="sm" variant="ghost" onClick={() => open(channel.id)}>
                    Preview
                  </Button>
                  <Button size="sm" variant="primary" busy={busyId === channel.id} onClick={() => void join(channel)}>
                    Join
                  </Button>
                </>
              )}
            </li>
          );
        })}
      </ul>
      {list.length === 0 && <p className="py-8 text-center text-sm text-fg-mute">{q ? `No channel matches "${filter.trim()}".` : 'There are no channels to show.'}</p>}
    </Dialog>
  );
}

function NewDmModal() {
  const others = useOthers();
  const maxOthers = useApp((s) => (s.limits?.groupDmMaxMembers ?? 8) - 1);
  const [selected, setSelected] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true);
    if (await attempt(openDm(selected), 'The conversation could not be opened.')) close();
    else setBusy(false);
  };
  return (
    <Dialog
      title="New direct message"
      onClose={close}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={selected.length === 0} onClick={() => void start()}>
            {selected.length > 1 ? 'Start group conversation' : 'Start conversation'}
          </Button>
        </>
      }
    >
      <p className="mb-3 text-sm text-fg-soft">Choose one person for a private conversation, or several for a small group (up to {maxOthers + 1} people including you).</p>
      <PeoplePicker label="People" people={others} selected={selected} onChange={setSelected} max={maxOthers} />
    </Dialog>
  );
}

function AddMembersModal({ channelId }: { channelId: number }) {
  const channel = useApp((s) => s.channels[channelId]);
  const members = useApp((s) => s.members[channelId]);
  const others = useOthers();
  const [selected, setSelected] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const load = () => {
    setFailed(false);
    loadMembers(channelId).catch(() => setFailed(true));
  };
  useEffect(load, [channelId]); // eslint-disable-line react-hooks/exhaustive-deps

  const add = async () => {
    setBusy(true);
    try {
      const added = await addMembers(channelId, selected);
      close();
      toast('success', added.length === 0 ? 'They were already members.' : `${plural(added.length, 'person was', 'people were')} added to #${channel?.name ?? 'the channel'}.`);
    } catch (err) {
      toast('error', errorMessage(err, 'They could not be added.'));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={`Add people to #${channel?.name ?? ''}`}
      onClose={close}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={selected.length === 0} onClick={() => void add()}>
            Add {selected.length > 0 ? plural(selected.length, 'person', 'people') : 'people'}
          </Button>
        </>
      }
    >
      {members ? (
        <PeoplePicker label="People who are not in this channel yet" people={others.filter((u) => !members.includes(u.id))} selected={selected} onChange={setSelected} max={50} />
      ) : (
        <LoadState loading={!failed} error={failed} onRetry={load} what="The member list" />
      )}
    </Dialog>
  );
}

function EditChannelModal({ channelId }: { channelId: number }) {
  const channel = useApp((s) => s.channels[channelId]);
  const me = useApp((s) => s.me);
  const member = useApp((s) => s.memberships[channelId] !== undefined);
  const formId = useId();
  const [name, setName] = useState(channel?.name ?? '');
  const [description, setDescription] = useState(channel?.description ?? '');
  const [topic, setTopic] = useState(channel?.topic ?? '');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors, forget] = useFieldErrors();
  const [error, setError] = useState<string | null>(null);
  if (!channel) return null;
  const canManage = me?.role === 'admin' || (member && channel.createdBy === me?.id);
  const clean = normaliseChannelName(name);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (canManage && !CHANNEL_NAME_RE.test(clean)) return setErrors({ name: 'Use 2 to 40 letters, numbers, dashes or underscores.' });
    setBusy(true);
    setErrors({});
    setError(null);
    try {
      await updateChannel(channelId, canManage ? { name: clean, description: description.trim(), topic: topic.trim() } : { topic: topic.trim() });
      close();
    } catch (err) {
      const fields = fieldErrors(err);
      setErrors(fields);
      setError(Object.keys(fields).length > 0 ? null : errorMessage(err, 'Your changes could not be saved.'));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={canManage ? `Edit #${channel.name}` : `Topic of #${channel.name}`}
      onClose={close}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" type="submit" form={formId} busy={busy}>
            Save changes
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={(event) => void submit(event)} className="space-y-4" noValidate>
        <FormError error={error} />
        {canManage && (
          <Field label="Name" error={errors.name} hint={clean && clean !== name ? `Will be saved as #${clean}` : undefined}>
            <input className="field" value={name} maxLength={80} aria-invalid={Boolean(errors.name)} onChange={(event) => { setName(event.target.value); forget('name'); }} autoComplete="off" />
          </Field>
        )}
        <Field label="Topic" optional error={errors.topic} hint="A short line shown at the top of the channel, for example what is being worked on now.">
          <input className="field" value={topic} maxLength={120} onChange={(event) => { setTopic(event.target.value); forget('topic'); }} />
        </Field>
        {canManage && (
          <Field label="Description" optional error={errors.description} hint="What this channel is for.">
            <textarea className="field" rows={3} value={description} maxLength={250} onChange={(event) => { setDescription(event.target.value); forget('description'); }} />
          </Field>
        )}
      </form>
    </Dialog>
  );
}

// ---- polls ------------------------------------------------------------------------------------

function PollModal({ channelId }: { channelId: number }) {
  const maxOptions = useApp((s) => s.limits?.pollMaxOptions ?? 10);
  const formId = useId();
  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState(['', '']);
  const [multiple, setMultiple] = useState(false);
  const [anonymous, setAnonymous] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors, forget] = useFieldErrors();
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const filled = options.map((o) => o.trim()).filter(Boolean);
    const problems: Errors = {};
    if (!question.trim()) problems.question = 'Ask a question.';
    if (filled.length < 2) problems.options = 'Add at least two options.';
    else if (new Set(filled.map((o) => o.toLowerCase())).size !== filled.length) problems.options = 'Each option must be different.';
    setErrors(problems);
    if (Object.keys(problems).length > 0) return;
    setBusy(true);
    setError(null);
    try {
      await createPoll(channelId, { question: question.trim(), options: filled, multiple, anonymous });
      close();
    } catch (err) {
      const fields = fieldErrors(err);
      setErrors(fields.options || fields.question ? fields : {});
      setError(fields.options || fields.question ? null : errorMessage(err, 'The poll could not be created.'));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="Create a poll"
      onClose={close}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" type="submit" form={formId} busy={busy}>
            Post poll
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={(event) => void submit(event)} className="space-y-4" noValidate>
        <FormError error={error} />
        <Field label="Question" error={errors.question}>
          <input className="field" value={question} maxLength={300} aria-invalid={Boolean(errors.question)} placeholder="Which day suits the team lunch?" onChange={(event) => { setQuestion(event.target.value); forget('question'); }} />
        </Field>
        <fieldset>
          <legend className="mb-1 text-sm font-medium">Options</legend>
          <ul className="space-y-2">
            {options.map((option, i) => (
              <li key={i} className="flex items-center gap-2">
                <input
                  className="field"
                  value={option}
                  maxLength={80}
                  aria-label={`Option ${i + 1}`}
                  placeholder={`Option ${i + 1}`}
                  onChange={(event) => { setOptions(options.map((o, j) => (j === i ? event.target.value : o))); forget('options'); }}
                />
                <IconButton label={`Remove option ${i + 1}`} disabled={options.length <= 2} onClick={() => { setOptions(options.filter((_, j) => j !== i)); forget('options'); }}>
                  <Trash2 size={16} />
                </IconButton>
              </li>
            ))}
          </ul>
          {errors.options && (
            <p role="alert" className="mt-1 text-[13px] text-danger">
              {errors.options}
            </p>
          )}
          <Button size="sm" className="mt-2" icon={<Plus size={14} aria-hidden="true" />} disabled={options.length >= maxOptions} onClick={() => setOptions([...options, ''])}>
            Add option
          </Button>
          <span className="ml-2 text-xs text-fg-mute">Up to {maxOptions}</span>
        </fieldset>
        <div className="space-y-2">
          <label className="flex cursor-pointer items-start gap-3">
            <input type="checkbox" className="mt-1" checked={multiple} onChange={(event) => setMultiple(event.target.checked)} />
            <span>
              <span className="block text-sm font-semibold">Allow several choices</span>
              <span className="block text-[13px] text-fg-soft">People can pick more than one option.</span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-3">
            <input type="checkbox" className="mt-1" checked={anonymous} onChange={(event) => setAnonymous(event.target.checked)} />
            <span>
              <span className="block text-sm font-semibold">Anonymous votes</span>
              <span className="block text-[13px] text-fg-soft">Only the totals are shown, not who voted for what.</span>
            </span>
          </label>
        </div>
      </form>
    </Dialog>
  );
}

// ---- scheduled messages ---------------------------------------------------------------------

function ScheduleModal({ channelId, body: initialBody, edit }: { channelId: number; body: string; edit?: ScheduledDto }) {
  const channel = useApp((s) => s.channels[channelId]);
  const users = useApp((s) => s.users);
  const meId = useApp((s) => s.me?.id ?? 0);
  const maxLength = useApp((s) => s.limits?.messageMaxLength ?? 4000);
  const formId = useId();
  const now = useNow();
  const editFuture = edit && edit.status === 'pending' && Date.parse(edit.sendAt) > Date.now() + 60_000 ? new Date(edit.sendAt) : null;
  const [body, setBody] = useState(initialBody);
  const [when, setWhen] = useState(() => toLocalInput(editFuture ?? new Date(Date.now() + 30 * 60_000)));
  const [busy, setBusy] = useState(false);
  const [errors, setErrors, forget] = useFieldErrors();
  const [error, setError] = useState<string | null>(null);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const at = new Date(when);
  const valid = !Number.isNaN(at.getTime());
  const label = channel ? (channel.kind === 'channel' ? `#${channel.name}` : (channel.memberIds ?? []).filter((id) => id !== meId).map((id) => users[id]?.name ?? 'Someone').join(', ')) : 'this conversation';

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const problems: Errors = {};
    const text = body.trim();
    if (!text) problems.body = 'Write the message to send.';
    else if (text.length > maxLength) problems.body = `A message can have at most ${maxLength.toLocaleString('en-IN')} characters.`;
    if (!valid) problems.sendAt = 'Choose a date and time.';
    else if (at.getTime() < Date.now() + 60_000) problems.sendAt = 'Choose a time at least one minute from now.';
    else if (at.getTime() > Date.now() + 366 * 86_400_000) problems.sendAt = 'Choose a time within the next year.';
    setErrors(problems);
    if (Object.keys(problems).length > 0) return;
    setBusy(true);
    setError(null);
    try {
      if (edit) await api.patch(`/api/scheduled/${edit.id}`, { body: text, sendAt: at.toISOString() });
      else {
        await api.post('/api/scheduled', { channelId, body: text, sendAt: at.toISOString() });
        // The text moved from the message box into the schedule, so the box is emptied.
        const key = draftKey(channelId, null);
        if ((useApp.getState().drafts[key] ?? '').trim() === initialBody) setDraft(key, '');
      }
      close();
      toast('success', scheduledNotice(at));
    } catch (err) {
      const fields = fieldErrors(err);
      setErrors(fields);
      setError(Object.keys(fields).length > 0 ? null : errorMessage(err, 'The message could not be scheduled.'));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={edit ? 'Edit scheduled message' : 'Send later'}
      onClose={close}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" type="submit" form={formId} busy={busy}>
            {edit ? 'Save changes' : 'Schedule message'}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={(event) => void submit(event)} className="space-y-4" noValidate>
        <FormError error={error} />
        <p className="text-sm text-fg-soft">
          Will be posted in <strong className="text-fg">{label}</strong> as you, at the time you choose.
        </p>
        <Field label="Message" error={errors.body}>
          <textarea data-autofocus={initialBody ? undefined : true} className="field" rows={4} value={body} aria-invalid={Boolean(errors.body)} onChange={(event) => { setBody(event.target.value); forget('body'); }} />
        </Field>
        <div>
          <Field label="Date and time" error={errors.sendAt} hint={valid ? `${formatFull(at)} (${formatFuture(at, now)}). Your time zone: ${zone}.` : `Your time zone: ${zone}.`}>
            <input type="datetime-local" className="field" value={when} min={toLocalInput(new Date(Date.now() + 60_000))} aria-invalid={Boolean(errors.sendAt)} onChange={(event) => { setWhen(event.target.value); forget('sendAt'); }} />
          </Field>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {scheduleShortcuts(now).map((shortcut) => (
              <Button key={shortcut.label} size="sm" onClick={() => { setWhen(toLocalInput(shortcut.at)); forget('sendAt'); }}>
                {shortcut.label}
              </Button>
            ))}
          </div>
        </div>
        <p className="text-[13px] text-fg-mute">If the server is asleep at that time, the message is sent as soon as it wakes up.</p>
      </form>
    </Dialog>
  );
}

// ---- settings ---------------------------------------------------------------------------------

function ProfileTab() {
  const me = useApp((s) => s.me);
  const [name, setName] = useState(me?.name ?? '');
  const [title, setTitle] = useState(me?.title ?? '');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors, forget] = useFieldErrors();
  const [error, setError] = useState<string | null>(null);
  if (!me) return null;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setErrors({});
    setError(null);
    try {
      await updateProfile({ name: name.trim(), title: title.trim() });
      toast('success', 'Your profile was saved.');
    } catch (err) {
      const fields = fieldErrors(err);
      setErrors(fields);
      setError(Object.keys(fields).length > 0 ? null : errorMessage(err, 'Your profile could not be saved.'));
    }
    setBusy(false);
  };
  return (
    <form onSubmit={(event) => void submit(event)} className="space-y-4" noValidate>
      <div className="flex items-center gap-3">
        <Avatar user={me} size={56} />
        <div className="min-w-0">
          <p className="truncate font-bold">{me.name}</p>
          <p className="truncate text-sm text-fg-mute">
            @{me.handle} · {me.email}
          </p>
        </div>
      </div>
      {me.isDemo && <Notice>This is a shared demo login, so its name, title and password cannot be changed. Create your own account to try that.</Notice>}
      <FormError error={error} />
      <Field label="Name" error={errors.name}>
        <input className="field" value={name} maxLength={60} disabled={me.isDemo} aria-invalid={Boolean(errors.name)} onChange={(event) => { setName(event.target.value); forget('name'); }} autoComplete="name" />
      </Field>
      <Field label="Job title" optional error={errors.title}>
        <input className="field" value={title} maxLength={60} disabled={me.isDemo} onChange={(event) => { setTitle(event.target.value); forget('title'); }} autoComplete="organization-title" />
      </Field>
      <p className="text-[13px] text-fg-mute">People mention you with @{me.handle}. The handle is chosen when the account is created.</p>
      <Button variant="primary" type="submit" busy={busy} disabled={me.isDemo || (name.trim() === me.name && title.trim() === me.title)}>
        Save profile
      </Button>
    </form>
  );
}

function NotificationsTab() {
  const settings = useApp((s) => s.me?.settings);
  const prefs = useApp((s) => s.prefs);
  const now = useNow();
  const [permission, setPermission] = useState(desktopPermission);
  if (!settings) return null;
  const save = (patch: Parameters<typeof updateSettings>[0]) => void attempt(updateSettings(patch), 'The setting could not be saved.');
  const dndNow = isDndActive(settings, now);

  const toggleDesktop = async (on: boolean) => {
    if (!on) return setPrefs({ desktop: false });
    const result = permission === 'granted' ? 'granted' : await askDesktopPermission();
    setPermission(result);
    if (result === 'granted') setPrefs({ desktop: true });
    else toast('error', result === 'unsupported' ? 'This browser does not support desktop notifications.' : 'Notifications are blocked for this site. Allow them in your browser settings first.');
  };

  return (
    <div className="space-y-5">
      <fieldset>
        <legend className="mb-1 text-sm font-semibold">Alert me about</legend>
        <div className="space-y-2">
          {(
            [
              ['all', 'Every new message', 'In the conversations you belong to.'],
              ['mentions', 'Mentions only', 'Only @mentions, replies in your threads, announcements and direct messages.'],
            ] as [NotifyMode, string, string][]
          ).map(([value, title, hint]) => (
            <label key={value} className={cx('flex cursor-pointer items-start gap-3 rounded-lg border p-3', settings.notifyMode === value ? 'border-accent bg-accent-soft' : 'border-line hover:bg-soft')}>
              <input type="radio" name="notifyMode" className="mt-1" checked={settings.notifyMode === value} onChange={() => save({ notifyMode: value })} />
              <span>
                <span className="block text-sm font-semibold">{title}</span>
                <span className="block text-[13px] text-fg-soft">{hint}</span>
              </span>
            </label>
          ))}
        </div>
        <p className="mt-2 text-[13px] text-fg-mute">One conversation can be set differently, or muted, with the bell at the top of that conversation. Unread counts are never hidden.</p>
      </fieldset>

      <div className="border-t border-line pt-3">
        <Toggle
          label="Do not disturb"
          description={settings.dndEnabled ? (dndNow ? 'On right now: no sounds or pop-ups.' : `Starts at ${minutesLabel(settings.dndStart)}.`) : 'Silence sounds and pop-ups during set hours every day.'}
          checked={settings.dndEnabled}
          onChange={(dndEnabled) => save({ dndEnabled })}
        />
        <div className="mt-1 grid grid-cols-2 gap-3">
          <Field label="From">
            <input
              type="time"
              className="field"
              disabled={!settings.dndEnabled}
              value={minutesToTime(settings.dndStart)}
              onChange={(event) => {
                const minutes = timeToMinutes(event.target.value);
                if (minutes !== null) save({ dndStart: minutes });
              }}
            />
          </Field>
          <Field label="Until">
            <input
              type="time"
              className="field"
              disabled={!settings.dndEnabled}
              value={minutesToTime(settings.dndEnd)}
              onChange={(event) => {
                const minutes = timeToMinutes(event.target.value);
                if (minutes !== null) save({ dndEnd: minutes });
              }}
            />
          </Field>
        </div>
        <p className="mt-1 text-[13px] text-fg-mute">Uses the clock of the device you are on. Messages still arrive and are counted as unread.</p>
      </div>

      <div className="border-t border-line pt-3">
        <Toggle
          label="Sound"
          description="A short chime with each alert."
          checked={prefs.sound}
          onChange={(sound) => {
            setPrefs({ sound });
            if (sound) playPing();
          }}
        />
        <Toggle
          label="Desktop notifications"
          description={permission === 'unsupported' ? 'Not supported by this browser.' : 'Shown by your browser when TeamTalk is in the background.'}
          checked={prefs.desktop && permission === 'granted'}
          disabled={permission === 'unsupported'}
          onChange={(on) => void toggleDesktop(on)}
        />
        <p className="text-[13px] text-fg-mute">Sound and desktop notifications are saved in this browser only.</p>
      </div>
    </div>
  );
}

const THEMES: { id: Theme; label: string; hint: string }[] = [
  { id: 'system', label: 'Same as my device', hint: 'Follows the light or dark setting of this device.' },
  { id: 'light', label: 'Light', hint: 'Dark text on a white background.' },
  { id: 'dark', label: 'Dark', hint: 'Light text on a dark background.' },
];

function AppearanceTab() {
  const prefs = useApp((s) => s.prefs);
  return (
    <div className="space-y-5">
      <fieldset>
        <legend className="mb-1 text-sm font-semibold">Theme</legend>
        <div className="space-y-2">
          {THEMES.map((theme) => (
            <label key={theme.id} className={cx('flex cursor-pointer items-start gap-3 rounded-lg border p-3', prefs.theme === theme.id ? 'border-accent bg-accent-soft' : 'border-line hover:bg-soft')}>
              <input type="radio" name="theme" className="mt-1" checked={prefs.theme === theme.id} onChange={() => setPrefs({ theme: theme.id })} />
              <span>
                <span className="block text-sm font-semibold">{theme.label}</span>
                <span className="block text-[13px] text-fg-soft">{theme.hint}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="border-t border-line pt-3">
        <Toggle
          label="Enter sends the message"
          description={prefs.enterSends ? 'Shift+Enter starts a new line.' : 'Enter starts a new line. Ctrl+Enter (or Cmd+Enter) sends.'}
          checked={prefs.enterSends}
          onChange={(enterSends) => setPrefs({ enterSends })}
        />
      </div>
      <p className="text-[13px] text-fg-mute">These choices are saved in this browser only.</p>
    </div>
  );
}

function PasswordTab() {
  const demo = useApp((s) => s.me?.isDemo === true);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors, forget] = useFieldErrors();
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const problems: Errors = {};
    if (!current) problems.currentPassword = 'Enter your current password.';
    if (!acceptablePassword(next)) problems.newPassword = PASSWORD_RULE;
    setErrors(problems);
    setDone(false);
    if (Object.keys(problems).length > 0) return;
    setBusy(true);
    setError(null);
    try {
      await changePassword(current, next);
      setCurrent('');
      setNext('');
      setDone(true);
    } catch (err) {
      const fields = fieldErrors(err);
      setErrors(fields);
      setError(Object.keys(fields).length > 0 ? null : errorMessage(err, 'Your password could not be changed.'));
    }
    setBusy(false);
  };

  if (demo) return <Notice>This is a shared demo login, so its password cannot be changed. Create your own account to try that.</Notice>;
  return (
    <form onSubmit={(event) => void submit(event)} className="space-y-4" noValidate>
      <FormError error={error} />
      {done && (
        <Notice tone="success">
          <span role="status" className="flex items-center gap-2">
            <CircleCheck size={16} aria-hidden="true" /> Your password was changed. Your other devices were signed out.
          </span>
        </Notice>
      )}
      <PasswordField
        label="Current password"
        error={errors.currentPassword}
        value={current}
        autoComplete="current-password"
        aria-invalid={Boolean(errors.currentPassword)}
        onChange={(event) => { setCurrent(event.target.value); forget('currentPassword'); }}
      />
      <PasswordField
        label="New password"
        error={errors.newPassword}
        hint={PASSWORD_RULE}
        value={next}
        maxLength={128}
        autoComplete="new-password"
        aria-invalid={Boolean(errors.newPassword)}
        onChange={(event) => { setNext(event.target.value); forget('newPassword'); }}
      />
      <Button variant="primary" type="submit" busy={busy}>
        Change password
      </Button>
    </form>
  );
}

const SETTINGS_TABS: { id: SettingsTab; label: string }[] = [
  { id: 'profile', label: 'Profile' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'password', label: 'Password' },
];

function SettingsModal({ tab }: { tab: SettingsTab }) {
  return (
    <Dialog title="Settings" onClose={close} wide>
      <Tabs label="Settings" tabs={SETTINGS_TABS} value={tab} onChange={(id) => setModal({ kind: 'settings', tab: id })} className="-mx-5 -mt-4 mb-4 px-5" />
      <div role="tabpanel" aria-label={SETTINGS_TABS.find((t) => t.id === tab)?.label} className="min-h-72">
        {tab === 'profile' && <ProfileTab />}
        {tab === 'notifications' && <NotificationsTab />}
        {tab === 'appearance' && <AppearanceTab />}
        {tab === 'password' && <PasswordTab />}
      </div>
    </Dialog>
  );
}

// ---- who has read an announcement (admins) ------------------------------------------------------

function AcksModal({ messageId }: { messageId: number }) {
  const users = useApp((s) => s.users);
  const count = useApp((s) => s.messages[messageId]?.ack?.count);
  const now = useNow();
  // The list is fetched again whenever the live read count changes.
  const { data, loading, error, reload } = useLoader(() => api.get<AckDetailDto>(`/api/messages/${messageId}/acks`), [messageId, count]);
  const total = data ? data.read.length + data.unread.length : 0;
  const percent = total > 0 && data ? Math.round((data.read.length / total) * 100) : 0;

  return (
    <Dialog title="Who has read this announcement" onClose={close} footer={<Button onClick={close}>Close</Button>}>
      {!data && <LoadState loading={loading} error={error} onRetry={reload} what="The read list" />}
      {data && (
        <div className="space-y-4">
          <div>
            <p className="text-sm font-semibold">
              {data.read.length} of {total} {total === 1 ? 'person has' : 'people have'} marked it as read ({percent}%)
            </p>
            <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-mute" role="img" aria-label={`${percent}% have read it`}>
              <div className="h-full rounded-full bg-accent" style={{ width: `${percent}%` }} />
            </div>
            <p className="mt-1 text-xs text-fg-mute">Counts the current members of the channel, without the person who posted it.</p>
          </div>
          <section aria-label="Read">
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-fg-mute">Read ({data.read.length})</h3>
            {data.read.length === 0 && <p className="text-sm text-fg-mute">Nobody yet.</p>}
            <ul className="space-y-1.5">
              {data.read.map((entry) => (
                <li key={entry.userId} className="flex items-center gap-2 text-sm">
                  <Avatar user={users[entry.userId]} size={24} />
                  <span className="min-w-0 flex-1 truncate">{users[entry.userId]?.name ?? 'Someone'}</span>
                  <span className="shrink-0 text-xs text-fg-mute" title={formatFull(entry.ackedAt)}>
                    {relativeTime(entry.ackedAt, now)}
                  </span>
                </li>
              ))}
            </ul>
          </section>
          <section aria-label="Not read yet">
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-fg-mute">Not read yet ({data.unread.length})</h3>
            {data.unread.length === 0 && <p className="text-sm text-fg-mute">Everyone has read it.</p>}
            <ul className="space-y-1.5">
              {data.unread.map((userId) => (
                <li key={userId} className="flex items-center gap-2 text-sm">
                  <Avatar user={users[userId]} size={24} />
                  <span className="min-w-0 flex-1 truncate">{users[userId]?.name ?? 'Someone'}</span>
                </li>
              ))}
            </ul>
          </section>
        </div>
      )}
    </Dialog>
  );
}

// ---- pictures and profiles ----------------------------------------------------------------------

function ImageModal({ file }: { file: FileDto }) {
  const token = useApp((s) => s.fileToken?.token ?? '');
  const allowed = useApp((s) => canViewWorkspaceFile(file.channelId, s));
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(ref);
  useEffect(() => {
    const modal = useApp.getState().modal;
    if (!allowed && modal?.kind === 'image' && modal.file.id === file.id) close();
  }, [allowed, file.id]);
  // Hide during render, before the effect clears modal state; do not retain a decoded private image.
  if (!allowed) return null;
  return (
    <div
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label={`Picture: ${file.name}`}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === 'Escape') close();
        else trapTab(event, ref.current);
      }}
      className="anim-fade fixed inset-0 z-50 flex flex-col bg-black/90 text-white outline-none"
    >
      <header className="safe-top shrink-0">
        <div className="flex items-center gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold">{file.name}</p>
            <p className="text-xs text-white/75">
              {file.width && file.height ? `${file.width} × ${file.height} · ` : ''}
              {formatBytes(file.size)}
            </p>
          </div>
          <a href={fileUrl(file.id, token, { download: true })} download={file.name} className="inline-flex h-9 items-center gap-2 rounded-lg border border-white/40 px-3 text-sm font-medium hover:bg-white/15">
            <Download size={16} aria-hidden="true" /> Download
          </a>
          <button type="button" data-autofocus aria-label="Close picture" title="Close" onClick={close} className="inline-flex h-9 w-9 items-center justify-center rounded-lg hover:bg-white/15">
            <X size={20} aria-hidden="true" />
          </button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1 items-center justify-center p-4" onClick={(event) => event.target === event.currentTarget && close()}>
        <img src={fileUrl(file.id, token)} alt={file.name} className="max-h-full max-w-full rounded object-contain" />
      </div>
    </div>
  );
}

function ProfileModal({ userId }: { userId: number }) {
  const user = useApp((s) => s.users[userId]);
  const meId = useApp((s) => s.me?.id ?? 0);
  const online = useApp((s) => s.online[userId] === true);
  const connected = useApp((s) => s.conn === 'online');
  const now = useNow();
  const [busy, setBusy] = useState(false);
  if (!user) return null;
  const message = async () => {
    setBusy(true);
    if (await attempt(openDm([userId]), 'The conversation could not be opened.')) close();
    else setBusy(false);
  };
  const connection = presenceConnection({ connected, online, self: userId === meId, active: user.isActive });
  const presence = effectivePresence(connection, user.availability);
  let status: ReactNode = presenceLabel(presence);
  if (!user.isActive) status = 'This account is deactivated';
  else if (presence === 'available') status = 'Online now';
  else if (presence === 'offline' && user.lastSeenAt) status = <span title={formatFull(user.lastSeenAt)}>Offline · Last seen {relativeTime(user.lastSeenAt, now)}</span>;

  return (
    <Dialog
      title="Profile"
      onClose={close}
      footer={
        user.id === meId ? (
          <Button variant="primary" onClick={() => setModal({ kind: 'settings', tab: 'profile' })}>
            Edit my profile
          </Button>
        ) : (
          user.isActive && (
            <Button variant="primary" busy={busy} onClick={() => void message()}>
              Message {user.name.split(' ')[0]}
            </Button>
          )
        )
      }
    >
      <div className="flex items-center gap-4">
        <Avatar user={user} size={72} />
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 text-lg font-bold">
            <span className="truncate">{user.name}</span>
            {user.role === 'admin' && <Tag tone="accent">Admin</Tag>}
          </p>
          <p className="truncate text-sm text-fg-mute">@{user.handle}</p>
          {user.title && <p className="truncate text-sm text-fg-soft">{user.title}</p>}
          <p className="mt-1 flex items-center gap-1.5 text-[13px] text-fg-soft">
            <PresenceDot online={connection === 'online'} unknown={connection === 'unknown'} availability={user.availability} decorative /> {status}
          </p>
        </div>
      </div>
    </Dialog>
  );
}

// ---- hosts --------------------------------------------------------------------------------------

export function ConfirmDialog() {
  const request = useApp((s) => s.confirm);
  if (!request) return null;
  return (
    <Dialog
      title={request.title}
      onClose={() => answerConfirm(false)}
      top
      footer={
        <>
          <Button onClick={() => answerConfirm(false)}>Cancel</Button>
          <Button data-autofocus variant={request.danger ? 'danger' : 'primary'} onClick={() => answerConfirm(true)}>
            {request.confirmLabel}
          </Button>
        </>
      }
    >
      <p className="text-sm text-fg-soft">{request.body}</p>
    </Dialog>
  );
}

export function ModalHost() {
  const modal = useApp((s) => s.modal);
  if (!modal) return null;
  switch (modal.kind) {
    case 'createChannel':
      return <CreateChannelModal />;
    case 'browse':
      return <BrowseModal />;
    case 'newDm':
      return <NewDmModal />;
    case 'addMembers':
      return <AddMembersModal key={modal.channelId} channelId={modal.channelId} />;
    case 'editChannel':
      return <EditChannelModal key={modal.channelId} channelId={modal.channelId} />;
    case 'poll':
      return <PollModal channelId={modal.channelId} />;
    case 'schedule':
      return <ScheduleModal key={modal.edit?.id ?? 0} channelId={modal.channelId} body={modal.body} edit={modal.edit} />;
    case 'settings':
      return <SettingsModal tab={modal.tab} />;
    case 'acks':
      return <AcksModal key={modal.messageId} messageId={modal.messageId} />;
    case 'image':
      return <ImageModal key={modal.file.id} file={modal.file} />;
    case 'profile':
      return <ProfileModal key={modal.userId} userId={modal.userId} />;
  }
}
