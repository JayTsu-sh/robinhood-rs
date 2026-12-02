import { Link } from '@umijs/max';
import { Alert, Flex, Typography } from 'antd';
import { executionTime } from '@/components/ExecutionStatus';
import type { MigrationRisk } from '@/domain/migrationAlerts';
import { runDetailsPath } from '@/services/executions';
import { policyDetailsPath, type MigrationAlert } from '@/services/policies';
import type { TieringPolicy } from '@/services/tiering';

export function MigrationRiskAlert({ risks, onFollow }: { risks: readonly MigrationRisk[]; onFollow?: () => void }) {
  if (!risks.length) return null;
  return <Alert type="warning" showIcon message="乒乓风险" description={(
    <Flex vertical gap={6}>
      {risks.map(({ policy, currentMissing, otherMissing }) => (
        <div key={policy.id}>
          反向策略 <Link to={policyDetailsPath(policy.id)} onClick={onFollow}>{policy.name}</Link> 的迁移范围可能与本策略重叠。
          请为{currentMissing && otherMissing ? '两条策略' : currentMissing ? '本策略' : '反向策略'}设置源池最短驻留时间。
        </div>
      ))}
    </Flex>
  )} />;
}

export function PolicyMigrationAlerts({ id, alerts, risks, policies }: {
  id: string; alerts: readonly MigrationAlert[]; risks: readonly MigrationRisk[]; policies: readonly TieringPolicy[];
}) {
  return <>
    {alerts.map((alert) => {
      const { firstPolicyId, secondPolicyId, firstPool, secondPool, affectedFiles, repeatedFiles, latestRunId, latestAt } = alert;
      const other = firstPolicyId === id ? secondPolicyId : firstPolicyId;
      const related = policies.find((policy) => policy.id === other);
      return <Alert key={JSON.stringify([other, alert.filesystem, firstPool, secondPool])} showIcon
        type={repeatedFiles ? 'error' : 'warning'}
        message={repeatedFiles ? '检测到反复迁移' : '检测到往返迁移'}
        description={<Flex vertical gap={4}>
          <Typography.Text>{firstPool} ↔ {secondPool} · 过去 24 小时 {affectedFiles} 个文件发生往返
            {repeatedFiles ? `，其中 ${repeatedFiles} 个反复迁移` : ''}。</Typography.Text>
          <Typography.Text>最近一次 {executionTime(latestAt)}</Typography.Text>
          <Flex gap={12} wrap>
            {related && <Link to={policyDetailsPath(other)}>查看关联策略 · {related.name}</Link>}
            {!related && <Typography.Text>关联策略 #{other}</Typography.Text>}
            <Link to={runDetailsPath(latestRunId)}>查看迁移记录</Link>
          </Flex>
        </Flex>} />;
    })}
    <MigrationRiskAlert risks={risks} />
  </>;
}
