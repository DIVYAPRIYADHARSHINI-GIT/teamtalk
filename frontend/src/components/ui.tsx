// Small building blocks shared by every screen: buttons, avatars, dialogs, pop-up menus, tabs.
import { LoaderCircle, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useAdminAppearance } from '../lib/admin-appearance.tsx';
import { avatarColor, initials } from '../lib/format.ts';
import { effectivePresence, presenceLabel } from '../lib/presence.ts';
import type { Availability, UserDto } from '../types.ts';

export const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

export const FOCUSABLE = ':is(a[href], button, input:not([type="hidden"]), select, textarea, [tabindex]):not(:disabled):not([tabindex="-1"])';

export function Spinner({ size = 16, className }: { size?: number; className?: string }) {
  return <LoaderCircle size={size} className={cx('anim-spin shrink-0', className)} aria-hidden="true" />;
}

// ---- buttons ----------------------------------------------------------------------------

const VARIANTS = {
  primary: 'bg-accent text-accent-fg hover:bg-accent-hover',
  secondary: 'border border-line-strong bg-bg text-fg hover:bg-soft',
  ghost: 'text-fg-soft hover:bg-mute hover:text-fg',
  danger: 'bg-danger-solid text-white hover:brightness-110',
};

type ButtonProps = ComponentProps<'button'> & { variant?: keyof typeof VARIANTS; size?: 'sm' | 'md'; busy?: boolean; icon?: ReactNode };

export function Button({ variant = 'secondary', size = 'md', busy = false, icon, className, children, disabled, type = 'button', ...rest }: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || busy}
      className={cx(
        'inline-flex shrink-0 select-none items-center justify-center gap-2 rounded-lg font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60',
        size === 'sm' ? 'h-8 px-3 text-[13px]' : 'h-10 px-4 text-sm',
        VARIANTS[variant],
        className,
      )}
      {...rest}
    >
      {busy ? <Spinner size={15} /> : icon}
      {children}
    </button>
  );
}

export function IconButton({ label, tone = 'default', size = 'md', className, children, type = 'button', ...rest }: ComponentProps<'button'> & { label: string; tone?: 'default' | 'side'; size?: 'sm' | 'md' }) {
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={cx(
        'inline-flex shrink-0 items-center justify-center transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        size === 'sm' ? 'h-7 w-7 rounded-md' : 'h-9 w-9 rounded-lg',
        tone === 'side' ? 'text-side-mute hover:bg-side-hover hover:text-side-fg' : 'text-fg-soft hover:bg-mute hover:text-fg',
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

const BADGE_TONES = {
  /** Red: mentions and direct messages. */
  alert: 'bg-badge text-white',
  /** A plain unread count on the dark sidebar. */
  quiet: 'bg-white/15 text-side-fg',
  /** A plain unread count on the selected (indigo) sidebar row, where the quiet tone would be too faint. */
  selected: 'bg-black/25 text-white',
};

/** A pill with a number: red for what needs attention (mentions, direct messages), quiet for a plain unread count. */
export function CountBadge({ count, label, tone = 'alert' }: { count: number; label: string; tone?: keyof typeof BADGE_TONES }) {
  if (count <= 0) return null;
  return (
    <span className={cx('inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[11px] font-bold tabular-nums', BADGE_TONES[tone])}>
      <span aria-hidden="true">{count > 99 ? '99+' : count}</span>
      <span className="sr-only">
        {count} {label}
      </span>
    </span>
  );
}

// ---- people -------------------------------------------------------------------------------

/** A coloured square with the person's initials. Decorative: the name is always shown next to it. */
export function Avatar({ user, size = 36, className }: { user: Pick<UserDto, 'name' | 'avatarColor'> | undefined; size?: number; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cx('inline-flex shrink-0 select-none items-center justify-center font-semibold text-white', size <= 24 ? 'rounded' : size <= 32 ? 'rounded-md' : 'rounded-lg', className)}
      style={{ width: size, height: size, background: avatarColor(user?.avatarColor ?? 0), fontSize: Math.max(10, Math.round(size * 0.38)) }}
    >
      {initials(user?.name ?? '?')}
    </span>
  );
}

/** Connectivity wins over the saved choice. `decorative` is for a status already labelled in text. */
export function PresenceDot({ online, availability, unknown = false, decorative = false, surface = 'bg-bg', className }: {
  online: boolean;
  availability?: Availability;
  unknown?: boolean;
  decorative?: boolean;
  surface?: string;
  className?: string;
}) {
  const presence = effectivePresence(unknown ? 'unknown' : online ? 'online' : 'offline', availability);
  const label = presenceLabel(presence);
  const colors = {
    available: 'bg-online',
    away: 'bg-presence-away',
    dnd: 'bg-presence-dnd',
    in_meeting: 'bg-presence-meeting',
    offline: 'bg-presence-offline',
    unknown: 'border-[1.5px] border-dashed border-presence-unknown',
  };
  return (
    <span
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative || undefined}
      title={label}
      className={cx('inline-flex h-3 w-3 shrink-0 items-center justify-center rounded-full', surface, className)}
    >
      <span aria-hidden="true" className={cx('inline-flex h-2 w-2 items-center justify-center rounded-full', colors[presence])}>
        {presence === 'dnd' && <span className={cx('h-[1.5px] w-1 rounded-full', surface)} />}
      </span>
    </span>
  );
}

// ---- dialogs ---------------------------------------------------------------------------------

/** Keeps the Tab key inside a dialog. */
export function trapTab(event: ReactKeyboardEvent, node: HTMLElement | null): void {
  if (event.key !== 'Tab' || !node) return;
  const items = [...node.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
  const first = items[0];
  const last = items[items.length - 1];
  if (!first || !last) {
    event.preventDefault();
    return;
  }
  const active = document.activeElement;
  if (event.shiftKey && (active === node || active === first || !node.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === node || active === last || !node.contains(active))) {
    event.preventDefault();
    first.focus();
  }
}

/** Moves focus into a dialog when it opens and back to where it was when it closes. */
export function useDialogFocus(ref: { current: HTMLElement | null }): void {
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const node = ref.current;
    const target = node?.querySelector<HTMLElement>('[data-autofocus]') ?? node?.querySelector<HTMLElement>('input:not([type="hidden"]), select, textarea') ?? node;
    target?.focus();
    return () => previous?.focus?.();
  }, [ref]);
}

export function Dialog({ title, onClose, children, footer, wide = false, top = false }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean; top?: boolean }) {
  const adminAppearance = useAdminAppearance();
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialogFocus(ref);

  return (
    <div
      className={cx('anim-fade fixed inset-0 flex items-end justify-center bg-overlay sm:items-center sm:p-4', adminAppearance && 'admin-theme', top ? 'z-[70]' : 'z-50')}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            onClose();
          } else trapTab(event, ref.current);
        }}
        // The height leaves room above the dialog, where pop-up messages are shown while it is open.
        className={cx('anim-pop safe-bottom flex max-h-[max(70dvh,calc(100dvh-6rem))] w-full flex-col rounded-t-2xl bg-bg text-fg shadow-pop outline-none sm:max-h-[max(70dvh,calc(100dvh-12rem))] sm:rounded-2xl', wide ? 'sm:max-w-2xl' : 'sm:max-w-md')}
      >
        <header role="presentation" className="flex shrink-0 items-center justify-between gap-3 border-b border-line py-3 pl-5 pr-3">
          <h2 id={titleId} className="min-w-0 truncate text-base font-bold">
            {title}
          </h2>
          <IconButton label="Close" onClick={onClose}>
            <X size={18} />
          </IconButton>
        </header>
        {/* A read-only body may have no focusable children; make overflow keyboard-scrollable. */}
        <div role="region" aria-label={`${title} content`} tabIndex={0} className="scroll min-h-0 flex-1 px-5 py-4 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent">{children}</div>
        {footer && <footer role="presentation" className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line px-5 py-3">{footer}</footer>}
      </div>
    </div>
  );
}

// ---- pop-up menus -------------------------------------------------------------------------------

/**
 * A small floating box next to `anchor` (menus, the emoji picker). It is drawn at the top level of the
 * page so nothing can clip it, flips above the anchor when there is no room below, and closes on
 * Escape, on a click elsewhere, and when scrolling moves its anchor.
 */
export function Popover({ anchor, onClose, children, label, align = 'end', className }: { anchor: HTMLElement | null; onClose: () => void; children: ReactNode; label: string; align?: 'start' | 'end'; className?: string }) {
  const adminAppearance = useAdminAppearance();
  const ref = useRef<HTMLDivElement>(null);
  const focusedAnchor = useRef<HTMLElement | null>(null);
  const anchorBox = useRef<{ top: number; left: number } | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useLayoutEffect(() => {
    const node = ref.current;
    if (!anchor || !node) return;
    const a = anchor.getBoundingClientRect();
    anchorBox.current = { top: a.top, left: a.left };
    const p = node.getBoundingClientRect();
    const margin = 8;
    const left = Math.max(margin, Math.min(align === 'end' ? a.right - p.width : a.left, window.innerWidth - p.width - margin));
    const roomBelow = window.innerHeight - a.bottom;
    const top = roomBelow >= p.height + margin || roomBelow >= a.top ? Math.min(a.bottom + 4, window.innerHeight - p.height - margin) : a.top - p.height - 4;
    setPos({ top: Math.max(margin, top), left });
  }, [anchor, align]);

  useLayoutEffect(() => {
    // Initial measurement renders visibility:hidden. Focusing then is ignored by the browser;
    // move focus only after the positioned, visible DOM commits, once per opening/anchor.
    const node = ref.current;
    if (!node || !anchor || !pos || focusedAnchor.current === anchor) return;
    (node.querySelector<HTMLElement>('[data-autofocus]') ?? node.querySelector<HTMLElement>(FOCUSABLE))?.focus({ preventScroll: true });
    focusedAnchor.current = anchor;
  }, [anchor, pos]);

  useLayoutEffect(() => {
    const node = ref.current;
    return () => {
      // Scroll/resize/outside-click dismissals must not strand keyboard focus on the body.
      // Do not steal it if the user has already focused another control.
      const active = document.activeElement;
      if (anchor?.isConnected && (active === document.body || node?.contains(active))) anchor.focus({ preventScroll: true });
    };
  }, [anchor]);

  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!ref.current?.contains(target) && !anchor?.contains(target)) close.current();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !ref.current) return;
      event.stopPropagation();
      close.current();
      anchor?.focus({ preventScroll: true });
    };
    const onScroll = (event: Event) => {
      if (ref.current?.contains(event.target as Node)) return;
      const current = anchor?.getBoundingClientRect(), before = anchorBox.current;
      // The fixed sidebar footer must not lose its menu/focus because an unrelated conversation
      // or sidebar list scrolls. Close only if scrolling actually invalidates its anchor position.
      if (!anchor?.isConnected || !current || !before || Math.abs(current.top - before.top) > 1 || Math.abs(current.left - before.left) > 1) close.current();
    };
    const onResize = () => close.current();
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [anchor]);

  if (!anchor) return null;
  return createPortal(
    <div
      ref={ref}
      // A small dialog that does not block the page: it takes the focus, Escape closes it, and
      // screen readers hear its name when it opens.
      role="dialog"
      aria-label={label}
      data-popover
      onKeyDown={(event) => { if (anchor.closest('[role="dialog"][aria-modal="true"]')) trapTab(event, ref.current); }}
      // Above the pop-up messages: a menu the person has just opened is never hidden by one.
      className={cx('anim-pop fixed z-[90] rounded-xl border border-line bg-bg text-fg shadow-pop', adminAppearance && 'admin-theme', className)}
      style={{ top: pos?.top ?? 0, left: pos?.left ?? 0, visibility: pos ? 'visible' : 'hidden' }}
    >
      {children}
    </div>,
    document.body,
  );
}

export function MenuItem({ icon, children, onClick, danger = false, disabled = false }: { icon?: ReactNode; children: ReactNode; onClick: () => void; danger?: boolean; disabled?: boolean }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cx('flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm disabled:cursor-not-allowed disabled:opacity-50', danger ? 'text-danger hover:bg-danger-soft' : 'text-fg hover:bg-mute')}
    >
      {icon && (
        <span className={cx('shrink-0', danger ? '' : 'text-fg-mute')} aria-hidden="true">
          {icon}
        </span>
      )}
      <span className="min-w-0 flex-1">{children}</span>
    </button>
  );
}

// ---- tabs, switches, fields ---------------------------------------------------------------------

export function Tabs<T extends string>({ tabs, value, onChange, label, className, idPrefix, panelId }: { tabs: { id: T; label: string; count?: number }[]; value: T; onChange: (id: T) => void; label: string; className?: string; idPrefix?: string; panelId?: string }) {
  const generatedId = useId();
  const prefix = idPrefix ?? generatedId;
  return (
    <div role="tablist" aria-label={label} className={cx('flex shrink-0 gap-1 overflow-x-auto border-b border-line px-3', className)}>
      {tabs.map((tab, index) => (
        <button
          key={tab.id}
          id={`${prefix}-${tab.id}`}
          type="button"
          role="tab"
          aria-selected={tab.id === value}
          aria-controls={tab.id === value ? panelId : undefined}
          tabIndex={tab.id === value ? 0 : -1}
          onClick={() => onChange(tab.id)}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey) return;
            const direction = getComputedStyle(event.currentTarget).direction === 'rtl' ? -1 : 1;
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
              : event.key === 'ArrowRight' ? (index + direction + tabs.length) % tabs.length
                : event.key === 'ArrowLeft' ? (index - direction + tabs.length) % tabs.length : null;
            if (next === null) return;
            const target = tabs[next];
            if (!target) return;
            event.preventDefault(); event.stopPropagation();
            event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
            onChange(target.id);
          }}
          className={cx('-mb-px shrink-0 border-b-2 px-2.5 py-2.5 text-sm font-medium', tab.id === value ? 'border-accent text-accent-text' : 'border-transparent text-fg-mute hover:text-fg')}
        >
          {tab.label}
          {tab.count !== undefined && tab.count > 0 && <span className="ml-1.5 tabular-nums">{tab.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function Toggle({ checked, onChange, label, description, disabled = false }: { checked: boolean; onChange: (next: boolean) => void; label: string; description?: ReactNode; disabled?: boolean }) {
  return (
    <div className="flex items-start justify-between gap-4 py-2">
      <div className="min-w-0">
        <div className="text-sm font-medium">{label}</div>
        {description && <div className="text-[13px] text-fg-mute">{description}</div>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cx('relative mt-0.5 h-6 w-11 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50', checked ? 'bg-accent' : 'bg-line-strong')}
      >
        <span className={cx('absolute left-0 top-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform', checked ? 'translate-x-[22px]' : 'translate-x-0.5')} />
      </button>
    </div>
  );
}

/** A labelled form control. The control goes inside the label, so it is named without extra ids. */
export function Field({ label, hint, error, optional = false, children }: { label: string; hint?: ReactNode; error?: string | null; optional?: boolean; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 flex items-baseline justify-between gap-2 text-sm font-medium">
        {label}
        {optional && <span className="text-xs font-normal text-fg-mute">Optional</span>}
      </span>
      {children}
      {error ? (
        <span role="alert" className="mt-1 block text-[13px] text-danger">
          {error}
        </span>
      ) : (
        hint && <span className="mt-1 block text-[13px] font-normal text-fg-mute">{hint}</span>
      )}
    </label>
  );
}

/** `heading` makes the title the heading of the page, for a page that shows nothing else. */
export function Empty({ icon, title, children, heading = false }: { icon: ReactNode; title: string; children?: ReactNode; heading?: boolean }) {
  return (
    <div className="flex flex-col items-center px-6 py-10 text-center">
      <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-mute text-fg-mute" aria-hidden="true">
        {icon}
      </div>
      {heading ? <h1 className="font-semibold">{title}</h1> : <p className="font-semibold">{title}</p>}
      {children && <div className="mt-1 max-w-xs text-sm text-fg-mute">{children}</div>}
    </div>
  );
}

/** A coloured note: information, a warning, or an error. */
export function Notice({ tone = 'info', children, className }: { tone?: 'info' | 'warn' | 'danger' | 'success'; children: ReactNode; className?: string }) {
  const tones = { info: 'bg-accent-soft text-fg', warn: 'bg-warn-soft text-fg', danger: 'bg-danger-soft text-fg', success: 'bg-success-soft text-fg' };
  return <div className={cx('rounded-lg px-3 py-2.5 text-sm', tones[tone], className)}>{children}</div>;
}

/** A small label such as "Admin", "Archived" or "Private". */
export function Tag({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'accent' | 'warn' | 'danger' | 'success' }) {
  const tones = {
    neutral: 'bg-mute text-fg-soft',
    accent: 'bg-accent-soft text-accent-text',
    warn: 'bg-warn-soft text-warn',
    danger: 'bg-danger-soft text-danger',
    success: 'bg-success-soft text-success',
  };
  return <span className={cx('inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-semibold', tones[tone])}>{children}</span>;
}

// ---- hooks ---------------------------------------------------------------------------------------

/**
 * The messages shown under the fields of a form. `forget(name)` takes one away; a form calls it when
 * the person changes that field, so a message about the old value does not stay next to the new one.
 */
export function useFieldErrors(): [Record<string, string>, (errors: Record<string, string>) => void, (name: string) => void] {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const forget = (name: string) => setErrors((current) => (name in current ? Object.fromEntries(Object.entries(current).filter(([key]) => key !== name)) : current));
  return [errors, setErrors, forget];
}

export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (notify) => {
      const media = window.matchMedia(query);
      media.addEventListener('change', notify);
      return () => media.removeEventListener('change', notify);
    },
    () => window.matchMedia(query).matches,
  );
}

// One shared clock for every "5 min ago" label on the page, instead of one timer per label.
let clock = Date.now();
let clockTimer: ReturnType<typeof setInterval> | undefined;
const clockListeners = new Set<() => void>();
function subscribeClock(notify: () => void): () => void {
  clockListeners.add(notify);
  if (clockTimer === undefined) {
    clock = Date.now();
    clockTimer = setInterval(() => {
      clock = Date.now();
      for (const listener of clockListeners) listener();
    }, 30_000);
  }
  return () => {
    clockListeners.delete(notify);
    if (clockListeners.size === 0) {
      clearInterval(clockTimer);
      clockTimer = undefined;
    }
  };
}

/** The current time, refreshed every 30 seconds. */
export function useNow(): Date {
  const ms = useSyncExternalStore(subscribeClock, () => clock);
  return useMemo(() => new Date(ms), [ms]);
}

/** Runs `load` when the component appears and whenever `deps` change, and keeps track of its state. */
export function useLoader<T>(load: () => Promise<T>, deps: unknown[]): { data: T | null; error: boolean; loading: boolean; reload: () => void; setData: (data: T) => void } {
  const [state, setState] = useState<{ data: T | null; error: boolean; loading: boolean }>({ data: null, error: false, loading: true });
  const [tick, setTick] = useState(0);
  const latest = useRef(load);
  latest.current = load;
  useEffect(() => {
    let current = true;
    setState((s) => ({ ...s, loading: true, error: false }));
    latest.current().then(
      (data) => current && setState({ data, error: false, loading: false }),
      () => current && setState((s) => ({ data: s.data, error: true, loading: false })),
    );
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { ...state, reload: () => setTick((t) => t + 1), setData: (data) => setState({ data, error: false, loading: false }) };
}
