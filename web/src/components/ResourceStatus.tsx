import { Tag } from 'antd';
import { useEffect, useState } from 'react';
import { Reason } from '@/services/resourceHealth';
import type { Capacity, FilesystemResource } from '@/services/tiering';

const mountLabels = {
  mounted: ['success', '已挂载'],
  unmounted: ['default', '未挂载'],
  unknown: ['warning', '未知'],
} as const;

const collectionLabels = {
  pending: ['default', '等待采集'],
  collected: ['success', '已采集'],
  partial: ['warning', '部分采集'],
  unavailable: ['default', '不可采集'],
  error: ['error', '采集失败'],
} as const;

const observationTime = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'medium',
  timeStyle: 'medium',
});
const quantity = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 });
const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];

export function formatBytes(bytes: number | undefined) {
  if (bytes === undefined) return '—';
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit += 1;
  }
  return `${quantity.format(bytes)} ${units[unit]}`;
}

export function formatUsage(ratio: number | undefined) {
  if (ratio === undefined) return '—';
  return ratio > 0 && ratio < 0.0001 ? '<0.01%' : percent.format(ratio);
}

export function formatObservationTime(time: number | null) {
  return time === null ? '—' : observationTime.format(time * 1000);
}

/**「最近成功采集」列统一短横线格式：2026-12-01 13:31:18（本地时区，单行展示）。 */
export function formatCollectionTime(time: number | null | undefined) {
  if (time === null || time === undefined) return '—';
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

export function CollectionStatus({ status, observedAt, now }: {
  status: FilesystemResource['collectionStatus']; observedAt: number | null; now: number;
}) {
  const [color, label] = collectionLabels[status];
  const stale = observedAt !== null && now - observedAt >= 300;
  return <><Tag color={color}>{label}</Tag>{stale && <Tag color="warning">快照已过期</Tag>}</>;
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
  const stale = sample && (status !== 'collected' || now - sample.observedAt >= 300);
  if (hideFresh && sample && !stale) return null;
  const timestamp = sample && <Reason reason={formatObservationTime(sample.observedAt)} />;
  return (
    <>
      {sampleTimeFirst && timestamp}
      {stale && <Tag color="warning">{metric}已过期</Tag>}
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

export function CapacityState({ capacity, now, metric = '容量' }: {
  capacity: SampleStatus; now: number; metric?: '容量' | 'inode 用量';
}) {
  const { status, attemptedAt, sample, reason } = capacity;
  const [baseLabel, tone] = capacityPillLabels[status];
  const label = status === 'missing' && metric !== '容量' ? '未取得 inode' : baseLabel;
  const stale = sample && (status !== 'collected' || now - sample.observedAt >= 300);
  return (
    <div className="rbh-collection-state">
      {stale && <span className="rbh-status-pill rbh-status-pill-warning">
        {metric === '容量' ? '容量已过期' : 'inode 已过期'}
      </span>}
      {(!stale || status !== 'collected') && (
        <span className={`rbh-status-pill rbh-status-pill-${tone}`}>{label}</span>
      )}
      {status !== 'collected' && attemptedAt != null && (
        <Reason reason={`最近尝试 ${formatCollectionTime(attemptedAt)}`} />
      )}
      <Reason reason={reason} />
    </div>
  );
}

/**「最近成功采集」列：单行时间，无样本显示 —。 */
export function CollectionTime({ time }: { time: number | null | undefined }) {
  return <span className="rbh-collection-time">{formatCollectionTime(time)}</span>;
}
