// Read-only section/search lifecycle. No persistent cache, writes, polling or write retries.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api, errorMessage } from './api.ts';
import { CALL_HISTORY_PAGE_SIZE, workspaceReadScope } from './workspace-sections.ts';
import { useApp } from '../store/store.ts';
import type { CallHistoryResponse } from '../types.ts';

/** Pass the opaque sort cursor through untouched; the server validates it and checks authority separately. */
export const readCallHistoryPage = (signal: AbortSignal, before?: string) =>
  api.get<CallHistoryResponse>('/api/calls/history', { limit: CALL_HISTORY_PAGE_SIZE, before }, { signal });

type ReadSnapshot<T> = { key: string; scope: string | null; data: T | null; error: string | null; loading: boolean };
type ReadPage<T> = (signal: AbortSignal) => Promise<T>;
type Merge<T> = (previous: T, next: T) => T;

/** Same tested lifecycle for history and file search; a cancelled transport may still resolve. */
export function createScopedRead<T>(currentScope: () => string | null, failureMessage = 'This information could not be loaded. Refresh to try again.') {
  const empty = (): ReadSnapshot<T> => ({ key: '', scope: null, data: null, error: null, loading: false });
  let state = empty();
  let generation = 0;
  let pending: AbortController | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: ReadSnapshot<T>) => { state = next; for (const listener of listeners) listener(); };
  const cancel = () => { generation += 1; pending?.abort(); pending = null; };
  const clear = () => { cancel(); publish(empty()); };
  const run = async (key: string, request: ReadPage<T>, merge?: Merge<T>): Promise<void> => {
    const scope = currentScope();
    const previous = state.scope === scope && state.key === key ? state.data : null;
    cancel();
    if (scope === null) { publish(empty()); return; }
    const mine = generation, controller = new AbortController();
    pending = controller;
    const current = () => generation === mine && !controller.signal.aborted && currentScope() === scope;
    publish({ key, scope, data: merge ? previous : null, error: null, loading: true });
    try {
      const next = await request(controller.signal);
      if (current()) publish({ key, scope, data: merge && previous !== null ? merge(previous, next) : next, error: null, loading: false });
    } catch (failure) {
      // Clear even a previous page on failure: an ACL denial must not leave its old rows exposed.
      if (current()) publish({ key, scope, data: null, error: errorMessage(failure, failureMessage), loading: false });
    } finally {
      if (pending === controller) pending = null;
    }
  };
  const more = (key: string, request: (previous: T, signal: AbortSignal) => Promise<T>, merge: Merge<T>): Promise<void> => {
    // Synchronous guard, not a render's busy flag: double clicks cannot duplicate a page.
    if (state.loading || state.data === null || state.key !== key || state.scope === null || state.scope !== currentScope()) return Promise.resolve();
    const previous = state.data;
    return run(key, (signal) => request(previous, signal), merge);
  };
  return {
    run, more, clear,
    getSnapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

/** Immediate store invalidation plus a render-time owner check prevents old-account/old-ACL flashes. */
export function useWorkspaceRead<T>(key: string, load: ReadPage<T>, enabled = true, failureMessage?: string) {
  const scope = useApp(workspaceReadScope);
  const [reader] = useState(() => createScopedRead<T>(() => workspaceReadScope(useApp.getState()), failureMessage));
  const live = useRef({ key, load, enabled });
  live.current = { key, load, enabled };
  const state = useSyncExternalStore(reader.subscribe, reader.getSnapshot, reader.getSnapshot);
  const refresh = useCallback(() => {
    const latest = live.current;
    if (latest.enabled) void reader.run(latest.key, latest.load);
    else reader.clear();
  }, [reader]);

  useEffect(() => {
    const unsubscribe = useApp.subscribe((next, previous) => {
      // App remounts the workspace for a new identity. Do not submit an old search query as the
      // new person while waiting for that render; access-only changes revalidate the current read.
      if (next.token !== previous.token || next.me?.id !== previous.me?.id) reader.clear();
      else if (workspaceReadScope(next) !== workspaceReadScope(previous)) refresh();
    });
    return () => { unsubscribe(); reader.clear(); };
  }, [reader, refresh]);
  useEffect(() => {
    refresh();
    return reader.clear;
  }, [key, enabled, reader, refresh]);

  const readMore = useCallback((request: (previous: T, signal: AbortSignal) => Promise<T>, merge: Merge<T>) => {
    const latest = live.current;
    if (latest.enabled) void reader.more(latest.key, request, merge);
  }, [reader]);
  const visible = enabled && scope !== null && state.key === key && state.scope === scope;
  return {
    data: visible ? state.data : null,
    error: visible ? state.error : null,
    loading: enabled && scope !== null && (!visible || state.loading),
    available: scope !== null,
    refresh, readMore,
  };
}
