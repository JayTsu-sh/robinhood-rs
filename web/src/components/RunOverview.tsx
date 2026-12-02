import { Card, Flex, Tooltip, Typography } from 'antd';
import type { ReactNode } from 'react';
import { DirectoryScopeResults } from '@/components/PolicyPreviewResult';
import type { OperationResults, RunDetail } from '@/services/executions';
import { formatCapacityBytes } from './CapacityBar';
import { exceptionStateOptions, isActiveRun, logicalBytes } from './ExecutionStatus';
import { OperationStateCounts } from './RunResults';
import RunTelemetry from './RunTelemetry';

const schedulingReasons: Record<string, string> = {
  source_pool_below_high_watermark: '源池未达到高水位，本轮暂缓。',
  source_pool_low_watermark_reached: '源池已达到低水位，停止派发。',
  source_pool_capacity_unavailable: '暂时无法读取源池容量。',
  policy_run_budget: '已达到本轮执行预算。',
  admission_window_closed: '当前不在配置的执行窗口内。',
  error_rate_limit: '失败比例达到阈值，派发已暂停。',
  filesystem_migration_busy: '正在等待文件系统的迁移并发槽位。',
  migration_reconciliation_pending: '本轮已停止派发，正在核对已登记的迁移。',
  policy_revision_inactive: '本轮绑定的策略修订已失效。',
  paused_by_operator: '操作员暂停了派发。',
  resumed_by_operator: '操作员已恢复运行。',
  cancelled_by_operator: '操作员取消了本轮派发。',
};

const formatCount = (value: number | null | undefined) => value?.toLocaleString('zh-CN') ?? '—';

function RunBytes({ value }: { value: string | null }) {
  const exact = logicalBytes(value);
  if (value === null) return exact;
  const readable = formatCapacityBytes(Number(value));
  if (readable === exact) return exact;
  return (
    <Tooltip title={exact} trigger={['hover', 'focus']}>
      <span className="rbh-run-byte-value" tabIndex={0}>{readable}</span>
    </Tooltip>
  );
}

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
          : <Typography.Text>调度原因 <Typography.Text code>{run.reason}</Typography.Text></Typography.Text>)}
        {(run.activationMode === 'preview' || run.state === 'previewed') && (
          <Typography.Text>{run.state === 'previewed' ? '仅评估完成。本轮没有派发文件操作。' : '仅评估模式不派发文件操作。'}</Typography.Text>
        )}
        {results && <RunMetrics emphasized items={[
          { label: '已完成文件', value: formatCount(results.byState.completed ?? 0) },
          { label: '已完成逻辑量', value: <RunBytes value={results.completedLogicalBytes} /> },
          { label: '待核对文件', value: formatCount(results.pendingCount) },
          { label: '异常结果', value: (
            <Flex gap={12} wrap className="rbh-run-issue-counts">
              {exceptionStateOptions.filter(({ value }) => value !== 'unknown' || results.byState[value] > 0)
                .map(({ value, label }) => <span key={value}>{label} {formatCount(results.byState[value] ?? 0)}</span>)}
            </Flex>
          ) },
        ]} />}
      </Flex>
    </Card>
  );
}

function CandidateEvaluation({ run }: { run: RunDetail }) {
  return (
    <Card className="rbh-card" title={<h2 className="rbh-run-section-title">候选评估</h2>}>
      {run.candidateCount == null ? (
        <Typography.Text type="secondary">
          {isActiveRun(run.state) ? '等待候选评估结果。' : '本轮未取得候选评估结果。'}
        </Typography.Text>
      ) : (
        <Flex vertical gap={16}>
          <RunMetrics items={[
            { label: '初始候选 FID', value: formatCount(run.candidateCount) },
            { label: '候选估算逻辑量', value: <RunBytes value={run.estimatedBytesExact} /> },
          ]} />
          {run.directoryScope && (
            <div className="rbh-run-scope">
              <h3 className="rbh-run-section-title">目录范围初始评估</h3>
              <DirectoryScopeResults scope={run.directoryScope} />
            </div>
          )}
        </Flex>
      )}
    </Card>
  );
}

function FileDispatch({ run, onOpenTab }: { run: RunDetail; onOpenTab: (tab: 'operations' | 'exceptions') => void }) {
  const results = run.operationResults;
  const recorded = results?.matchedCount;
  const exceptions = results && exceptionStateOptions.some(({ value }) => results.byState[value] > 0);
  return (
    <Card className="rbh-card" title={<h2 className="rbh-run-section-title">文件处理</h2>}>
      <Flex vertical gap={12}>
        <dl className="rbh-run-meta rbh-run-dispatch-counts">
          <div><dt>已记录操作</dt><dd>{formatCount(recorded)}</dd></div>
          <div><dt>初始候选</dt><dd>{formatCount(run.candidateCount)}</dd></div>
        </dl>
        {recorded != null && recorded > 0 && (
          <Typography.Text type="secondary">初始候选来自评估。派发阶段会重新检查文件，操作记录也包含复核后暂缓的文件。</Typography.Text>
        )}
        {results && (results.matchedCount > 0 ? (
          <>
            <OperationStateCounts counts={results.byState} />
            <Flex gap={16} wrap>
              <button type="button" className="rbh-run-link" onClick={() => onOpenTab('operations')}>查看逐文件明细</button>
              {exceptions && <button type="button" className="rbh-run-link" onClick={() => onOpenTab('exceptions')}>查看异常明细</button>}
            </Flex>
          </>
        ) : <Typography.Text type="secondary">尚无文件操作记录。</Typography.Text>)}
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
      <CandidateEvaluation run={run} />
      {showFileProcessing && <FileDispatch run={run} onOpenTab={onOpenTab} />}
      <RunTelemetry run={run} refreshKey={refreshKey} />
    </Flex>
  );
}
