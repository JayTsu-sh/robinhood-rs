import { EMPTY_TEXT } from '@/components/utils/symbols';
import { CheckCircleFilled, ClusterOutlined, CopyOutlined, QuestionCircleOutlined } from '@ant-design/icons';
import { Link, useSearchParams } from '@umijs/max';
import { Alert, Button, Card, Descriptions, Result, Space, Spin, Tag, Tooltip, Typography } from 'antd';
import { useCallback, type ReactNode } from 'react';
import CapacityBar, { formatCapacityBytes } from '@/components/CapacityBar';
import { useResourceManagement } from '@/components/ResourceManagement';
import RightDrawerDetail from '@/components/RightDrawerDetail';
import {
  CapacityStatus, CollectionStatus, MountStatus,
  useObservationClock,
} from '@/components/ResourceStatus';
import { getFilesystem, listTieringPolicies, type FilesystemResource } from '@/services/tiering';
import {
  PoolFailureList, failedPools, filesystemAbnormal, mountAbnormal, mountIssueDetail, reasonText,
} from '@/services/resourceHealth';
import { useInventory } from '@/services/useInventory';
import { useResourceEvents } from '@/services/useResourceEvents';
import { usePolicyEvents } from '@/services/usePolicyEvents';
import { type ResourceRegistration } from '@/services/resourceManagement';
import ResourceStorage from '@/pages/ResourceStorage';
import '@/pages/resource-details.css';

const loadRelatedPolicies = (signal: AbortSignal) => listTieringPolicies(signal, { configuredOnly: false });

/** 概览分段标题：保留 h2 语义，内联样式接管浏览器默认字号与外边距，视觉与 Card 标题一致。 */
function SectionHeading({ children }: { children: ReactNode }) {
  return <h2 style={{ margin: 0, fontSize: 'inherit', fontWeight: 'inherit', lineHeight: 'inherit', color: 'inherit' }}>{children}</h2>;
}

function RelatedPolicies({ filesystem }: { filesystem: string }) {
  const { state, refresh } = useInventory(loadRelatedPolicies, loadRelatedPolicies, { keepPrevious: true, queueRefresh: true });
  usePolicyEvents(refresh);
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
    <Space wrap size={8}>
      <Link to={allPath}>全部 {related.length} 条</Link>
      <span aria-hidden>·</span>
      <Link to={`/policies?${params}`}>已启用 {related.filter(({ enabled }) => enabled).length} 条</Link>
      {!related.length && <Typography.Text type="secondary">暂无关联分层策略</Typography.Text>}
      {state.refreshError && <Space size={4}><Tooltip title={state.refreshError}><Typography.Text type="warning">关联策略刷新失败</Typography.Text></Tooltip><Button type="link" size="small" onClick={refresh}>重试</Button></Space>}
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
    {
      label: '挂载状态',
      status: <><MountStatus status={resource.mountStatus} />{readOnly && <Tag color="warning">异常</Tag>}</>,
      detail: mountDetail,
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
  const { capacity } = resource;
  const sample = mountAbnormal(resource) ? null : capacity.sample;
  const unavailable = sample ? Math.max(sample.totalBytes - sample.usedBytes - sample.availableBytes, 0) : undefined;
  return (
    <div className="resource-overview">
      <Card className="rbh-card resource-overview-capacity" title={<SectionHeading>可用容量</SectionHeading>}>
        <div className="resource-overview-available">{formatCapacityBytes(sample?.availableBytes)}</div>
        <div className="resource-capacity-status">
          <CapacityStatus capacity={capacity} now={now} hideFresh />
        </div>
        <CapacityBar label="文件系统容量使用率" className="resource-capacity-summary" unavailable={unavailable}
          sample={sample ? { total: sample.totalBytes, used: sample.usedBytes,
            available: sample.availableBytes, ratio: sample.usedRatio } : null} />
        {sample && <div className="resource-overview-capacity-legend">
          <span>总量 {formatCapacityBytes(sample.totalBytes)}</span>
          <span><i className="resource-overview-dot-used" />已用 {formatCapacityBytes(sample.usedBytes)}</span>
          <span><i className="resource-overview-dot-available" />可用 {formatCapacityBytes(sample.availableBytes)}</span>
          <span><i className="resource-overview-dot-gap" />不可用 {formatCapacityBytes(unavailable)}</span>
        </div>}
      </Card>
      <Card className="rbh-card resource-overview-health" title={<SectionHeading>健康状态</SectionHeading>}>
        <HealthSummary resource={resource} mountError={mountError} />
      </Card>

      <Card className="rbh-card resource-overview-policies" title={<SectionHeading>关联分层策略</SectionHeading>}>
        <RelatedPolicies filesystem={resource.id} />
      </Card>
    </div>
  );
}

/** 仅拆分可识别的 NID 列表；其余来源保留原文，复制始终使用原始完整字符串。 */
function mountSourceParts(source: string) {
  const boundary = source.indexOf(':/');
  if (boundary < 0) return null;
  const hosts = source.slice(0, boundary);
  const nodes: string[][] = [];
  let start = 0;
  while (start < hosts.length) {
    const at = hosts.indexOf('@', start);
    if (at < 0) return null;
    const separator = hosts.indexOf(':', at);
    const end = separator < 0 ? hosts.length : separator;
    const node = hosts.slice(start, end);
    if (!node.split(',').every((nid) => nid.split('@').length === 2 && /^[^\s]+@[A-Za-z][A-Za-z0-9_-]*$/.test(nid))) return null;
    nodes.push(node.split(','));
    start = end + 1;
  }
  return nodes.length ? { nodes, remote: source.slice(boundary + 1) } : null;
}

function MountInformation({ resource, registration }: { resource: FilesystemResource; registration?: ResourceRegistration }) {
  const { id, mountStatus, mount } = resource;
  const source = mount?.source || (mountStatus === 'mounted' ? registration?.source : undefined);
  const accessMode = mount === null ? '未取得' : mount.readOnly ? '只读挂载' : '读写挂载';
  const options = registration?.options ?? [];
  const parts = source ? mountSourceParts(source) : null;
  return <div className="resource-mount-details">
    <div className={`resource-mount-banner resource-mount-banner-${mountStatus}`}>
      <span className="resource-mount-state">
        {mountStatus === 'mounted' ? <CheckCircleFilled aria-hidden /> : <QuestionCircleOutlined aria-hidden />}
        <MountStatus status={mountStatus} />
      </span>
      <span className="resource-mount-access-mode">{accessMode}</span>
    </div>
    <section className="resource-mount-source-card" aria-labelledby="resource-mount-source-heading">
      <div className="resource-mount-source-heading">
        <div><h2 id="resource-mount-source-heading">挂载来源</h2>
          {parts && <Tooltip title="逗号分隔同一节点的多个 NID，冒号分隔不同节点组；按挂载来源解析。"><span className="resource-mount-node-count">{parts.nodes.length} 组 · {parts.nodes.reduce((count, node) => count + node.length, 0)} 个 NID</span></Tooltip>}</div>
        {source && <Tooltip title={source} overlayStyle={{ width: 'max-content', maxWidth: 'calc(100vw - 24px)' }} overlayInnerStyle={{ whiteSpace: 'nowrap', overflowX: 'auto' }}>
          <Typography.Text className="resource-mount-copy-all" copyable={{ text: source,
          tooltips: false,
          icon: [<span key="copy"><CopyOutlined aria-hidden /> 复制完整来源</span>, <span key="copied">已复制完整来源</span>],
        }} /></Tooltip>}
      </div>
      <div className="resource-mount-source-list">
        {parts ? <>
          {parts.nodes.map((node, index) => <div className="resource-mount-node" key={`${node.join(',')}-${index}`}>
            <span>MGS 地址组 {index + 1}</span><span className="resource-mount-nids console-mono">{node.map(nid => <span key={nid}>{nid}</span>)}</span>
          </div>)}
          <div className="resource-mount-remote"><span>文件系统名称</span><span className="console-mono">{/^\/[^/]+$/.test(parts.remote) ? parts.remote.slice(1) : parts.remote}</span></div>
        </> : <div className="resource-mount-node">{source
          ? <Typography.Text className="console-mono" copyable={{ text: source, tooltips: ['复制挂载来源', '已复制挂载来源'] }}>{source}</Typography.Text>
          : '未取得'}</div>}
      </div>
    </section>
    <section className="resource-mount-other" aria-labelledby="resource-mount-other-heading">
      <h2 id="resource-mount-other-heading">其他</h2>
      <dl className="resource-mount-meta">
        <div><dt>文件系统 ID</dt><dd className="console-mono">{id}</dd></div>
        {registration && <div><dt>挂载参数</dt><dd>{options.length
          ? <div className="resource-mount-options">{options.map((option) => <span key={option} className="resource-mount-option console-mono">{option}</span>)}</div>
          : '默认'}</dd></div>}
      </dl>
    </section>
  </div>;
}

type Props = {
  /** 当前打开的文件系统 ID（来自 `?filesystem=`）。 */
  id: string;
  /** 关闭抽屉：回列表并保留筛选。 */
  onClose: () => void;
};

/**
 * 文件系统详情抽屉：列表页之上的 850 详情，标题 + 3 个页签与 `?tab=` 同步。
 *
 * 数据加载、SSE 订阅与详情页时代完全一致，只是承载从整页换成了抽屉；
 * 关闭由调用方负责路由回列表，所以这里不自行 navigate。
 */
export default function ResourceDetailDrawer({ id, onClose }: Props) {
  const load = useCallback((signal: AbortSignal) => getFilesystem(id, signal), [id]);
  const { state, refresh } = useInventory(load, load, { keepPrevious: true, queueRefresh: true });
  const { management, error: managementError, refresh: reloadManagement } = useResourceManagement();
  useResourceEvents(refresh, reloadManagement, id);
  const registration = management?.resources.find((candidate) => candidate.id === id);
  const [params, setParams] = useSearchParams();
  const requestedTab = params.get('tab');
  const tab = requestedTab === 'storage' || requestedTab === 'mount' ? requestedTab : 'overview';
  const now = useObservationClock();
  const resource = state.status === 'ready' ? state.data : null;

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
    <RightDrawerDetail
        open
        width={1000}
        drawerProps={{ className: 'rbh-drawer-detail rbh-resource-detail' }}
        title={registration?.name || resource?.id || id}
        icon={<ClusterOutlined />}
        onClose={onClose}
        activeKey={tab}
        tabBarExtraContent={resource && <CollectionStatus resource={resource} now={now} />}
        onTabChange={changeTab}
        tabs={[
          { key: 'overview', label: '概览', children: resource
            ? <div className="rbh-details resource-detail-body">
              <Overview resource={resource} now={now} mountError={registration?.lastMountError} />
            </div> : fallback },
          { key: 'storage', label: '存储池', children: resource
            ? <div className="rbh-details resource-detail-body">
              <Card className="rbh-card resource-storage-card"><ResourceStorage resource={resource} now={now} /></Card>
            </div> : fallback },
          { key: 'mount', label: '挂载信息', children: resource
            ? <div className="rbh-details resource-detail-body">
              <MountInformation resource={resource} registration={registration} />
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
              <Card className="rbh-card resource-basic-information">
                <Descriptions className="resource-identity" column={{ xs: 1, md: 2 }} items={[
                  { key: 'cluster', label: '所属集群', children: registration?.cluster?.name ?? (management ? '未归属' : EMPTY_TEXT) },
                  { key: 'path', label: '挂载路径', children: <Typography.Text className="console-mono"
                    copyable={{ text: resource.mountPath, tooltips: ['复制挂载路径', '已复制挂载路径'] }}>
                    {resource.mountPath}
                  </Typography.Text> },
                ]} />
              </Card>
            )}
          </div>
        )}
    />
  );
}
