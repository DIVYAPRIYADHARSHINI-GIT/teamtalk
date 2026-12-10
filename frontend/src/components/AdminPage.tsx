// The admin panel: an overview, members and roles, channels, and exporting channel history.
import { Archive, ArchiveRestore, ArrowRight, ClipboardList, Copy, Download, FileSpreadsheet, FileText, HardDrive, Hash, KeyRound, Lock, Menu, MessageSquare, Plus, Radio, RotateCcw, ShieldCheck, UserCheck, UsersRound, UserX } from 'lucide-react';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { Navigate } from 'react-router';
import { api, ApiError, errorMessage } from '../lib/api.ts';
import { formatBytes, formatFull, formatShortDate, plural, relativeTime, startOfLocalDay } from '../lib/format.ts';
import { copyText, saveBlob } from '../lib/images.ts';
import { effectivePresence, presenceConnection, presenceLabel } from '../lib/presence.ts';
import { setDrawer } from '../store/drawer.ts';
import { askConfirm, attempt, go, setArchived, setModal, toast, useApp } from '../store/store.ts';
import type {
  AdminChannelDto,
  AdminChannelsResponse,
  AdminOverviewDto,
  AdminUserDto,
  AdminUserResponse,
  AdminUsersResponse,
  CreatedUserResponse,
  PasswordResetResponse,
  Role,
} from '../types.ts';
import { ChannelIcon, LoadState } from './common.tsx';
import { AuditHistoryTab, PermissionsTab } from './AdminAccess.tsx';
import { Avatar, Button, cx, Dialog, Field, IconButton, Notice, PresenceDot, Tabs, Tag, useFieldErrors, useLoader, useNow } from './ui.tsx';

type Tab = 'overview' | 'members' | 'channels' | 'export' | 'permissions' | 'audit';
const TABS: { id: Tab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'members', label: 'Members' },
  { id: 'channels', label: 'Channels' },
  { id: 'export', label: 'Export history' },
  { id: 'permissions', label: 'Permissions' },
  { id: 'audit', label: 'Audit history' },
];

const cell = 'px-3 py-2.5 align-middle';
const head = 'px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-fg-mute';

function Stat({ label, value, hint, icon }: { label: string; value: string; hint?: string; icon: ReactNode }) {
  return (
    <div className="admin-stat-card min-w-0 rounded-2xl border border-line bg-bg p-4 sm:p-5">
      <span className="admin-stat-icon mb-4 inline-flex h-10 w-10 items-center justify-center rounded-xl bg-accent-soft text-accent-text" aria-hidden="true">{icon}</span>
      <p className="text-xs font-semibold uppercase tracking-wide text-fg-mute">{label}</p>
      <p className="admin-stat-value mt-1 break-words text-2xl font-bold leading-tight tracking-tight tabular-nums sm:text-3xl">{value}</p>
      {hint && <p className="mt-2 text-[13px] leading-5 text-fg-mute">{hint}</p>}
    </div>
  );
}

// ---- overview -------------------------------------------------------------------------------

function OverviewTab({ onTab }: { onTab: (tab: 'members' | 'permissions') => void }) {
  const now = useNow();
  const { data, loading, error, reload } = useLoader(() => api.get<AdminOverviewDto>('/api/admin/overview'), []);
  const [resetting, setResetting] = useState(false);

  const reset = async () => {
    const ok = await askConfirm({
      title: 'Reset the demo workspace?',
      body: 'Every message, file and account added since the start is deleted and the sample data is loaded again. Everyone, including you, is signed out.',
      confirmLabel: 'Reset demo',
      danger: true,
    });
    if (!ok) return;
    setResetting(true);
    // On success the server signs everyone out, so this page goes away by itself.
    if (!(await attempt(api.post('/api/admin/demo/reset'), 'The demo could not be reset.'))) setResetting(false);
  };

  if (!data) return <LoadState loading={loading} error={error} onRetry={reload} what="The overview" />;
  return (
    <AdminOverviewContent
      data={data}
      now={now}
      fileMaxBytes={useApp.getState().limits?.fileMaxBytes ?? 0}
      resetting={resetting}
      onReset={() => void reset()}
      onTab={onTab}
      onTasks={() => go('/tasks')}
    />
  );
}

// Presentation only: the existing loader, navigation and confirmed reset stay with the page.
export function AdminOverviewContent({ data, now, fileMaxBytes, resetting, onReset, onTab, onTasks }: {
  data: AdminOverviewDto;
  now: Date;
  fileMaxBytes: number;
  resetting: boolean;
  onReset: () => void;
  onTab: (tab: 'members' | 'permissions') => void;
  onTasks: () => void;
}) {
  const used = data.files.limitBytes > 0 ? Math.min(100, Math.round((data.files.bytes / data.files.limitBytes) * 100)) : 0;
  return (
    <div className="space-y-6">
      <section className="admin-hero rounded-2xl border border-line bg-bg p-5 sm:p-6" aria-label="Workspace oversight">
        <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0 max-w-2xl">
            <p className="admin-kicker text-xs font-semibold uppercase tracking-widest">Admin overview</p>
            <h2 className="admin-heading mt-2 text-2xl font-bold tracking-tight sm:text-3xl">Workspace oversight</h2>
            <p className="admin-description mt-3 max-w-xl text-sm leading-6 sm:text-base">Manage your people, review access and stay on top of workspace activity from one place.</p>
          </div>
          <Button className="admin-hero-action min-h-11 w-full self-start sm:w-auto lg:self-center" icon={<ClipboardList size={18} aria-hidden="true" />} onClick={onTasks}>
            Task management <ArrowRight size={16} aria-hidden="true" />
          </Button>
        </div>
      </section>

      <section className="space-y-3" aria-label="Workspace at a glance">
        <h2 className="admin-section-heading text-sm font-semibold">Workspace at a glance</h2>
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          <Stat label="Members" value={String(data.users.active)} hint={`${plural(data.users.admins, 'admin')} · ${data.users.total - data.users.active} deactivated`} icon={<UsersRound size={20} />} />
          <Stat label="Online now" value={String(data.online)} icon={<Radio size={20} />} />
          <Stat label="Channels" value={String(data.channels.total - data.channels.archived)} hint={`${data.channels.archived} archived`} icon={<Hash size={20} />} />
          <Stat label="Messages" value={data.messages.toLocaleString('en-IN')} icon={<MessageSquare size={20} />} />
        </div>
      </section>

      <section className="space-y-3" aria-label="Workspace shortcuts">
        <h2 className="admin-section-heading text-sm font-semibold">Workspace shortcuts</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <button type="button" className="admin-quick-action flex w-full items-center gap-3 rounded-xl border border-line bg-bg p-4 text-left transition-colors hover:bg-soft" onClick={() => onTab('members')}>
            <UsersRound size={20} className="shrink-0 text-accent-text" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold">Manage members</span>
              <span className="mt-1 block text-[13px] leading-5 text-fg-mute">Manage member roles and account access.</span>
            </span>
            <ArrowRight size={16} className="shrink-0 text-fg-mute" aria-hidden="true" />
          </button>
          <button type="button" className="admin-quick-action flex w-full items-center gap-3 rounded-xl border border-line bg-bg p-4 text-left transition-colors hover:bg-soft" onClick={() => onTab('permissions')}>
            <ShieldCheck size={20} className="shrink-0 text-accent-text" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold">Review access</span>
              <span className="mt-1 block text-[13px] leading-5 text-fg-mute">Read role rules and resource boundaries.</span>
            </span>
            <ArrowRight size={16} className="shrink-0 text-fg-mute" aria-hidden="true" />
          </button>
        </div>
      </section>

      <section className="admin-surface rounded-2xl border border-line bg-bg p-4 sm:p-5" aria-label="File storage">
        <div className="flex items-center gap-2">
          <HardDrive size={18} className="shrink-0 text-accent-text" aria-hidden="true" />
          <h2 className="admin-section-heading text-sm font-semibold">File storage</h2>
        </div>
        <p className="mt-3 text-sm leading-6">
          <strong>{formatBytes(data.files.bytes)}</strong> of {formatBytes(data.files.limitBytes)} used ({used}%) · {plural(data.files.count, 'file')} shared
        </p>
        <div className="mt-3 h-2 overflow-hidden rounded-full bg-mute" role="img" aria-label={`${used}% of the file storage is used`}>
          <div className={cx('h-full rounded-full', used >= 90 ? 'bg-danger-solid' : 'bg-accent')} style={{ width: `${Math.max(used, data.files.bytes > 0 ? 1 : 0)}%` }} />
        </div>
        <p className="mt-3 text-[13px] leading-5 text-fg-mute">Uploads are refused once the limit is reached. Each file can be up to {formatBytes(fileMaxBytes)}.</p>
      </section>
      <dl className="grid gap-3 text-sm sm:grid-cols-3">
        <div className="admin-surface min-w-0 rounded-2xl border border-line bg-bg p-4 sm:p-5">
          <dt className="text-xs font-semibold uppercase tracking-wide text-fg-mute">Server</dt>
          <dd className="mt-2 break-words">
            Version {data.version}
            <span className="block text-[13px] text-fg-mute" title={formatFull(data.startedAt)}>
              Started {relativeTime(data.startedAt, now)}
            </span>
          </dd>
        </div>
        <div className="admin-surface min-w-0 rounded-2xl border border-line bg-bg p-4 sm:p-5">
          <dt className="text-xs font-semibold uppercase tracking-wide text-fg-mute">Mode</dt>
          <dd className="mt-2">{data.demoMode ? 'Demo workspace' : 'Normal workspace'}</dd>
        </div>
        <div className="admin-surface min-w-0 rounded-2xl border border-line bg-bg p-4 sm:p-5">
          <dt className="text-xs font-semibold uppercase tracking-wide text-fg-mute">Your address, as the server sees it</dt>
          <dd className="mt-2 break-all font-mono text-[13px]">{data.clientIp || 'unknown'}</dd>
        </div>
      </dl>
      {data.demoMode && (
        <div className="admin-surface rounded-2xl border border-line bg-bg p-4 sm:p-5">
          <h2 className="admin-section-heading font-bold">Demo workspace</h2>
          <p className="mt-1 text-sm text-fg-soft">The demo logins are public, so anyone can post here. Reset puts the workspace back to its sample data.</p>
          <Button className="mt-3" variant="danger" busy={resetting} icon={<RotateCcw size={15} aria-hidden="true" />} onClick={onReset}>
            Reset demo data
          </Button>
        </div>
      )}
    </div>
  );
}

// ---- members ----------------------------------------------------------------------------------

function PasswordDialog({ name, password, created, onClose }: { name: string; password: string; created: boolean; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Dialog title={created ? 'Account created' : 'Password reset'} onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
      <p className="text-sm text-fg-soft">
        {created ? `${name} can now sign in with their email address and this temporary password.` : `${name} was signed out everywhere and can sign in with this temporary password.`} Pass it on privately and ask them to change it under
        Settings.
      </p>
      <div className="mt-3 flex items-center gap-2 rounded-lg border border-line bg-soft p-3">
        <code className="min-w-0 flex-1 break-all font-mono text-base font-semibold">{password}</code>
        <Button
          size="sm"
          icon={<Copy size={14} aria-hidden="true" />}
          onClick={() =>
            void copyText(password).then((ok) => {
              setCopied(ok);
              if (!ok) toast('error', 'Your browser did not allow copying. Select the password and copy it by hand.');
            })
          }
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <Notice tone="warn" className="mt-3">
        This password is shown only once. It cannot be looked up later.
      </Notice>
    </Dialog>
  );
}

function AddMemberDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (res: CreatedUserResponse) => void }) {
  const formId = useId();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [title, setTitle] = useState('');
  const [role, setRole] = useState<Role>('member');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors, forget] = useFieldErrors();
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const problems: Record<string, string> = {};
    if (name.trim().length < 2) problems.name = 'Enter the person’s name.';
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) problems.email = 'Enter a valid email address.';
    setErrors(problems);
    if (Object.keys(problems).length > 0) return;
    setBusy(true);
    setError(null);
    try {
      onCreated(await api.post<CreatedUserResponse>('/api/admin/users', { name: name.trim(), email: email.trim(), role, title: title.trim() }));
    } catch (err) {
      const fields = err instanceof ApiError ? err.fields : {};
      setErrors(fields);
      setError(Object.keys(fields).length > 0 ? null : errorMessage(err, 'The account could not be created.'));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="Add a member"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form={formId} busy={busy}>
            Create account
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={(event) => void submit(event)} className="space-y-4" noValidate>
        {error && (
          <Notice tone="danger">
            <span role="alert">{error}</span>
          </Notice>
        )}
        <Field label="Name" error={errors.name}>
          <input className="field" value={name} maxLength={60} aria-invalid={Boolean(errors.name)} onChange={(event) => { setName(event.target.value); forget('name'); }} autoComplete="off" />
        </Field>
        <Field label="Email" error={errors.email}>
          <input type="email" className="field" value={email} aria-invalid={Boolean(errors.email)} onChange={(event) => { setEmail(event.target.value); forget('email'); }} autoComplete="off" autoCapitalize="none" spellCheck={false} />
        </Field>
        <Field label="Job title" optional error={errors.title}>
          <input className="field" value={title} maxLength={60} onChange={(event) => { setTitle(event.target.value); forget('title'); }} autoComplete="off" />
        </Field>
        <Field label="Role" hint="Admins manage members and channels, post announcements and export history.">
          <select className="field" value={role} onChange={(event) => setRole(event.target.value as Role)}>
            <option value="member">Member</option>
            <option value="admin">Admin</option>
          </select>
        </Field>
        <p className="text-[13px] text-fg-mute">TeamTalk does not send email. You will get a temporary password to pass on yourself.</p>
      </form>
    </Dialog>
  );
}

function MembersTab() {
  const meId = useApp((s) => s.me?.id ?? 0);
  const online = useApp((s) => s.online);
  const connected = useApp((s) => s.conn === 'online');
  const livePeople = useApp((s) => s.users);
  const demoMode = useApp((s) => s.workspace?.demoMode === true);
  const employeeAuth = useApp((s) => s.workspace?.employeeAuth);
  const now = useNow();
  // Loaded again when an account is added, renamed, promoted or switched off anywhere, so the open list stays true.
  const people = useApp((s) => Object.values(s.users).map((u) => `${u.id}:${u.name}:${u.role}:${u.isActive ? 1 : 0}`).join('|'));
  const { data, loading, error, reload, setData } = useLoader(() => api.get<AdminUsersResponse>('/api/admin/users'), [people]);
  const [filter, setFilter] = useState('');
  const [adding, setAdding] = useState(false);
  const [shown, setShown] = useState<{ name: string; password: string; created: boolean } | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const replace = (user: AdminUserDto) => data && setData({ users: data.users.map((u) => (u.id === user.id ? user : u)) });
  const change = async (user: AdminUserDto, patch: { role?: Role; isActive?: boolean }) => {
    setBusyId(user.id);
    try {
      replace((await api.patch<AdminUserResponse>(`/api/admin/users/${user.id}`, patch)).user);
    } catch (err) {
      toast('error', errorMessage(err, 'The change could not be saved.'));
    }
    setBusyId(null);
  };
  const toggleActive = async (user: AdminUserDto) => {
    if (user.isActive) {
      const ok = await askConfirm({
        title: `Deactivate ${user.name}?`,
        body: 'They are signed out at once and cannot sign in again until the account is reactivated. Their messages stay.',
        confirmLabel: 'Deactivate',
        danger: true,
      });
      if (!ok) return;
    }
    await change(user, { isActive: !user.isActive });
  };
  const resetPassword = async (user: AdminUserDto) => {
    if (!(await askConfirm({ title: `Reset the password of ${user.name}?`, body: 'They are signed out everywhere. You get a temporary password to pass on to them.', confirmLabel: 'Reset password', danger: true }))) return;
    setBusyId(user.id);
    try {
      const res = await api.post<PasswordResetResponse>(`/api/admin/users/${user.id}/reset-password`);
      setShown({ name: user.name, password: res.temporaryPassword, created: false });
    } catch (err) {
      toast('error', errorMessage(err, 'The password could not be reset.'));
    }
    setBusyId(null);
  };

  const q = filter.trim().toLowerCase();
  const list = (data?.users ?? []).filter((u) => !q || u.name.toLowerCase().includes(q) || u.handle.includes(q) || u.email.toLowerCase().includes(q));

  return (
    <div>
      <div data-keep-clear className="mb-3 flex flex-wrap items-center gap-2">
        <input type="search" className="field min-w-0 flex-1 sm:max-w-xs" placeholder="Find a member" aria-label="Find a member" value={filter} onChange={(event) => setFilter(event.target.value)} />
        {!employeeAuth && (
          <Button variant="primary" className="ml-auto" icon={<Plus size={16} aria-hidden="true" />} onClick={() => setAdding(true)}>
            Add member
          </Button>
        )}
      </div>
      {employeeAuth && (
        <Notice className="mb-3">
          Employees register with their own company email ({employeeAuth.allowedDomains.map((domain) => `@${domain}`).join(', ')}) and verify their mailbox before accessing chat. Admins cannot create employee accounts here. You can still manage roles, deactivate accounts and reset passwords below; a password reset does not replace email verification.
        </Notice>
      )}
      {demoMode && (
        <Notice className="mb-3">
          Demo mode: the email addresses of people who are not demo logins are partly hidden, because the demo admin login is public. The three demo logins cannot be changed.
        </Notice>
      )}
      {!data && <LoadState loading={loading} error={error} onRetry={reload} what="The member list" />}
      {data && (
        <div className="overflow-x-auto rounded-xl border border-line bg-bg">
          <table className="w-full min-w-[720px] border-collapse text-sm">
            <caption className="sr-only">Members of this workspace</caption>
            <thead className="border-b border-line bg-soft">
              <tr>
                <th scope="col" className={head}>
                  Person
                </th>
                <th scope="col" className={head}>
                  Role
                </th>
                <th scope="col" className={head}>
                  Status
                </th>
                <th scope="col" className={cx(head, 'text-right')}>
                  Messages
                </th>
                <th scope="col" className={head}>
                  Joined
                </th>
                <th scope="col" className={cx(head, 'text-right')}>
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {list.map((user) => {
                const self = user.id === meId;
                const locked = user.isDemo;
                const connection = presenceConnection({ connected, online: online[user.id] === true, self, active: user.isActive });
                const availability = livePeople[user.id]?.availability ?? user.availability;
                const presence = effectivePresence(connection, availability);
                return (
                  <tr key={user.id} className="border-b border-line last:border-0">
                    <th scope="row" className={cx(cell, 'text-left font-normal')}>
                      <span className="flex items-center gap-3">
                        <Avatar user={user} size={32} />
                        <span className="min-w-0">
                          <span className="flex items-center gap-1.5">
                            <span className="truncate font-semibold">{user.name}</span>
                            {self && <span className="text-xs text-fg-mute">(you)</span>}
                            {user.isDemo && <Tag>Demo login</Tag>}
                          </span>
                          <span className="block truncate text-xs text-fg-mute">
                            {user.email} · @{user.handle}
                          </span>
                        </span>
                      </span>
                    </th>
                    <td className={cell}>
                      <select
                        className="field h-9 min-h-0 w-28 py-1"
                        aria-label={`Role of ${user.name}`}
                        value={user.role}
                        disabled={self || locked || !user.isActive || busyId === user.id}
                        title={self ? 'You cannot change your own role' : locked ? 'Demo logins cannot be changed' : undefined}
                        onChange={(event) => void change(user, { role: event.target.value as Role })}
                      >
                        <option value="member">Member</option>
                        <option value="admin">Admin</option>
                      </select>
                    </td>
                    <td className={cell}>
                      {user.isActive ? (
                        <span className="inline-flex items-center gap-1.5">
                          <PresenceDot online={connection === 'online'} unknown={connection === 'unknown'} availability={availability} decorative />
                          <span title={user.lastSeenAt ? formatFull(user.lastSeenAt) : undefined}>{presence === 'offline' && user.lastSeenAt ? `Offline · Seen ${relativeTime(user.lastSeenAt, now)}` : presenceLabel(presence)}</span>
                        </span>
                      ) : (
                        <Tag tone="danger">Deactivated</Tag>
                      )}
                    </td>
                    <td className={cx(cell, 'text-right tabular-nums')}>{user.messageCount.toLocaleString('en-IN')}</td>
                    <td className={cell}>{formatShortDate(user.createdAt)}</td>
                    <td className={cx(cell, 'text-right')}>
                      <span className="inline-flex gap-1">
                        <IconButton size="sm" label={`Reset the password of ${user.name}`} disabled={self || locked || busyId === user.id} onClick={() => void resetPassword(user)}>
                          <KeyRound size={15} />
                        </IconButton>
                        <IconButton size="sm" label={user.isActive ? `Deactivate ${user.name}` : `Reactivate ${user.name}`} disabled={self || locked || busyId === user.id} onClick={() => void toggleActive(user)}>
                          {user.isActive ? <UserX size={15} /> : <UserCheck size={15} />}
                        </IconButton>
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {list.length === 0 && <p className="px-4 py-8 text-center text-sm text-fg-mute">Nobody matches "{filter.trim()}".</p>}
        </div>
      )}
      {adding && !employeeAuth && (
        <AddMemberDialog
          onClose={() => setAdding(false)}
          onCreated={(res) => {
            setAdding(false);
            if (data) setData({ users: [...data.users, res.user].sort((a, b) => Number(b.isActive) - Number(a.isActive) || a.name.localeCompare(b.name)) });
            setShown({ name: res.user.name, password: res.temporaryPassword, created: true });
          }}
        />
      )}
      {shown && <PasswordDialog {...shown} onClose={() => setShown(null)} />}
    </div>
  );
}

// ---- channels -----------------------------------------------------------------------------------

function ChannelsTab({ onExport }: { onExport: (channelId: number) => void }) {
  // Loaded again when a channel is created, renamed, archived or gains or loses a member anywhere.
  const known = useApp((s) => Object.values(s.channels).filter((c) => c.kind === 'channel').map((c) => `${c.id}:${c.name}:${c.archivedAt ? 1 : 0}:${c.memberCount}`).join('|'));
  const { data, loading, error, reload, setData } = useLoader(() => api.get<AdminChannelsResponse>('/api/admin/channels'), [known]);
  const [busyId, setBusyId] = useState<number | null>(null);

  const toggle = async (channel: AdminChannelDto) => {
    const archived = Boolean(channel.archivedAt);
    const ok = archived
      ? await askConfirm({ title: `Restore #${channel.name}?`, body: 'People will be able to post in it again.', confirmLabel: 'Restore channel' })
      : await askConfirm({ title: `Archive #${channel.name}?`, body: 'The channel becomes read-only for everyone. Its history stays searchable, and it can be restored later.', confirmLabel: 'Archive channel', danger: true });
    if (!ok) return;
    setBusyId(channel.id);
    try {
      const updated = await setArchived(channel.id, !archived, true);
      // Replace, never merge: a newly restricted summary must discard previously readable metadata.
      if (data) setData({ channels: data.channels.map((c) => (c.id === channel.id ? updated : c)) });
    } catch (err) {
      toast('error', errorMessage(err, 'The channel could not be changed.'));
    }
    setBusyId(null);
  };

  return (
    <div>
      <div data-keep-clear className="mb-3 flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-sm text-fg-soft">Every channel in the workspace. Private channels you have not joined are listed by name only: an admin can archive them, but cannot read or export them. Their member, message and file counts are unavailable.</p>
        <Button variant="primary" icon={<Plus size={16} aria-hidden="true" />} onClick={() => setModal({ kind: 'createChannel' })}>
          Create channel
        </Button>
      </div>
      {!data && <LoadState loading={loading} error={error} onRetry={reload} what="The channel list" />}
      {data && (
        <div className="overflow-x-auto rounded-xl border border-line bg-bg">
          <table className="w-full min-w-[720px] border-collapse text-sm">
            <caption className="sr-only">Channels of this workspace</caption>
            <thead className="border-b border-line bg-soft">
              <tr>
                <th scope="col" className={head}>
                  Channel
                </th>
                <th scope="col" className={head}>
                  Type
                </th>
                <th scope="col" className={cx(head, 'text-right')}>
                  Members
                </th>
                <th scope="col" className={cx(head, 'text-right')}>
                  Messages
                </th>
                <th scope="col" className={cx(head, 'text-right')}>
                  Files
                </th>
                <th scope="col" className={cx(head, 'text-right')}>
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {data.channels.map((channel) => (
                <tr key={channel.id} className="border-b border-line last:border-0">
                  <th scope="row" className={cx(cell, 'text-left font-normal')}>
                    <span className="flex items-center gap-2.5">
                      {channel.canRead ? <ChannelIcon channel={channel} size={16} className="text-fg-mute" /> : <Lock size={16} className="shrink-0 text-fg-mute" aria-hidden="true" />}
                      <span className="min-w-0">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate font-semibold">{channel.name}</span>
                          {channel.archivedAt && <Tag tone="warn">Archived</Tag>}
                          {channel.isDefault && <Tag>Default</Tag>}
                        </span>
                        {channel.canRead && channel.description && <span className="block max-w-xs truncate text-xs text-fg-mute">{channel.description}</span>}
                      </span>
                    </span>
                  </th>
                  <td className={cell}>
                    {channel.canRead && channel.isAnnouncement ? 'Announcements' : channel.visibility === 'private' ? 'Private' : 'Public'}
                    {!channel.canRead && <span className="block text-xs text-fg-mute">You are not a member</span>}
                  </td>
                  <td className={cx(cell, 'text-right tabular-nums')}>{channel.canRead ? channel.memberCount : 'Unavailable'}</td>
                  <td className={cx(cell, 'text-right tabular-nums')}>{channel.canRead ? channel.messageCount.toLocaleString('en-IN') : 'Unavailable'}</td>
                  <td className={cx(cell, 'text-right tabular-nums')}>{channel.canRead ? channel.fileCount : 'Unavailable'}</td>
                  <td className={cx(cell, 'text-right')}>
                    <span className="inline-flex flex-wrap justify-end gap-1.5">
                      {channel.canRead && (
                        <>
                          <Button size="sm" variant="ghost" onClick={() => go(`/c/${channel.id}`)}>
                            Open
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => onExport(channel.id)}>
                            Export
                          </Button>
                        </>
                      )}
                      {!channel.isDefault && (
                        <Button size="sm" busy={busyId === channel.id} icon={channel.archivedAt ? <ArchiveRestore size={14} aria-hidden="true" /> : <Archive size={14} aria-hidden="true" />} onClick={() => void toggle(channel)}>
                          {channel.archivedAt ? 'Restore' : 'Archive'}
                        </Button>
                      )}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ---- export ---------------------------------------------------------------------------------------

function ExportTab({ channelId, onChannel }: { channelId: string; onChannel: (id: string) => void }) {
  const { data, loading, error, reload } = useLoader(() => api.get<AdminChannelsResponse>('/api/admin/channels'), []);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState<'csv' | 'pdf' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<ReactNode>(null);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const readable = (data?.channels ?? []).filter((c): c is Extract<AdminChannelDto, { canRead: true }> => c.canRead);
  const hidden = (data?.channels.length ?? 0) - readable.length;
  const fromDate = startOfLocalDay(from);
  const toDate = startOfLocalDay(to, 1); // the end day is included
  const badRange = fromDate !== null && toDate !== null && fromDate >= toDate;

  const run = async (format: 'csv' | 'pdf') => {
    if (!channelId) return setProblem('Choose a channel to export.');
    if (!readable.some((c) => String(c.id) === channelId)) return setProblem('This channel is no longer available to export. Choose a readable channel.');
    if (badRange) return setProblem('The start date must be on or before the end date.');
    setBusy(format);
    setProblem(null);
    setDone(null);
    try {
      const file = await api.download(`/api/admin/channels/${channelId}/export`, { format, from: fromDate?.toISOString(), to: toDate?.toISOString(), tz: zone });
      saveBlob(file.blob, file.filename);
      const count = Number(file.headers.get('x-teamtalk-messages') ?? '0');
      const cut = file.headers.get('x-teamtalk-truncated') === '1';
      setDone(
        <>
          <strong>{file.filename}</strong> was downloaded with {plural(count, 'message')}.
          {cut && ` The channel has more than that: only the first ${count.toLocaleString('en-IN')} are included. Choose a shorter period to get the rest.`}
        </>,
      );
    } catch (err) {
      setProblem(errorMessage(err, 'The export could not be created.'));
    }
    setBusy(null);
  };

  if (!data) return <LoadState loading={loading} error={error} onRetry={reload} what="The channel list" />;
  return (
    <div className="max-w-xl space-y-4">
      <p className="text-sm text-fg-soft">Download the history of a channel, including thread replies, as a spreadsheet (CSV) or as a document (PDF).</p>
      <Field label="Channel" hint={hidden > 0 ? `${plural(hidden, 'private channel')} you are not a member of cannot be exported.` : undefined}>
        <select className="field" value={channelId} onChange={(event) => onChannel(event.target.value)}>
          <option value="">Choose a channel</option>
          {readable.map((c) => (
            <option key={c.id} value={c.id}>
              #{c.name}
              {c.archivedAt ? ' (archived)' : ''} · {plural(c.messageCount, 'message')}
            </option>
          ))}
        </select>
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="From" optional>
          <input type="date" className="field" value={from} max={to || undefined} onChange={(event) => setFrom(event.target.value)} />
        </Field>
        <Field label="Until" optional>
          <input type="date" className="field" value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)} />
        </Field>
      </div>
      <p className="text-[13px] text-fg-mute">Leave the dates empty for the whole history. Dates and times in the file use your time zone ({zone}).</p>
      {problem && (
        <Notice tone="danger">
          <span role="alert">{problem}</span>
        </Notice>
      )}
      {done && (
        <Notice tone="success">
          <span role="status">{done}</span>
        </Notice>
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" busy={busy === 'csv'} disabled={busy !== null} icon={<FileSpreadsheet size={16} aria-hidden="true" />} onClick={() => void run('csv')}>
          Download CSV
        </Button>
        <Button variant="primary" busy={busy === 'pdf'} disabled={busy !== null} icon={<FileText size={16} aria-hidden="true" />} onClick={() => void run('pdf')}>
          Download PDF
        </Button>
      </div>
      <ul className="list-disc space-y-1 pl-5 text-[13px] text-fg-mute">
        <li>CSV opens in Excel or Google Sheets and keeps every character. Up to 20,000 messages per file.</li>
        <li>PDF is made for reading and printing. Up to 5,000 messages per file. Emoji and scripts the PDF font cannot draw (for example Tamil) appear as the mark "�".</li>
        <li>Attachments are listed by name; the files themselves are not included.</li>
      </ul>
    </div>
  );
}

export function AdminPage() {
  const admin = useApp((s) => s.me?.role === 'admin');
  const [tab, setTab] = useState<Tab>('overview');
  const [exportChannel, setExportChannel] = useState('');
  const tabId = useId();
  const panelId = `${tabId}-panel`;
  const openTab = (next: Tab) => {
    // The shortcut disappears when its panel changes. Move focus to the persistent tab
    // first, rather than leaving keyboard users on the document body after unmount.
    document.getElementById(`${tabId}-${next}`)?.focus({ preventScroll: true });
    setTab(next);
  };
  if (!admin) return <Navigate to="/" replace />;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="admin-toolbar safe-top flex min-h-14 shrink-0 items-center gap-2 border-b border-line pl-2 pr-4 md:pl-5">
        <IconButton label="Open the list of conversations" className="min-h-11 min-w-11 md:hidden" onClick={() => setDrawer(true)}>
          <Menu size={20} />
        </IconButton>
        <ShieldCheck size={23} className="shrink-0 text-accent-text" aria-hidden="true" />
        <div className="min-w-0 py-3"><p className="admin-kicker">Admin workspace</p><h1 className="admin-heading truncate">Admin panel</h1></div>
        <span className="ml-auto hidden items-center gap-1.5 rounded-full border border-line bg-accent-soft px-3 py-2 text-xs font-medium text-accent-text sm:inline-flex">
          <Download size={14} aria-hidden="true" /> Only workspace admins can see this page
        </span>
      </header>
      <Tabs label="Admin sections" tabs={TABS} value={tab} onChange={setTab} idPrefix={tabId} panelId={panelId} className="admin-tabs md:px-5" />
      <div id={panelId} className="scroll min-h-0 flex-1 bg-soft" role="tabpanel" aria-label={TABS.find((t) => t.id === tab)?.label} aria-labelledby={`${tabId}-${tab}`} tabIndex={0}>
        <div className="mx-auto max-w-5xl p-4 md:p-6">
          {tab === 'overview' && <OverviewTab onTab={openTab} />}
          {tab === 'members' && <MembersTab />}
          {tab === 'channels' && (
            <ChannelsTab
              onExport={(id) => {
                setExportChannel(String(id));
                setTab('export');
              }}
            />
          )}
          {tab === 'export' && <ExportTab channelId={exportChannel} onChannel={setExportChannel} />}
          {tab === 'permissions' && <PermissionsTab />}
          {tab === 'audit' && <AuditHistoryTab />}
        </div>
      </div>
    </div>
  );
}
