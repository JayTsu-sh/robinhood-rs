import { RedoOutlined } from '@ant-design/icons';
import { ProTable, type ProColumns } from '@ant-design/pro-components';
import { Link, useNavigate, useSearchParams } from '@umijs/max';
import { Alert, Button, Flex, Popover, Tag, type TablePaginationConfig } from 'antd';
import { useState } from 'react';
import ActionColumn, { type ActionColumnItem } from '@/components/Display/ActionColumn';
import NoData from '@/components/Display/NoData';
import FilesystemRemoval, { FilesystemRemovalButton } from '@/components/FilesystemRemoval';
import InventoryPage from '@/components/InventoryPage';
import ResourceDetailDrawer from '@/components/ResourceDetailDrawer';
import ResourceManagement, { useResourceManagement } from '@/components/ResourceManagement';
import { statisticIcon } from '@/components/Statistic';
import {
  CapacityStatus, MountStatus, formatBytes,
  formatUsage, useObservationClock,
} from '@/components/ResourceStatus';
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

type ResourceFilter = 'normal' | 'abnormal' | 'unassigned';

/** LISA 列表分页：右下、每页 10、不可改页大小，单页也展示总数文案。 */
const pagination: TablePaginationConfig = {
  defaultPageSize: 10,
  showSizeChanger: false,
  showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条/总共 ${total} 条`,
};

function resourceColumns(
  now: number, filter: ResourceFilter | null, refresh: () => void,
  selectRemoval: (resource: ResourceRegistration) => void,
): ProColumns<ClusterRow>[] {
  return [
    {
      title: '文件系统',
      width: 180,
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
      title: '集群名称',
      width: 140,
      render: (_, { registration }) => registration?.cluster
        ? <span className="lustre-long-value">{registration.cluster.name}</span>
        : <span className="lustre-cell-note">未归属</span>,
    },
    {
      title: '挂载路径',
      width: 200,
      render: (_, { mountPath }) => <span className="console-mono lustre-long-value">{mountPath}</span>,
    },
    {
      title: '挂载状态',
      width: 100,
      align: 'center',
      render: (_, { registration, mountStatus }) => {
        const error = registration?.lastMountError;
        return (
          <>
            <MountStatus status={mountStatus} />
            {mountStatus !== 'mounted' && error && (
              <div>
                <Popover title="最近挂载失败" trigger="click" content={<div className="lustre-mount-error">{error}</div>}>
                  <Button type="link" size="small" className="lustre-table-button">挂载异常</Button>
                </Popover>
              </div>
            )}
          </>
        );
      },
    },
    {
      title: '健康状态',
      width: 145,
      align: 'center',
      render: (_, { resource, health }) => {
        if (!resource) return <span className="lustre-cell-note">未采集</span>;
        const labels = { normal: '正常', abnormal: '异常', pending: '待确认' };
        return (
          <>
            <Tag color={health === 'normal' ? 'success' : health === 'abnormal' ? 'error' : 'default'}>{labels[health]}</Tag>
            {resource.observedAt !== null && now - resource.observedAt >= 300 && <Tag color="warning">快照已过期</Tag>}
            {health === 'pending' && <div className="lustre-cell-note">{reasonText(resource.reason) ?? '正在等待首次资源快照'}</div>}
            {health === 'abnormal' && mountIssueDetail(resource) &&
              <div className="lustre-cell-note lustre-long-value">{mountIssueDetail(resource)}</div>}
            {filesystemAbnormal(resource) && (
              <HealthWarning label="文件系统异常">
                <div className="lustre-mount-error">{reasonText(resource.reason) ?? '采集失败'}</div>
              </HealthWarning>
            )}
          </>
        );
      },
    },
    {
      title: '总容量 / 使用率',
      width: 150,
      align: 'right',
      render: (_, { resource }) => {
        if (!resource) return '—';
        const { capacity } = resource;
        return <>
          <div>
            {formatBytes(capacity.sample?.totalBytes)}
            {capacity.sample && <span className="lustre-cell-note"> · {formatUsage(capacity.sample.usedRatio)}</span>}
          </div>
          <CapacityStatus capacity={capacity} now={now} hideFresh />
        </>;
      },
    },
    {
      title: '存储池数',
      width: 90,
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
    {
      title: '操作',
      width: 175,
      render: (_, { resource, registration, mountStatus }) => {
        if (!resource) return null;
        // 前两项内联（详情保留 Link 语义、重试挂载保留 Button 语义），其余收进「更多」下拉。
        const actions: ActionColumnItem[] = [{
          key: 'detail',
          title: '详情',
          node: <Link to={filesystemDetailsPath(resource.id, filter)} className="lustre-table-link">详情</Link>,
        }];
        if (registration?.owner === 'daemon') {
          if (mountStatus !== 'mounted' && registration.lastMountError && !registration.removePending) {
            actions.push({
              key: 'retry',
              title: '重试挂载',
              node: <ResourceManagement resource={registration} retryOnly onRefresh={refresh} />,
            });
          }
          actions.push({
            key: 'remove',
            title: '卸载并移除',
            danger: true,
            node: <FilesystemRemovalButton compact onClick={() => selectRemoval(registration)} />,
            handle: () => selectRemoval(registration),
          });
        }
        return <ActionColumn actions={actions} />;
      },
    },
  ];
}

export default function Resources() {
  const { state, refresh, refreshing } = useInventory(listFilesystems, listFilesystems, { keepPrevious: true, queueRefresh: true });
  const { management, error: managementError, refresh: reloadManagement } = useResourceManagement();
  const [removalTarget, selectRemoval] = useState<ResourceRegistration>();
  useResourceEvents(refresh, reloadManagement);
  const status = state.status === 'ready' && !management && !managementError ? 'loading' : state.status;
  const registrations = new Map(management?.resources.map((resource) => [resource.id, resource]));
  const now = useObservationClock();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const filter = params.get('health');
  const healthFilter = filter === 'normal' || filter === 'abnormal' || filter === 'unassigned' ? filter : null;
  const detailId = params.get('filesystem');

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
  const healthCounts = { normal: 0, abnormal: 0 };
  for (const health of clusters.values()) {
    if (health !== 'pending') healthCounts[health] += 1;
  }
  const rows = allRows.filter(({ registration }) => {
    const id = registration?.cluster?.id;
    if (healthFilter === null) return true;
    if (healthFilter === 'unassigned') return !id;
    return !!id && clusters.get(id) === healthFilter;
  });
  const clusterNames = [...new Set(management?.resources.flatMap(({ cluster }) => cluster ? [cluster.name] : []))]
    .sort((a, b) => a.localeCompare(b, 'zh-CN'));
  const metrics = [
    { label: '正常集群', value: healthCounts.normal, unit: '个集群', color: 'green', filter: 'normal' as const },
    { label: '异常集群', value: healthCounts.abnormal, unit: '个集群', color: 'amber', filter: 'abnormal' as const },
    { label: '未归属文件系统', value: unassigned, unit: '个文件系统', color: 'blue', filter: 'unassigned' as const },
  ];

  function refreshResources() {
    refresh();
    reloadManagement();
  }

  /**
   * 关闭详情抽屉：回列表并保留 health 筛选（浏览器返回同样落在这里）。
   *
   * 「点击抽屉外关闭」与同一次点击触发的其它导航（如统计卡筛选）会先后执行，
   * 所以这里以地址栏的最新 query 为准，避免旧闭包把刚设置的筛选覆盖掉。
   */
  function closeDetail() {
    const hash = window.location.hash;
    const next = new URLSearchParams(hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : '');
    next.delete('filesystem');
    next.delete('tab');
    navigate(`/resources${next.size ? `?${next}` : ''}`);
  }

  function removeDetail() {
    refreshResources();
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
        primaryAction={management?.canCreateMount && (
          <ResourceManagement clusterNames={clusterNames} onRefresh={refreshResources} presentation="drawer" />
        )}
      >
        {managementError && (
          <Alert type="warning" showIcon message="集群挂载信息读取失败" description={managementError}
            action={<Button onClick={reloadManagement}>重试</Button>} />
        )}
        <div className="lustre-metrics">
          {metrics.map(({ label, value, unit, color, filter }) => {
            const active = healthFilter === filter;
            return (
              <button type="button" key={filter}
                className={`lustre-metric lustre-metric-${color}${active ? ' lustre-metric-active' : ''}`}
                aria-pressed={active}
                aria-label={`筛选${label}`}
                aria-describedby={`lustre-metric-${filter}`}
                onClick={() => setParams(active ? {} : { health: filter })}
              >
                <span className="lustre-metric-value" id={`lustre-metric-${filter}`}>
                  <strong>{value}</strong> {unit}
                </span>
                <span className="lustre-metric-label">
                  {filter === 'normal' && statisticIcon('success')}
                  {filter === 'abnormal' && statisticIcon('error')}
                  <span>{label}{active && ' · 已筛选'}</span>
                </span>
              </button>
            );
          })}
        </div>
        <div className="rbh-table-panel">
          <ProTable
            columns={resourceColumns(now, healthFilter, refreshResources, selectRemoval)}
            dataSource={rows}
            rowKey="key"
            search={false}
            options={false}
            headerTitle={(
              <Flex align="center" gap={12} wrap>
                <h2 className="lustre-table-title">Lustre 文件系统</h2>
                {healthFilter && (
                  <Button type="link" className="lustre-filter-clear" onClick={() => setParams({})}>
                    清除筛选
                  </Button>
                )}
              </Flex>
            )}
            toolBarRender={() => [
              <Button key="refresh" className="rbh-table-refresh" type="default" aria-label="刷新"
                icon={<RedoOutlined aria-hidden />} loading={refreshing} onClick={refreshResources} />,
            ]}
            pagination={pagination}
            scroll={{ x: 1150 }}
            locale={{
              emptyText: <NoData description={allRows.length ? '没有符合筛选条件的文件系统' : '暂无 Lustre 资源'} />,
            }}
          />
        </div>
      </InventoryPage>
      <FilesystemRemoval resource={removalTarget} resources={management?.resources}
        onClose={() => selectRemoval(undefined)} onRemoved={refreshResources} />
      {detailId && <ResourceDetailDrawer id={detailId} onClose={closeDetail} onRemoved={removeDetail} />}
    </div>
  );
}
