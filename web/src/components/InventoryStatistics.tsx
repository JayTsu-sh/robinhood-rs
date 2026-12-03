import StatisticCards, { StatisticInline, statisticIcon, type StatisticIconKind } from './Statistic';

type Props = {
  /** 保持既有调用契约：[[标题, 数值, 图标语义?], ...]，标题同时作为 React key */
  items: [string, number | string, StatisticIconKind?][];
  /** cards：详情页/预览用的指标卡；inline：列表页的 LISA 内联统计条 */
  variant?: 'cards' | 'inline';
  className?: string;
  actions?: Record<string, () => void>;
  activeTitle?: string;
};

/**
 * 兼容层：页面仍按二元组传入指标，内部统一由 LISA 指标组件渲染。
 * 默认仍是指标卡（详情页运行统计沿用），只有列表页显式传 `variant="inline"`。
 */
export default function InventoryStatistics({ items, variant = 'cards', className, actions, activeTitle }: Props) {
  const mapped = items.map(([title, value, icon]) => ({
    key: title,
    onClick: actions?.[title],
    active: activeTitle === title,
    ariaLabel: `筛选${title}`,
    title,
    value,
    icon: icon ? statisticIcon(icon) : undefined,
  }));
  return variant === 'inline'
    ? <StatisticInline items={mapped} className={className} />
    : <StatisticCards items={mapped} className={className} />;
}
