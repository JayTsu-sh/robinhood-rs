import { LeftOutlined, ReloadOutlined, RightOutlined } from '@ant-design/icons';
import { Alert, Button, Flex, Pagination, Spin } from 'antd';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { RunPage } from '@/services/executions';
import { useInventory } from '@/services/useInventory';

export default function RunPageResults<T>({ load, refreshable = false, refreshKey, resetKey, children }: {
  load: (page: number, signal: AbortSignal, paginationToken?: string) => Promise<RunPage<T>>;
  /** Card 历史列表的手动刷新：回到首页，首页则重读。 */
  refreshable?: boolean;
  refreshKey?: number;
  resetKey?: number;
  children: (rows: T[]) => ReactNode;
}) {
  const [current, setCurrent] = useState(1);
  const [epoch, setEpoch] = useState(resetKey ?? 0);
  if (epoch !== (resetKey ?? 0)) { setEpoch(resetKey ?? 0); setCurrent(1); }
  const paginationToken = useRef<string>();
  const [paginationReset, setPaginationReset] = useState(false);
  const read = useCallback(async (signal: AbortSignal) => ({ current, epoch, data: await load(current, signal, paginationToken.current) }), [load, current, epoch]);
  const { state, refresh, refreshing } = useInventory(read, read, { keepPrevious: true, queueRefresh: true, refreshKey: refreshKey ?? 0 });
  const matched = state.status === 'ready' && state.data.current === current && state.data.epoch === epoch;
  const result = matched ? state.data.data : undefined;
  const resetPending = result?.page !== undefined && result.page !== current;
  const loading = resetPending || state.status === 'loading' || refreshing || (state.status === 'ready' && !matched);
  const previousTotal = useRef(0);
  if (state.status === 'ready') previousTotal.current = state.data.data.total;
  const total = previousTotal.current;
  useEffect(() => {
    if (!result) return;
    paginationToken.current = result.paginationToken;
    if (result.page === 1 && current !== 1) {
      setPaginationReset(true);
      setCurrent(1);
    }
  }, [result, current]);
  useEffect(() => {
    if (result && !resetPending && current > Math.max(1, Math.ceil(total / 10))) setCurrent(Math.max(1, Math.ceil(total / 10)));
  }, [result, current, total, resetPending]);
  return <>
    {loading && !result && <div className="console-loading" role="status"><Spin />正在读取</div>}
    {state.status === 'error' && <Alert type="error" showIcon message="读取失败" description={state.message} action={<Button onClick={refresh}>重试</Button>} />}
    {state.status === 'ready' && state.refreshError && <Alert type="warning" showIcon
      message="刷新执行记录失败" description={`${state.refreshError}；当前显示上次成功读取的数据。`}
      action={<Button loading={refreshing} onClick={refresh}>重试</Button>} />}
    {paginationReset && <Alert type="info" showIcon message="执行记录已变化，已返回第一页" closable onClose={() => setPaginationReset(false)} />}
    {result && !resetPending && children(result.items)}
    <Flex className="console-pagination" justify="end" gap={8} wrap>
      {refreshable && <Button type="text" icon={<ReloadOutlined aria-hidden />} disabled={loading}
        onClick={() => { if (current === 1) refresh(); else setCurrent(1); }}>刷新列表</Button>}
      <Pagination current={current} pageSize={10} total={total} showSizeChanger={false} disabled={loading}
        showTotal={(count, range) => !result || resetPending ? '当前页未读取成功，总数待确认' : `第 ${range[0]}-${range[1]} 条/总共 ${count} 条`}
        onChange={setCurrent} itemRender={(_, type, element) => type === 'prev' || type === 'next'
          ? <span><button type="button" className="ant-pagination-item-link" aria-label={type === 'prev' ? '上一页' : '下一页'}
            disabled={loading || (type === 'prev' ? current <= 1 : current >= Math.ceil(total / 10))}>
            {type === 'prev' ? <LeftOutlined /> : <RightOutlined />}
          </button></span> : element} />
    </Flex>
  </>;
}
