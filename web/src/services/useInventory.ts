import { useCallback, useEffect, useRef, useState } from 'react';

type Inventory<T> =
  | { status: 'loading' }
  | { status: 'ready'; data: T; refreshError?: string }
  | { status: 'error'; message: string };

export function requestError(error: unknown): string {
  const response = (error as { response?: { data?: { error?: unknown }; status?: number } } | null)?.response;
  if (typeof response?.data?.error === 'string') return response.data.error;
  if (response?.status) return `HTTP ${response.status}`;
  return error instanceof Error ? error.message : '无法连接 daemon';
}

export function useInventory<T>(
  load: (signal: AbortSignal) => Promise<T>,
  reload: (signal: AbortSignal) => Promise<T> = load,
  { keepPrevious = false, refreshKey = 0, queueRefresh = false } = {},
) {
  const awaiting = useRef<{ resolve: (data: T) => void; reject: (error: unknown) => void }[]>([]);
  const activeWaiters = useRef(new Set<(typeof awaiting.current)[number]>());
  useEffect(() => () => {
    for (const waiter of activeWaiters.current) waiter.reject(new DOMException('Unmounted', 'AbortError'));
    activeWaiters.current.clear();
  }, []);
  const [state, setState] = useState<Inventory<T>>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const inFlight = useRef(true);
  const queued = useRef(false);
  const loadedFor = useRef(load);
  const appliedRefreshKey = useRef(refreshKey);
  const startRefresh = useCallback(() => {
    inFlight.current = true;
    setState((previous) => keepPrevious && previous.status === 'ready'
      ? (queueRefresh ? previous : { status: 'ready', data: previous.data })
      : { status: 'loading' });
    setRefreshing(true);
    setAttempt((value) => value + 1);
  }, [keepPrevious, queueRefresh]);

  const refresh = useCallback(() => {
    if (queueRefresh && inFlight.current) {
      queued.current = true;
      return;
    }
    startRefresh();
  }, [queueRefresh, startRefresh]);

  const refreshAsync = useCallback(() => new Promise<T>((resolve, reject) => {
    const waiter = { resolve, reject };
    awaiting.current.push(waiter);
    activeWaiters.current.add(waiter);
    refresh();
  }), [refresh]);

  useEffect(() => {
    if (appliedRefreshKey.current === refreshKey) return;
    appliedRefreshKey.current = refreshKey;
    refresh();
  }, [refresh, refreshKey]);

  useEffect(() => {
    if (loadedFor.current !== load) {
      loadedFor.current = load;
      queued.current = false;
      setState({ status: 'loading' });
    }
    const controller = new AbortController();
    const waiters = awaiting.current.splice(0);
    inFlight.current = true;
    const request = attempt === 0 ? load : reload;
    request(controller.signal).then(
      (data) => {
        if (controller.signal.aborted) return;
        setState({ status: 'ready', data });
        for (const waiter of waiters) {
          activeWaiters.current.delete(waiter);
          waiter.resolve(data);
        }
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        for (const waiter of waiters) {
          activeWaiters.current.delete(waiter);
          waiter.reject(error);
        }
        const message = requestError(error);
        setState((previous) => keepPrevious && previous.status === 'ready'
          ? { ...previous, refreshError: message } : { status: 'error', message });
      },
    ).finally(() => {
      if (controller.signal.aborted) return;
      inFlight.current = false;
      if (queued.current) {
        queued.current = false;
        startRefresh();
      } else {
        setRefreshing(false);
      }
    });
    return () => {
      controller.abort();
      awaiting.current.unshift(...waiters.filter((waiter) => activeWaiters.current.has(waiter)));
    };
  }, [attempt, keepPrevious, load, reload, startRefresh]);

  return { state, refresh, refreshing, refreshAsync };
}
