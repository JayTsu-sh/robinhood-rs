import { PartitionOutlined } from '@ant-design/icons';
import { Link, useNavigate, useSearchParams } from '@umijs/max';
import { Alert, Button, Card, Descriptions, Flex, Select, Spin, Tag } from 'antd';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { executionTime, LatestRunLink, logicalBytes } from '@/components/ExecutionStatus';
import InventoryStatistics from '@/components/InventoryStatistics';
import { PolicyConfiguration } from '@/components/PolicyConfiguration';
import { PolicyMigrationAlerts } from '@/components/PolicyMigrationAlerts';
import RightDrawerDetail from '@/components/RightDrawerDetail';
import { policyPoolPair, readEditablePolicy } from '@/domain/tieringPolicy';
import { migrationRisks } from '@/domain/migrationAlerts';
import { getRunStatistics } from '@/services/executions';
import { getPolicy, policyDetailsPath, type MigrationAlert, type PolicyRevision } from '@/services/policies';
import { policyFilesystemLabel } from '@/services/resourceManagement';
import { filesystemDetailsPath, type TieringPolicy } from '@/services/tiering';
import { useInventory } from '@/services/useInventory';
import { usePolicyEvents } from '@/services/usePolicyEvents';

/** 最近 50 个修订；更早版本通过输入精确修订号查找，始终限制分配量。 */
function historyRevisionOptions(revisionExact: string, search: string) {
  const current = BigInt(revisionExact);
  const options: { value: string; label: string }[] = [];
  for (let revision = current - 1n; revision >= 1n && options.length < 50; revision -= 1n) {
    options.push({ value: revision.toString(), label: `修订 ${revision}` });
  }
  if (/^[1-9][0-9]*$/.test(search) && search.length <= revisionExact.length) {
    const requested = BigInt(search);
    if (requested < current && !options.some(({ value }) => value === search)) {
      options.unshift({ value: search, label: `修订 ${search}` });
    }
  }
  return options;
}

function PolicyRunStatistics({ id, refreshKey }: { id: string; refreshKey: number }) {
  const load = useCallback((signal: AbortSignal) => getRunStatistics(signal, id), [id]);
  // keepPrevious + queueRefresh：SSE 连续通知时合并成一次刷新，不闪空统计。
  const { state } = useInventory(load, load, { keepPrevious: true, queueRefresh: true, refreshKey });
  const stats = state.status === 'ready' ? state.data : undefined;
  return <InventoryStatistics items={[
    ['历史运行次数', stats?.total ?? '—'],
    ['历史已完成文件数', stats?.completedObjects ?? '—'],
    ['历史处理失败数', stats?.failedObjects ?? '—'],
    ['历史已完成文件总大小', logicalBytes(stats?.completedLogicalBytes ?? null)],
  ]} />;
}

/**
 * 概览页签：统计条 + 策略信息 + 已确认配置。
 *
 * 「策略配置」页签已并入概览：可编辑策略的目录范围/启动方式/执行参数由
 * `PolicyConfiguration omitBasics layout="grid"` 展示，基本信息里不再重复，
 * 保证每个字段只出现一次。
 */
function Overview({ row, filesystemName, historical, actions, refreshKey }: {
  row: PolicyRevision; filesystemName: string; historical: boolean; actions?: ReactNode;
  refreshKey: number;
}) {
  const { metadata, spec } = row.definition;
  const pair = policyPoolPair(row.definition);
  const decoded = readEditablePolicy(row.definition);
  return (
    <Flex vertical gap={16}>
      {actions}
      {!historical && <PolicyRunStatistics id={row.idExact} refreshKey={refreshKey} />}
      <Card className="rbh-card" title="策略信息">
        <Descriptions column={{ xs: 1, md: 2 }} items={[
          { key: 'name', label: '策略名称', children: metadata.name },
          { key: 'id', label: '策略 ID', children: row.idExact },
          { key: 'description', label: '描述', children: metadata.description || '—' },
          { key: 'filesystem', label: '文件系统', children: <Link to={filesystemDetailsPath(spec.target.filesystem)}>{filesystemName}</Link> },
          { key: 'pools', label: '源池 → 目标池', children: pair && `${pair.sourcePool} → ${pair.targetPool}` },
          // 可编辑策略的目录范围与启动方式交给下面的「策略配置」展示，这里不重复。
          ...(!decoded ? [
            { key: 'root', label: '起始目录', children: spec.target.directoryScope?.root ?? '未限定目录' },
            { key: 'excluded', label: '排除子目录', children: spec.target.directoryScope?.excludedSubtrees?.join('、') || '无' },
            { key: 'interval', label: '启动方式', children: spec.trigger.type === 'manual'
              ? '仅手动触发' : spec.trigger.interval ?? '—' },
          ] : []),
          ...(!historical ? [{
            key: 'next', label: '下次调度', children: executionTime(row.nextRun),
          }] : []),
          ...(!historical ? [{
            key: 'run', label: '当前或最近运行', children: <LatestRunLink run={row.latestRun} inline />,
          }] : []),
        ]} />
      </Card>
      {decoded && <PolicyConfiguration values={decoded.values} settings={decoded.settings} omitBasics layout="grid" />}
    </Flex>
  );
}

type Props = {
  /** 当前打开的策略 ID（来自 `/policies/:id` 的 splat）。 */
  id: string;
  filesystemNames?: Record<string, string>;
  /** 历史修订（来自 `/policies/:id/revisions/:revision`）；缺省为当前修订。 */
  revision?: string;
  policies: readonly TieringPolicy[];
  migrationAlerts: readonly MigrationAlert[];
  /** 关闭抽屉：回列表并保留列表筛选。 */
  onClose: () => void;
};

/**
 * 策略详情抽屉：列表页之上的 1000 详情，单「策略概览」页签。
 *
 * 当前修订随 SSE 静默刷新（策略/运行变更都会通知到本抽屉）；历史修订是快照，不订阅事件。
 * 关闭由调用方负责路由回列表，所以这里不自行 navigate。
 * 执行历史不再在抽屉内单设页签，统一从列表行「执行记录」进入 /runs 页面查看。
 */
export default function PolicyDetailDrawer({ id, revision, filesystemNames, policies, migrationAlerts, onClose }: Props) {
  const historical = revision !== undefined;
  const load = useCallback((signal: AbortSignal) => getPolicy(id, signal, revision, true), [id, revision]);
  const { state, refresh } = useInventory(load, load, { keepPrevious: true, queueRefresh: true });
  const [refreshKey, setRefreshKey] = useState(0);
  // SSE 刷新：详情与运行统计一起重读。
  const refreshAll = useCallback(() => {
    refresh();
    setRefreshKey((value) => value + 1);
  }, [refresh]);
  usePolicyEvents(refreshAll, id, !historical);
  const row = state.status === 'ready' ? state.data : undefined;
  const current = policies.find((policy) => policy.id === id);
  const filesystemName = row ? policyFilesystemLabel(filesystemNames, row.definition.spec.target.filesystem) : '';
  const [params] = useSearchParams();
  const navigate = useNavigate();

  const decoded = row ? readEditablePolicy(row.definition) : null;
  const previous = row ? BigInt(row.revisionExact) - 1n : 0n;
  const [revisionSearch, setRevisionSearch] = useState('');
  const revisionOptions = useMemo(() => historyRevisionOptions(row?.revisionExact ?? '1', revisionSearch),
    [row?.revisionExact, revisionSearch]);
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

  const hasLinks = Boolean(historical || previous > 0n);
  const actions = row && (hasLinks || !decoded) && (
    <Flex vertical gap={8} className="rbh-policy-detail-actions">
      {hasLinks && (
        <Flex gap={12} align="center" wrap>
          {historical && <Link to={`${policyDetailsPath(row.idExact)}${listQuery}`}>查看当前修订</Link>}
          {previous > 0n && (
            <Flex gap={8} align="center">
              <span>查看历史修订</span>
              <Select
                size="small"
                style={{ minWidth: 150 }}
                aria-label="历史修订"
                showSearch optionFilterProp="label"
                searchValue={revisionSearch} onSearch={setRevisionSearch}
                placeholder="选择或输入修订号"
                onChange={(revision: string) => {
                  setRevisionSearch('');
                  navigate(`${policyDetailsPath(row.idExact, revision)}${listQuery}`);
                }}
                options={revisionOptions}
              />
            </Flex>
          )}
        </Flex>
      )}
      {!decoded && <Alert showIcon type="info" message="此策略超出向导的可编辑范围，仅支持查看。" />}
    </Flex>
  );
  const notices = <>
    {!historical && <PolicyMigrationAlerts id={id} alerts={migrationAlerts} policies={policies}
      risks={current ? migrationRisks(current, policies) : []} />}
    {actions}
  </>;

  return (
    <RightDrawerDetail
      open
      width={1000}
      title={row?.definition.metadata.name ?? `策略 #${id}`}
      icon={<PartitionOutlined />}
      status={row && (
        <Tag color={row.definition.spec.enabled === false ? 'default' : 'success'}>
          {row.definition.spec.enabled === false ? '已停用' : '已启用'}
        </Tag>
      )}
      subTitle={row ? `策略 #${row.idExact} · 修订 ${row.revisionExact}` : `策略 #${id}`}
      onClose={onClose}
      activeKey="overview"
      onTabChange={() => {}}
      tabs={[
        { key: 'overview', label: '策略概览', children: row
          ? <div className="rbh-details"><Overview row={row} filesystemName={filesystemName} historical={historical}
            actions={notices} refreshKey={refreshKey} /></div> : fallback },
      ]}
    />
  );
}
