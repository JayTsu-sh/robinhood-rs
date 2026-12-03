import { EMPTY_TEXT } from '@/components/utils/symbols';
import { Link } from '@umijs/max';
import { Flex, Tag, Tooltip, Typography } from 'antd';
import { runDetailsPath, type LatestRun, type RunHistory } from '@/services/executions';
import { formatCapacityBytes } from './CapacityBar';

const runStates = {
  queued: { label: '排队中', color: 'default' },
  running: { label: '处理中', color: 'processing' },
  paused: { label: '已暂停', color: 'warning' },
  previewed: { label: '评估完成', color: 'blue' },
  finished: { label: '已结束', color: 'blue' },
  deferred: { label: '已暂缓', color: 'warning' },
  cancelled: { label: '已取消', color: 'default' },
};

export function isActiveRun(state: string | undefined) {
  return state !== undefined && ['queued', 'running', 'paused'].includes(state);
}

const operationStates = {
  submitting: { label: '处理中', color: 'processing' },
  submitted: { label: 'Lustre 已接收', color: 'processing' },
  unknown: { label: '结果待确认', color: 'warning' },
  completed: { label: '已完成', color: 'success' },
  failed: { label: '失败', color: 'error' },
  deferred: { label: '本轮跳过', color: 'warning' },
};

const stateOptions = (states: Record<string, { label: string }>) =>
  Object.entries(states).map(([value, { label }]) => ({ value, label }));

export const runStateOptions = stateOptions(runStates);
export const exceptionStates = ['failed', 'deferred', 'unknown'];

export function operationStateLabel(state: string, isPoolMigration?: boolean) {
  if (state === 'completed' && isPoolMigration) return '已迁移';
  return operationStates[state as keyof typeof operationStates]?.label ?? state;
}

export function operationStateOptions(isPoolMigration?: boolean) {
  return Object.keys(operationStates).map((value) => ({ label: operationStateLabel(value, isPoolMigration), value }));
}

export function runEndLabel(run: Pick<RunHistory, 'state' | 'isPoolMigration'>) {
  if (run.state === 'finished') {
    return run.isPoolMigration ? '已停止安排新迁移' : '已停止安排新操作';
  }
  return runStates[run.state as keyof typeof runStates]?.label ?? '已结束';
}

const runningLabels: Record<string, string> = {
  filesystem_migration_busy: '等待其他迁移完成',
  migration_reconciliation_pending: '正在确认迁移结果',
  migration_preflight_pending: '正在检查文件',
  filesystem_hsm_outstanding_limit: '等待其他 Lustre 操作完成',
  native_hsm_reconciliation_pending: '正在确认文件结果',
};

export function ExecutionStatus({ state, operation = false, isPoolMigration, reason, hasPendingOperations, plain = false }: {
  state: string;
  operation?: boolean;
  isPoolMigration?: boolean;
  reason?: string | null;
  hasPendingOperations?: boolean;
  plain?: boolean;
}) {
  const states: Record<string, { label: string; color: string }> = operation ? operationStates : runStates;
  const { color, label } = states[state] ?? { color: 'default', label: state };
  const displayLabel = operation
    ? operationStateLabel(state, isPoolMigration)
    : state === 'running' && reason ? runningLabels[reason] ?? label
      : state === 'finished' && hasPendingOperations
        ? runEndLabel({ state, isPoolMigration })
        : label;
  return plain ? <span>{displayLabel}</span> : <Tag color={color}>{displayLabel}</Tag>;
}

const datetime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

export function executionTime(time: string | number | null | undefined) {
  if (time == null) return EMPTY_TEXT;
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? EMPTY_TEXT : datetime.format(date);
}

export function executionElapsed(start: string | null, end: string | null | undefined) {
  if (!start || !end) return EMPTY_TEXT;
  const seconds = Math.floor((Date.parse(end) - Date.parse(start)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return EMPTY_TEXT;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  return `${hours ? `${hours} 小时 ` : ''}${minutes ? `${minutes} 分 ` : ''}${seconds % 60} 秒`;
}

export function logicalBytes(value: string | null) {
  return value === null ? EMPTY_TEXT : `${BigInt(value).toLocaleString('en-US')} B`;
}

export function FileBytes({ value }: { value: string | null }) {
  const exact = logicalBytes(value);
  if (value === null) return exact;
  const readable = formatCapacityBytes(Number(value));
  if (readable === exact) return readable;
  return (
    <Tooltip title={exact} trigger={['hover', 'focus']}>
      <span className="rbh-run-byte-value" tabIndex={0}>{readable}</span>
    </Tooltip>
  );
}

export function executionMode(mode: string | null, isPoolMigration?: boolean) {
  if (mode === 'enforced') return isPoolMigration ? '实际迁移' : '实际执行';
  if (mode === 'preview') return '只评估';
  return mode ?? EMPTY_TEXT;
}

export function executionTrigger({ triggerSource }: Pick<RunHistory, 'triggerSource'>) {
  return triggerSource === 'scheduled' ? '自动触发' : '手动触发';
}

export function LatestRunLink({ run, inline = false, showTime = true }: { run?: LatestRun; inline?: boolean; showTime?: boolean }) {
  if (!run) return <Typography.Text type="secondary">暂无运行记录</Typography.Text>;
  const started = showTime && run.startedAt &&
    <Typography.Text type="secondary">评估完成 {executionTime(run.startedAt)}</Typography.Text>;
  const status = <ExecutionStatus state={run.state} reason={run.reason} hasPendingOperations={run.hasPendingOperations} />;
  if (inline) {
    return (
      <Flex gap={8} align="center" wrap>
        <Tooltip title={`执行记录#${run.id}`}><Link to={runDetailsPath(run.id)}>查看记录</Link></Tooltip>
        {status}
        {started}
      </Flex>
    );
  }
  return (
    <Flex gap={6} vertical>
      <Flex gap={8} align="center" wrap>
        <Tooltip title={`执行记录#${run.id}`}><Link to={runDetailsPath(run.id)}>查看记录</Link></Tooltip>
        {status}
      </Flex>
      {started}
    </Flex>
  );
}
