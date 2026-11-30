import StatisticCards from './Statistic';

type Props = {
  /** 保持既有调用契约：[[标题, 数值], ...]，标题同时作为 React key */
  items: [string, number | string][];
};

/**
 * 兼容层：页面仍按二元组传入指标，内部统一由 LISA 指标卡（Card + Statistic）渲染。
 */
export default function InventoryStatistics({ items }: Props) {
  return <StatisticCards items={items.map(([title, value]) => ({ key: title, title, value }))} />;
}
