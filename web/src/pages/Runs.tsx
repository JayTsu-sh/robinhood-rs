import { EMPTY_TEXT } from '@/components/utils/symbols';
import { useNavigate, useParams, useSearchParams } from '@umijs/max';
import { useCallback, useEffect, useRef, useState } from 'react';
import InventoryPage from '@/components/InventoryPage';
import InventoryStatistics from '@/components/InventoryStatistics';
import RunDetailDrawer from '@/components/RunDetailDrawer';
import RunHistoryTable from '@/components/RunHistoryTable';
import { getRunStatistics, parseRunGroup, runGroupLabels, type RunGroup } from '@/services/executions';
import { usePolicyEvents } from '@/services/usePolicyEvents';
import { useInventory } from '@/services/useInventory';
import './runs.css';

/** 运行详情抽屉写入的 query 键；关闭抽屉时剔除，列表筛选（policyId 等）原样保留。 */
const drawerKeys = ['tab', 'fid', 'path', 'reason', 'operationState', 'exceptionState'];

/**
 * 执行记录列表（`/runs`）与运行详情抽屉（`/runs/:id`）共用的页面。
 *
 * 交互合并点：
 * - 刷新入口在筛选行「查询」右侧（全页唯一），一次同时刷新统计与列表并回到第 1 页；
 * - 运行详情不再整页覆盖列表，而是由 `:id` 自动打开的 850 抽屉承载，
 *   关闭抽屉回到 `/runs` 并保留列表筛选（如 policyId）。
 */
export default function Runs() {
  // `/runs/*` 是单条 splat 路由：列表时 splat 为空串，详情时就是运行 ID。
  // 不能改回两条路由——Umi 会为每条路由生成独立的 React.lazy，切换即卸载重挂。
  const { '*': splat } = useParams();
  const id = splat || undefined;
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const policyId = params.get('policyId') ?? undefined;
  const group = parseRunGroup(params.get('runGroup'));
  function selectGroup(value: RunGroup) {
    const next = new URLSearchParams(params);
    if (group === value) next.delete('runGroup'); else next.set('runGroup', value);
    next.delete('runState');
    setParams(next);
  }
  const { state, refresh } = useInventory(getRunStatistics, getRunStatistics, { keepPrevious: true, queueRefresh: true });
  const stats = state.status === 'ready' ? state.data : undefined;
  // 两条互斥的刷新路径，避免「关抽屉顺带把用户弹回第 1 页」：
  // - pageRefreshKey：当前页补偿刷新，只重读当前游标页，保留游标栈与页码；
  // - queryRefreshKey：显式查询/工具栏刷新，清空游标栈回到第 1 页。
  const [pageRefreshKey, setPageRefreshKey] = useState(0);
  const [queryRefreshKey, setQueryRefreshKey] = useState(0);
  const refreshAll = useCallback(() => {
    refresh();
    setQueryRefreshKey((value) => value + 1);
  }, [refresh]);
  // 抽屉内的 pause/resume/cancel 会改运行状态：关闭抽屉时统计与列表都必须对齐，
  // 列表按当前游标页重读（不重置分页），统计条单独重取。
  const compensate = useCallback(() => {
    refresh();
    setPageRefreshKey((value) => value + 1);
  }, [refresh]);

  const refreshPage = useCallback(() => setPageRefreshKey((value) => value + 1), []);
  // 所有事件更新全局统计；只有匹配策略的事件更新当前列表页，共用一个连接与防抖。
  usePolicyEvents(refreshPage, policyId, true, refresh);

  // 关闭运行详情（点外/关闭按钮/品牌/侧栏导航）唯一补偿一次统计与列表刷新：
  // 列表与详情共用一条 splat 路由，id 从有值变为空时只刷一次；
  // 同页切到另一条运行（id→id）不会重置列表。
  const wasRunOpen = useRef(false);
  useEffect(() => {
    if (wasRunOpen.current && !id) compensate();
    wasRunOpen.current = Boolean(id);
  }, [compensate, id]);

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
    <InventoryPage title="执行记录" status="ready">
      <InventoryStatistics variant="inline"
        activeTitle={group ? runGroupLabels[group] : undefined}
        actions={Object.fromEntries((Object.keys(runGroupLabels) as RunGroup[]).map(key => [runGroupLabels[key], () => selectGroup(key)]))}
        items={[
        ['处理中的运行', stats?.running ?? EMPTY_TEXT, 'running'],
        ['已暂停', stats?.paused ?? EMPTY_TEXT, 'paused'],
        ['已结束的运行', stats?.ended ?? EMPTY_TEXT, 'completed'],
        ['有失败、跳过或待确认', stats?.exceptionRuns ?? EMPTY_TEXT, 'warning'],
      ]} />
      <RunHistoryTable policyId={policyId} variant="plain" refreshKey={pageRefreshKey} resetKey={queryRefreshKey}
        refresh={refreshAll} />
      {id && <RunDetailDrawer id={id} onClose={closeRun} />}
    </InventoryPage>
  );
}
