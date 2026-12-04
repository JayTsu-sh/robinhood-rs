import { EMPTY_TEXT } from '@/components/utils/symbols';
import { ClockCircleOutlined, PartitionOutlined } from '@ant-design/icons';
import { Link, useNavigate, useSearchParams } from '@umijs/max';
import { Alert, Button, Card, Descriptions, Flex, Select, Spin, Statistic, Tag, Tooltip, Typography } from 'antd';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { executionTime, ExecutionStatus, FileBytes, logicalBytes } from '@/components/ExecutionStatus';
import { PolicyConfiguration, PolicyMigrationDirection } from '@/components/PolicyConfiguration';
import { PolicyMigrationAlerts } from '@/components/PolicyMigrationAlerts';
import RightDrawerDetail from '@/components/RightDrawerDetail';
import { policyPoolPair, readEditablePolicy } from '@/domain/tieringPolicy';
import { migrationRisks } from '@/domain/migrationAlerts';
import { getRunStatistics, runDetailsPath } from '@/services/executions';
import { getPolicy, policyDetailsPath, type MigrationAlert, type PolicyRevision } from '@/services/policies';
import { policyFilesystemLabel } from '@/services/resourceManagement';
import { filesystemDetailsPath, type TieringPolicy } from '@/services/tiering';
import { requestError, useInventory } from '@/services/useInventory';
import { usePolicyEvents } from '@/services/usePolicyEvents';

/** 最近 50 个修订；更早版本通过输入精确修订号查找，始终限制分配量。 */
function historyRevisionOptions(revisionExact: string, selected: string, search: string) {
  const current = BigInt(revisionExact);
  const options: { value: string; label: string }[] = [];
  for (let revision = current; revision >= 1n && options.length < 50; revision -= 1n) {
    options.push({ value: revision.toString(), label: `修订 ${revision}` });
  }
  if (/^[1-9][0-9]*$/.test(search) && search.length <= revisionExact.length) {
    const requested = BigInt(search);
    if (requested <= current && !options.some(({ value }) => value === search)) {
      options.unshift({ value: search, label: `修订 ${search}` });
    }
  }
  if (!options.some(({ value }) => value === selected)) {
    options.unshift({ value: selected, label: `修订 ${selected}` });
  }
  return options;
}

function PolicyRunStatistics({ id, refreshKey }: { id: string; refreshKey: number }) {
  const load = useCallback((signal: AbortSignal) => getRunStatistics(signal, id), [id]);
  // keepPrevious + queueRefresh：SSE 连续通知时合并成一次刷新，不闪空统计。
  const { state } = useInventory(load, load, { keepPrevious: true, queueRefresh: true, refreshKey });
  const stats = state.status === 'ready' ? state.data : undefined;
  const items = [
    ['运行次数', stats?.total ?? EMPTY_TEXT],
    ['已完成文件数', stats?.completedObjects ?? EMPTY_TEXT],
    ['处理失败', stats?.failedObjects ?? EMPTY_TEXT],
    ['已完成文件大小', logicalBytes(stats?.completedLogicalBytes ?? null)],
  ] as const;
  return <div className="rbh-policy-history-metrics">{items.map(([title, value]) =>
    <Statistic key={title} title={title} value={value}
      formatter={title === '已完成文件大小' ? () => <FileBytes value={stats?.completedLogicalBytes ?? null} /> : undefined} />,
  )}</div>;
}

function RunOverview({ row, historical, refreshKey }: { row: PolicyRevision; historical: boolean; refreshKey: number }) {
  if (historical) return <Alert type="info" showIcon message="历史修订不包含运行快照，请查看当前修订的运行概览。" />;
  const run = row.latestRun;
  return <section className="rbh-policy-run-overview" aria-labelledby="policy-run-information">
      <div className="rbh-policy-run-summary">
      <div className="rbh-policy-run-summary-header">
      <h2 id="policy-run-information">运行汇总</h2>
      <dl className="rbh-policy-run-information">
        <div><dt>最近一次运行{run && <ExecutionStatus plain state={run.state} reason={run.reason} hasPendingOperations={run.hasPendingOperations} />}</dt><dd>{run ?
          <Tooltip title={`执行记录#${run.id}`}><Link to={runDetailsPath(run.id)}>查看记录</Link></Tooltip>
        : '暂无运行记录'}</dd></div>
        <div><dt><ClockCircleOutlined aria-hidden /> 下次调度：</dt><dd>{executionTime(row.nextRun)}</dd></div>
      </dl>
      </div>
      <PolicyRunStatistics id={row.idExact} refreshKey={refreshKey} />
      </div>
  </section>;
}

/** 配置分组完整保留策略字段，不混入当前运行状态。 */
function Configuration({ row, filesystemName, actions }: {
  row: PolicyRevision; filesystemName: string; actions?: ReactNode;
}) {
  const { metadata, spec } = row.definition;
  const pair = policyPoolPair(row.definition);
  const decoded = readEditablePolicy(row.definition);
  if (decoded) return <div className="rbh-policy-configuration">
    {actions}
    <PolicyConfiguration values={decoded.values} settings={decoded.settings} layout="detail" basicItems={[
      { label: '策略名称', value: metadata.name },
      { label: '文件系统', value: <Link to={filesystemDetailsPath(spec.target.filesystem)}>{filesystemName}</Link> },
      { label: '源池 → 目标池', value: pair && `${pair.sourcePool} → ${pair.targetPool}` },
      { label: '描述', value: metadata.description || EMPTY_TEXT },
      { label: '策略 ID', value: row.idExact },
    ]} />
  </div>;
  return (
    <Flex vertical gap={16}>
      {actions}
      <Card className="rbh-card" title="策略信息">
        <Descriptions column={{ xs: 1, md: 2 }} items={[
          { key: 'name', label: '策略名称', children: metadata.name },
          { key: 'id', label: '策略 ID', children: row.idExact },
          { key: 'description', label: '描述', children: metadata.description || EMPTY_TEXT },
          { key: 'filesystem', label: '文件系统', children: <Link to={filesystemDetailsPath(spec.target.filesystem)}>{filesystemName}</Link> },
          { key: 'pools', label: '迁移方向', children: pair && <PolicyMigrationDirection {...pair} /> },
          // 可编辑策略的目录范围与启动方式交给下面的「策略配置」展示，这里不重复。
          ...([
            { key: 'root', label: '起始目录', children: spec.target.directoryScope?.root ?? '未限定目录' },
            { key: 'recursive', label: '包含子目录', children: spec.target.directoryScope?.recursive === false ? '否' : '是' },
            ...(spec.target.directoryScope?.recursive === false ? [] : [{ key: 'excluded', label: '排除子目录', children: spec.target.directoryScope?.excludedSubtrees?.join('、') || '无' }]),
            { key: 'interval', label: '启动方式', children: spec.trigger.type === 'manual'
              ? '仅手动触发' : spec.trigger.interval ?? EMPTY_TEXT },
          ]),
        ]} />
      </Card>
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
 * 策略详情抽屉：运行概览与策略配置分组展示。
 *
 * 当前修订随 SSE 静默刷新（策略/运行变更都会通知到本抽屉）；历史修订是快照，不订阅事件。
 * 关闭由调用方负责路由回列表，所以这里不自行 navigate。
 * 执行历史不再在抽屉内单设页签，统一从列表行「执行记录」进入 /runs 页面查看。
 */
export default function PolicyDetailDrawer({ id, revision, filesystemNames, policies, migrationAlerts, onClose }: Props) {
  const historical = revision !== undefined;
  // The backend accepts zero-padded u64 paths; strip only leading zeros,
  // without converting through Number and losing 64-bit precision.
  const expectedId = /^[0-9]+$/.test(id) ? id.replace(/^0+(?=[0-9])/, '') : id;
  const load = useCallback(async (signal: AbortSignal) => {
    const policy = await getPolicy(id, signal, revision, true);
    if (policy.idExact !== expectedId) throw new Error('策略响应 ID 不匹配');
    return policy;
  }, [id, revision, expectedId]);
  const { state, refresh } = useInventory(load, load, { keepPrevious: true, queueRefresh: true });
  // Supplementary discovery has its own lifetime; a slow current endpoint
  // must never delay a historical snapshot or its error response.
  const loadLatest = useCallback(async (signal: AbortSignal) => {
    try {
      const policy = historical ? await getPolicy(id, signal) : undefined;
      if (policy && policy.idExact !== expectedId) throw new Error('策略响应 ID 不匹配');
      return { id, historical, policy, error: undefined };
    } catch (error) {
      if (signal.aborted) throw error;
      return { id, historical, policy: undefined, error: requestError(error) };
    }
  }, [id, historical, expectedId]);
  const { state: latestState, refresh: refreshLatest } = useInventory(loadLatest);
  const latest = latestState.status === 'ready' && latestState.data.id === id
    && latestState.data.historical === historical ? latestState.data : undefined;
  const latestPolicy = historical ? latest?.policy : undefined;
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
  const [revisionSearch, setRevisionSearch] = useState('');
  const [revisionOpen, setRevisionOpen] = useState(false);
  const latestRevision = latestPolicy?.revisionExact ?? row?.revisionExact ?? '1';
  const revisionOptions = useMemo(() => historyRevisionOptions(latestRevision, row?.revisionExact ?? '1', revisionSearch),
    [latestRevision, row?.revisionExact, revisionSearch]);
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

  const actions = row && !decoded
    ? <Alert showIcon type="info" message="此策略超出向导的可编辑范围，仅支持查看。" /> : null;
  const revisionSelector = row && (
    <span className="rbh-policy-revision-selector">
      <span>策略 #{row.idExact} · </span>
      <span className="rbh-policy-revision-control">
        <svg className="rbh-policy-version-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
          <path d="M3.1 7.1 11.2 2.8a1.7 1.7 0 0 1 1.6 0l8.1 4.3a1 1 0 0 1 0 1.8l-8.1 4.3a1.7 1.7 0 0 1-1.6 0L3.1 8.9a1 1 0 0 1 0-1.8Z" />
          <path d="m4.3 11.2-1.2.7a1 1 0 0 0 0 1.8l8.1 4.3a1.7 1.7 0 0 0 1.6 0l8.1-4.3a1 1 0 0 0 0-1.8l-1.2-.7" />
          <path d="m4.3 16-1.2.7a1 1 0 0 0 0 1.8l8.1 4.3a1.7 1.7 0 0 0 1.6 0l8.1-4.3a1 1 0 0 0 0-1.8l-1.2-.7" />
        </svg><Select
        size="small"
        variant="borderless"
        className="rbh-policy-revision-select"
        style={{ width: `${Math.max(row.revisionExact.length, 1) + 2.5}em`, minWidth: 0 }}
        aria-label="历史修订"
        popupMatchSelectWidth={Math.max(160, ...revisionOptions.map(({ label }) => label.length * 14 + 32))}
        styles={{ popup: { root: { maxWidth: 'calc(100vw - 16px)' } } }}
        classNames={{ popup: { root: 'rbh-policy-revision-popup' } }}
        open={revisionOpen}
        onOpenChange={(open) => { if (!open) setRevisionOpen(false); }}
        suffixIcon={null}
        value={row.revisionExact}
        showSearch optionFilterProp="label"
        searchValue={revisionSearch} onSearch={setRevisionSearch}
        onChange={(nextRevision: string) => {
          setRevisionSearch('');
          setRevisionOpen(false);
          navigate(`${policyDetailsPath(row.idExact, nextRevision)}${listQuery}`);
        }}
        options={revisionOptions}
      />
        <button type="button" className="rbh-policy-revision-toggle" aria-label="切换修订"
          aria-haspopup="listbox" aria-expanded={revisionOpen}
          onMouseDown={(event) => { event.preventDefault(); event.stopPropagation(); }}
          onClick={(event) => { event.stopPropagation(); setRevisionOpen((open) => !open); }}>
          切换其他修订
        </button>
      </span>
      {historical && latestPolicy && <Link style={{ marginLeft: 8 }} to={`${policyDetailsPath(row.idExact)}${listQuery}`}>查看当前修订</Link>}
    </span>
  );
  const notices = <>
    {historical && row && !latest && <Typography.Text type="secondary" role="status">正在读取当前修订</Typography.Text>}
    {historical && row && latest && latest.error !== undefined && <Alert type="warning" showIcon
      message="当前修订暂不可用，正在显示历史快照"
      action={<Button onClick={refreshLatest}>重试</Button>} />}
    {!historical && <PolicyMigrationAlerts id={id} alerts={migrationAlerts} policies={policies}
      risks={current ? migrationRisks(current, policies) : []} />}
    {actions}
  </>;

  return (
    <RightDrawerDetail
      open
      width={800}
      title={row?.definition.metadata.name ?? `策略 #${id}`}
      icon={<PartitionOutlined />}
      status={row && (
        <Tag color={row.definition.spec.enabled === false ? 'default' : 'success'}>
          {row.definition.spec.enabled === false ? '已停用' : '已启用'}
        </Tag>
      )}
      subTitle={revisionSelector ?? `策略 #${id}`}
      onClose={onClose}
      drawerProps={{ className: 'rbh-drawer-detail rbh-policy-detail' }}
    >
      {row ? <div className="rbh-policy-detail-sections">
        <RunOverview row={row} historical={historical} refreshKey={refreshKey} />
        <section className="rbh-policy-configuration-group" aria-labelledby="policy-configuration-heading">
          <h2 id="policy-configuration-heading">策略配置</h2>
          <div className="rbh-details"><Configuration row={row} filesystemName={filesystemName} actions={notices} /></div>
        </section>
      </div> : fallback}
    </RightDrawerDetail>
  );
}
