import { ExclamationCircleFilled } from '@ant-design/icons';
import { Button, Popover, Typography } from 'antd';
import type { ReactNode } from 'react';
import type { FilesystemResource, PoolResource } from './tiering';

export const resourceReasons: Record<string, string> = {
  not_a_lustre_mount: '配置路径未挂载 Lustre',
  read_only_mount: '挂载为只读',
  probe_failed: '采集任务失败',
  probe_timed_out: '采集超时，等待下次采集',
  lustre_hsm_capability_required: '当前策略要求注册配置开启 Lustre HSM 能力',
  stripe_and_ost_capabilities_required: '注册配置需开启条带和 OST 能力',
  two_eligible_pools_required: '至少需要两个可用且不同的池',
  pool_has_no_osts: '池内没有 OST',
  unsupported_pool_name: '池名称无法用于分层',
  capacity_bytes_overflow: '容量超出计数范围',
  no_registered_osts: '客户端未登记 OST',
  collection_pending: '正在等待首次资源快照',
};

export function reasonText(reason: string | null): string | null {
  return reason === null ? null : resourceReasons[reason] ?? reason;
}

export function Reason({ reason }: { reason: string | null }) {
  const text = reasonText(reason);
  return text && (
    <div className="console-status-reason">
      <Typography.Text type="secondary">{text}</Typography.Text>
    </div>
  );
}

export function mountAbnormal(resource: FilesystemResource): boolean {
  return resource.mountStatus !== 'mounted' || resource.mount?.readOnly === true;
}

export function mountIssueDetail(resource: FilesystemResource): string | null {
  if (resource.mountStatus !== 'mounted') return reasonText(resource.reason) ?? '挂载状态未知';
  return resource.mount?.readOnly ? reasonText('read_only_mount') : null;
}

export function filesystemAbnormal(resource: FilesystemResource): boolean {
  return resource.collectionStatus === 'error';
}

export function poolsAbnormal(resource: FilesystemResource): boolean {
  return failedPools(resource.pools).length > 0;
}

export function failedPools(pools: PoolResource[] | null): PoolResource[] {
  return pools?.filter((pool) => pool.ostIndices === null || poolCapacityFailed(pool)) ?? [];
}

function poolCapacityFailed({ capacity, ostIndices }: PoolResource): boolean {
  return capacity?.status === 'error' || capacity?.status === 'partial'
    || (capacity?.status === 'missing' && (ostIndices?.length ?? 0) > 0 && capacity.attemptedAt != null);
}

export type ClusterHealth = 'normal' | 'abnormal' | 'pending';

export function memberHealth(resource: FilesystemResource): ClusterHealth {
  if (
    resource.mountStatus === 'unmounted' || resource.mount?.readOnly === true
    || (resource.mountStatus === 'unknown' && resource.collectionStatus !== 'pending')
    || filesystemAbnormal(resource) || poolsAbnormal(resource)
  ) return 'abnormal';
  if (resource.mountStatus === 'unknown' || resource.collectionStatus === 'pending') return 'pending';
  return 'normal';
}

export function PoolFailureList({ pools }: { pools: PoolResource[] }) {
  return (
    <ul className="lustre-pool-list">
      {pools.map((pool) => {
        const reasons = [
          pool.ostIndices === null ? reasonText(pool.reason) : null,
          poolCapacityFailed(pool) ? reasonText(pool.capacity?.reason ?? null) : null,
        ].filter((reason): reason is string => reason !== null);
        return <li key={pool.name}>{pool.name} · {reasons.join('；') || '采集失败'}</li>;
      })}
    </ul>
  );
}

export function HealthWarning({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Popover title={label} trigger="click" content={children}>
      <Button type="link" size="small" className="lustre-table-button lustre-health-warning" aria-label={label}>
        <ExclamationCircleFilled /> {label}
      </Button>
    </Popover>
  );
}
