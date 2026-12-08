import { EMPTY_TEXT } from '@/components/utils/symbols';
import { RedoOutlined } from '@ant-design/icons';
import { ProTable, type ProColumns } from '@ant-design/pro-components';
import { Link, useNavigate, useSearchParams } from '@umijs/max';
import { Button, Card, Flex, Grid, Input, Popover, Tooltip, Typography } from 'antd';
import { useCallback, useEffect, useMemo, useState } from 'react';
import RunPageResults from '@/components/RunPageResults';
import NoData from '@/components/Display/NoData';
import StatisticFilterTag, { ToolbarFilterTags } from '@/components/StatisticFilterTag';
import { ExecutionStatus, FileBytes, executionMode, executionTime, executionTrigger, runEndLabel, runStateOptions } from '@/components/ExecutionStatus';
import { RunResultCounts } from '@/components/RunResults';
import { executionFilters, listRunPage, parseRunGroup, runGroupLabels, runDetailsPath, type RunFilters, type RunHistory } from '@/services/executions';
import { policyDetailsPath } from '@/services/policies';

/** 列筛选由服务端执行：把选中的状态/模式写回 URL，游标分页随之回到第 1 页。 */
type ColumnFilters = {
  state?: string;
  activationMode?: string;
  onFilter: (key: 'state' | 'activationMode', value?: string) => void;
};

const runDetailUrl = (id: string, detailQuery: string) =>
  `${runDetailsPath(id)}${detailQuery ? `?${detailQuery}` : ''}`;

function PolicyRevisionLink({ row, compact }: { row: RunHistory; compact: boolean }) {
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const [nameClipped, setNameClipped] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  useEffect(() => {
    if (!tooltipOpen && !previewOpen) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setTooltipOpen(false);
        setPreviewOpen(false);
      }
    };
    window.addEventListener('keydown', dismiss);
    return () => window.removeEventListener('keydown', dismiss);
  }, [tooltipOpen, previewOpen]);
  useEffect(() => {
    if (!compact || !nameClipped) setPreviewOpen(false);
  }, [compact, nameClipped]);

  const policyName = row.policyName ?? `策略 #${row.policyIdExact}`;
  const revision = `修订 ${row.revisionExact}`;
  const label = `${policyName} · ${revision}`;
  return (
    <>
      <Tooltip title={`${label}（点击查看修订版策略详情）`} trigger={['hover', 'focus']} open={tooltipOpen} onOpenChange={setTooltipOpen}>
        <Link aria-label={label}
          style={{ display: 'inline-block', maxWidth: compact ? 72 : 228, overflowWrap: 'anywhere' }}
          to={policyDetailsPath(row.policyIdExact, row.revisionExact)}
        >
          {compact ? <>
            <Typography.Paragraph ellipsis={{ rows: 2, onEllipsis: setNameClipped }}
              style={{ marginBottom: 0, color: 'inherit', overflowWrap: 'anywhere' }}
            >{policyName}</Typography.Paragraph>
            <span style={{ display: 'block' }}>{revision}</span>
          </> : label}
        </Link>
      </Tooltip>
      {compact && nameClipped && (
        <div>
          <Popover trigger="click" placement="bottomLeft" open={previewOpen} onOpenChange={setPreviewOpen}
            content={<div style={{ maxWidth: 'min(260px, calc(100vw - 48px))', overflowWrap: 'anywhere' }}>{policyName}</div>}
          >
            <Button type="link" size="small" style={{ paddingInline: 0 }}
              aria-label="查看策略全名" aria-expanded={previewOpen}
            >全名</Button>
          </Popover>
        </div>
      )}
    </>
  );
}

const columns = (detailQuery: string, active: ColumnFilters, compact: boolean): ProColumns<RunHistory>[] => [
  { title: 'ID', width: compact ? 80 : 96,
    onCell: () => ({ style: { cursor: 'text' }, onClick: (event) => event.stopPropagation() }),
    render: (_, row) => (
      <span style={{ display: 'inline-block', maxWidth: '100%', overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' }}>
        {row.idExact}
      </span>
    ) },
  { title: '修订版策略', width: compact ? 96 : 260, render: (_, row) => <PolicyRevisionLink row={row} compact={compact} /> },
  { title: '操作', key: 'actions', width: compact ? 64 : 90, render: (_, row) => (
    <Link aria-label={`运行 ${row.idExact} 详情`} to={runDetailUrl(row.idExact, detailQuery)}>详情</Link>
  ) },
  {
    title: '触发 / 模式', key: 'activationMode', width: 140,
    filters: [{ text: '只评估', value: 'preview' }, { text: '实际迁移或执行', value: 'enforced' }],
    filterMultiple: false,
    filteredValue: active.activationMode ? [active.activationMode] : null,
    // 本地不再删行：过滤条件交给后端，避免与游标分页的数据集不一致。
    onFilter: () => true,
    render: (_, row) => (
      <Flex vertical gap={4}>
        <span>{executionTrigger(row)}</span>
        <Typography.Text type="secondary">{executionMode(row.activationMode, row.isPoolMigration)}</Typography.Text>
      </Flex>
    ),
  },
  {
    title: '运行状态', key: 'state', width: 165,
    filters: runStateOptions.map(({ value, label }) => ({ text: label, value })),
    filteredValue: active.state ? [active.state] : null,
    onFilter: () => true,
    render: (_, row) => (
      <Flex vertical gap={4} align="start">
        <ExecutionStatus state={row.state} reason={row.reason} hasPendingOperations={row.hasPendingOperations}
          isPoolMigration={row.isPoolMigration} />
        {row.state === 'running' && row.reason === 'migration_reconciliation_pending' && (
          <Typography.Text type="secondary">已停止安排新迁移</Typography.Text>
        )}
      </Flex>
    ),
  },
  { title: '时间', width: 265, render: (_, row) => (
    <Flex vertical gap={4}>
      {row.startedAt && <span>评估完成 {executionTime(row.startedAt)}</span>}
      {row.finishedAt && (row.state !== 'previewed' || !row.startedAt) && (
        <Typography.Text type="secondary">{runEndLabel(row)} {executionTime(row.finishedAt)}</Typography.Text>
      )}
      {!row.startedAt && !row.finishedAt && <span>已排队 {executionTime(row.createdAt)}</span>}
    </Flex>
  ) },
  { title: '评估结果', width: 200, render: (_, row) => row.candidateCount == null ? EMPTY_TEXT : (
    <Flex vertical gap={4}>
      <span>符合{row.isPoolMigration ? '迁移' : ''}规则 {row.candidateCount.toLocaleString('zh-CN')} 个</span>
      <Typography.Text type="secondary">总大小 <FileBytes value={row.estimatedBytesExact} /></Typography.Text>
    </Flex>
  ) },
  { title: '文件结果', width: 250, render: (_, row) => {
    if (row.state === 'previewed') return row.isPoolMigration ? '只评估，未移动文件' : '只评估，未执行操作';
    if (!row.operationResults?.matchedCount) return EMPTY_TEXT;
    const { operationResults, isPoolMigration } = row;
    return (
      <Flex gap={4} vertical>
        <RunResultCounts results={operationResults} isPoolMigration={isPoolMigration} />
        {(operationResults.byState.completed ?? 0) > 0 && (
          <Typography.Text type="secondary">已{isPoolMigration ? '迁移' : '完成'}文件总大小{' '}
            <FileBytes value={operationResults.completedLogicalBytes} />
          </Typography.Text>
        )}
      </Flex>
    );
  } },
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
  const hasFilter = (input: RunFilters) => Boolean(input.group || input.runId || input.state || input.activationMode || input.policyName ||
    (policyId === undefined && input.policyId));
  return (
    <form className={inline ? 'rbh-filter-form rbh-filter-inline' : 'rbh-filter-form'} onSubmit={(event) => {
      event.preventDefault();
      apply(values);
    }}>
      <div className="rbh-filter-grid">
        <label className="rbh-filter-item"><Input aria-label="策略名称或修订版本" value={values.policyName ?? ''} maxLength={255}
          placeholder="搜索策略名称或修订版本" allowClear
          onChange={(event) => setValues({ ...values, policyName: event.target.value })} /></label>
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
  const screens = Grid.useBreakpoint();
  const navigate = useNavigate();
  const [sequence, setSequence] = useState(0);
  const policy = policyId ?? params.get('policyId');
  const policyName = params.get('policyName');
  const runId = params.get('runId');
  const group = parseRunGroup(params.get('runGroup'));
  const state = params.get('runState');
  const requestedMode = params.get('activationMode');
  const activationMode = requestedMode === 'preview' || requestedMode === 'enforced' ? requestedMode : null;
  const filter = useMemo<RunFilters>(() => ({
    group, policyId: policy ?? undefined, policyName: policyName ?? undefined,
    runId: runId ?? undefined, state: state ?? undefined, activationMode: activationMode ?? undefined,
  }), [policy, policyName, runId, state, activationMode, group]);
  const load = useCallback((page: number, signal: AbortSignal, paginationToken?: string) => listRunPage(filter, page, signal, paginationToken), [filter]);
  const filterKey = JSON.stringify(filter);
  // 运行详情的链接带上当前列表筛选，关闭抽屉回到 /runs 后列表保持同一筛选（如 policyId）。
  const detailQuery = useMemo(() => {
    const next = new URLSearchParams();
    if (policy) next.set('policyId', policy);
    if (policyName) next.set('policyName', policyName);
    if (runId) next.set('runId', runId);
    if (group) next.set('runGroup', group);
    if (state) next.set('runState', state);
    if (activationMode) next.set('activationMode', activationMode);
    return next.toString();
  }, [policy, policyName, runId, state, activationMode, group]);
  const tableColumns = columns(detailQuery, {
    state: filter.state,
    activationMode: filter.activationMode,
    onFilter: (key, value) => apply({ ...filter, [key]: value }),
  }, screens.xs === true);
  const tableWidth = tableColumns.reduce((sum, column) => sum + (typeof column.width === 'number' ? column.width : 0), 0);

  function apply(values: RunFilters) {
    setParams(executionFilters(params, {
      policyId: policyId ?? values.policyId,
      runGroup: values.group, policyName: values.policyName, runId: values.runId, runState: values.state, activationMode: values.activationMode,
    }));
    setSequence((value) => value + 1);
  }

  const activeFilter = filter.group || filter.policyName || filter.runId || filter.state || filter.activationMode || (filter.policyId && !policyId);
  const results = (
    <RunPageResults key={`${filterKey}/${sequence}`} load={load} refreshable={variant === 'card'}
      refreshKey={refreshKey} resetKey={variant === 'plain' ? resetKey : undefined}>
      {(rows) => <ProTable columns={tableColumns} rowKey="idExact" dataSource={rows} search={false}
        options={false} headerTitle={false} toolBarRender={variant === 'plain' ? () => [
          filter.group && <ToolbarFilterTags key="statistic-filter"><StatisticFilterTag label={runGroupLabels[filter.group]}
            onClear={() => apply({ ...filter, group: undefined })} /></ToolbarFilterTags>,
          <div key="search" className="rbh-runs-toolbar">
            <RunFilterForm key={filterKey} filter={filter} policyId={policyId} apply={apply} inline refresh={refresh} />
          </div>,
        ] : false} pagination={false} scroll={{ x: tableWidth }}
        onChange={(_, tableFilters) => {
          const nextState = tableFilters.state?.[0] == null ? undefined : String(tableFilters.state[0]);
          const nextMode = tableFilters.activationMode?.[0] == null ? undefined : String(tableFilters.activationMode[0]);
          if (nextState !== filter.state) {
            const incompatibleGroup = nextState && (
              (filter.group === 'paused' && nextState !== 'paused')
              || (filter.group === 'running' && nextState !== 'running')
              || (filter.group === 'ended' && ['queued', 'running', 'paused'].includes(nextState))
            );
            apply({ ...filter, state: nextState, group: incompatibleGroup ? undefined : filter.group });
          }
          else if (nextMode !== filter.activationMode) apply({ ...filter, activationMode: nextMode });
        }}
        onRow={variant === 'plain' ? (row) => ({
          onClick: (event) => {
            // 浮层经 React portal 冒泡的点击，以及行内交互，都不触发整行导航。
            const target = event.target;
            if (!(target instanceof Element) || !event.currentTarget.contains(target)) return;
            if (target.closest('a, button, input, select, textarea, [role="button"], .ant-dropdown-trigger, .ant-select, .ant-pagination')) return;
            navigate(runDetailUrl(row.idExact, detailQuery));
          },
        }) : undefined}
        locale={{
          emptyText: <NoData description={activeFilter ? '没有符合筛选条件的运行' : '暂无执行记录'} />,
        }} />}
    </RunPageResults>
  );

  if (variant === 'plain') {
    return (
      <div className={`rbh-table-panel rbh-runs-table${variant === 'plain' ? ' rbh-runs-table-plain' : ''}`}>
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
