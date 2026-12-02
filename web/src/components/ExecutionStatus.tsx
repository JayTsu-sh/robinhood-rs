import { Link } from '@umijs/max';
import { Flex, Tag, Typography } from 'antd';
import { runDetailsPath, type LatestRun, type RunHistory } from '@/services/executions';

const runStates = {
  queued: { label: '排队中', color: 'default' },
  running: { label: '派发中', color: 'processing' },
  paused: { label: '已暂停', color: 'warning' },
  previewed: { label: '已评估', color: 'blue' },
  finished: { label: '派发已结束', color: 'blue' },
  deferred: { label: '已暂缓', color: 'warning' },
  cancelled: { label: '已取消', color: 'default' },
};

export function isActiveRun(state: string | undefined) {
  return state !== undefined && ['queued', 'running', 'paused'].includes(state);
}

const operationStates = {
  submitting: { label: '提交中', color: 'processing' },
  submitted: { label: '已提交', color: 'processing' },
  unknown: { label: '结果未知', color: 'warning' },
  completed: { label: '已完成', color: 'success' },
  failed: { label: '失败', color: 'error' },
  deferred: { label: '暂缓', color: 'warning' },
};

const stateOptions = (states: Record<string, { label: string }>) =>
  Object.entries(states).map(([value, { label }]) => ({ value, label }));

export const runStateOptions = stateOptions(runStates);
export const operationStateOptions = stateOptions(operationStates);
export const exceptionStateOptions = operationStateOptions.filter(({ value }) =>
  ['failed', 'deferred', 'unknown'].includes(value),
);

export function ExecutionStatus({ state, operation = false }: { state: string; operation?: boolean }) {
  const states: Record<string, { label: string; color: string }> = operation ? operationStates : runStates;
  const { color, label } = states[state] ?? { color: 'default', label: state };
  return <Tag color={color}>{label}</Tag>;
}

const datetime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

export function executionTime(time: string | number | null | undefined) {
  if (time == null) return '—';
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? '—' : datetime.format(date);
}

export function executionElapsed(start: string | null, end: string | null | undefined) {
  if (!start || !end) return '—';
  const seconds = Math.floor((Date.parse(end) - Date.parse(start)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  return `${hours ? `${hours} 小时 ` : ''}${minutes ? `${minutes} 分 ` : ''}${seconds % 60} 秒`;
}

export function logicalBytes(value: string | null) {
  return value === null ? '—' : `${BigInt(value).toLocaleString('en-US')} B`;
}

export function executionMode(mode: string | null) {
  if (mode === 'enforced') return '正式执行';
  if (mode === 'preview') return '仅评估';
  return mode ?? '—';
}

export function executionTrigger({ triggerSource }: Pick<RunHistory, 'triggerSource'>) {
  return triggerSource === 'scheduled' ? '周期调度' : '手动提交';
}

export function LatestRunLink({ run, inline = false }: { run?: LatestRun; inline?: boolean }) {
  if (!run) return <Typography.Text type="secondary">未执行</Typography.Text>;
  const started = <Typography.Text type="secondary">开始 {executionTime(run.startedAt)}</Typography.Text>;
  if (inline) {
    return (
      <Flex gap={8} align="center" wrap>
        <Link to={runDetailsPath(run.id)}>#{run.id}</Link>
        <ExecutionStatus state={run.state} />
        {started}
      </Flex>
    );
  }
  return (
    <Flex gap={6} vertical>
      <Flex gap={8} align="center" wrap>
        <Link to={runDetailsPath(run.id)}>#{run.id}</Link>
        <ExecutionStatus state={run.state} />
      </Flex>
      {started}
    </Flex>
  );
}
