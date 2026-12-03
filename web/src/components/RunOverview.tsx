import { EMPTY_TEXT } from '@/components/utils/symbols';
import { Card, Flex, Typography } from 'antd';
import type { ReactNode } from 'react';
import { DirectoryScopeResults } from '@/components/PolicyPreviewResult';
import type { OperationResults, RunDetail } from '@/services/executions';
import { exceptionStates, FileBytes, isActiveRun } from './ExecutionStatus';
import { RunResultCounts } from './RunResults';
import RunTelemetry from './RunTelemetry';

const schedulingReasons: Record<string, string> = {
  source_pool_below_high_watermark: '源池使用率还没达到启动阈值，本轮暂缓。',
  source_pool_low_watermark_reached: '源池使用率已降到停止阈值，本轮停止安排新迁移。',
  source_pool_capacity_unavailable: '暂时无法查看源池使用率。',
  policy_run_budget: '已达到本轮上限。',
  admission_window_closed: '当前不在允许执行的时间内。',
  error_rate_limit: '失败比例达到设定值，本轮已暂停。',
  filesystem_migration_busy: '等待其他迁移完成后再处理下一批文件。',
  migration_reconciliation_pending: '已停止安排新迁移，正在确认文件迁移结果。',
  migration_preflight_pending: '正在检查文件是否仍满足迁移条件。',
  migration_preflight_tick_budget: '正在等待下一批文件检查。',
  filesystem_hsm_outstanding_limit: '正在等待其他 Lustre 操作完成。',
  native_hsm_reconciliation_pending: '正在确认此前的 Lustre 操作结果。',
  execution_backend_unavailable: 'Lustre 执行器不可用，本轮暂缓。',
  registered_mount_source_changed: '文件系统挂载来源已变化，本轮暂缓。',
  filesystem_not_configured: '服务未配置此文件系统，本轮暂缓。',
  permit_store_requires_synchronous_commit: '数据库未开启同步提交，暂时无法处理文件。',
  policy_deleted: '策略已删除。',
  policy_revision_inactive: '本轮使用的策略版本已停用或被替换。',
  paused_by_operator: '操作员暂停了本轮运行。',
  resumed_by_operator: '操作员已恢复运行。',
  cancelled_by_operator: '操作员取消了本轮运行。',
};

const formatCount = (value: number | null | undefined) => value?.toLocaleString('zh-CN') ?? EMPTY_TEXT;

function RunMetrics({ items, emphasized = false }: {
  items: { label: string; value: ReactNode }[];
  emphasized?: boolean;
}) {
  return (
    <dl className={emphasized ? 'rbh-run-metrics rbh-run-metrics-summary' : 'rbh-run-metrics'}>
      {items.map(({ label, value }) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function RunSummary({ run, results, controls }: { run: RunDetail; results?: OperationResults; controls?: ReactNode }) {
  const reason = run.reason && schedulingReasons[run.reason];
  return (
    <Card className="rbh-card" title={<h2 className="rbh-run-section-title">本轮结果</h2>}>
      <Flex vertical gap={12}>
        {controls}
        {run.reason && (reason
          ? <details className="rbh-run-reason">
            <summary>{reason}</summary>
            <code>{run.reason}</code>
          </details>
          : <Typography.Text>原因 <Typography.Text code>{run.reason}</Typography.Text></Typography.Text>)}
        {(run.activationMode === 'preview' || run.state === 'previewed') && (
          <Typography.Text>{run.state === 'previewed'
            ? run.isPoolMigration ? '评估完成，未移动文件。' : '评估完成，未执行文件操作。'
            : '本轮只评估。'}</Typography.Text>
        )}
        {results && <>
          <RunResultCounts results={results} isPoolMigration={run.isPoolMigration} />
          <RunMetrics emphasized items={[{
            label: run.isPoolMigration ? '已迁移文件总大小' : '已完成文件总大小',
            value: <FileBytes value={results.completedLogicalBytes} />,
          }]} />
        </>}
      </Flex>
    </Card>
  );
}

function EvaluationResult({ run }: { run: RunDetail }) {
  return (
    <Card className="rbh-card" title={<h2 className="rbh-run-section-title">评估结果</h2>}>
      {run.candidateCount == null ? (
        <Typography.Text type="secondary">
          {isActiveRun(run.state) ? '等待评估结果。' : '本轮没有评估结果。'}
        </Typography.Text>
      ) : (
        <Flex vertical gap={16}>
          <RunMetrics items={[
            { label: run.isPoolMigration ? '符合迁移规则的文件数' : '符合规则的文件数', value: formatCount(run.candidateCount) },
            { label: '这些文件的总大小', value: <FileBytes value={run.estimatedBytesExact} /> },
          ]} />
          {run.directoryScope && (
            <div className="rbh-run-scope">
              <h3 className="rbh-run-section-title">目录范围检查</h3>
              <DirectoryScopeResults scope={run.directoryScope} />
            </div>
          )}
        </Flex>
      )}
    </Card>
  );
}

function FileProcessing({ run, onOpenTab }: { run: RunDetail; onOpenTab: (tab: 'operations' | 'exceptions') => void }) {
  const results = run.operationResults;
  const recorded = results?.matchedCount;
  const exceptions = results && exceptionStates.some((state) => results.byState[state] > 0);
  return (
    <Card className="rbh-card" title={<h2 className="rbh-run-section-title">文件处理</h2>}>
      <Flex vertical gap={12}>
        {recorded ? (
          <>
            <Typography.Text>已有 {formatCount(recorded)} 个文件的处理记录。</Typography.Text>
            {run.isPoolMigration && (
              <Typography.Text type="secondary">迁移前会再次检查文件是否仍符合条件。</Typography.Text>
            )}
            <Flex gap={16} wrap>
              <button type="button" className="rbh-run-link" onClick={() => onOpenTab('operations')}>查看逐文件明细</button>
              {exceptions && <button type="button" className="rbh-run-link" onClick={() => onOpenTab('exceptions')}>查看异常明细</button>}
            </Flex>
          </>
        ) : <Typography.Text type="secondary">还没有文件处理记录。</Typography.Text>}
      </Flex>
    </Card>
  );
}

export default function RunOverview({ run, refreshKey, controls, onOpenTab }: {
  run: RunDetail;
  refreshKey: number;
  controls?: ReactNode;
  onOpenTab: (tab: 'operations' | 'exceptions') => void;
}) {
  const hasEvaluationOrEnded = run.candidateCount != null || !isActiveRun(run.state);
  const showFileProcessing = (run.activationMode === 'enforced' && hasEvaluationOrEnded)
    || (run.operationResults?.matchedCount ?? 0) > 0;
  return (
    <Flex className="rbh-run-overview" gap={24} vertical>
      <RunSummary run={run} results={showFileProcessing ? run.operationResults : undefined} controls={controls} />
      <EvaluationResult run={run} />
      {showFileProcessing && <FileProcessing run={run} onOpenTab={onOpenTab} />}
      <RunTelemetry run={run} refreshKey={refreshKey} />
    </Flex>
  );
}
