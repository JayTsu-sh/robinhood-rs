import { LeftOutlined, ReloadOutlined, RightOutlined } from '@ant-design/icons';
import { Alert, Button, Flex, Spin, Typography } from 'antd';
import { useCallback, useState, type ReactNode } from 'react';
import type { CursorPage } from '@/services/executions';
import { useInventory } from '@/services/useInventory';

export default function CursorResults<T>({
  load, refreshable = false, refreshKey, resetOnRefresh = false, children,
}: {
  load: (cursor: string | undefined, signal: AbortSignal) => Promise<CursorPage<T>>;
  refreshable?: boolean;
  /** 受控刷新信号：每次变化都重新读取当前页。 */
  refreshKey?: number;
  /** 刷新信号变化时是否回到第 1 页；列表页的页头刷新用它，详情内的明细刷新保持当前页。 */
  resetOnRefresh?: boolean;
  children: (rows: T[]) => ReactNode;
}) {
  const [cursors, setCursors] = useState<string[]>([]);
  const [epoch, setEpoch] = useState(refreshKey ?? 0);
  const currentKey = refreshKey ?? 0;
  // 刷新信号变化即回到第 1 页：在渲染期同步游标，并让 epoch 参与 read 的身份，
  // 使「回第 1 页」只落成一次首页请求（不先按旧游标发一次再中止）。
  if (resetOnRefresh && currentKey !== epoch) {
    setEpoch(currentKey);
    setCursors([]);
  }
  const cursor = cursors.at(-1);
  const read = useCallback(async (signal: AbortSignal) => ({
    cursor,
    page: await load(cursor, signal),
  }), [cursor, epoch, load]);
  const coalesced = refreshKey !== undefined;
  const { state, refresh } = useInventory(read, read, {
    keepPrevious: coalesced,
    queueRefresh: coalesced,
    // 回第 1 页的刷新已由 epoch 驱动 read 变化，再叠加 refreshKey 会多发一次旧游标请求。
    refreshKey: resetOnRefresh ? 0 : refreshKey,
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
        {refreshable && (
          <Button type="text" icon={<ReloadOutlined aria-hidden />} loading={loading} onClick={() => goToPage([])}>
            刷新列表
          </Button>
        )}
        <Typography.Text type="secondary">第 {cursors.length + 1} 页</Typography.Text>
        <Button type="text" icon={<LeftOutlined aria-hidden />} disabled={!cursors.length || loading}
          onClick={() => goToPage(cursors.slice(0, -1))}>上一页</Button>
        {/* 下一页在「没有下一页」与「当前页仍在加载」时都禁用：SSE 刷新期间不能拿旧游标翻页。 */}
        <Button type="text" icon={<RightOutlined aria-hidden />} iconPosition="end" disabled={next === null || loading}
          onClick={() => { if (next !== null && !loading) goToPage([...cursors, next]); }}>下一页</Button>
      </Flex>
    </>
  );
}
