import { useEffect } from 'react';

/** onGlobalUpdate 接收所有事件；onUpdate 仅接收匹配策略的事件及 open/resync。 */
export function usePolicyEvents(onUpdate: () => void, policyId?: string, enabled = true, onGlobalUpdate?: () => void) {
  useEffect(() => {
    if (!enabled) return;
    let source: EventSource;
    let batchTimer: number | undefined;
    let reconnectTimer: number | undefined;

    let updateMatched = false;

    function schedule(matched = true) {
      if (!matched && !onGlobalUpdate) return;
      updateMatched ||= matched;
      if (batchTimer !== undefined) return;
      batchTimer = window.setTimeout(() => {
        batchTimer = undefined;
        const matched = updateMatched;
        updateMatched = false;
        onGlobalUpdate?.();
        if (matched) onUpdate();
      }, 150);
    }

    function connect() {
      const connection = new EventSource('/api/policies/events');
      source = connection;
      connection.addEventListener('open', () => schedule());
      connection.addEventListener('resync', () => schedule());
      connection.addEventListener('policy', ({ data }: MessageEvent<string>) => {
        schedule(policyId === undefined || policyId === data);
      });
      connection.addEventListener('run', ({ data }: MessageEvent<string>) => {
        schedule(policyId === undefined || policyId === data);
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
  }, [enabled, onUpdate, onGlobalUpdate, policyId]);
}
