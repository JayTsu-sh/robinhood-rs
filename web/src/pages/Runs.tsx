import { useNavigate, useParams } from '@umijs/max';
import { useCallback, useEffect, useRef, useState } from 'react';
import InventoryPage from '@/components/InventoryPage';
import InventoryStatistics from '@/components/InventoryStatistics';
import RunDetailDrawer from '@/components/RunDetailDrawer';
import RunHistoryTable from '@/components/RunHistoryTable';
import { getRunStatistics } from '@/services/executions';
import { useInventory } from '@/services/useInventory';
import './runs.css';

/** 运行详情抽屉写入的 query 键；关闭抽屉时剔除，列表筛选（policyId 等）原样保留。 */
const drawerKeys = ['tab', 'fid', 'path', 'reason', 'operationState', 'exceptionState'];

/**
 * 执行记录列表（`/runs`）与运行详情抽屉（`/runs/:id`）共用的页面。
 *
 * 交互合并点：
 * - 页头「刷新」是唯一刷新入口，一次同时刷新统计与列表，列表回到第 1 页；
 * - 运行详情不再整页覆盖列表，而是由 `:id` 自动打开的 850 抽屉承载，
 *   关闭抽屉回到 `/runs` 并保留列表筛选（如 policyId）。
 */
export default function Runs() {
  // `/runs/*` 是单条 splat 路由：列表时 splat 为空串，详情时就是运行 ID。
  // 不能改回两条路由——Umi 会为每条路由生成独立的 React.lazy，切换即卸载重挂。
  const { '*': splat } = useParams();
  const id = splat || undefined;
  const navigate = useNavigate();
  const { state, refresh, refreshing } = useInventory(getRunStatistics);
  const stats = state.status === 'ready' ? state.data : undefined;
  const [listRefreshKey, setListRefreshKey] = useState(0);
  const refreshAll = useCallback(() => {
    refresh();
    setListRefreshKey((value) => value + 1);
  }, [refresh]);

  // 关闭运行详情（点外/关闭按钮/品牌/侧栏导航）唯一补偿一次列表刷新：
  // 列表与详情共用一条 splat 路由，id 从有值变为空时只刷一次；
  // 同页切到另一条运行（id→id）不会重置列表。
  const wasRunOpen = useRef(false);
  useEffect(() => {
    if (wasRunOpen.current && !id) setListRefreshKey((value) => value + 1);
    wasRunOpen.current = Boolean(id);
  }, [id]);

  /**
   * 关闭运行详情：回 `/runs` 并保留列表筛选（如 policyId）。
   *
   * 同一次点击可能已经导航到别处（品牌链接、侧边栏菜单、列表里另一条运行），
   * 所以只有地址栏仍停留「当前这条运行详情」时才由关闭逻辑回列表，
   * 否则直接返回，让那次导航生效。
   */
  function closeRun() {
    const hash = window.location.hash;
    const route = hash.replace(/^#/, '').split('?')[0];
    if (route !== `/runs/${id}`) return;
    const next = new URLSearchParams(hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : '');
    for (const key of drawerKeys) next.delete(key);
    navigate(`/runs${next.size ? `?${next}` : ''}`);
  }

  return (
    <InventoryPage title="执行记录" status="ready" refresh={refreshAll} refreshing={refreshing}>
      <InventoryStatistics variant="inline" items={[
        ['派发中', stats?.running ?? '—', 'warning'],
        ['已暂停', stats?.paused ?? '—'],
        ['待审批', stats?.awaitingApproval ?? '—'],
        ['派发已结束', stats?.ended ?? '—', 'success'],
        ['含异常操作', stats?.exceptionRuns ?? '—', 'error'],
      ]} />
      <RunHistoryTable variant="plain" refreshKey={listRefreshKey} />
      {id && <RunDetailDrawer id={id} onClose={closeRun} />}
    </InventoryPage>
  );
}
