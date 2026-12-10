// Server context and per-task permissions are
// the only sources of UI authority; none of these controls replace backend permission checks.
import { ClipboardList, Menu, RefreshCw, ShieldCheck } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { onTaskEvent } from '../lib/task-events.ts';
import { useTaskRead, type TaskGuard } from '../lib/task-requests.ts';
import { activeAssignees, selectedTaskTab, taskTabs, type TaskTab } from '../lib/task-utils.ts';
import { useAdminAppearance } from '../lib/admin-appearance.tsx';
import { setDrawer } from '../store/drawer.ts';
import { useApp } from '../store/store.ts';
import type { TaskContextResponse } from '../types.ts';
import { TaskAdministration } from './tasks/TaskAdministration.tsx';
import { CreateTaskDialog, TaskDetailsDialog } from './tasks/TaskDialogs.tsx';
import { TaskScopePanel } from './tasks/TaskScopePanel.tsx';
import { HierarchyCards, TaskReadState, TaskTime } from './tasks/TaskViews.tsx';
import { Button, cx, IconButton, Notice, Tabs, Tag } from './ui.tsx';

export function TasksPage() {
  const adminAppearance = useAdminAppearance();
  const viewerId = useApp((state) => state.me?.id ?? 0);
  const token = useApp((state) => state.token);
  const active = useApp((state) => state.me?.isActive === true);
  const knownDemo = useApp((state) => state.workspace?.demoMode === true);
  const [tab, setTab] = useState<TaskTab | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  // Keep navigation choices, not privileged records or drafts, across access revalidation.
  const [reportingEmployee, setReportingEmployee] = useState('');
  const [informationPane, setInformationPane] = useState<'tasks' | 'performance'>('tasks');
  const [notice, setNotice] = useState<string | null>(null);
  const identity = useMemo<TaskGuard>(() => ({ current: () => {
    const state = useApp.getState();
    return Boolean(token && viewerId && state.token === token && state.me?.id === viewerId && state.me.isActive);
  } }), [viewerId, token]);
  const context = useTaskRead<TaskContextResponse>('/api/tasks/context', undefined, identity);
  const refresh = useCallback(() => {
    setCreating(false);
    setNotice('Refreshing access and server data. Unsaved forms and filters are cleared on refresh.');
    context.reload();
  }, [context.reload]);
  const access = useMemo<TaskGuard>(() => ({
    current: () => context.current() && context.data !== null,
    denied: () => {
      setCreating(false); setSelected(null);
      setNotice('Access could not be confirmed. Previously loaded task and administration data has been cleared.');
      context.reload();
    },
  }), [context.current, context.data, context.reload]);
  useEffect(() => {
    setTab(null); setSelected(null); setCreating(false); setNotice(null);
    setReportingEmployee(''); setInformationPane('tasks');
  }, [identity]);
  useEffect(() => onTaskEvent(() => {
    // Every supported event can reflect a changed reporting/access boundary. Hide the old snapshot
    // immediately, then re-read context before mounting any task, hierarchy or admin requests.
    setCreating(false);
    setNotice('Task data or access changed. This view was refreshed; unsaved forms and filters were cleared.');
    context.reload();
  }), [context.reload]);
  const data = context.data;
  const tabs = data ? taskTabs(data) : [];
  const selectedTab = data ? selectedTaskTab(data, tab) : 'hierarchy';
  const selectedLabel = tabs.find((item) => item.id === selectedTab)?.label;
  const saved = () => {
    setCreating(false);
    setNotice('The change was confirmed by the server. Loading the current view.');
    context.reload();
  };
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col [&_button]:min-h-11 [&_button[aria-label=Close]]:min-w-11">
    <header className={cx('safe-top flex min-h-16 shrink-0 items-center gap-2 border-b border-line px-3 md:px-5', adminAppearance && 'admin-toolbar')}>
      <IconButton label="Open the list of conversations" className="min-h-11 min-w-11 md:hidden" onClick={() => setDrawer(true)}><Menu size={20} /></IconButton>
      {adminAppearance ? <ShieldCheck size={23} className="shrink-0 text-accent-text" aria-hidden="true" /> : <ClipboardList size={21} className="shrink-0 text-accent-text" aria-hidden="true" />}
      {adminAppearance ? <div className="min-w-0 flex-1 py-3"><p className="admin-kicker">Admin workspace</p><h1 className="admin-heading truncate">Task management</h1></div> : <h1 className="min-w-0 flex-1 text-[15px] font-bold">Task management</h1>}
      <Button className="min-h-11" disabled={context.loading || !active} icon={<RefreshCw size={16} aria-hidden="true" />} onClick={refresh} aria-label="Refresh task access and data"><span className="hidden sm:inline">Refresh</span></Button>
    </header>
    {data && <Tabs<TaskTab> label="Task management sections" idPrefix="task-section-tab" panelId="task-section-panel" tabs={tabs} value={selectedTab} onChange={(value) => { setTab(value); setSelected(null); setCreating(false); setInformationPane('tasks'); }} className={cx('min-w-0 flex-wrap md:px-5', adminAppearance && 'admin-tabs')} />}
    <div id="task-section-panel" className="scroll min-h-0 min-w-0 flex-1 bg-soft" role={data ? 'tabpanel' : undefined} aria-label={data ? selectedLabel : undefined} aria-labelledby={data ? `task-section-tab-${selectedTab}` : undefined}>
      <div className="mx-auto w-full max-w-6xl space-y-4 p-4 md:p-5 [overflow-wrap:anywhere]">
        {(data?.demoMode || knownDemo) && <Notice tone="warn"><strong>Demo workspace: use fictional data only.</strong> The shared Admin login is public. This is not a confidential HR workspace; do not enter private employee information.</Notice>}
        {notice && <p role="status" className="text-xs text-fg-mute">{notice}</p>}
        {!active || !viewerId || !token ? <Notice>Task access is unavailable for this session. Sign in with an active account.</Notice> : !data ? <>
          <TaskReadState {...context} retry={refresh} />
          {context.error && <p className="text-sm text-fg-soft">No cached tasks, hierarchy, performance or administration data is shown while access cannot be verified.</p>}
        </> : <>
          <details className="rounded-xl border border-line bg-bg text-sm"><summary className="min-h-11 cursor-pointer px-4 py-3 font-medium">Task access policy & boundaries</summary><div className="space-y-2 border-t border-line px-4 py-3 text-fg-soft"><p>Workspace roles remain Admin and Member. Reporting links and HR access are controlled by Admin. Server permissions determine available controls.</p>{data.notice && <p>{data.notice}</p>}<p>Changes elsewhere refresh this view and clear unsaved forms and filters. Times are displayed in {zone}. Active/Inactive is account access, not online/offline presence.</p></div></details>
          {(selectedTab === 'mine' || selectedTab === 'team' || selectedTab === 'all') && <TaskScopePanel key={selectedTab} scope={selectedTab} context={data} guard={access} open={setSelected} create={() => setCreating(true)} pane={informationPane} onPane={setInformationPane} />}
          {selectedTab === 'hierarchy' && <section className="space-y-4" aria-labelledby="my-task-hierarchy-heading">
            <div><h2 id="my-task-hierarchy-heading" className="text-lg font-bold">My hierarchy</h2><p className="mt-1 text-sm text-fg-soft">Explicit reporting assignments for {data.hierarchy.employee.name}. Unassigned positions are not inferred or automatically filled.</p></div>
            <HierarchyCards hierarchy={data.hierarchy} />
            <Notice>The primary Manager may assign and review tasks. Team Leads and Higher Managers monitor only their explicitly assigned employees; this is not inherited access through an organization tree. Your own tasks and reviews remain under Tasks assigned to you.</Notice>
            <div className="flex flex-wrap items-center gap-2"><Tag tone={data.hierarchy.hrAccess ? 'accent' : 'neutral'}>{data.hierarchy.hrAccess ? 'HR read-all access assigned' : 'No HR module access assigned'}</Tag><span className="text-xs text-fg-mute">Revision {data.hierarchy.revision} · <TaskTime value={data.hierarchy.updatedAt} empty="No reporting changes recorded" /></span></div>
          </section>}
          {selectedTab === 'admin' && data.access.isAdmin && <TaskAdministration viewerId={viewerId} guard={access} refresh={refresh} selected={reportingEmployee} onSelected={setReportingEmployee} />}
        </>}
      </div>
    </div>
    {data && creating && activeAssignees(data).length > 0 && <CreateTaskDialog context={data} guard={access} close={() => setCreating(false)} refresh={refresh} saved={saved} />}
    {data && selected !== null && !creating && <TaskDetailsDialog key={selected} id={selected} viewerId={viewerId} guard={access} close={() => setSelected(null)} refresh={refresh} saved={saved} />}
  </div>;
}
