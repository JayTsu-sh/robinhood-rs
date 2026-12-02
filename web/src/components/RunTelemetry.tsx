import { Alert, Card, Descriptions, Flex, Timeline, Typography } from 'antd';
import { useCallback } from 'react';
import { getRunTelemetry, type RunDetail } from '@/services/executions';
import { useInventory } from '@/services/useInventory';
import { executionElapsed, executionMode, executionTime, executionTrigger, logicalBytes, runEndLabel } from './ExecutionStatus';

const controlLabels: Record<string, string> = {
  pause: '操作员暂停', resume: '操作员恢复', cancel: '操作员取消',
};

export default function RunTelemetry({ run, refreshKey }: { run: RunDetail; refreshKey: number }) {
  const load = useCallback((signal: AbortSignal) => getRunTelemetry(run.idExact, signal), [run.idExact]);
  const { state } = useInventory(load, load, { keepPrevious: true, refreshKey });
  const telemetry = state.status === 'ready' ? state.data : undefined;
  const events = [
    { time: Date.parse(run.createdAt), label: '已排队' },
    ...(run.startedAt ? [{ time: Date.parse(run.startedAt), label: '评估完成' }] : []),
    ...(run.finishedAt && (run.state !== 'previewed' || !run.startedAt)
      ? [{ time: Date.parse(run.finishedAt), label: runEndLabel(run) }] : []),
    ...(telemetry?.controls.map(({ action, occurredAtMillis }) =>
      ({ time: occurredAtMillis, label: controlLabels[action] ?? action })) ?? []),
  ].filter(({ time }) => Number.isFinite(time)).sort((a, b) => a.time - b.time);
  const samples = telemetry?.completions.slice().reverse().map(({ minute, logicalBytes: bytes }) => ({
    minute, bytes, mibPerSecond: Number(bytes) / (60 * 1024 * 1024),
  })) ?? [];
  const maxRate = Math.max(1, ...samples.map(({ mibPerSecond }) => mibPerSecond));
  const showThroughput = samples.length > 0 || (run.operationResults?.byState.completed ?? 0) > 0;
  const error = state.status === 'error' ? state.message : state.status === 'ready' ? state.refreshError : undefined;
  const policyMode = run.policyMode === 'one_shot' ? '一次性' : run.policyMode === 'continuous' ? '持续运行' : run.policyMode;

  return (
    <Flex vertical gap={12}>
      {error && <Alert showIcon type="warning" message="读取运行时间线和统计失败" description={error} />}
      <div className="rbh-run-telemetry">
        <Card className="rbh-card" title={<h2 className="rbh-run-section-title">运行时间线</h2>}>
          <Flex vertical gap={16}>
            <div>
              <Timeline items={events.map(({ time, label }) => ({
                children: <Flex gap={8} wrap>
                  <Typography.Text>{label}</Typography.Text>
                  <Typography.Text type="secondary">{executionTime(time)}</Typography.Text>
                </Flex>,
              }))} />
              {run.activationMode === 'enforced' && run.startedAt && run.finishedAt && (
                <Typography.Text type="secondary">从评估完成到上述结束时间，共 {executionElapsed(run.startedAt, run.finishedAt)}</Typography.Text>
              )}
            </div>
            <Descriptions title={<h3 className="rbh-run-section-title">运行信息</h3>} column={1} size="small" items={[
              { key: 'activation', label: '执行模式', children: executionMode(run.activationMode, run.isPoolMigration) },
              { key: 'trigger', label: '触发来源', children: executionTrigger(run) },
              ...(policyMode ? [{ key: 'mode', label: '策略模式', children: policyMode }] : []),
            ]} />
          </Flex>
        </Card>
        {showThroughput && <Card className="rbh-card" title={<h2 className="rbh-run-section-title">每分钟平均完成速度</h2>}>
          {samples.length ? <Flex vertical gap={8}>
            <Typography.Text type="secondary">每分钟统计已确认完成的文件大小，折算为 MiB/s。</Typography.Text>
            <Flex align="end" gap={4} className="rbh-run-chart" role="img" aria-label="每分钟平均完成速度">
              {samples.map(({ minute, mibPerSecond, bytes }) => <div key={minute}
                title={`${executionTime(minute * 60_000)} · ${mibPerSecond.toFixed(2)} MiB/s · ${logicalBytes(bytes)}`}
                style={{ height: `${Math.max(2, 100 * mibPerSecond / maxRate)}%` }}
              />)}
            </Flex>
            <Flex justify="space-between" gap={12} wrap>
              <Typography.Text type="secondary">{executionTime(samples[0].minute * 60_000)}</Typography.Text>
              {samples.length > 1 && <Typography.Text type="secondary">
                {executionTime(samples[samples.length - 1].minute * 60_000)}
              </Typography.Text>}
            </Flex>
          </Flex> : <Typography.Text type="secondary">
            {state.status === 'loading' ? '正在读取数据。' : '还没有统计数据。'}
          </Typography.Text>}
        </Card>}
      </div>
    </Flex>
  );
}
