// Task-local request lifecycle: no polling, persistent cache or automatic write retries.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, errorMessage, type RequestOptions } from './api.ts';
import { answerConfirm, askConfirm, useApp, type ConfirmRequest } from '../store/store.ts';

export type TaskGuard = { current: () => boolean; denied?: () => void };
// Task-record access is deliberately masked as 404. It invalidates the parent snapshot just like
// an explicit denial; the refreshed context decides which (if any) current records may be shown.
const accessDenied = (error: unknown) => error instanceof ApiError && [401, 403, 404].includes(error.status);

/** Discard old data on every new query, failed read, refresh or identity/access change. */
export function useTaskRead<T>(path: string, query: RequestOptions['query'], guard: TaskGuard) {
  const [revision, setRevision] = useState(0);
  const key = `${path}:${JSON.stringify(query ?? {})}:${revision}`;
  const live = useRef({ key, guard });
  live.current = { key, guard };
  const [state, setState] = useState<{ key: string; guard: TaskGuard; data: T | null; error: string | null; loading: boolean }>({ key, guard, data: null, error: null, loading: true });
  const current = useCallback(() => live.current.key === key && live.current.guard === guard && guard.current(), [key, guard]);
  const reload = useCallback(() => {
    // Invalidate synchronously: an event or click can race an already-resolving response.
    live.current = { key: '', guard };
    setRevision((value) => value + 1);
  }, [guard]);
  useEffect(() => {
    const controller = new AbortController();
    live.current = { key, guard };
    setState({ key, guard, data: null, error: null, loading: true });
    if (guard.current()) void api.get<T>(path, query, { signal: controller.signal, patienceMs: 0 })
      .then((data) => { if (!controller.signal.aborted && current()) setState({ key, guard, data, error: null, loading: false }); })
      .catch((error: unknown) => {
        if (controller.signal.aborted || !current()) return;
        setState({ key, guard, data: null, error: errorMessage(error, 'This information could not be loaded. Refresh to try again.'), loading: false });
        if (accessDenied(error)) guard.denied?.();
      });
    return () => {
      controller.abort();
      if (live.current.key === key && live.current.guard === guard) live.current = { key: '', guard };
    };
    // The key includes the complete query; callers need not memoize a query object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, guard, current]);
  // Compare ownership during render, before an effect can run: no one-frame old-account flash.
  const visible = state.key === key && state.guard === guard && current();
  return { data: visible ? state.data : null, error: visible ? state.error : null, loading: !visible || state.loading, reload, current };
}

/** One guarded write per mounted form. Ambiguous outcomes and 409s require a fresh server read. */
export function useTaskWrite(guard: TaskGuard) {
  const pending = useRef<AbortController | null>(null);
  const confirmation = useRef<ConfirmRequest | null>(null);
  const mounted = useRef(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const blocked = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // A server invalidation may unmount this form before its committed write response arrives.
      // Do not abort an already-dispatched mutation (abort cannot undo a commit). Ownership guards
      // ignore late results; the HTTP client's bounded timeout/session binding still applies.
      // A revoked/unmounted page must not leave a privileged employee name in a global dialog.
      if (confirmation.current) {
        if (useApp.getState().confirm === confirmation.current) answerConfirm(false);
        else confirmation.current.resolve(false);
      }
      confirmation.current = null;
    };
  }, [guard]);
  const run = async (write: (options: RequestOptions) => Promise<unknown>, confirm?: Omit<ConfirmRequest, 'resolve'>): Promise<boolean> => {
    if (pending.current || blocked.current || !mounted.current || !guard.current()) return false;
    const controller = new AbortController();
    pending.current = controller;
    const current = () => mounted.current && !controller.signal.aborted && guard.current();
    setBusy(true); setError(null);
    try {
      if (confirm) {
        const answer = askConfirm(confirm);
        confirmation.current = useApp.getState().confirm;
        const accepted = await answer;
        confirmation.current = null;
        if (!accepted) return false;
      }
      if (!current()) return false;
      await write({ patienceMs: 0, idempotent: false, signal: controller.signal });
      return current();
    } catch (failure) {
      if (!current()) return false;
      const conflict = failure instanceof ApiError && failure.status === 409;
      const uncertain = !(failure instanceof ApiError) || failure.status === 0 || failure.status >= 500;
      blocked.current = conflict || uncertain;
      setNeedsRefresh(blocked.current);
      setError(conflict ? 'This record changed or the action conflicts with its current state. Refresh before making another change; nothing is confirmed saved here.'
        : uncertain ? 'The result could not be confirmed. Refresh and check the server record before trying again. This request was not retried.'
          : errorMessage(failure, 'The change could not be saved.'));
      if (accessDenied(failure)) guard.denied?.();
      return false;
    } finally {
      if (pending.current === controller) pending.current = null;
      if (current()) setBusy(false);
    }
  };
  return { run, busy, error, needsRefresh, disabled: busy || needsRefresh };
}

/** Back/next cursor navigation, always one bounded server page at a time. */
export function useTaskCursor() {
  const [cursors, setCursors] = useState<(number | null)[]>([null]);
  return {
    before: cursors.at(-1) ?? null, page: cursors.length,
    first: () => setCursors([null]),
    previous: () => setCursors((values) => values.length > 1 ? values.slice(0, -1) : values),
    next: (cursor: number) => setCursors((values) => [...values, cursor]),
  };
}
