import { InfoCircleOutlined } from '@ant-design/icons';
import { Popover } from 'antd';
import { useState } from 'react';
import { EMPTY_TEXT } from './utils/symbols';
import '../styles/components.css';

/** 容量条需要的四元组：总量、已用、可用与使用率（inode 用同名数值字段）。 */
export type CapacityValues = {
  total?: number;
  used?: number;
  available?: number;
  ratio?: number;
};

type CapacityUnit = 'bytes' | 'count';

type Props = {
  /** 无采样时传入 null，单元格只显示 --。 */
  sample: CapacityValues | null | undefined;
  /** bytes：容量单位；count：inode 等计数值。 */
  unit?: CapacityUnit;
  /** progressbar 与 info 按钮的可访问名称。 */
  label?: string;
  className?: string;
};

const quantity = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const count = new Intl.NumberFormat('zh-CN');
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 });
const byteUnits = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];

function usable(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 容量格式化：未知值统一显示 --，列表 / 抽屉 / OST / MDT / 存储池共用同一套口径。 */
export function formatCapacityBytes(bytes: number | undefined) {
  if (!usable(bytes)) return EMPTY_TEXT;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < byteUnits.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${quantity.format(value)} ${byteUnits[unit]}`;
}

export function formatCapacityCount(value: number | undefined) {
  return usable(value) ? count.format(value) : EMPTY_TEXT;
}

export function formatCapacityRatio(ratio: number | undefined) {
  if (!usable(ratio)) return EMPTY_TEXT;
  return ratio > 0 && ratio < 0.0001 ? '<0.01%' : percent.format(ratio);
}

/** 与容量条填充色一致的语义档位：>=90% 错误、>=70% 警告，其余主色。 */
export function capacityTone(ratio: number | undefined) {
  if (!usable(ratio)) return 'primary';
  if (ratio >= 0.9) return 'error';
  if (ratio >= 0.7) return 'warning';
  return 'primary';
}

export default function CapacityBar({ sample, unit = 'bytes', label, className }: Props) {
  const [open, setOpen] = useState(false);
  if (!sample) return <span className="rbh-capacity-empty">{EMPTY_TEXT}</span>;

  const format = unit === 'bytes' ? formatCapacityBytes : formatCapacityCount;
  const totalText = format(sample.total);
  const usedText = format(sample.used);
  const availableText = format(sample.available);
  // 不可用 = 总量 - 已用 - 可用；任一分量未知时显示 --，与 LISA 明细一致。
  const unavailableText = usable(sample.total) && usable(sample.used) && usable(sample.available)
    ? format(Math.max(sample.total - sample.used - sample.available, 0))
    : EMPTY_TEXT;
  const ratioText = formatCapacityRatio(sample.ratio);
  const tone = capacityTone(sample.ratio);
  const ratioKnown = usable(sample.ratio);
  const totalKnown = usable(sample.total);
  const percentValue = ratioKnown ? Math.min(100, Math.max(0, sample.ratio! * 100)) : 0;
  // aria-valuenow 用百分数（最多 4 位小数），<0.01% 这类极小值仍能被读屏正确表达。
  const ariaValue = Math.round(percentValue * 10_000) / 10_000;
  const name = label ?? '容量使用率';
  const detailsText = `总 ${totalText} · 已用 ${usedText} · 可用 ${availableText} · 不可用 ${unavailableText}`;
  // 总量未知不画条；使用率 >0 才画填充，极小占比由 CSS min-width 保底 2px。
  const showFill = ratioKnown && sample.ratio! > 0;

  const track = totalKnown ? (
    <div
      className="rbh-capacity-track"
      role="progressbar"
      aria-label={name}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={ratioKnown ? ariaValue : undefined}
      aria-valuetext={detailsText}
    >
      {showFill && (
        <span className={`rbh-capacity-fill rbh-capacity-fill-${tone}`} style={{ width: `${percentValue}%` }} />
      )}
    </div>
  ) : null;

  const details = (
    <dl className="rbh-capacity-details">
      {[['总量', totalText], ['已用', usedText], ['可用', availableText], ['不可用', unavailableText]]
        .map(([term, value]) => (
          <div className="rbh-capacity-details-row" key={term}>
            <dt>{term}</dt>
            <dd>{value}</dd>
          </div>
        ))}
    </dl>
  );

  return (
    <div className={['rbh-capacity', className].filter(Boolean).join(' ')}>
      <div className="rbh-capacity-main">
        <span className={`rbh-capacity-dot rbh-capacity-dot-${tone}`} aria-hidden="true" />
        {track}
        <span className="rbh-capacity-ratio">{ratioText}</span>
      </div>
      <div className="rbh-capacity-meta">
        <span className="rbh-capacity-available">可用 {availableText}</span>
        <Popover
          open={open}
          onOpenChange={setOpen}
          content={details}
          trigger={['hover', 'click']}
          placement="bottomRight"
          arrow={false}
        >
          <button
            type="button"
            className="rbh-capacity-info"
            aria-label={`${name}明细`}
            aria-expanded={open}
            onFocus={() => setOpen(true)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                // Esc 只关明细气泡，不传给抽屉（否则会连同抽屉一起关闭）。
                event.stopPropagation();
                setOpen(false);
              }
            }}
          >
            <InfoCircleOutlined aria-hidden />
          </button>
        </Popover>
      </div>
    </div>
  );
}
