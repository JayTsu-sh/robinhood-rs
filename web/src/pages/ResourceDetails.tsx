import { ArrowLeftOutlined } from '@ant-design/icons';
import { Link, useNavigate, useSearchParams } from '@umijs/max';
import { Alert, Button, Descriptions, Empty, Result, Space, Spin, Tabs, Tag, Typography } from 'antd';
import { useCallback, useState } from 'react';
import FilesystemRemoval, { FilesystemRemovalButton } from '@/components/FilesystemRemoval';
import InventoryPage from '@/components/InventoryPage';
import ResourceManagement, { useResourceManagement } from '@/components/ResourceManagement';
import {
  CapacityStatus, CollectionStatus, MountStatus, formatBytes,
  formatObservationTime, formatUsage, useObservationClock,
} from '@/components/ResourceStatus';
import { getFilesystem, listTieringPolicies, type FilesystemResource } from '@/services/tiering';
import {
  PoolFailureList, failedPools, filesystemAbnormal, mountIssueDetail, reasonText,
} from '@/services/resourceHealth';
import { useInventory } from '@/services/useInventory';
import { useResourceEvents } from '@/services/useResourceEvents';
import { withLiveMountStatus, type ResourceRegistration } from '@/services/resourceManagement';
import ResourceStorage from './ResourceStorage';
import './resource-details.css';

const loadRelatedPolicies = (signal: AbortSignal) => listTieringPolicies(signal, { configuredOnly: false });

function RelatedPolicies({ filesystem }: { filesystem: string }) {
  const { state, refresh } = useInventory(loadRelatedPolicies);
  if (state.status === 'loading') return <Space role="status"><Spin size="small" />正在读取关联策略</Space>;
  if (state.status === 'error') {
    return <Alert type="error" showIcon message="读取关联策略失败" description={state.message}
      action={<Button onClick={refresh}>重试</Button>} />;
  }
  const related = state.data.filter((policy) => policy.filesystem === filesystem);
  const params = new URLSearchParams({ filesystem });
  const allPath = `/policies?${params}`;
  params.set('enabled', 'enabled');
  return (
    <Space wrap size={16}>
      <Link to={allPath}>全部关联 {related.length} 条</Link>
      <Link to={`/policies?${params}`}>已启用 {related.filter(({ enabled }) => enabled).length} 条</Link>
      {!related.length && <Typography.Text type="secondary">暂无关联分层策略</Typography.Text>}
    </Space>
  );
}

function HealthSummary({ resource, mountError }: { resource: FilesystemResource; mountError?: string }) {
  const pending = resource.collectionStatus === 'pending';
  const poolFailures = failedPools(resource.pools);
  const filesystemFailed = filesystemAbnormal(resource);
  const readOnly = resource.mountStatus === 'mounted' && resource.mount?.readOnly === true;
  const mountDetail = resource.mountStatus !== 'mounted' && mountError
    ? mountError : mountIssueDetail(resource);
  const uncollected = <Tag>{pending ? '等待采集' : '未取得'}</Tag>;
  const rows = [
    {
      label: '挂载点',
      status: <><MountStatus status={resource.mountStatus} />{readOnly && <Tag color="warning">异常</Tag>}</>,
      detail: resource.mountStatus === 'unknown' && pending && !mountError ? null : mountDetail,
    },
    {
      label: '文件系统',
      status: filesystemFailed ? <Tag color="warning">异常</Tag>
        : pending || resource.collectionStatus === 'unavailable' ? uncollected : <Tag color="success">正常</Tag>,
      detail: filesystemFailed ? reasonText(resource.reason) ?? '采集失败' : null,
    },
    {
      label: '存储池',
      status: poolFailures.length ? <Tag color="warning">异常</Tag>
        : resource.pools === null ? uncollected : <Tag color="success">正常</Tag>,
      detail: poolFailures.length ? <PoolFailureList pools={poolFailures} /> : null,
    },
  ];
  return (
    <div className="resource-health">
      <Typography.Title level={2} className="resource-subheading">健康状态</Typography.Title>
      <ul className="resource-health-list">
        {rows.map(({ label, status, detail }) => (
          <li key={label}>
            <span className="resource-health-label">{label}</span>
            {status}
            {detail && <div className="resource-health-detail">{detail}</div>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Overview({ resource, now, mountError }: { resource: FilesystemResource; now: number; mountError?: string }) {
  const { collectionStatus, observedAt, capacity } = resource;
  return (
    <>
      <HealthSummary resource={resource} mountError={mountError} />
      <div className="resource-collection">
        <Typography.Title level={2} className="resource-subheading">信息采集</Typography.Title>
        <CollectionStatus status={collectionStatus} observedAt={observedAt} now={now} />
        {observedAt !== null && <Typography.Text type="secondary">最近观测 {formatObservationTime(observedAt)}</Typography.Text>}
      </div>
      <div className="resource-capacity-status">
        <CapacityStatus capacity={capacity} now={now} hideFresh />
      </div>
      <dl className="resource-capacity">
        {[
          ['总容量', formatBytes(capacity.sample?.totalBytes)],
          ['已用容量', formatBytes(capacity.sample?.usedBytes)],
          ['可用容量', formatBytes(capacity.sample?.availableBytes)],
          ['使用率', formatUsage(capacity.sample?.usedRatio)],
        ].map(([label, value]) => (
          <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
        ))}
      </dl>
      <Typography.Title level={2} className="resource-subheading">关联分层策略</Typography.Title>
      <RelatedPolicies filesystem={resource.id} />
    </>
  );
}

function MountInformation({ resource, registration }: { resource: FilesystemResource; registration?: ResourceRegistration }) {
  const { id, mountStatus, mount } = resource;
  const source = mount?.source || (mountStatus === 'mounted' ? registration?.source : undefined);
  const accessMode = mount === null ? '未取得' : mount.readOnly ? '只读挂载' : '读写挂载';
  const options = registration?.options ?? [];
  return (
    <Descriptions className="resource-mount-table" column={1} colon={false} items={[
      { key: 'state', label: '挂载状态', children: <MountStatus status={mountStatus} /> },
      { key: 'mode', label: '访问模式', children: accessMode },
      { key: 'id', label: '文件系统 ID', children: <span className="console-mono">{id}</span> },
      {
        key: 'source',
        label: '挂载来源',
        children: source ? (
          <Typography.Text className="console-mono" copyable={{ text: source, tooltips: ['复制挂载来源', '已复制挂载来源'] }}>
            {source}
          </Typography.Text>
        ) : '未取得',
      },
      ...(registration ? [{
        key: 'options',
        label: '挂载参数',
        children: options.length ? (
          <div className="resource-mount-options">
            {options.map((option) => (
              <span key={option} className="resource-mount-option console-mono">{option}</span>
            ))}
          </div>
        ) : '默认',
      }] : []),
    ]} />
  );
}

function ResourceDetails({ id }: { id: string }) {
  const load = useCallback((signal: AbortSignal) => getFilesystem(id, signal), [id]);
  const { state, refresh } = useInventory(load, load, { keepPrevious: true, queueRefresh: true });
  const { management, error: managementError, refresh: reloadManagement } = useResourceManagement();
  useResourceEvents(refresh, reloadManagement, id);
  const registration = management?.resources.find((candidate) => candidate.id === id);
  const [removalTarget, selectRemoval] = useState<ResourceRegistration>();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const requestedTab = params.get('tab');
  const health = params.get('health');
  const backPath = health ? `/resources?${new URLSearchParams({ health })}` : '/resources';

  function changeTab(key: string) {
    const next = new URLSearchParams(params);
    if (key === 'overview') next.delete('tab');
    else next.set('tab', key);
    setParams(next);
  }
  const tab = requestedTab === 'storage' || requestedTab === 'mount' ? requestedTab : 'overview';
  const now = useObservationClock();
  const resource = state.status === 'ready' && state.data ? withLiveMountStatus(state.data, registration) : null;

  function refreshResources() {
    refresh();
    reloadManagement();
  }

  return (
    <div className="resource-detail">
      <Link to={backPath} className="resource-back"><ArrowLeftOutlined /> 返回 Lustre 集群列表</Link>
      <InventoryPage title={registration?.name || id} status={state.status}
        error={state.status === 'error' ? state.message : undefined}
        refreshError={state.status === 'ready' ? state.refreshError : undefined} retry={refreshResources}
        action={registration && <>
          {resource && !registration.removePending && <ResourceManagement resource={registration}
            mounted={resource.mountStatus === 'mounted'}
            onRefresh={refreshResources} />}
          {registration.owner === 'daemon' && <FilesystemRemovalButton onClick={() => selectRemoval(registration)} />}
        </>}>
        {managementError && <Alert type="warning" showIcon message="集群挂载信息读取失败" description={managementError}
          action={<Button onClick={reloadManagement}>重试</Button>} />}
        {state.status === 'ready' && !resource && <Result status="404" title="Lustre 文件系统未注册" />}
        {resource && (
          <div className="resource-panel">
            <Descriptions className="resource-identity" column={1} size="small" items={[
              { key: 'cluster', label: '所属集群', children: registration?.cluster?.name ?? (management ? '未归属' : '—') },
              { key: 'path', label: '挂载路径', children: <Typography.Text className="console-mono"
                copyable={{ text: resource.mountPath, tooltips: ['复制挂载路径', '已复制挂载路径'] }}>
                {resource.mountPath}
              </Typography.Text> },
            ]} />
            <Tabs activeKey={tab} onChange={changeTab} items={[
              { key: 'overview', label: '概览', children: <Overview resource={resource} now={now} mountError={registration?.lastMountError} /> },
              { key: 'storage', label: '存储池', children: <ResourceStorage resource={resource} now={now} /> },
              { key: 'mount', label: '挂载信息', children: <MountInformation resource={resource} registration={registration} /> },
            ]} />
          </div>
        )}
      </InventoryPage>
      <FilesystemRemoval resource={removalTarget} resources={management?.resources}
        onClose={() => selectRemoval(undefined)} onRemoved={() => navigate(backPath, { replace: true })} />
    </div>
  );
}

export default function ResourceRoute() {
  const [params] = useSearchParams();
  const id = params.get('filesystem');
  return id ? <ResourceDetails key={id} id={id} /> : (
    <Result status="404" title="请选择 Lustre 文件系统" extra={<Link to="/resources">返回 Lustre 集群列表</Link>} />
  );
}
