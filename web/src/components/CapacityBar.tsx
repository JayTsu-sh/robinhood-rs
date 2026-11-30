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
type CapacityVariant = 'full' | 'compact';

type Props = {
  /** 无采样时传入 null，单元格只显示 --。 */
  sample: CapacityValues | null | undefined;
  /** bytes：容量单位；count：inode 等计数值。 */
  unit?: CapacityUnit;
  /** full：总/已用/可用在上、条 + 百分比在下；compact：总量在上、条 + 百分比在下。 */
  variant?: CapacityVariant;
  /** progressbar 的可访问名称。 */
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

/** 容量格式化：未知值统一显示 --，与列表 / 抽屉 / OST / MDT 共用同一套口径。 */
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

export default function CapacityBar({
  sample, unit = 'bytes', variant = 'compact', label, className,
}: Props) {
  if (!sample) return <span className="rbh-capacity-empty">{EMPTY_TEXT}</span>;

  const format = unit === 'bytes' ? formatCapacityBytes : formatCapacityCount;
  const totalText = format(sample.total);
  const usedText = format(sample.used);
  const availableText = format(sample.available);
  const ratioText = formatCapacityRatio(sample.ratio);
  const tone = capacityTone(sample.ratio);
  const ratioKnown = usable(sample.ratio);
  const percentValue = ratioKnown ? Math.min(100, Math.max(0, sample.ratio! * 100)) : 0;
  // aria-valuenow 用百分数（最多 4 位小数），<0.01% 这类极小值仍能被读屏正确表达。
  const ariaValue = Math.round(percentValue * 10_000) / 10_000;
  const details = variant === 'compact'
    ? `${totalText} · ${ratioText}`
    : `总 ${totalText} · 已用 ${usedText} · 可用 ${availableText} · ${ratioText}`;
  // 使用率 >0 才画填充；极小占比由 CSS min-width 保底 2px，0 或未知不画。
  const showFill = ratioKnown && sample.ratio! > 0;

  const track = (
    <div
      className="rbh-capacity-track"
      role="progressbar"
      aria-label={label ?? '容量使用率'}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={ratioKnown ? ariaValue : undefined}
      aria-valuetext={details}
      title={details}
    >
      {showFill && (
        <span
          className={`rbh-capacity-fill rbh-capacity-fill-${tone}`}
          style={{ width: `${percentValue}%` }}
        />
      )}
    </div>
  );

  // 百分比独立成节点、排在进度条之后；条自适应剩余宽度，百分比不换行、不压条。
  const ratio = <span className={`rbh-capacity-ratio rbh-capacity-ratio-${tone}`}>{ratioText}</span>;
  const meter = (
    <div className="rbh-capacity-meter">
      {track}
      {ratio}
    </div>
  );

  return (
    <div className={['rbh-capacity', `rbh-capacity-${variant}`, className].filter(Boolean).join(' ')}>
      {variant === 'full' ? (
        <div className="rbh-capacity-text">
          <span>总 {totalText}</span>
          <span>· 已用 {usedText}</span>
          <span>· 可用 {availableText}</span>
        </div>
      ) : (
        <div className="rbh-capacity-summary">
          <span>{totalText}</span>
        </div>
      )}
      {meter}
    </div>
  );
}
