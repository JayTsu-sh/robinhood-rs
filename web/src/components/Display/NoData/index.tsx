import { Empty } from 'antd';
import type { EmptyProps } from 'antd';

export type NoDataProps = Omit<EmptyProps, 'image'>;

/**
 * 列表/表格空态：移植自 LISA `Display/NoData`，固定使用简单插图，
 * 文案统一中文（默认「暂无数据」），不再走 i18n。
 */
export default function NoData({ description = '暂无数据', ...rest }: NoDataProps) {
  return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={description} {...rest} />;
}
