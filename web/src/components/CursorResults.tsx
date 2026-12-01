import { ReloadOutlined } from '@ant-design/icons';
import { Alert, Button, Flex, Spin, Typography } from 'antd';
import { useCallback, useState, type ReactNode } from 'react';
import type { CursorPage } from '@/services/executions';
import { useInventory } from '@/services/useInventory';

export default function CursorResults<T>({
  load, refreshable = false, refreshKey, children,
}: {
  load: (cursor: string | undefined, signal: AbortSignal) => Promise<CursorPage<T>>;
  refreshable?: boolean;
  refreshKey?: number;
  children: (rows: T[]) => ReactNode;
}) {
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const read = useCallback(async (signal: AbortSignal) => ({
    cursor,
    page: await load(cursor, signal),
  }), [cursor, load]);
  const coalesced = refreshKey !== undefined;
  const { state, refresh } = useInventory(read, read, {
    keepPrevious: coalesced,
    queueRefresh: coalesced,
    refreshKey,
  });
  const pageMatched = state.status === 'ready' && state.data.cursor === cursor;
  const loading = state.status === 'loading' || (state.status === 'ready' && !pageMatched);
  const next = pageMatched ? state.data.page.nextCursor : null;

  function goToPage(value: string[]) {
    if (value.length === cursors.length && value.at(-1) === cursor) {
      refresh();
    } else {
      setCursors(value);
    }
  }

  return (
    <>
      {loading && <div className="console-loading" role="status"><Spin /> <span>正在读取</span></div>}
      {state.status === 'error' && <Alert type="error" showIcon message="读取失败" description={state.message}
        action={<Button onClick={refresh}>重试</Button>} />}
      {pageMatched && children(state.data.page.items)}
      <Flex className="console-pagination" gap={8} align="center" wrap>
        {refreshable && <Button icon={<ReloadOutlined aria-hidden />} loading={loading} onClick={() => goToPage([])}>刷新列表</Button>}
        <Typography.Text type="secondary">第 {cursors.length + 1} 页</Typography.Text>
        <Button disabled={!cursors.length || loading} onClick={() => goToPage(cursors.slice(0, -1))}>上一页</Button>
        <Button disabled={next === null || loading} onClick={() => { if (next !== null && !loading) goToPage([...cursors, next]); }}>下一页</Button>
      </Flex>
    </>
  );
}
