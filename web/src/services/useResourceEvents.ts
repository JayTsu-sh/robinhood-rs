import { useEffect } from 'react';

type RefreshTarget = 'management' | 'both';

export function useResourceEvents(refreshSnapshot: (() => void) | undefined, refreshManagement: () => void, filesystem?: string) {
  useEffect(() => {
    let source: EventSource;
    let batchTimer: number | undefined;
    let reconnectTimer: number | undefined;
    let snapshotPending = false;
    // 首次 open 只代表连接建立，不携带新数据：挂载时的首读已经是新快照，
    // 再刷一遍纯属重复。只有断线重连后的 open 才需要补刷（断开期间的事件已经丢了）。
    let opened = false;

    function schedule(target: RefreshTarget) {
      snapshotPending ||= target !== 'management';
      if (batchTimer !== undefined) return;
      batchTimer = window.setTimeout(() => {
        batchTimer = undefined;
        if (snapshotPending) refreshSnapshot?.();
        refreshManagement();
        snapshotPending = false;
      }, 150);
    }

    function connect() {
      const connection = new EventSource('/api/filesystems/events');
      source = connection;
      connection.addEventListener('open', () => {
        if (!opened) {
          opened = true;
          return;
        }
        schedule('both');
      });
      connection.addEventListener('resync', () => schedule('both'));
      connection.addEventListener('snapshot', ({ data }: MessageEvent<string>) => {
        if (refreshSnapshot && (filesystem === undefined || filesystem === data)) schedule('both');
      });
      connection.addEventListener('management', ({ data }: MessageEvent<string>) => {
        if (data === '*') schedule('management');
        else if (filesystem === undefined || filesystem === data) schedule('both');
      });
      connection.addEventListener('error', () => {
        // HTTP errors can close EventSource permanently. Network failures retry automatically.
        if (connection.readyState === EventSource.CLOSED) reconnectTimer = window.setTimeout(connect, 5_000);
      });
    }

    connect();
    return () => {
      source.close();
      window.clearTimeout(batchTimer);
      window.clearTimeout(reconnectTimer);
    };
  }, [filesystem, refreshManagement, refreshSnapshot]);
}
