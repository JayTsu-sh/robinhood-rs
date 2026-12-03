import { EMPTY_TEXT } from '@/components/utils/symbols';
import { Alert, Button, Card, Descriptions, Flex, Spin, Table, Typography } from 'antd';
import { useCallback, type ReactNode } from 'react';
import { ExecutionStatus, FileBytes, operationStateLabel, operationStateOptions } from '@/components/ExecutionStatus';
import { DirectoryScopeResults } from '@/components/PolicyPreviewResult';
import {
  runReportUrl, summarizeOperations, type OperationFilters, type OperationResults, type RunDetail,
} from '@/services/executions';
import { useInventory } from '@/services/useInventory';

const fileReasons: Record<string, string> = {
  source_pool_changed: '文件已不在源池',
  source_generation_changed: '文件在处理期间发生变化',
  source_access_time_changed: '文件的访问时间已变化',
  indexed_link_paths_changed: '文件链接与记录的路径不一致',
  target_pool_free_space_below_minimum: '目标池空闲空间不足',
  target_pool_capacity_unavailable: '暂时无法查看目标池的空闲空间',
  target_pool_has_insufficient_osts: '目标池的 OST 数不足',
  unresolved_operation: '此文件上一次操作的结果仍待确认',
  migration_max_file_bytes: '文件大小超过上限',
  migration_deadline_elapsed: '已到本轮迁移时间上限',
  migration_deadline_pending: '迁移超时，正在确认结果',
  migration_reconcile_pending: '正在确认迁移结果',
  migration_layout_unresolved: '暂时无法确认文件所在池',
  catalog_layout_pending: '正在更新文件的存储池记录',
  swap_not_observed_in_source_pool: '检查后确认文件仍在源池',
  fid_missing: '找不到这个文件',
  admission_window_closed: '当前不在允许执行的时间内',
  policy_run_budget: '已达到本轮上限',
  policy_revision_inactive: '本轮使用的策略版本已停用或被替换',
};

export function fileResultReason(reason: string | null) {
  return reason ? fileReasons[reason.split(':', 1)[0]] ?? reason : EMPTY_TEXT;
}

export function pendingFileCounts(byState?: OperationResults['byState']) {
  return {
    processing: (byState?.submitting ?? 0) + (byState?.submitted ?? 0),
    unconfirmed: byState?.unknown ?? 0,
  };
}

export function RunResultCounts({ results: { byState }, isPoolMigration }: {
  results: OperationResults; isPoolMigration?: boolean;
}) {
  const { processing, unconfirmed } = pendingFileCounts(byState);
  const counts = [
    { state: 'completed', count: byState.completed ?? 0 },
    { state: 'failed', count: byState.failed ?? 0 },
    { state: 'deferred', count: byState.deferred ?? 0 },
    { state: 'submitting', count: processing },
    { state: 'unknown', count: unconfirmed },
  ];
  return (
    <Flex gap={8} wrap aria-label="文件结果">
      {counts.filter(({ state, count }) => state === 'completed' || count > 0).map(({ state, count }) => (
        <span key={state}>{operationStateLabel(state, isPoolMigration)} {count.toLocaleString('zh-CN')} 个</span>
      ))}
    </Flex>
  );
}

export function OperationStateCounts({ counts, isPoolMigration }: {
  counts: Record<string, number>; isPoolMigration?: boolean;
}) {
  return (
    <Flex gap={12} wrap aria-label="操作状态分布">
      {operationStateOptions(isPoolMigration).filter(({ value }) => counts[value] > 0).map(({ value }) => (
        <span key={value}><ExecutionStatus state={value} operation isPoolMigration={isPoolMigration} />{counts[value].toLocaleString('zh-CN')}</span>
      ))}
    </Flex>
  );
}

export function OperationTotals({ results, isPoolMigration }: { results: OperationResults; isPoolMigration?: boolean }) {
  return (
    <Descriptions column={{ xs: 1, md: 3 }} size="small" items={[
      { key: 'total', label: '文件结果数', children: results.matchedCount.toLocaleString('zh-CN') },
      { key: 'completed', label: isPoolMigration ? '已迁移文件总大小' : '已完成文件总大小', children: <FileBytes value={results.completedLogicalBytes} /> },
    ]} />
  );
}

export function RunDirectoryScope({ run }: { run: RunDetail }) {
  return run.directoryScope ? (
    <Card size="small" title="目录范围初始评估">
      <DirectoryScopeResults scope={run.directoryScope} />
    </Card>
  ) : null;
}

export function ReportDownload({ id, filters }: { id: string; filters: OperationFilters }) {
  return (
    <Button href={runReportUrl(id, filters)} target="_blank" rel="noopener">
      {filters.exceptionsOnly ? '导出异常报告' : '导出运行报告'}
    </Button>
  );
}

export function FilteredOperationResults({
  id, filters, refreshKey, title, action, scope, showReasons, isPoolMigration,
}: {
  id: string;
  filters: OperationFilters;
  refreshKey: number;
  title: string;
  action?: ReactNode;
  scope?: string;
  showReasons?: boolean;
  isPoolMigration?: boolean;
}) {
  const load = useCallback((signal: AbortSignal) => summarizeOperations(id, filters, signal), [id, filters]);
  const { state, refresh } = useInventory(load, load, { refreshKey });
  if (state.status === 'loading') return <Flex gap={8} role="status"><Spin size="small" />正在汇总操作</Flex>;
  if (state.status === 'error') {
    return <Alert type="error" showIcon message="读取操作汇总失败" description={state.message}
      action={<Button onClick={refresh}>重试</Button>} />;
  }
  const { data } = state;
  return (
    <Card size="small" title={title} extra={action}>
      {scope && <Typography.Paragraph type="secondary">{scope}</Typography.Paragraph>}
      <OperationTotals results={data} isPoolMigration={isPoolMigration} />
      <OperationStateCounts counts={data.byState} isPoolMigration={isPoolMigration} />
      {showReasons && <Table
        size="small"
        rowKey={({ reason }) => JSON.stringify(reason)}
        dataSource={data.byReason}
        pagination={false}
        locale={{ emptyText: '暂无符合筛选条件的异常原因' }}
        columns={[
          { title: '原因', dataIndex: 'reason', render: (reason: string | null) => (
            <span title={reason ?? undefined}>{fileResultReason(reason)}</span>
          ) },
          { title: '状态分布', dataIndex: 'byState', render: (counts) => <OperationStateCounts counts={counts} isPoolMigration={isPoolMigration} /> },
          { title: '操作数', dataIndex: 'count', width: 110, render: (count) => count.toLocaleString('zh-CN') },
        ]}
      />}
    </Card>
  );
}
