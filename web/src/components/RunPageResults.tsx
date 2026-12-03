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
  const page = useRef(1);
  const requestVersion = useRef(0);
  const paginationToken = useRef<string>();
  const [navigation, setNavigation] = useState(0);
  const [epoch, setEpoch] = useState(resetKey ?? 0);
  if (epoch !== (resetKey ?? 0)) { setEpoch(resetKey ?? 0); page.current = 1; requestVersion.current += 1; }
  const [paginationReset, setPaginationReset] = useState(false);
  const selectPage = useCallback((next: number) => {
    requestVersion.current += 1;
    page.current = next;
    setNavigation(value => value + 1);
  }, []);
  // Adopting a server page does not change request identity or discard its data.
  const read = useCallback(async (signal: AbortSignal) => {
    const version = requestVersion.current;
    const requested = page.current;
    const data = await load(requested, signal, paginationToken.current);
    const current = data.page ?? requested;
    if (!signal.aborted && version === requestVersion.current) {
      page.current = current;
      paginationToken.current = data.paginationToken;
    }
    return { requested, current, navigation, epoch, data };
  }, [load, navigation, epoch]);
  const { state, refresh, refreshing } = useInventory(read, read, { keepPrevious: true, queueRefresh: true, refreshKey: refreshKey ?? 0 });
  const matched = state.status === 'ready' && state.data.navigation === navigation && state.data.epoch === epoch;
  const result = matched ? state.data.data : undefined;
  const current = matched ? state.data.current : page.current;
  const loading = state.status === 'loading' || refreshing || (state.status === 'ready' && !matched);
  const previousTotal = useRef(0);
  if (matched) previousTotal.current = state.data.data.total;
  const total = previousTotal.current;
  useEffect(() => {
    if (matched && state.data.requested !== current && current === 1) setPaginationReset(true);
  }, [matched, state, current]);
  useEffect(() => {
    if (result && current > Math.max(1, Math.ceil(total / 10))) selectPage(Math.max(1, Math.ceil(total / 10)));
  }, [result, current, total, selectPage]);
  return <>
    {loading && !result && <div className="console-loading" role="status"><Spin />正在读取</div>}
    {state.status === 'error' && <Alert type="error" showIcon message="读取失败" description={state.message} action={<Button onClick={refresh}>重试</Button>} />}
    {state.status === 'ready' && state.refreshError && <Alert type="warning" showIcon
      message="刷新执行记录失败" description={`${state.refreshError}；当前显示上次成功读取的数据。`}
      action={<Button loading={refreshing} onClick={refresh}>重试</Button>} />}
    {paginationReset && <Alert type="info" showIcon message="执行记录已变化，已返回第一页" closable onClose={() => setPaginationReset(false)} />}
    {result && children(result.items)}
    <Flex className="console-pagination" justify="end" gap={8} wrap>
      {refreshable && <Button type="text" icon={<ReloadOutlined aria-hidden />} disabled={loading}
        onClick={() => { if (current === 1) refresh(); else selectPage(1); }}>刷新列表</Button>}
      <Pagination current={current} pageSize={10} total={total} showSizeChanger={false} disabled={loading}
        showTotal={(count, range) => !result ? '当前页未读取成功，总数待确认' : `第 ${range[0]}-${range[1]} 条/总共 ${count} 条`}
        onChange={selectPage} itemRender={(_, type, element) => type === 'prev' || type === 'next'
          ? <span><button type="button" className="ant-pagination-item-link" aria-label={type === 'prev' ? '上一页' : '下一页'}
            disabled={loading || (type === 'prev' ? current <= 1 : current >= Math.ceil(total / 10))}>
            {type === 'prev' ? <LeftOutlined /> : <RightOutlined />}
          </button></span> : element} />
    </Flex>
  </>;
}
