import { RedoOutlined } from '@ant-design/icons';
import { ProTable, type ProColumns } from '@ant-design/pro-components';
import { Link, useNavigate, useSearchParams } from '@umijs/max';
import { Button, Card, Flex, Input, Typography } from 'antd';
import { useCallback, useMemo, useState } from 'react';
import CursorResults from '@/components/CursorResults';
import NoData from '@/components/Display/NoData';
import { ExecutionStatus, executionElapsed, executionMode, executionTime, executionTrigger, logicalBytes, runStateOptions } from '@/components/ExecutionStatus';
import { executionFilters, listRuns, runDetailsPath, type RunFilters, type RunHistory } from '@/services/executions';
import { policyDetailsPath } from '@/services/policies';

/** 列筛选由服务端执行：把选中的状态/模式写回 URL，游标分页随之回到第 1 页。 */
type ColumnFilters = {
  state?: string;
  activationMode?: string;
  onFilter: (key: 'state' | 'activationMode', value?: string) => void;
};

const columns = (detailQuery: string, active: ColumnFilters): ProColumns<RunHistory>[] => [
  { title: '运行 ID', width: 100, render: (_, row) => (
    <Link to={`${runDetailsPath(row.idExact)}${detailQuery ? `?${detailQuery}` : ''}`}>#{row.idExact}</Link>
  ) },
  { title: '执行时的策略', width: 260, render: (_, row) => (
    <Link to={policyDetailsPath(row.policyIdExact, row.revisionExact)}>
      {row.policyName ?? `策略 #${row.policyIdExact}`} · 修订 {row.revisionExact}
    </Link>
  ) },
  {
    title: '触发 / 模式', key: 'activationMode', width: 140,
    filters: [{ text: '仅评估', value: 'preview' }, { text: '正式执行', value: 'enforced' }],
    filteredValue: active.activationMode ? [active.activationMode] : null,
    // 本地不再删行：过滤条件交给后端，避免与游标分页的数据集不一致。
    onFilter: () => true,
    render: (_, row) => (
      <Flex vertical gap={4}>
        <span>{executionTrigger(row)}</span>
        <Typography.Text type="secondary">{executionMode(row.activationMode)}</Typography.Text>
      </Flex>
    ),
  },
  {
    title: '调度状态', key: 'state', width: 150,
    filters: runStateOptions.map(({ value, label }) => ({ text: label, value })),
    filteredValue: active.state ? [active.state] : null,
    onFilter: () => true,
    render: (_, row) => <ExecutionStatus state={row.state} />,
  },
  { title: '开始 / 派发结束', width: 200, render: (_, row) => (
    <Flex vertical gap={4}>
      <span>{executionTime(row.startedAt)}</span>
      <Typography.Text type="secondary">{executionTime(row.finishedAt)}</Typography.Text>
    </Flex>
  ) },
  { title: '派发耗时', width: 110, render: (_, row) => executionElapsed(row.startedAt, row.finishedAt) },
  { title: '候选数 / 估算逻辑量', width: 215, render: (_, row) => (
    <Flex vertical gap={4}>
      <span>{row.candidateCount?.toLocaleString('zh-CN') ?? '—'}</span>
      <Typography.Text type="secondary">{logicalBytes(row.estimatedBytesExact)}</Typography.Text>
    </Flex>
  ) },
  { title: '完成 / 异常 / 待核对', width: 160, render: (_, { operationResults }) => {
    if (!operationResults) return '—';
    const { byState, pendingCount } = operationResults;
    const counts = [byState.completed ?? 0, (byState.failed ?? 0) + (byState.deferred ?? 0) + (byState.unknown ?? 0), pendingCount];
    return counts.map((count) => count.toLocaleString('zh-CN')).join(' / ');
  } },
  { title: '完成逻辑量', width: 170, render: (_, { operationResults }) => logicalBytes(operationResults?.completedLogicalBytes ?? null) },
];

function RunFilterForm({
  filter, policyId, apply, inline = false, refresh,
}: {
  filter: RunFilters;
  policyId?: string;
  apply: (filter: RunFilters) => void;
  /** 列表页：字段与查询/重置同排，去掉卡片内的纵向堆叠 */
  inline?: boolean;
  /** 列表页刷新入口：放在「查询」右侧，统计与列表一起刷新并回第 1 页。 */
  refresh?: () => void;
}) {
  const [values, setValues] = useState(filter);
  const hasFilter = (input: RunFilters) => Boolean(input.runId || input.state || input.activationMode || input.policyName ||
    (policyId === undefined && input.policyId));
  return (
    <form className={inline ? 'rbh-filter-form rbh-filter-inline' : 'rbh-filter-form'} onSubmit={(event) => {
      event.preventDefault();
      apply(values);
    }}>
      <div className="rbh-filter-grid">
        {!policyId && <>
          <label className="rbh-filter-item">策略 ID<Input value={values.policyId ?? ''} inputMode="numeric"
            pattern="[1-9][0-9]*" maxLength={20} onChange={(event) => setValues({ ...values, policyId: event.target.value })} /></label>
          <label className="rbh-filter-item">执行时的策略名称<Input value={values.policyName ?? ''} maxLength={255}
            onChange={(event) => setValues({ ...values, policyName: event.target.value })} /></label>
        </>}
        <label className="rbh-filter-item">运行 ID<Input value={values.runId ?? ''} inputMode="numeric"
          pattern="[1-9][0-9]*" maxLength={20} onChange={(event) => setValues({ ...values, runId: event.target.value })} /></label>
      </div>
      <div className="rbh-filter-actions">
        <Button type="primary" htmlType="submit">查询</Button>
        {refresh && (
          <Button
            className="rbh-table-refresh"
            aria-label="刷新"
            icon={<RedoOutlined aria-hidden />}
            onClick={refresh}
          />
        )}
        <Button disabled={!hasFilter(filter) && !hasFilter(values)}
          onClick={() => { setValues({}); apply({}); }}>重置筛选</Button>
      </div>
    </form>
  );
}

export default function RunHistoryTable({ policyId, variant = 'card', refreshKey, resetKey, refresh }: {
  policyId?: string;
  /** card：详情页沿用卡片外壳；plain：列表页去卡片，筛选条与刷新同排 */
  variant?: 'card' | 'plain';
  /** 当前页补偿刷新信号：重读当前游标页，保留游标栈与页码（详情变更、关闭抽屉）。 */
  refreshKey?: number;
  /** 显式查询/工具栏刷新信号：清空游标栈回到第 1 页；card 变体不接受该信号。 */
  resetKey?: number;
  /** 列表页刷新入口：由 /runs 注入，渲染在「查询」右侧。 */
  refresh?: () => void;
}) {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [sequence, setSequence] = useState(0);
  const policy = policyId ?? params.get('policyId');
  const policyName = policyId === undefined ? params.get('policyName') : null;
  const runId = params.get('runId');
  const state = params.get('runState');
  const activationMode = params.get('activationMode');
  const filter = useMemo<RunFilters>(() => ({
    policyId: policy ?? undefined, policyName: policyName ?? undefined,
    runId: runId ?? undefined, state: state ?? undefined, activationMode: activationMode ?? undefined,
  }), [policy, policyName, runId, state, activationMode]);
  const load = useCallback((cursor: string | undefined, signal: AbortSignal) => listRuns(filter, cursor, signal), [filter]);
  const filterKey = JSON.stringify(filter);
  // 运行详情的链接带上当前列表筛选，关闭抽屉回到 /runs 后列表保持同一筛选（如 policyId）。
  const detailQuery = useMemo(() => {
    const next = new URLSearchParams();
    if (policy) next.set('policyId', policy);
    if (policyName) next.set('policyName', policyName);
    if (runId) next.set('runId', runId);
    if (state) next.set('runState', state);
    if (activationMode) next.set('activationMode', activationMode);
    return next.toString();
  }, [policy, policyName, runId, state, activationMode]);
  const tableColumns = columns(detailQuery, {
    state: filter.state,
    activationMode: filter.activationMode,
    onFilter: (key, value) => apply({ ...filter, [key]: value }),
  });

  function apply(values: RunFilters) {
    setParams(executionFilters(params, {
      policyId: policyId === undefined ? values.policyId : undefined,
      policyName: values.policyName, runId: values.runId, runState: values.state, activationMode: values.activationMode,
    }));
    setSequence((value) => value + 1);
  }

  const activeFilter = filter.policyName || filter.runId || filter.state || filter.activationMode || (filter.policyId && !policyId);
  const results = (
    <CursorResults key={`${filterKey}/${sequence}`} load={load}
      refreshKey={refreshKey} resetKey={variant === 'plain' ? resetKey : undefined}
      refreshable={variant === 'card'}>
      {(rows) => <ProTable columns={tableColumns} rowKey="idExact" dataSource={rows} search={false}
        options={false} toolBarRender={false} pagination={false} scroll={{ x: 1490 }}
        onChange={(_, tableFilters) => {
          const nextState = tableFilters.state?.[0] == null ? undefined : String(tableFilters.state[0]);
          const nextMode = tableFilters.activationMode?.[0] == null ? undefined : String(tableFilters.activationMode[0]);
          if (nextState !== filter.state) apply({ ...filter, state: nextState });
          else if (nextMode !== filter.activationMode) apply({ ...filter, activationMode: nextMode });
        }}
        onRow={variant === 'plain' ? (row) => ({
          onClick: (event) => {
            // 行内链接、按钮、下拉与分页保持各自语义，不触发整行导航。
            const target = event.target as HTMLElement;
            if (target.closest('a, button, input, select, textarea, [role="button"], .ant-dropdown-trigger, .ant-select, .ant-pagination')) return;
            navigate(`${runDetailsPath(row.idExact)}${detailQuery ? `?${detailQuery}` : ''}`);
          },
        }) : undefined}
        locale={{
          emptyText: <NoData description={activeFilter ? '没有符合筛选条件的运行' : '暂无执行记录'} />,
        }} />}
    </CursorResults>
  );

  if (variant === 'plain') {
    return (
      <div className={`rbh-table-panel rbh-runs-table${variant === 'plain' ? ' rbh-runs-table-plain' : ''}`}>
        <div className="rbh-runs-toolbar">
          <RunFilterForm key={filterKey} filter={filter} policyId={policyId} apply={apply} inline refresh={refresh} />
        </div>
        {results}
      </div>
    );
  }

  return (
    <>
      <Card className="rbh-card" title="筛选条件">
        <RunFilterForm key={filterKey} filter={filter} policyId={policyId} apply={apply} />
      </Card>
      <Card className="rbh-card rbh-table-card rbh-runs-table" title="运行列表">
        {results}
      </Card>
    </>
  );
}
