import { PartitionOutlined } from '@ant-design/icons';
import { Link, useSearchParams } from '@umijs/max';
import { Alert, Button, Card, Descriptions, Flex, Spin, Tag } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { executionTime, LatestRunLink, logicalBytes } from '@/components/ExecutionStatus';
import InventoryStatistics from '@/components/InventoryStatistics';
import { PolicyBindings, PolicyConfiguration } from '@/components/PolicyConfiguration';
import PolicyExecutionActions from '@/components/PolicyExecutionActions';
import PolicyJson from '@/components/PolicyJson';
import RightDrawerDetail from '@/components/RightDrawerDetail';
import RunHistoryTable from '@/components/RunHistoryTable';
import { policyPoolPair, readEditablePolicy } from '@/domain/tieringPolicy';
import { executionFilters, getRunStatistics, runHistoryPath } from '@/services/executions';
import { readPolicyDraft } from '@/services/policyDrafts';
import { getPolicy, getPolicyDefinition, policyDetailsPath, policyEditPath, type PolicyRevision } from '@/services/policies';
import { filesystemDetailsPath } from '@/services/tiering';
import { requestError, useInventory } from '@/services/useInventory';

function PolicyRunStatistics({ id }: { id: string }) {
  const load = useCallback((signal: AbortSignal) => getRunStatistics(signal, id), [id]);
  const { state } = useInventory(load);
  const stats = state.status === 'ready' ? state.data : undefined;
  return <InventoryStatistics items={[
    ['历史执行', stats?.total ?? '—'],
    ['历史完成对象', stats?.completedObjects ?? '—'],
    ['历史失败对象', stats?.failedObjects ?? '—'],
    ['已完成逻辑量', logicalBytes(stats?.completedLogicalBytes ?? null)],
  ]} />;
}

/** 概览页签：统计条 + 策略信息（字段与整页详情保持一一对应）。 */
function Overview({ row, historical, onOpenHistory }: {
  row: PolicyRevision; historical: boolean; onOpenHistory: () => void;
}) {
  const { metadata, spec } = row.definition;
  const pair = policyPoolPair(row.definition);
  return (
    <Flex vertical gap={16}>
      {!historical && <PolicyRunStatistics id={row.idExact} />}
      <Card className="rbh-card" title="策略信息">
        <Descriptions column={{ xs: 1, md: 2 }} items={[
          { key: 'name', label: '策略名称', children: metadata.name },
          { key: 'id', label: '策略 ID', children: row.idExact },
          { key: 'description', label: '描述', children: metadata.description || '—' },
          { key: 'actor', label: '保存者', children: row.modifiedBy ?? '—' },
          { key: 'filesystem', label: '文件系统', children: <Link to={filesystemDetailsPath(spec.target.filesystem)}>{spec.target.filesystem}</Link> },
          { key: 'pools', label: '源池 → 目标池', children: pair && `${pair.sourcePool} → ${pair.targetPool}` },
          { key: 'root', label: '起始目录', children: spec.target.directoryScope?.root ?? '未限定目录' },
          { key: 'excluded', label: '排除子目录', children: spec.target.directoryScope?.excludedSubtrees?.join('、') || '无' },
          { key: 'interval', label: '启动方式', children: spec.trigger.type === 'manual'
            ? '仅手动触发' : spec.trigger.interval ?? '—' },
          ...(!historical ? [{
            key: 'next', label: '下次调度', children: executionTime(row.nextRun),
          }] : []),
          ...(!historical ? [{
            key: 'run', label: '当前或最近运行',
            children: <Flex vertical gap={8} align="start">
              <LatestRunLink run={row.latestRun} />
              <Button type="link" style={{ padding: 0 }} onClick={onOpenHistory}>查看执行历史</Button>
            </Flex>,
          }] : []),
        ]} />
      </Card>
    </Flex>
  );
}

type Props = {
  /** 当前打开的策略 ID（来自 `/policies/:id` 的 splat）。 */
  id: string;
  /** 历史修订（来自 `/policies/:id/revisions/:revision`）；缺省为当前修订。 */
  revision?: string;
  /** 关闭抽屉：回列表并保留列表筛选。 */
  onClose: () => void;
};

/**
 * 策略详情抽屉：列表页之上的 850 详情，3 个页签与 `?tab=` 同步。
 *
 * 数据加载、页签内容与操作入口与整页详情时代完全一致，只是承载从整页换成了抽屉；
 * 关闭由调用方负责路由回列表，所以这里不自行 navigate。
 */
export default function PolicyDetailDrawer({ id, revision, onClose }: Props) {
  const historical = revision !== undefined;
  const load = useCallback((signal: AbortSignal) => getPolicy(id, signal, revision, true), [id, revision]);
  const { state, refresh } = useInventory(load);
  const row = state.status === 'ready' ? state.data : undefined;
  const [params, setParams] = useSearchParams();
  const selectedTab = params.get('tab');
  const tab = selectedTab === 'configuration' || selectedTab === 'history' ? selectedTab : 'overview';
  const [downloading, setDownloading] = useState(false);
  const [exportError, setExportError] = useState<string>();
  const exportRequest = useRef<AbortController | null>(null);
  useEffect(() => () => exportRequest.current?.abort(), []);

  function openTab(value: string) {
    setParams(executionFilters(params, { tab: value === 'overview' ? undefined : value }));
  }

  async function exportDefinition() {
    if (!row) return;
    exportRequest.current?.abort();
    const request = new AbortController();
    exportRequest.current = request;
    setDownloading(true);
    setExportError(undefined);
    try {
      const json = await getPolicyDefinition(row.idExact, row.revisionExact, request.signal);
      if (request.signal.aborted) return;
      const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${row.definition.metadata.name}-r${row.revisionExact}.json`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (error) {
      if (!request.signal.aborted) setExportError(requestError(error));
    } finally {
      if (!request.signal.aborted) setDownloading(false);
    }
  }

  const decoded = row ? readEditablePolicy(row.definition) : null;
  const pair = row ? policyPoolPair(row.definition) : undefined;
  const previous = row ? BigInt(row.revisionExact) - 1n : 0n;
  // 修订链接保留列表来源参数（如 ?filesystem=），只剔除抽屉自己的 tab。
  const listQuery = (() => {
    const next = new URLSearchParams(params);
    next.delete('tab');
    return next.size ? `?${next}` : '';
  })();

  const fallback = state.status === 'error'
    ? <Alert type="error" showIcon message="读取策略失败" description={state.message}
      action={<Button onClick={refresh}>重试</Button>} />
    : <div className="console-loading" role="status"><Spin /> <span>正在读取</span></div>;

  const banner = row && (
    <div className="rbh-details rbh-policy-detail-banner">
      <Card className="rbh-card">
        <Flex vertical gap={8}>
          {/* 「修订 N」与启用状态不再重复：修订号在副标题里，状态标签在标题行。 */}
          {(historical || (!historical && !decoded && readPolicyDraft(row.idExact))) && (
            <div className="rbh-detail-meta">
              {historical && <Link to={`${policyDetailsPath(row.idExact)}${listQuery}`}>查看当前修订</Link>}
              {!historical && !decoded && readPolicyDraft(row.idExact) && (
                <Link to={`${policyEditPath(row.idExact)}${listQuery}`}>查看本地草稿</Link>
              )}
            </div>
          )}
          <Flex gap={12} align="center" wrap className="rbh-policy-detail-actions">
            {!historical && decoded && <Link to={`${policyEditPath(row.idExact)}${listQuery}`}>编辑策略</Link>}
            {previous > 0n && (
              <Link to={`${policyDetailsPath(row.idExact, previous.toString())}${listQuery}`}>查看上一修订</Link>
            )}
            {!historical && pair && (
              <PolicyExecutionActions id={row.idExact} revision={row.revisionExact}
                name={row.definition.metadata.name} enabled={row.definition.spec.enabled !== false}
                showToggle latestRun={row.latestRun} onRefresh={refresh} />
            )}
            <Button loading={downloading} onClick={exportDefinition}>导出策略 JSON</Button>
          </Flex>
          {exportError && <Alert showIcon type="error" message="导出失败" description={exportError} />}
          {!decoded && <Alert showIcon type="info" message="此策略超出向导的可编辑范围，可查看和导出完整定义。" />}
        </Flex>
      </Card>
    </div>
  );

  return (
    <RightDrawerDetail
      open
      width={1100}
      title={row?.definition.metadata.name ?? `策略 #${id}`}
      icon={<PartitionOutlined />}
      status={row && (
        <Tag color={row.definition.spec.enabled === false ? 'default' : 'success'}>
          {row.definition.spec.enabled === false ? '已停用' : '已启用'}
        </Tag>
      )}
      subTitle={row ? `策略 #${row.idExact} · 修订 ${row.revisionExact}` : `策略 #${id}`}
      onClose={onClose}
      activeKey={tab}
      onTabChange={openTab}
      destroyInactiveTabs
      banner={banner || undefined}
      tabs={[
        { key: 'overview', label: '策略概览', children: row
          ? <div className="rbh-details"><Overview row={row} historical={historical}
            onOpenHistory={() => openTab('history')} /></div> : fallback },
        { key: 'history', label: '执行历史', children: row
          ? <div className="rbh-details"><Flex vertical gap={16}>
            <Flex gap={12} align="center" wrap>
              <Link to={runHistoryPath(row.idExact)}>在执行记录中查看</Link>
            </Flex>
            <RunHistoryTable policyId={row.idExact} />
          </Flex></div> : fallback },
        { key: 'configuration', label: '策略配置', children: row
          ? <div className="rbh-details"><Flex vertical gap={16}>
            {decoded && <PolicyConfiguration values={decoded.values} settings={decoded.settings} />}
            <PolicyBindings bindings={row.resourceBindings} />
            <PolicyJson id={row.idExact} revision={row.revisionExact} />
          </Flex></div> : fallback },
      ]}
    />
  );
}
