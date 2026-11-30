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
  // 刷新信号变化即回到第 1 页：在渲染期同步游标，和 refreshKey 一起落到同一次请求，
  // 避免先按旧游标请求一次、再按首页请求一次。
  if (resetOnRefresh && currentKey !== epoch) {
    setEpoch(currentKey);
    setCursors([]);
  }
  const cursor = cursors.at(-1);
  const read = useCallback((signal: AbortSignal) => load(cursor, signal), [cursor, load]);
  const { state, refresh } = useInventory(read, read, { refreshKey });
  const next = state.status === 'ready' ? state.data.nextCursor : null;
  const loading = state.status === 'loading';

  function goToPage(value: string[]) {
    setCursors(value);
    refresh();
  }

  return (
    <>
      {loading && <div className="console-loading" role="status"><Spin /> <span>正在读取</span></div>}
      {state.status === 'error' && <Alert type="error" showIcon message="读取失败" description={state.message}
        action={<Button onClick={refresh}>重试</Button>} />}
      {state.status === 'ready' && children(state.data.items)}
      <Flex className="console-pagination" gap={8} align="center" wrap>
        {refreshable && (
          <Button type="text" icon={<ReloadOutlined aria-hidden />} loading={loading} onClick={() => goToPage([])}>
            刷新列表
          </Button>
        )}
        <Typography.Text type="secondary">第 {cursors.length + 1} 页</Typography.Text>
        <Button type="text" icon={<LeftOutlined aria-hidden />} disabled={!cursors.length || loading}
          onClick={() => goToPage(cursors.slice(0, -1))}>上一页</Button>
        <Button type="text" icon={<RightOutlined aria-hidden />} iconPosition="end" disabled={next === null}
          onClick={() => { if (next !== null) goToPage([...cursors, next]); }}>下一页</Button>
      </Flex>
    </>
  );
}
