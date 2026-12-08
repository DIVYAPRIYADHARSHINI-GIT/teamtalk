// Admin-only policy information and successful account-management history. No role picker at login,
// editable permission claims, audit deletion, or fabricated history. The server authorizes every read.
import { History, RefreshCw, ShieldCheck } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.ts';
import { AUDIT_ACTION_LABELS, AUDIT_ACTIONS, auditChangeText, mergeAuditEvents } from '../lib/admin-access.ts';
import { formatFull } from '../lib/format.ts';
import { useApp } from '../store/store.ts';
import type { AdminAuditAction, AdminAuditEventDto, AdminAuditResponse, AdminPermissionsResponse } from '../types.ts';
import { LoadState } from './common.tsx';
import { Button, Empty, Field, Notice, Tag, useLoader } from './ui.tsx';

export function PermissionRules({ data }: { data: AdminPermissionsResponse }) {
  return <>
    <details className="mb-4 rounded-xl border border-line bg-bg">
      <summary className="min-h-11 cursor-pointer px-4 py-3 text-sm font-semibold">About these permissions and audit history</summary>
      <p className="border-t border-line px-4 py-3 text-sm text-fg-soft">{data.notice}</p>
    </details>
    <p className="mb-4 text-sm text-fg-soft">Roles are assigned by administrators, not chosen at sign-in. These are the existing fixed rules; this page does not edit permissions or grant access.</p>
    <ul className="space-y-3" aria-label="Admin and Member permission rules">
      {data.rules.map((rule) => <li key={rule.id} className="rounded-xl border border-line bg-bg p-4" data-permission-rule={rule.id}>
        <h3 className="font-semibold">{rule.action}</h3>
        <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
          <div><dt className="text-xs font-semibold uppercase tracking-wide text-fg-mute">Admin</dt><dd className="mt-1 break-words">{rule.admin}</dd></div>
          <div><dt className="text-xs font-semibold uppercase tracking-wide text-fg-mute">Member</dt><dd className="mt-1 break-words">{rule.member}</dd></div>
        </dl>
        <p className="mt-3 border-t border-line pt-3 text-[13px] text-fg-soft"><span className="font-semibold">Boundary: </span>{rule.boundary}</p>
      </li>)}
    </ul>
  </>;
}

export function PermissionsTab() {
  const demo = useApp((state) => state.workspace?.demoMode === true);
  const { data, loading, error, reload } = useLoader(() => api.get<AdminPermissionsResponse>('/api/admin/permissions'), []);
  return <section aria-labelledby="admin-permissions-title">
    <div data-keep-clear className="mb-4 flex flex-wrap items-center justify-between gap-3">
      <h2 id="admin-permissions-title" className="flex items-center gap-2 text-lg font-bold"><ShieldCheck size={19} aria-hidden="true" />Roles and permissions</h2>
      <Button icon={<RefreshCw size={15} aria-hidden="true" />} disabled={loading} onClick={reload}>Refresh permissions</Button>
    </div>
    {demo && <Notice tone="warn" className="mb-4"><p>The shared demo Admin login is public. These permissions do not make this demo a confidential employee workspace.</p></Notice>}
    {!data ? <LoadState loading={loading} error={error} onRetry={reload} what="Permissions" /> : <PermissionRules data={data} />}
  </section>;
}

export function AuditEvents({ events }: { events: AdminAuditEventDto[] }) {
  return <ol className="space-y-3" aria-label="Account audit events">
    {events.map((event) => {
      const validTime = Number.isFinite(Date.parse(event.createdAt));
      return <li key={event.id} className="rounded-xl border border-line bg-bg p-4" data-audit-id={event.id}>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <h3 className="font-semibold">{AUDIT_ACTION_LABELS[event.action] ?? 'Account change'}</h3>
          <Tag>Recorded</Tag>
        </div>
        <p className="mt-1 text-xs text-fg-mute">{validTime ? <time dateTime={event.createdAt}>{formatFull(event.createdAt)}</time> : 'Time unavailable'} · Event {event.id}</p>
        <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
          <div><dt className="text-xs font-semibold uppercase tracking-wide text-fg-mute">Performed by</dt><dd className="mt-1 break-words">{event.actorName || 'Unavailable account'}{event.actorId !== null && <span className="ml-1 text-xs text-fg-mute">(account {event.actorId})</span>}</dd></div>
          <div><dt className="text-xs font-semibold uppercase tracking-wide text-fg-mute">Account affected</dt><dd className="mt-1 break-words">{event.targetName || 'Unavailable account'}{event.targetId !== null && <span className="ml-1 text-xs text-fg-mute">(account {event.targetId})</span>}</dd></div>
        </dl>
        <p className="mt-3 text-sm text-fg-soft">{auditChangeText(event)}</p>
      </li>;
    })}
  </ol>;
}

export function AuditHistoryTab() {
  const [action, setAction] = useState<AdminAuditAction | ''>('');
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<AdminAuditResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const moreInFlight = useRef(false);
  const moreController = useRef<AbortController | null>(null);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const refresh = () => setRevision((value) => value + 1);

  useEffect(() => {
    const current = ++generation.current;
    const controller = new AbortController();
    moreController.current?.abort(); moreController.current = null; moreInFlight.current = false;
    setData(null); setLoading(true); setLoadingMore(false); setError(null);
    void api.get<AdminAuditResponse>('/api/admin/audit', { limit: 25, ...(action ? { action } : {}) }, { signal: controller.signal })
      .then((response) => { if (generation.current === current) setData(response); })
      .catch(() => { if (generation.current === current) setError('Audit history could not be loaded. Please try again.'); })
      .finally(() => { if (generation.current === current) setLoading(false); });
    return () => { generation.current += 1; controller.abort(); moreController.current?.abort(); };
  }, [action, revision]);

  const loadMore = async () => {
    if (!data?.nextCursor || loading || moreInFlight.current) return;
    moreInFlight.current = true;
    const current = generation.current, before = data.nextCursor;
    const controller = new AbortController(); moreController.current = controller;
    setLoadingMore(true); setError(null);
    try {
      const response = await api.get<AdminAuditResponse>('/api/admin/audit', { limit: 25, before, ...(action ? { action } : {}) }, { signal: controller.signal });
      if (generation.current === current) setData((previous) => previous?.nextCursor === before
        ? { events: mergeAuditEvents(previous.events, response.events), nextCursor: response.nextCursor } : previous);
    } catch { if (generation.current === current) setError('Earlier audit events could not be loaded. Please try again.'); }
    finally {
      if (generation.current === current) { moreInFlight.current = false; moreController.current = null; setLoadingMore(false); }
    }
  };

  return <section aria-labelledby="admin-audit-title" aria-busy={loading || loadingMore}>
    <div data-keep-clear className="mb-4 flex flex-wrap items-center justify-between gap-3">
      <h2 id="admin-audit-title" className="flex items-center gap-2 text-lg font-bold"><History size={19} aria-hidden="true" />Audit history</h2>
      <Button icon={<RefreshCw size={15} aria-hidden="true" />} disabled={loading} onClick={refresh}>Refresh history</Button>
    </div>
    <Notice className="mb-4"><p>Successful administrative account changes are recorded with the database update. History begins with this upgrade; earlier actions are not reconstructed. Sign-in attempts, chat content, files and calls are not logged here.</p></Notice>
    <div data-keep-clear className="mb-4 max-w-sm"><Field label="Audit action"><select className="field" value={action} onChange={(event) => setAction(event.target.value as AdminAuditAction | '')}>
      <option value="">All account actions</option>
      {AUDIT_ACTIONS.map((value) => <option key={value} value={value}>{AUDIT_ACTION_LABELS[value]}</option>)}
    </select></Field></div>
    <p className="mb-4 text-xs text-fg-mute">Newest first · times in {zone}. Refresh to see changes made elsewhere. Names identify accounts at the time of the change.</p>
    {error && <Notice tone="danger" className="mb-4"><p role="alert">{error}</p><Button className="mt-2" disabled={loading || loadingMore} onClick={() => data ? void loadMore() : refresh()}>Try again</Button></Notice>}
    {loading ? <p role="status" className="py-6 text-sm text-fg-soft">Loading audit history…</p>
      : data?.events.length ? <AuditEvents events={data.events} />
        : data ? <Empty icon={<History size={24} aria-hidden="true" />} title={action ? 'No matching account changes' : 'No account changes recorded yet'}><p>Only completed administrative account actions appear here. Nothing has been backfilled.</p></Empty> : null}
    {data && <p role="status" className="mt-4 text-sm text-fg-soft">{data.events.length} recorded {data.events.length === 1 ? 'event' : 'events'} shown{data.nextCursor === null ? ' · End of this history' : ''}.</p>}
    {data?.nextCursor !== null && data && <Button className="mt-3" busy={loadingMore} disabled={loading || loadingMore} onClick={() => void loadMore()}>Load earlier events</Button>}
    <p className="mt-5 text-xs text-fg-mute">There is no edit/delete control on this history page. The existing demo-workspace reset also clears history. This is application history, not a tamper-proof external log or a security certification.</p>
  </section>;
}
