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
  /** progressbar 的可访问名称。 */
  label?: string;
  className?: string;
  /**
   * 不可用容量：由存储池和 OST 统计提供。传 undefined/null 时条只画「已用 + 可用」两段，
   * 内联数据也不展示「不可用」；不要由组件用 total-used-available 自行推算。
   */
  unavailable?: number | null;
  /** 表格的图例已放在表头，行内只展示标记与数值。 */
  compactSummary?: boolean;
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

/**
 * LISA 容量单元格：第一行「6px 条 + 右对齐加粗百分比」，第二行内联数据
 * `总量 · 已用 · 可用`（存储池和 OST 再追加 `不可用`）。不使用 info 图标 / Popover。
 */
export default function CapacityBar({ sample, unit = 'bytes', label, className, unavailable, compactSummary = false }: Props) {
  if (!sample) return <span className="rbh-capacity-empty">{EMPTY_TEXT}</span>;

  const format = unit === 'bytes' ? formatCapacityBytes : formatCapacityCount;
  const totalText = format(sample.total);
  const usedText = format(sample.used);
  const availableText = format(sample.available);
  // 不可用由调用方显式传入。
  const hasUnavailable = unavailable !== undefined && unavailable !== null;
  const ratioText = formatCapacityRatio(sample.ratio);
  const tone = capacityTone(sample.ratio);
  const ratioKnown = usable(sample.ratio);
  const totalKnown = usable(sample.total);
  const percentValue = ratioKnown ? Math.min(100, Math.max(0, sample.ratio! * 100)) : 0;
  // aria-valuenow 用百分数（最多 4 位小数），<0.01% 这类极小值仍能被读屏正确表达。
  const ariaValue = Math.round(percentValue * 10_000) / 10_000;
  const name = label ?? '容量使用率';
  // 第二行内联数据沿用原始字段与既有格式化精度。
  const detailsText = [
    `总量 ${totalText}`,
    `已用 ${usedText}`,
    `可用 ${availableText}`,
    ...(hasUnavailable ? [`不可用 ${format(unavailable as number)}`] : []),
  ].join(' · ');
  // 总量未知不画条；使用率 >0 才画填充，极小占比由 CSS min-width 保底 6px。
  const showFill = ratioKnown && sample.ratio! > 0;
  // 分段宽度：已用按使用率，可用按 available/total；不可用段由 flex 填满余量。
  const totalPositive = totalKnown && sample.total! > 0;
  const availableWidth = totalPositive && usable(sample.available)
    ? Math.min(100, Math.max(0, sample.available! / sample.total! * 100))
    : 0;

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
      {availableWidth > 0 && (
        <span
          className="rbh-capacity-segment rbh-capacity-segment-available"
          style={{ width: `${availableWidth}%` }}
        />
      )}
      {hasUnavailable && unavailable > 0 && <span className="rbh-capacity-segment rbh-capacity-segment-unavailable" />}
    </div>
  ) : null;

  return (
    <div className={['rbh-capacity', className].filter(Boolean).join(' ')}>
      <div className="rbh-capacity-main">
        {track}
        <span className="rbh-capacity-ratio">{ratioText}</span>
      </div>
      <div className="rbh-capacity-summary">{compactSummary ? <div className="storage-capacity-values">
        {[
          ['total', '总量', totalText], ['used', '已用', usedText], ['available', '可用', availableText],
          ...(hasUnavailable ? [['unavailable', '不可用', format(unavailable as number)]] : []),
        ].map(([key, title, value]) => <span key={key} className="storage-capacity-value" aria-label={`${title} ${value}`} title={`${title} ${value}`}>
          <i className={`storage-capacity-marker storage-capacity-marker-${key}`} aria-hidden />{value}
        </span>)}
      </div> : detailsText}</div>
    </div>
  );
}
