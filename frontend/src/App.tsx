// The app shell: sign-in or the three panes (sidebar, conversation, side panel), plus the status
// banner, pop-up messages and dialogs.
import { CircleAlert, CircleCheck, Info, Menu, RefreshCw, WifiOff, X } from 'lucide-react';
import { Component, useEffect, useLayoutEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import { AdminAppearanceProvider, hasAdminDashboardAppearance, useAdminAppearance } from './lib/admin-appearance.tsx';
import { matchPath, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';
import { AdminPage } from './components/AdminPage.tsx';
import { AuthPage } from './components/AuthPage.tsx';
import { ChannelView } from './components/ChannelView.tsx';
import { CollaborationHost } from './components/Collaboration.tsx';
import { ConfirmDialog, ModalHost } from './components/modals.tsx';
import { SidePanel } from './components/panels.tsx';
import { Sidebar } from './components/Sidebar.tsx';
import { ThreadPanel } from './components/ThreadPanel.tsx';
import { TasksPage } from './components/TasksPage.tsx';
import { VerifyEmailPage } from './components/VerifyEmailPage.tsx';
import { CallsPage, MetaAiPage, UpdatesPage } from './components/WorkspaceSections.tsx';
import { Button, cx, Empty, IconButton, Spinner, trapTab, useDialogFocus, useMedia } from './components/ui.tsx';
import { setDrawer, useDrawer } from './store/drawer.ts';
import { boot, dismissToast, homeChannelId, reconnectNow, retryBoot, setEditing, setModal, setNavigator, setPanel, signOut, startBackground, useApp } from './store/store.ts';

// ---- connection status ----------------------------------------------------------------------

/** One line at the top that says what is going on whenever live updates are not flowing. */
function StatusBanner() {
  const conn = useApp((s) => s.conn);
  const attempts = useApp((s) => s.connAttempts);
  const waking = useApp((s) => s.apiWaking);
  const reconnectedAt = useApp((s) => s.reconnectedAt);
  const [, refresh] = useState(0);

  // "Connected again" is shown for a few seconds after the connection comes back.
  const back = conn === 'online' && reconnectedAt > 0 && Date.now() - reconnectedAt < 4000;
  useEffect(() => {
    if (!back) return;
    const timer = setTimeout(() => refresh((n) => n + 1), 4100 - (Date.now() - reconnectedAt));
    return () => clearTimeout(timer);
  }, [back, reconnectedAt]);

  let tone = 'bg-warn-soft text-fg';
  let icon: ReactNode = <Spinner size={15} />;
  let text = '';
  let action: ReactNode = null;
  const retry = (
    <button type="button" className="shrink-0 rounded font-semibold underline" onClick={reconnectNow}>
      Try now
    </button>
  );

  if (conn === 'offline') {
    icon = <WifiOff size={15} aria-hidden="true" />;
    text = 'You are offline. TeamTalk reconnects by itself when your connection is back.';
  } else if (conn === 'replaced') {
    icon = <Info size={15} aria-hidden="true" />;
    text = 'TeamTalk is open in many tabs, so live updates are paused in this one.';
    action = (
      <button type="button" className="shrink-0 rounded font-semibold underline" onClick={reconnectNow}>
        Use this tab
      </button>
    );
  } else if (conn === 'paused') {
    icon = <Info size={15} aria-hidden="true" />;
    text = 'Live updates were paused while this tab was in the background. Reconnecting…';
  } else if (conn === 'reconnecting' || (conn === 'connecting' && attempts >= 1)) {
    // After a few tries the likely reason on free hosting is that the server went to sleep.
    text = attempts >= 3 ? 'Waking up the server. On free hosting this can take up to a minute. Your messages are safe.' : conn === 'connecting' ? 'Connecting…' : 'Connection lost. Reconnecting…';
    action = retry;
  } else if (waking) {
    text = 'Waking up the server. On free hosting this can take up to a minute.';
  } else if (back) {
    tone = 'bg-success-soft text-fg';
    icon = <CircleCheck size={15} className="text-success" aria-hidden="true" />;
    text = 'Connected again. Everything is up to date.';
  }

  return (
    <div role="status" aria-live="polite" className="shrink-0">
      {text && (
        <div className={cx('flex items-center justify-center gap-2 px-4 py-1.5 text-center text-[13px] font-medium', tone)} data-conn={conn}>
          {icon}
          <span>{text}</span>
          {action}
        </div>
      )}
    </div>
  );
}

// ---- pop-up messages ---------------------------------------------------------------------------

type Place = { top: number; left: number; width: number };
const POPUP_GAP = 8;
/**
 * Parts a pop-up never lies on: headers, footers and rows of tabs, plus any bar of buttons marked
 * with `data-keep-clear` (the search-and-add bar above a list, for example).
 */
const KEEP_CLEAR = 'header, footer, [role="tablist"], [data-keep-clear]';

/** How far in front something is drawn: the stacking order of the fixed layer it belongs to. */
function layerOrder(el: HTMLElement): number {
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.position === 'fixed') return Number(style.zIndex) || 0;
  }
  return 0;
}

/**
 * Where pop-up messages are drawn. This is the one place that decides it, for every screen.
 *
 * They go over the part of the screen in front that scrolls: the messages of a conversation, the body
 * of the admin page, the list in a side panel. When a dialog is in front they go just above it, over
 * the dimmed page (dialogs leave room for that). So a pop-up never lies on a header, a row of tabs, a
 * filter bar, a footer or the message box, whatever the screen and however wide the window.
 */
function popupPlace(stackHeight: number): Place {
  const shown = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  // What is in front: the top-most dialog (the side panel and the sidebar count when they cover the
  // page), otherwise the page itself.
  let layer: HTMLElement | null = null;
  let front = -1;
  for (const el of document.querySelectorAll<HTMLElement>('[role="dialog"]:not([data-popover])')) {
    if (!shown(el)) continue;
    const order = layerOrder(el);
    if (order >= front) {
      front = order;
      layer = el;
    }
  }
  const frame = layer ?? document.querySelector<HTMLElement>('main') ?? document.body;
  const box = frame.getBoundingClientRect();
  if (layer && box.top >= stackHeight + 2 * POPUP_GAP) {
    return { top: Math.round(box.top - POPUP_GAP - stackHeight), left: Math.round(box.left), width: Math.round(box.width) };
  }
  const content = [...frame.querySelectorAll<HTMLElement>('.scroll')].find(shown);
  const area = (content ?? frame).getBoundingClientRect();
  let top = area.top + POPUP_GAP;
  // Pushed down past anything fixed it would lie on (tabs at the top of a dialog, the header of a picture).
  const fixed = [...frame.querySelectorAll<HTMLElement>(KEEP_CLEAR)].filter(shown).map((el) => el.getBoundingClientRect());
  for (let i = 0; i < 6; i++) {
    const hit = fixed.find((r) => r.bottom > top - POPUP_GAP && r.top < top + stackHeight && r.right > area.left && r.left < area.right);
    if (!hit) break;
    top = hit.bottom + POPUP_GAP;
  }
  return { top: Math.max(POPUP_GAP, Math.round(top)), left: Math.round(area.left), width: Math.round(area.width) };
}

function Toasts() {
  const adminAppearance = useAdminAppearance();
  const pathname = useLocation().pathname;
  const drawerOpen = useDrawer((s) => s.open);
  const toasts = useApp((s) => s.toasts);
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<Place | null>(null);
  const count = toasts.length;

  // While a pop-up is showing, its place follows the screen: a dialog opens, a panel closes, the
  // "reconnecting" line appears, the window is resized. Route/theme and drawer changes
  // must remeasure before paint: waiting for MutationObserver's next animation frame can
  // leave a toast at the old drawer/conversation position over the taller Admin tabs.
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || count === 0) return;
    let frame = 0;
    let settle = 0;
    const update = () => {
      frame = 0;
      const next = popupPlace(node.getBoundingClientRect().height);
      setPlace((old) => (old && old.top === next.top && old.left === next.left && old.width === next.width ? old : next));
    };
    const later = () => {
      if (frame === 0) frame = requestAnimationFrame(update);
      // And once more when the opening animation of a dialog or panel has ended.
      window.clearTimeout(settle);
      settle = window.setTimeout(update, 250);
    };
    update();
    const sizes = new ResizeObserver(later);
    sizes.observe(node);
    const changes = new MutationObserver(later);
    changes.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('resize', later);
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      window.clearTimeout(settle);
      sizes.disconnect();
      changes.disconnect();
      window.removeEventListener('resize', later);
    };
  }, [count, pathname, adminAppearance, drawerOpen]);

  return (
    <div ref={ref} className={cx('pointer-events-none fixed z-[80] flex flex-col items-center gap-2 px-3', adminAppearance && 'admin-theme')} style={place ?? { top: 64, left: 0, width: '100%' }}>
      {/* Always present, so that screen readers announce new messages. */}
      <div role="status" aria-live="polite" className="contents">
        {toasts
          .filter((t) => t.kind !== 'error')
          .map((t) => (
            <ToastCard key={t.id} toast={t} />
          ))}
      </div>
      <div role="alert" className="contents">
        {toasts
          .filter((t) => t.kind === 'error')
          .map((t) => (
            <ToastCard key={t.id} toast={t} />
          ))}
      </div>
    </div>
  );
}

function ToastCard({ toast }: { toast: ReturnType<typeof useApp.getState>['toasts'][number] }) {
  const Icon = toast.kind === 'error' ? CircleAlert : toast.kind === 'success' ? CircleCheck : Info;
  const body = (
    <>
      {toast.title && <span className="block truncate text-[13px] font-bold">{toast.title}</span>}
      <span className="line-clamp-3 block text-[13px] text-fg-soft [overflow-wrap:anywhere]">{toast.text}</span>
    </>
  );
  return (
    <div data-toast={toast.kind} className={cx('anim-pop pointer-events-auto flex w-full max-w-sm items-start gap-2.5 rounded-xl border bg-bg p-3 shadow-pop', toast.kind === 'error' ? 'border-danger' : 'border-line')}>
      <Icon size={18} className={cx('mt-0.5 shrink-0', toast.kind === 'error' ? 'text-danger' : toast.kind === 'success' ? 'text-success' : 'text-accent-text')} aria-hidden="true" />
      {toast.onClick ? (
        <button
          type="button"
          className="min-w-0 flex-1 rounded text-left"
          onClick={() => {
            toast.onClick?.();
            dismissToast(toast.id);
          }}
        >
          {body}
        </button>
      ) : (
        <div className="min-w-0 flex-1">{body}</div>
      )}
      <IconButton size="sm" label="Dismiss" onClick={() => dismissToast(toast.id)}>
        <X size={14} />
      </IconButton>
    </div>
  );
}

// ---- the side panel (third pane) ---------------------------------------------------------------

function PanelBody() {
  const panel = useApp((s) => s.panel);
  if (!panel) return null;
  return panel.kind === 'thread' ? <ThreadPanel rootId={panel.rootId} /> : <SidePanel />;
}

/** On narrow screens the side panel covers the conversation, like a page that slides over it. */
function PanelOverlay({ full }: { full: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(ref);
  return (
    <div className="fixed inset-0 z-30 flex justify-end">
      {!full && <div className="anim-fade absolute inset-0 bg-overlay" onClick={() => setPanel(null)} />}
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label="Side panel"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.defaultPrevented) setPanel(null);
          else trapTab(event, ref.current);
        }}
        className={cx('relative flex min-h-0 flex-col bg-bg outline-none', full ? 'w-full' : 'w-[420px] max-w-full border-l border-line shadow-pop')}
      >
        <PanelBody />
      </div>
    </div>
  );
}

function RightPane() {
  const open = useApp((s) => s.panel !== null);
  const wide = useMedia('(min-width: 1180px)');
  const tablet = useMedia('(min-width: 768px)');
  if (!open) return null;
  if (wide) {
    return (
      <aside aria-label="Side panel" className="flex w-[400px] shrink-0 flex-col border-l border-line bg-bg">
        <PanelBody />
      </aside>
    );
  }
  return <PanelOverlay full={!tablet} />;
}

// ---- pages ------------------------------------------------------------------------------------------

/** "/" goes to the conversation that was open last time, or #general. */
function Home() {
  const target = homeChannelId();
  if (target !== null) return <Navigate to={`/c/${target}`} replace />;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex min-h-14 shrink-0 items-center border-b border-line px-2 md:hidden">
        <IconButton label="Open the list of conversations" onClick={() => setDrawer(true)}>
          <Menu size={20} />
        </IconButton>
      </header>
      <div className="flex flex-1 items-center justify-center">
        <Empty heading icon={<Info size={22} />} title="You are not in any channel yet">
          <p>Join a channel to start reading and writing.</p>
          <Button className="mt-4" variant="primary" onClick={() => setModal({ kind: 'browse' })}>
            Browse channels
          </Button>
        </Empty>
      </div>
    </div>
  );
}

function Workspace() {
  const location = useLocation();
  const adminAppearance = useAdminAppearance();

  // Escape closes the innermost thing that is open; Ctrl+K (or Cmd+K) opens search.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const s = useApp.getState();
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPanel({ kind: 'search' });
        // Already open? Then the cursor goes back into the search box.
        requestAnimationFrame(() => document.querySelector<HTMLElement>('[aria-label="Side panel"] [data-autofocus]')?.focus());
        return;
      }
      if (event.key !== 'Escape' || event.defaultPrevented || s.modal || s.confirm) return;
      if (s.editingId !== null) setEditing(null);
      else if (s.panel) setPanel(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Moving to another page closes the mobile sidebar.
  useEffect(() => setDrawer(false), [location.pathname]);

  return (
    <div className={cx('flex h-full flex-col bg-bg text-fg', adminAppearance && 'admin-theme')} data-admin-dashboard={adminAppearance ? 'true' : undefined}>
      <StatusBanner />
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <main className="flex min-w-0 flex-1 flex-col">
          <Routes>
            <Route path="/c/:id" element={<ChannelView />} />
            <Route path="/admin" element={<AdminPage />} />
            <Route path="/tasks" element={<TasksPage />} />
            <Route path="/updates" element={<UpdatesPage />} />
            <Route path="/calls" element={<CallsPage />} />
            <Route path="/meta-ai" element={<MetaAiPage />} />
            <Route path="*" element={<Home />} />
          </Routes>
        </main>
        <RightPane />
      </div>
    </div>
  );
}

function Splash({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 bg-soft p-6 text-center">
      <img src="/favicon.svg" alt="" width={56} height={56} className="rounded-2xl" />
      {children}
    </div>
  );
}

function Loading() {
  const waking = useApp((s) => s.apiWaking);
  return (
    <Splash>
      <p role="status" className="flex items-center gap-2 text-sm text-fg-soft">
        <Spinner /> {waking ? 'Waking up the server. On free hosting this can take up to a minute…' : 'Loading TeamTalk…'}
      </p>
    </Splash>
  );
}

function Failed() {
  const error = useApp((s) => s.bootError);
  return (
    <Splash>
      <div role="alert">
        <h1 className="font-bold">TeamTalk could not load</h1>
        <p className="mt-1 max-w-sm text-sm text-fg-soft">{error}</p>
      </div>
      <div className="flex gap-2">
        <Button variant="primary" icon={<RefreshCw size={15} aria-hidden="true" />} onClick={() => void retryBoot()}>
          Try again
        </Button>
        <Button onClick={() => void signOut()}>Sign out</Button>
      </div>
    </Splash>
  );
}

/** If a screen crashes, the person gets a way out instead of a blank page. */
class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('TeamTalk screen error:', error, info.componentStack);
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <Splash>
        <div role="alert">
          <h1 className="font-bold">Something went wrong on this screen</h1>
          <p className="mt-1 max-w-sm text-sm text-fg-soft">Your messages are safe. Reloading the page usually fixes it.</p>
        </div>
        <Button variant="primary" onClick={() => window.location.assign('/')}>
          Reload TeamTalk
        </Button>
      </Splash>
    );
  }
}

function SessionApp() {
  const phase = useApp((s) => s.phase);
  const token = useApp((s) => s.token);
  const userId = useApp((s) => s.me?.id ?? 0);
  const role = useApp((s) => s.me?.role);
  const active = useApp((s) => s.me?.isActive === true);
  const location = useLocation();
  const adminAppearance = hasAdminDashboardAppearance(role, active, phase, location.pathname);
  const identity = useRef({ token, userId, revision: 0 });
  // Local queries/menus must not survive an account or session replacement. The React key is
  // a local revision, never the token itself. Calling's separate host keeps its own lifecycle.
  if (identity.current.token !== token || identity.current.userId !== userId) {
    identity.current = { token, userId, revision: identity.current.revision + 1 };
  }
  useEffect(() => {
    startBackground();
    void boot();
  }, []);

  return (
    <AdminAppearanceProvider active={adminAppearance}>
      {phase === 'boot' || phase === 'loading' ? <Loading /> : phase === 'failed' ? <Failed /> : phase === 'signedOut' ? <AuthPage /> : <Workspace key={identity.current.revision} />}
      <CollaborationHost />
      <ModalHost />
      <ConfirmDialog />
      <Toasts />
    </AdminAppearanceProvider>
  );
}

export function App() {
  const navigate = useNavigate();
  useEffect(() => {
    setNavigator((to, options) => {
      // Background session events must not dismiss the public verification screen. That page
      // navigates directly only after the person explicitly chooses to continue to sign-in.
      if (!matchPath('/verify-email', window.location.pathname)) void navigate(to, options);
    });
  }, [navigate]);

  return (
    <ErrorBoundary>
      <Routes>
        <Route path="/verify-email" element={<VerifyEmailPage />} />
        <Route path="*" element={<SessionApp />} />
      </Routes>
    </ErrorBoundary>
  );
}
