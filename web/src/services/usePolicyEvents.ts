import { useEffect } from 'react';

export function usePolicyEvents(onUpdate: () => void, policyId?: string, enabled = true) {
  useEffect(() => {
    if (!enabled) return;
    let source: EventSource;
    let batchTimer: number | undefined;
    let reconnectTimer: number | undefined;
    let opened = false;

    function schedule() {
      if (batchTimer !== undefined) return;
      batchTimer = window.setTimeout(() => {
        batchTimer = undefined;
        onUpdate();
      }, 150);
    }

    function connect() {
      const connection = new EventSource('/api/policies/events');
      source = connection;
      connection.addEventListener('open', () => {
        if (opened) schedule();
        opened = true;
      });
      connection.addEventListener('resync', () => schedule());
      connection.addEventListener('policy', ({ data }: MessageEvent<string>) => {
        if (policyId === undefined || policyId === data) schedule();
      });
      connection.addEventListener('run', ({ data }: MessageEvent<string>) => {
        if (policyId === undefined || policyId === data) schedule();
      });
      connection.addEventListener('error', () => {
        if (connection.readyState === EventSource.CLOSED) reconnectTimer = window.setTimeout(connect, 5_000);
      });
    }

    connect();
    return () => {
      source.close();
      window.clearTimeout(batchTimer);
      window.clearTimeout(reconnectTimer);
    };
  }, [enabled, onUpdate, policyId]);
}
