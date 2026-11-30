import { Link, useParams, useSearchParams } from '@umijs/max';
import { Alert, Button, Card, Descriptions, Flex, Tabs, Tag } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import InventoryPage from '@/components/InventoryPage';
import { executionTime, LatestRunLink, logicalBytes } from '@/components/ExecutionStatus';
import InventoryStatistics from '@/components/InventoryStatistics';
import { PolicyBindings, PolicyConfiguration } from '@/components/PolicyConfiguration';
import PolicyExecutionActions from '@/components/PolicyExecutionActions';
import PolicyJson from '@/components/PolicyJson';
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

/**
 * 页头操作区：返回、编辑、查看上一修订、启用/停用、立即运行与导出。
 * 写操作仍由 PolicyExecutionActions 统一提交，这里只调整入口位置与排版。
 */
function HeaderActions({ row, historical, refresh, downloading, onExport }: {
  row?: PolicyRevision;
  historical: boolean;
  refresh: () => void;
  downloading: boolean;
  onExport: () => void;
}) {
  const decoded = row ? readEditablePolicy(row.definition) : null;
  const pair = row ? policyPoolPair(row.definition) : undefined;
  const previous = row ? BigInt(row.revisionExact) - 1n : 0n;
  return (
    <Flex gap={12} align="center" wrap>
      <Link to="/policies" className="rbh-header-link">返回策略列表</Link>
      {row && decoded && !historical && (
        <Link to={policyEditPath(row.idExact)} className="rbh-header-link">编辑策略</Link>
      )}
      {row && previous > 0n && (
        <Link to={policyDetailsPath(row.idExact, previous.toString())} className="rbh-header-link">
          查看上一修订
        </Link>
      )}
      {row && pair && !historical && (
        <PolicyExecutionActions id={row.idExact} revision={row.revisionExact} name={row.definition.metadata.name}
          enabled={row.definition.spec.enabled !== false} showToggle latestRun={row.latestRun} onRefresh={refresh} />
      )}
      {row && <Button loading={downloading} onClick={onExport}>导出策略 JSON</Button>}
    </Flex>
  );
}

function Details({ row, historical, exportError }: {
  row: PolicyRevision; historical: boolean; exportError?: string;
}) {
  const { definition, idExact: id, revisionExact: revision } = row;
  const { metadata, spec } = definition;
  const decoded = readEditablePolicy(definition);
  const pair = policyPoolPair(definition);
  const [params, setParams] = useSearchParams();
  const selectedTab = params.get('tab');
  const tab = selectedTab === 'configuration' || selectedTab === 'history' ? selectedTab : 'overview';

  function openTab(value: string) {
    setParams(executionFilters(params, { tab: value === 'overview' ? undefined : value }));
  }

  return (
    <Flex vertical gap={16} className="rbh-details">
      <div className="rbh-detail-meta">
        <Tag>修订 {revision}</Tag>
        <Tag color={spec.enabled === false ? 'default' : 'success'}>{spec.enabled === false ? '已停用' : '已启用'}</Tag>
        {historical && <Link to={policyDetailsPath(id)}>查看当前修订</Link>}
        {!decoded && !historical && readPolicyDraft(id) && <Link to={policyEditPath(id)}>查看本地草稿</Link>}
      </div>
      {exportError && <Alert showIcon type="error" message="导出失败" description={exportError} />}
      {!decoded && <Alert showIcon type="info" message="此策略超出向导的可编辑范围，可查看和导出完整定义。" />}
      <Tabs className="rbh-tabs" activeKey={tab} onChange={openTab} items={[
        {
          key: 'overview', label: '策略概览',
          children: (
            <Flex vertical gap={16}>
              {!historical && <PolicyRunStatistics id={id} />}
              <Card className="rbh-card" title="策略信息">
                <Descriptions column={{ xs: 1, md: 2 }} items={[
                  { key: 'name', label: '策略名称', children: metadata.name },
                  { key: 'id', label: '策略 ID', children: id },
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
                      <Button type="link" style={{ padding: 0 }} onClick={() => openTab('history')}>查看执行历史</Button>
                    </Flex>,
                  }] : []),
                ]} />
              </Card>
            </Flex>
          ),
        },
        {
          key: 'history', label: '执行历史',
          children: <Flex vertical gap={16}>
            <Flex gap={12} align="center" wrap>
              <Link to={runHistoryPath(id)}>在执行记录中查看</Link>
            </Flex>
            <RunHistoryTable policyId={id} />
          </Flex>,
        },
        {
          key: 'configuration', label: '策略配置',
          children: (
            <Flex vertical gap={16}>
              {decoded && <PolicyConfiguration values={decoded.values} settings={decoded.settings} />}
              <PolicyBindings bindings={row.resourceBindings} />
              <PolicyJson id={id} revision={revision} />
            </Flex>
          ),
        },
      ]} />
    </Flex>
  );
}

function PolicyRevisionPage({ id, revision }: { id: string; revision?: string }) {
  const load = useCallback((signal: AbortSignal) => getPolicy(id, signal, revision, true), [id, revision]);
  const { state, refresh } = useInventory(load);
  const row = state.status === 'ready' ? state.data : undefined;
  const title = row ? row.definition.metadata.name : '策略详情';
  const [downloading, setDownloading] = useState(false);
  const [exportError, setExportError] = useState<string>();
  const exportRequest = useRef<AbortController | null>(null);
  useEffect(() => () => exportRequest.current?.abort(), []);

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

  return (
    <InventoryPage title={title} status={state.status} error={state.status === 'error' ? state.message : undefined}
      refresh={refresh}
      action={<HeaderActions row={row} historical={revision !== undefined} refresh={refresh}
        downloading={downloading} onExport={exportDefinition} />}>
      {row && <Details key={row.revisionExact} row={row} historical={revision !== undefined} exportError={exportError} />}
    </InventoryPage>
  );
}

export default function PolicyDetails() {
  const { id = '', revision } = useParams();
  return <PolicyRevisionPage key={`${id}/${revision}`} id={id} revision={revision} />;
}
