import { RedoOutlined } from '@ant-design/icons';
import { ProTable, type ProColumns } from '@ant-design/pro-components';
import { Link, useLocation, useNavigate, useSearchParams } from '@umijs/max';
import { Alert, Button, Flex, Popover, Tag, type TablePaginationConfig } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import ActionColumn, { type ActionColumnItem } from '@/components/Display/ActionColumn';
import NoData from '@/components/Display/NoData';
import FilesystemRemoval from '@/components/FilesystemRemoval';
import InventoryPage from '@/components/InventoryPage';
import ResourceDetailDrawer from '@/components/ResourceDetailDrawer';
import ResourceManagement, { useResourceManagement } from '@/components/ResourceManagement';
import CapacityBar from '@/components/CapacityBar';
import { statisticIcon } from '@/components/Statistic';
import { EMPTY_TEXT } from '@/components/utils/symbols';
import { CapacityStatus, MountStatus, STALE_AFTER_SECONDS, staleLabel, useObservationClock } from '@/components/ResourceStatus';
import {
  HealthWarning, PoolFailureList, failedPools, filesystemAbnormal, memberHealth, mountIssueDetail, reasonText,
  type ClusterHealth,
} from '@/services/resourceHealth';
import { withLiveMountStatus, type ResourceRegistration } from '@/services/resourceManagement';
import { filesystemDetailsPath, listFilesystems, type FilesystemResource } from '@/services/tiering';
import { useInventory } from '@/services/useInventory';
import { useResourceEvents } from '@/services/useResourceEvents';
import './resources.css';

type ClusterRow = {
  key: string;
  mountPath: string;
  mountStatus: FilesystemResource['mountStatus'];
  source?: string;
  resource?: FilesystemResource;
  registration?: ResourceRegistration;
  health: ClusterHealth;
};

type ResourceFilter = 'normal' | 'abnormal' | 'pending' | 'unassigned';

/** LISA 列表分页：右下、每页 10、不可改页大小，单页也展示总数文案。 */
const pagination: TablePaginationConfig = {
  defaultPageSize: 10,
  showSizeChanger: false,
  showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条/总共 ${total} 条`,
};

function resourceColumns(
  now: number, filter: ResourceFilter | null, refresh: () => void,
  selectRemoval: (resource: ResourceRegistration) => void, membershipAvailable: boolean,
): ProColumns<ClusterRow>[] {
  return [
    {
      title: '文件系统',
      width: 140,
      fixed: 'left',
      render: (_, { resource, registration, source }) => {
        const name = registration?.name || source?.match(/:\/([^/]+)/)?.[1] || resource?.id || '—';
        return resource ? (
          <Link to={filesystemDetailsPath(resource.id, filter)} className="lustre-table-link lustre-long-value">{name}</Link>
        ) : (
          <>
            <span className="lustre-long-value">{name}</span>
            {source && <div className="lustre-cell-note lustre-long-value console-mono">{source}</div>}
          </>
        );
      },
    },
    {
      title: '操作',
      width: 180,
      fixed: 'left',
      render: (_, { resource, registration, mountStatus }) => {
        if (!resource) return null;
        // 详情入口收敛到文件系统名称列；操作列平铺编辑名称、卸载并移除与重试挂载。
        const actions: ActionColumnItem[] = [];
        if (registration && !registration.removePending) {
          actions.push({
            key: 'rename',
            title: '编辑名称',
            node: <ResourceManagement resource={registration} renameOnly onRefresh={refresh} />,
          });
        }
        if (registration?.owner === 'daemon') {
          actions.push({
            key: 'remove',
            title: '移除',
            danger: true,
            node: <Button type="link" size="small" danger className="lustre-table-button lustre-removal-button"
              onClick={() => selectRemoval(registration)}>移除</Button>,
          });
          if (mountStatus !== 'mounted' && registration.lastMountError && !registration.removePending) {
            actions.push({
              key: 'retry',
              title: '重试挂载',
              node: <ResourceManagement resource={registration} retryOnly onRefresh={refresh} />,
            });
          }
        }
        if (!actions.length) return null;
        return <ActionColumn actions={actions} showNum={actions.length} spaceSize={8} />;
      },
    },
    {
      title: '集群名称',
      width: 110,
      // 没有归属快照时无法判定「未归属」：与统计不可用态一致显示 --，避免整表误报。
      render: (_, { registration }) => registration?.cluster
        ? <span className="lustre-long-value">{registration.cluster.name}</span>
        : <span className="lustre-cell-note">{membershipAvailable ? '未归属' : EMPTY_TEXT}</span>,
    },
    {
      title: '挂载路径',
      width: 140,
      render: (_, { mountPath }) => <span className="console-mono lustre-long-value">{mountPath}</span>,
    },
    {
      title: '挂载状态',
      width: 90,
      align: 'center',
      render: (_, { registration, mountStatus }) => {
        const error = registration?.lastMountError;
        return (
          <div className="lustre-status-cell">
            <MountStatus status={mountStatus} />
            {mountStatus !== 'mounted' && error && (
              <Popover title="最近挂载失败" trigger="click" content={<div className="lustre-mount-error">{error}</div>}>
                <Button type="link" size="small" className="lustre-table-button">挂载异常</Button>
              </Popover>
            )}
          </div>
        );
      },
    },
    {
      title: '健康状态',
      width: 110,
      align: 'center',
      render: (_, { resource, health }) => {
        if (!resource) {
          return (
            <div className="lustre-status-cell">
              <Tag>未采集</Tag>
            </div>
          );
        }
        const labels = { normal: '正常', abnormal: '异常', pending: '待确认' };
        return (
          <div className="lustre-status-cell">
            <Tag color={health === 'normal' ? 'success' : health === 'abnormal' ? 'error' : 'default'}>{labels[health]}</Tag>
            {resource.observedAt !== null && now - resource.observedAt >= STALE_AFTER_SECONDS
              && <Tag color="warning">{staleLabel('快照')}</Tag>}
            {health === 'pending' && <div className="lustre-cell-note">{reasonText(resource.reason) ?? '正在等待首次资源快照'}</div>}
            {health === 'abnormal' && mountIssueDetail(resource) &&
              <div className="lustre-cell-note lustre-long-value">{mountIssueDetail(resource)}</div>}
            {filesystemAbnormal(resource) && (
              <HealthWarning label="文件系统异常">
                <div className="lustre-mount-error">{reasonText(resource.reason) ?? '采集失败'}</div>
              </HealthWarning>
            )}
          </div>
        );
      },
    },
    {
      // 与详情抽屉同一套容量渲染：条 + 百分比 + 一行内联数据（总量 · 已用 · 可用）。
      title: '容量使用',
      width: 340,
      render: (_, { resource }) => {
        if (!resource) return '--';
        const { capacity } = resource;
        const sample = capacity.sample;
        return <>
          <CapacityBar sample={sample ? {
            total: sample.totalBytes,
            used: sample.usedBytes,
            available: sample.availableBytes,
            ratio: sample.usedRatio,
          } : null} />
          <CapacityStatus capacity={capacity} now={now} hideFresh />
        </>;
      },
    },
    {
      title: '存储池数',
      width: 70,
      align: 'center',
      render: (_, { resource }) => {
        const pools = resource?.pools;
        if (!pools?.length) return pools?.length ?? '—';
        const failed = failedPools(pools);
        return (
          <>
            <Popover
              title="已发现的存储池"
              trigger="click"
              content={<ul className="lustre-pool-list">{pools.map(({ name }) => (
                <li key={name}>{name}</li>
              ))}</ul>}
            >
              <Button type="link" size="small" className="lustre-table-button" aria-label={`查看 ${pools.length} 个存储池`}>
                {pools.length}
              </Button>
            </Popover>
            {failed.length > 0 && (
              <HealthWarning label="存储池异常">
                <PoolFailureList pools={failed} />
              </HealthWarning>
            )}
          </>
        );
      },
    },
  ];
}

export default function Resources() {
  const { state, refresh, refreshing } = useInventory(listFilesystems, listFilesystems, { keepPrevious: true, queueRefresh: true });
  const { management, error: managementError, refresh: reloadManagement } = useResourceManagement();
  const [removalTarget, selectRemoval] = useState<ResourceRegistration>();
  // 成员归属快照决定整条统计条是否可信：从未成功读取时统计无意义（显示 -- 且筛选禁用），
  // 曾成功而当前刷新失败时沿用上一次数值，只做 stale 提示。
  const metricsAvailable = management !== undefined;
  const status = state.status === 'ready' && !management && !managementError ? 'loading' : state.status;
  const registrations = new Map(management?.resources.map((resource) => [resource.id, resource]));
  const now = useObservationClock();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const filter = params.get('health');
  const healthFilter = filter === 'normal' || filter === 'abnormal' || filter === 'pending' || filter === 'unassigned'
    ? filter : null;
  const detailId = params.get('filesystem');
  const missingFilesystem = location.pathname === '/resources/detail' && !detailId;
  // 抽屉打开时列表仍在页面底层，但列表刷新由详情独占：同一批 SSE 通知只触发一次详情读取，
  // 避免列表 + 详情各自请求形成重复风暴。列表与详情共用一条 splat 路由，
  // 页面级 EventSource 不再随开合重建，因此用 ref 门闩就能稳定压住列表侧刷新。
  const detailOpenRef = useRef(false);
  detailOpenRef.current = Boolean(detailId);
  const refreshList = useCallback(() => {
    if (!detailOpenRef.current) refresh();
  }, [refresh]);
  const refreshListManagement = useCallback(() => {
    if (!detailOpenRef.current) reloadManagement();
  }, [reloadManagement]);
  useResourceEvents(refreshList, refreshListManagement);
  // 关闭详情（点外/关闭按钮/统计卡/品牌/侧栏导航）统一在这里补偿一次列表刷新：
  // splat 路由下 detailId 从有值变为空就是一次「回到列表」，只刷一次，不在各关闭回调里重复。
  const wasDetailOpen = useRef(false);
  useEffect(() => {
    if (wasDetailOpen.current && !detailId) {
      refresh();
      reloadManagement();
    }
    wasDetailOpen.current = Boolean(detailId);
  }, [detailId, refresh, reloadManagement]);

  const allRows: ClusterRow[] = (state.status === 'ready' ? state.data : []).map((snapshot) => {
    const registration = registrations.get(snapshot.id);
    const resource = withLiveMountStatus(snapshot, registration);
    return {
      key: resource.id, resource, registration, mountPath: resource.mountPath, mountStatus: resource.mountStatus,
      source: resource.mount?.source || registration?.source, health: memberHealth(resource),
    };
  });
  const registeredPaths = new Set(allRows.map(({ mountPath }) => mountPath));
  for (const { path, source } of management?.availableMounts ?? []) {
    if (!registeredPaths.has(path)) allRows.push({ key: `mount:${path}`, mountPath: path, mountStatus: 'mounted', source, health: 'normal' });
  }
  const clusters = new Map<string, ClusterHealth>();
  let unassigned = 0;
  for (const { registration, health } of allRows) {
    const id = registration?.cluster?.id;
    if (!id) {
      unassigned += 1;
      continue;
    }
    const previous = clusters.get(id);
    if (!previous || health === 'abnormal' || (previous === 'normal' && health === 'pending')) {
      clusters.set(id, health);
    }
  }
  // pending 也是已归属集群的一种状态，单独计数展示；不并入异常。
  const healthCounts = { normal: 0, abnormal: 0, pending: 0 };
  for (const health of clusters.values()) healthCounts[health] += 1;
  const rows = allRows.filter(({ registration }) => {
    const id = registration?.cluster?.id;
    // 归属信息不可用时统计与筛选都无从计算：保留全量行，不能把列表过滤成空。
    if (healthFilter === null || !metricsAvailable) return true;
    if (healthFilter === 'unassigned') return !id;
    return !!id && clusters.get(id) === healthFilter;
  });
  const clusterNames = [...new Set(management?.resources.flatMap(({ cluster }) => cluster ? [cluster.name] : []))]
    .sort((a, b) => a.localeCompare(b, 'zh-CN'));
  // 计数只显示裸数值；单位由下方标签表达，避免「1 个集群」这类重复后缀。
  const metrics = [
    { label: '正常集群', value: healthCounts.normal, color: 'green', filter: 'normal' as const },
    { label: '异常集群', value: healthCounts.abnormal, color: 'amber', filter: 'abnormal' as const },
    // 新注册且已挂载、但还没拿到首份快照的集群落 pending：单独成项，不并入异常。
    { label: '待确认集群', value: healthCounts.pending, color: 'gray', filter: 'pending' as const },
    { label: '未归属文件系统', value: unassigned, color: 'blue', filter: 'unassigned' as const },
  ];

  function refreshResources() {
    refresh();
    reloadManagement();
  }

  /**
   * 关闭详情抽屉：回列表并保留 health 筛选（浏览器返回同样落在这里）。
   *
   * 同一次点击可能已经触发了别的导航（品牌链接、侧边栏、列表里另一行详情、
   * 统计卡筛选），所以只有地址栏仍停留在「当前这条详情」时才由关闭逻辑回列表，
   * 否则直接返回，让那次导航生效。
   */
  function closeDetail() {
    const hash = window.location.hash;
    const route = hash.replace(/^#/, '').split('?')[0];
    const next = new URLSearchParams(hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : '');
    if (route !== '/resources/detail' || next.get('filesystem') !== detailId) return;
    next.delete('filesystem');
    next.delete('tab');
    navigate(`/resources${next.size ? `?${next}` : ''}`);
  }

  /** 用户主动关闭（点外/关闭按钮/卸载成功）：回列表；列表刷新由 detailId 落空的统一副作用完成。 */
  function dismissDetail() {
    closeDetail();
  }

  return (
    <div className="lustre-resources">
      <InventoryPage
        title="Lustre 集群"
        status={status}
        error={state.status === 'error' ? state.message : undefined}
        refreshError={state.status === 'ready' ? state.refreshError : undefined}
        retry={refreshResources}
      >
        {missingFilesystem && (
          <Alert type="warning" showIcon message="未指定文件系统"
            description="请从下方列表选择一个文件系统查看详情，或返回列表继续浏览。"
            action={<Button onClick={() => navigate('/resources')}>返回 Lustre 文件系统列表</Button>} />
        )}
        {managementError && (
          // 一条告警统一表达两种态：从未成功（统计 -- 且筛选禁用）与刷新失败（沿用旧值，可能过期）。
          <Alert type="warning" showIcon
            message={metricsAvailable ? '集群挂载信息可能已过期' : '集群挂载信息读取失败'}
            description={metricsAvailable
              ? `统计沿用上一次成功读取的归属数据，可能已过期：${managementError}`
              : `成员归属不可用，集群统计暂显示 ${EMPTY_TEXT} 且健康筛选已禁用：${managementError}`}
            action={<Button onClick={reloadManagement}>重试</Button>} />
        )}
        <div className="lustre-metrics">
          {metrics.map(({ label, value, color, filter }) => {
            const active = metricsAvailable && healthFilter === filter;
            return (
              <button type="button" key={filter}
                className={`lustre-metric lustre-metric-${color}${active ? ' lustre-metric-active' : ''}`}
                aria-pressed={active}
                aria-disabled={!metricsAvailable}
                aria-label={`筛选${label}`}
                aria-describedby={`lustre-metric-${filter}`}
                disabled={!metricsAvailable}
                onClick={metricsAvailable
                  ? () => navigate(active ? '/resources' : `/resources?health=${filter}`)
                  : undefined}
              >
                <span className="lustre-metric-value" id={`lustre-metric-${filter}`}>
                  <strong>{metricsAvailable ? value : EMPTY_TEXT}</strong>
                </span>
                <span className="lustre-metric-label">
                  {filter === 'normal' && statisticIcon('success')}
                  {filter === 'abnormal' && statisticIcon('error')}
                  {filter === 'pending' && statisticIcon('loading')}
                  <span>{label}{active && ' · 已筛选'}</span>
                </span>
              </button>
            );
          })}
        </div>
        <h2 className="lustre-table-title">Lustre 文件系统</h2>
        <div className="rbh-table-panel">
          <ProTable
            columns={resourceColumns(now, healthFilter, refreshResources, selectRemoval, metricsAvailable)}
            dataSource={rows}
            rowKey="key"
            search={false}
            options={false}
            headerTitle={management?.canCreateMount || healthFilter ? (
              <Flex align="center" gap={12} wrap className="lustre-table-heading">
                {/* 小节标题在统计条下方、表格面板之上；工具栏左组只保留创建入口与筛选清除。 */}
                {management?.canCreateMount && (
                  <ResourceManagement key="add" clusterNames={clusterNames}
                    onRefresh={refreshResources} presentation="drawer" />
                )}
                {healthFilter && (
                  <Button type="link" className="lustre-filter-clear" onClick={() => navigate('/resources')}>
                    清除筛选
                  </Button>
                )}
              </Flex>
            ) : undefined}
            toolBarRender={() => [
              <Button key="refresh" className="rbh-table-refresh" type="default" aria-label="刷新"
                icon={<RedoOutlined aria-hidden />} loading={refreshing} onClick={refreshResources} />,
            ]}
            pagination={pagination}
            scroll={{ x: 1265 }}
            locale={{
              emptyText: <NoData description={allRows.length ? '没有符合筛选条件的文件系统' : '暂无 Lustre 资源'} />,
            }}
          />
        </div>
      </InventoryPage>
      <FilesystemRemoval resource={removalTarget} resources={management?.resources}
        onClose={() => selectRemoval(undefined)} onRemoved={refreshResources} />
      {detailId && <ResourceDetailDrawer id={detailId} onClose={dismissDetail} />}
    </div>
  );
}
