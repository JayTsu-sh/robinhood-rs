import { Card, Col, Row, Space, Statistic } from 'antd';
import type { ReactNode } from 'react';
import { EMPTY_TEXT } from '../utils/symbols';
import '../../styles/components.css';

export type StatisticStatus = 'healthy' | 'warning' | 'error' | 'normal' | 'important' | 'success';

export type StatisticItem = {
  key: string;
  title: ReactNode;
  value?: number | string;
  /** 数值语义色，对应 LISA Statistic/index.less 里的状态类 */
  status?: StatisticStatus;
  icon?: ReactNode;
  onClick?: () => void;
};

export type StatisticCardsProps = {
  items: StatisticItem[];
  /** 大屏列宽：默认超过 4 项按 4，否则按 6（沿用旧 InventoryStatistics 的断点口径） */
  lg?: number;
  className?: string;
};

/**
 * LISA 页头指标卡：Card + Statistic，统一边框/圆角/间距，数值 24px 粗体。
 * 与 LISA `components/Statistic` 的视觉契约一致，但不依赖 ProCard.Group。
 */
export default function StatisticCards({ items, lg, className }: StatisticCardsProps) {
  const lgSpan = lg ?? (items.length > 4 ? 4 : 6);
  const rowClassName = className ? `rbh-statistic-row ${className}` : 'rbh-statistic-row';

  return (
    <Row className={rowClassName} gutter={[16, 16]}>
      {items.map(({ key, title, value, status, icon, onClick }) => (
        <Col key={key} xs={12} md={8} lg={lgSpan}>
          <Card
            variant="outlined"
            className={status ? `rbh-statistic-card rbh-statistic-card-${status}` : 'rbh-statistic-card'}
            styles={{ body: { padding: '14px 16px' } }}
            onClick={onClick}
            role={onClick ? 'button' : undefined}
            tabIndex={onClick ? 0 : undefined}
          >
            <Statistic
              title={icon ? <Space size={4} align="baseline">{icon}{title}</Space> : title}
              value={value ?? EMPTY_TEXT}
            />
          </Card>
        </Col>
      ))}
    </Row>
  );
}
