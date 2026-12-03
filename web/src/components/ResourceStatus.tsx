import { InfoCircleOutlined } from '@ant-design/icons';
import { EMPTY_TEXT } from '@/components/utils/symbols';
import { Tag, Tooltip } from 'antd';
import { useEffect, useState } from 'react';
import { Reason } from '@/services/resourceHealth';
import type { Capacity, FilesystemResource } from '@/services/tiering';

const mountLabels = {
  mounted: ['success', '已挂载'],
  abnormal: ['error', '挂载异常'],
} as const;

const collectionLabels = {
  pending: ['default', '等待采集'],
  collected: ['success', '已采集'],
  partial: ['warning', '部分采集'],
  unavailable: ['default', '不可采集'],
  error: ['error', '采集失败'],
} as const;

/** 陈旧阈值（秒）：资源快照与容量/inode 样本共用，避免各组件各写 300。 */
export const STALE_AFTER_SECONDS = 300;

type CapacityMetric = '容量' | 'inode 用量';

/** 过期文案唯一来源：整机快照 / 容量 / inode 三种口径不再各写一套。 */
export function staleLabel(scope: '快照' | CapacityMetric) {
  return scope === '快照' ? '快照已过期' : scope === '容量' ? '容量已过期' : 'inode 已过期';
}

/** 样本是否过期：非 collected 一律视为陈旧；collected 超过阈值才算过期。 */
export function sampleStale(status: Capacity['status'], sample: { observedAt: number } | null, now: number) {
  return sample !== null && (status !== 'collected' || now - sample.observedAt >= STALE_AFTER_SECONDS);
}

const observationTime = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'medium',
  timeStyle: 'medium',
});
const quantity = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 });
const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];

export function formatBytes(bytes: number | undefined) {
  if (bytes === undefined) return EMPTY_TEXT;
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit += 1;
  }
  return `${quantity.format(bytes)} ${units[unit]}`;
}

export function formatUsage(ratio: number | undefined) {
  if (ratio === undefined) return EMPTY_TEXT;
  return ratio > 0 && ratio < 0.0001 ? '<0.01%' : percent.format(ratio);
}

export function formatObservationTime(time: number | null) {
  return time === null ? EMPTY_TEXT : observationTime.format(time * 1000);
}

/**「最近成功采集」列统一短横线格式：2026-12-01 13:31:18（本地时区，单行展示）。 */
export function formatCollectionTime(time: number | null | undefined) {
  if (time === null || time === undefined) return EMPTY_TEXT;
  const date = new Date(time * 1000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function useObservationClock() {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now() / 1000), 15_000);
    return () => window.clearInterval(interval);
  }, []);
  return now;
}

export function MountStatus({ status }: { status: FilesystemResource['mountStatus'] }) {
  const [color, label] = mountLabels[status];
  return <Tag color={color}>{label}</Tag>;
}

export function CollectionStatus({ resource, now }: { resource: FilesystemResource; now: number }) {
  const { collectionStatus: status, observedAt } = resource;
  // Old daemons expose only attempt time. It is a successful timestamp solely
  // when the current collection is complete; never promote a failed attempt.
  const updatedAt = resource.dataUpdatedAt === undefined
    ? status === 'collected' ? observedAt : null : resource.dataUpdatedAt;
  const stale = updatedAt !== null && now - updatedAt >= STALE_AFTER_SECONDS;
  const [color, label] = status === 'collected' && stale
    ? ['warning', '快照已过期'] : collectionLabels[status];
  return <Tooltip trigger={['hover', 'focus']} title={<div className="resource-collection-tooltip">
    <div>仅表示挂载状态、存储池、OST/MDT 及容量的最近完整成功采集时间。所属集群、注册配置和关联分层策略独立更新。</div>
    <div>最近采集尝试：{formatCollectionTime(observedAt)}</div>
    <div>最近成功采集：{formatCollectionTime(updatedAt)}</div>
    <div>文件系统、存储池和 OST 容量可在身份匹配时保留上次成功数据；MDT inode 仅显示本次采集，失败或缺失时不保留历史样本。</div>
    {status !== 'collected' && updatedAt !== null && <div>{stale ? '上次完整成功快照已过期。' : '上次完整成功快照仍在有效期内。'}保留的容量样本以各自成功采集时间为准。</div>}
  </div>}>
    <div className="resource-basic-collection" aria-label="资源采集" tabIndex={0}>
      <span>资源采集：</span><Tag color={color}>{label}</Tag>
      <span className="resource-basic-collection-time">{updatedAt === null ? '尚无成功采集记录' : `最近成功采集：${formatCollectionTime(updatedAt)}`}</span>
      <InfoCircleOutlined aria-hidden="true" />
    </div>
  </Tooltip>;
}

export function Availability({ resource, compact = false }: { resource: FilesystemResource; compact?: boolean }) {
  const { tieringAvailable, reason } = resource;
  const [color, label] = tieringAvailable
    ? ['success', compact ? '可用' : '可用于分层']
    : [compact ? 'warning' : 'default', compact ? '不可用' : '暂不可用于分层'];
  return (
    <>
      <Tag color={color}>{label}</Tag>
      <Reason reason={reason} />
    </>
  );
}

type SampleStatus = Omit<Capacity, 'sample'> & { sample: { observedAt: number } | null };

export function CapacityStatus({ capacity, now, hideFresh = false, metric = '容量', sampleTimeFirst = false }: {
  capacity: SampleStatus; now: number; hideFresh?: boolean; metric?: '容量' | 'inode 用量'; sampleTimeFirst?: boolean;
}) {
  const labels = {
    collected: ['success', '已采集'],
    partial: ['warning', '部分缺失'],
    missing: ['default', `未取得${metric}`],
    error: ['error', `${metric}采集失败`],
  } as const;
  const { status, attemptedAt, sample, reason } = capacity;
  const [color, label] = labels[status];
  const stale = sampleStale(status, sample, now);
  if (hideFresh && sample && !stale) return null;
  const timestamp = sample && <Reason reason={formatObservationTime(sample.observedAt)} />;
  return (
    <>
      {sampleTimeFirst && timestamp}
      {stale && <Tag color="warning">{staleLabel(metric)}</Tag>}
      {(!stale || status !== 'collected') && <Tag color={color}>{label}</Tag>}
      {!sampleTimeFirst && timestamp}
      {status !== 'collected' && attemptedAt != null && (
        <Reason reason={`最近尝试 ${formatObservationTime(attemptedAt)}`} />
      )}
      <Reason reason={reason} />
    </>
  );
}

/** 采集状态 pill（池 / OST / MDT 共用）：无边框胶囊，失败浅红、已采集浅绿。 */
const capacityPillLabels = {
  collected: ['已采集', 'success'],
  partial: ['部分缺失', 'warning'],
  missing: ['未取得容量', 'muted'],
  error: ['采集失败', 'error'],
} as const;

/** 尝试时间在单元格里只保留 HH:mm:ss，完整时间戳收进 Tooltip。 */
function formatClockTime(time: number) {
  const date = new Date(time * 1000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * 采集状态单元格：110px 列只放一枚 pill + 单行省略的 reason。
 * 完整 reason / 最近尝试时间 / 过期说明全部收进 Tooltip，避免失败行被长文本撑高。
 */
export function CapacityState({ capacity, now, metric = '容量' }: {
  capacity: SampleStatus; now: number; metric?: CapacityMetric;
}) {
  const { status, attemptedAt, sample, reason } = capacity;
  const [baseLabel, tone] = capacityPillLabels[status];
  const label = status === 'missing' && metric !== '容量' ? '未取得 inode' : baseLabel;
  const stale = sampleStale(status, sample, now);
  // 已采集但样本过期时 pill 直接显示过期；其余状态保留采集状态，过期说明放进 Tooltip。
  const pill = status === 'collected' && stale
    ? { label: staleLabel(metric), tone: 'warning' as const }
    : { label, tone };
  const attempt = attemptedAt === null ? null : formatCollectionTime(attemptedAt);
  const hint = reason ?? (status !== 'collected' && attemptedAt !== null
    ? `最近尝试 ${formatClockTime(attemptedAt)}` : null);
  const details = [
    reason,
    attempt === null ? null : `最近尝试 ${attempt}`,
    stale ? staleLabel(metric) : null,
  ].filter((line): line is string => line !== null);
  const state = (
    <div className="rbh-collection-state" tabIndex={details.length ? 0 : undefined}>
      <span className={`rbh-status-pill rbh-status-pill-${pill.tone}`}>{pill.label}</span>
      {hint && <span className="rbh-collection-reason">{hint}</span>}
    </div>
  );
  if (!details.length) return state;
  return <Tooltip title={<>{details.map((line) => <div key={line}>{line}</div>)}</>}>{state}</Tooltip>;
}

/**「最近成功采集」列：单行时间，无样本显示 --。 */
export function CollectionTime({ time }: { time: number | null | undefined }) {
  return <span className="rbh-collection-time">{formatCollectionTime(time)}</span>;
}
