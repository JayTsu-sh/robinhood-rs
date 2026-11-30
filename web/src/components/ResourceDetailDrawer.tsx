import { ClusterOutlined } from '@ant-design/icons';
import { Link, useSearchParams } from '@umijs/max';
import { Alert, Button, Card, Descriptions, Result, Space, Spin, Tag, Typography } from 'antd';
import { useCallback, useState, type ReactNode } from 'react';
import CapacityBar from '@/components/CapacityBar';
import FilesystemRemoval, { FilesystemRemovalButton } from '@/components/FilesystemRemoval';
import ResourceManagement, { useResourceManagement } from '@/components/ResourceManagement';
import RightDrawerDetail from '@/components/RightDrawerDetail';
import {
  CapacityStatus, CollectionStatus, MountStatus,
  formatObservationTime, useObservationClock,
} from '@/components/ResourceStatus';
import { getFilesystem, listTieringPolicies, type FilesystemResource } from '@/services/tiering';
import {
  PoolFailureList, failedPools, filesystemAbnormal, mountIssueDetail, reasonText,
} from '@/services/resourceHealth';
import { useInventory } from '@/services/useInventory';
import { useResourceEvents } from '@/services/useResourceEvents';
import { resourceOwnerLabels, withLiveMountStatus, type ResourceRegistration } from '@/services/resourceManagement';
import ResourceStorage from '@/pages/ResourceStorage';
import '@/pages/resource-details.css';

const loadRelatedPolicies = (signal: AbortSignal) => listTieringPolicies(signal, { configuredOnly: false });

/** 概览分段标题：保留 h2 语义，内联样式接管浏览器默认字号与外边距，视觉与 Card 标题一致。 */
function SectionHeading({ children }: { children: ReactNode }) {
  return <h2 style={{ margin: 0, fontSize: 'inherit', fontWeight: 'inherit', lineHeight: 'inherit', color: 'inherit' }}>{children}</h2>;
}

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
    <ul className="resource-health-list">
      {rows.map(({ label, status, detail }) => (
        <li key={label}>
          <span className="resource-health-label">{label}</span>
          {status}
          {detail && <div className="resource-health-detail">{detail}</div>}
        </li>
      ))}
    </ul>
  );
}

function Overview({ resource, now, mountError }: { resource: FilesystemResource; now: number; mountError?: string }) {
  const { collectionStatus, observedAt, capacity } = resource;
  return (
    <div className="resource-overview">
      <Card className="rbh-card" title={<SectionHeading>健康状态</SectionHeading>}>
        <HealthSummary resource={resource} mountError={mountError} />
      </Card>
      <Card className="rbh-card" title={<SectionHeading>信息采集</SectionHeading>}>
        <Space direction="vertical" size={4}>
          <CollectionStatus status={collectionStatus} observedAt={observedAt} now={now} />
          {observedAt !== null && <Typography.Text type="secondary">最近观测 {formatObservationTime(observedAt)}</Typography.Text>}
        </Space>
      </Card>
      <Card className="rbh-card resource-overview-wide" title={<SectionHeading>容量摘要</SectionHeading>}>
        <CapacityStatus capacity={capacity} now={now} />
        {/* 与列表、OST、MDT 共用同一格式化与配色，概览不再并排四格。 */}
        <CapacityBar variant="full" label="文件系统容量使用率" className="resource-capacity-summary"
          sample={capacity.sample ? {
            total: capacity.sample.totalBytes,
            used: capacity.sample.usedBytes,
            available: capacity.sample.availableBytes,
            ratio: capacity.sample.usedRatio,
          } : null} />
      </Card>
      <Card className="rbh-card resource-overview-wide" title={<SectionHeading>关联分层策略</SectionHeading>}>
        <RelatedPolicies filesystem={resource.id} />
      </Card>
    </div>
  );
}

function MountInformation({ resource, registration }: { resource: FilesystemResource; registration?: ResourceRegistration }) {
  const { id, mountStatus, mount } = resource;
  const source = mount?.source || (mountStatus === 'mounted' ? registration?.source : undefined);
  let autoMount = '由外部负责';
  if (registration?.owner === 'daemon') {
    autoMount = registration.autoMount ? '开启' : '关闭';
    if (registration.autoMount && !registration.desiredMounted) autoMount = '手动挂载后启用';
  }
  return <Descriptions column={{ xs: 1, md: 2 }} items={[
    { key: 'id', label: '文件系统 ID', children: <span className="console-mono">{id}</span> },
    { key: 'state', label: '挂载状态', children: <MountStatus status={mountStatus} /> },
    { key: 'source', label: '挂载来源', children: <span className="console-mono">{source || '未取得'}</span> },
    { key: 'mode', label: '访问模式', children: mount === null ? '未取得' : mount.readOnly ? '只读挂载' : '读写挂载' },
    ...(registration ? [
      { key: 'owner', label: '挂载所有权', children: resourceOwnerLabels[registration.owner] },
      { key: 'options', label: '挂载参数', children: registration.options.join(', ') || '默认' },
      { key: 'auto', label: 'daemon 重启后恢复挂载', children: autoMount },
    ] : []),
  ]} />;
}

type Props = {
  /** 当前打开的文件系统 ID（来自 `?filesystem=`）。 */
  id: string;
  /** 关闭抽屉：回列表并保留筛选。 */
  onClose: () => void;
  /** 卸载并移除成功：关闭抽屉并刷新列表。 */
  onRemoved: () => void;
};

/**
 * 文件系统详情抽屉：列表页之上的 850 详情，标题 + 3 个页签与 `?tab=` 同步。
 *
 * 数据加载、SSE 订阅与详情页时代完全一致，只是承载从整页换成了抽屉；
 * 关闭由调用方负责路由回列表，所以这里不自行 navigate。
 */
export default function ResourceDetailDrawer({ id, onClose, onRemoved }: Props) {
  const load = useCallback((signal: AbortSignal) => getFilesystem(id, signal), [id]);
  const { state, refresh } = useInventory(load, load, { keepPrevious: true, queueRefresh: true });
  const { management, error: managementError, refresh: reloadManagement } = useResourceManagement();
  useResourceEvents(refresh, reloadManagement, id);
  const registration = management?.resources.find((candidate) => candidate.id === id);
  const [removalTarget, selectRemoval] = useState<ResourceRegistration>();
  const [params, setParams] = useSearchParams();
  const requestedTab = params.get('tab');
  const tab = requestedTab === 'storage' || requestedTab === 'mount' ? requestedTab : 'overview';
  const now = useObservationClock();
  const resource = state.status === 'ready' && state.data ? withLiveMountStatus(state.data, registration) : null;

  function changeTab(key: string) {
    const next = new URLSearchParams(params);
    if (key === 'overview') next.delete('tab');
    else next.set('tab', key);
    setParams(next);
  }

  function refreshResources() {
    refresh();
    reloadManagement();
  }

  const fallback = state.status === 'error'
    ? <Alert type="error" showIcon message="读取失败" description={state.message}
      action={<Button onClick={refreshResources}>重试</Button>} />
    : state.status === 'loading'
      ? <div className="console-loading" role="status"><Spin /> <span>正在读取</span></div>
      : <Result status="404" title="Lustre 文件系统未注册" />;

  return (
    <>
      <RightDrawerDetail
        open
        width={850}
        title={registration?.name || resource?.id || id}
        icon={<ClusterOutlined />}
        // 副标题用真实挂载路径，避免与标题里的文件系统名重复。
        subTitle={resource?.mountPath ? `挂载于 ${resource.mountPath}` : undefined}
        onClose={onClose}
        activeKey={tab}
        onTabChange={changeTab}
        tabs={[
          { key: 'overview', label: '概览', children: resource
            ? <div className="rbh-details resource-detail-body">
              <Overview resource={resource} now={now} mountError={registration?.lastMountError} />
            </div> : fallback },
          { key: 'storage', label: '存储池', children: resource
            ? <div className="rbh-details resource-detail-body">
              <Card className="rbh-card"><ResourceStorage resource={resource} now={now} /></Card>
            </div> : fallback },
          { key: 'mount', label: '挂载信息', children: resource
            ? <div className="rbh-details resource-detail-body">
              <Card className="rbh-card" title="挂载信息"><MountInformation resource={resource} registration={registration} /></Card>
            </div> : fallback },
        ]}
        banner={(
          <div className="rbh-details resource-detail-body">
            {managementError && <Alert type="warning" showIcon message="集群挂载信息读取失败" description={managementError}
              action={<Button onClick={reloadManagement}>重试</Button>} />}
            {state.status === 'ready' && state.refreshError && <Alert type="warning" showIcon
              message="刷新文件系统状态失败" description={state.refreshError}
              action={<Button onClick={refreshResources}>重试</Button>} />}
            {resource && (
              <Card className="rbh-card" title="基本信息">
                <Descriptions className="resource-identity" column={{ xs: 1, md: 2 }} items={[
                  { key: 'cluster', label: '所属集群', children: registration?.cluster?.name ?? (management ? '未归属' : '—') },
                  { key: 'path', label: '挂载路径', children: <Typography.Text className="console-mono"
                    copyable={{ text: resource.mountPath, tooltips: ['复制挂载路径', '已复制挂载路径'] }}>
                    {resource.mountPath}
                  </Typography.Text> },
                ]} />
              </Card>
            )}
          </div>
        )}
        extra={registration && <>
          {resource && !registration.removePending && <ResourceManagement resource={registration}
            mounted={resource.mountStatus === 'mounted'} onRefresh={refreshResources} renameDrawer />}
          {registration.owner === 'daemon' && <FilesystemRemovalButton onClick={() => selectRemoval(registration)} />}
        </>}
      />
      <FilesystemRemoval resource={removalTarget} resources={management?.resources}
        onClose={() => selectRemoval(undefined)} onRemoved={onRemoved} />
    </>
  );
}
