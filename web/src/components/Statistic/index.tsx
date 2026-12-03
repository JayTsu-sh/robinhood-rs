import { CheckCircleFilled, CloseCircleFilled, ExclamationCircleFilled, FilterFilled, LoadingOutlined, PauseCircleFilled } from '@ant-design/icons';
import { Card, Col, Row, Space, Statistic } from 'antd';
import { useId, type ReactNode } from 'react';
import { EMPTY_TEXT } from '../utils/symbols';
import '../../styles/components.css';

export type StatisticStatus = 'healthy' | 'warning' | 'error' | 'normal' | 'important' | 'success';

/** 列表页统计项的图标语义：成功 / 失败 / 警告与进行中 / 信息加载（对齐 LISA 任务列表）。 */
export type StatisticIconKind = 'success' | 'error' | 'warning' | 'loading' | 'running' | 'paused' | 'completed';

export type StatisticAccent = 'success' | 'muted';

export type StatisticItem = {
  key: string;
  title: ReactNode;
  value?: number | string;
  /** 数值语义色，对应 LISA Statistic/index.less 里的状态类 */
  status?: StatisticStatus;
  icon?: ReactNode;
  accent?: StatisticAccent;
  active?: boolean;
  ariaLabel?: string;
  onClick?: () => void;
};

export type StatisticCardsProps = {
  items: StatisticItem[];
  /** 大屏列宽：默认超过 4 项按 4，否则按 6（沿用旧 InventoryStatistics 的断点口径） */
  lg?: number;
  className?: string;
};

export type StatisticInlineProps = {
  items: StatisticItem[];
  className?: string;
};

/**
 * LISA 任务列表的统计项图标：成功绿色对勾、失败红色叉、进行中琥珀警示、加载蓝色 Loading。
 * LISA 原始实现依赖 iconfont，这里改用 antd 图标保证离线可用。
 */
export function statisticIcon(kind: StatisticIconKind): ReactNode {
  if (kind === 'success' || kind === 'completed') {
    return <CheckCircleFilled className="rbh-stat-icon rbh-stat-icon-success" aria-hidden />;
  }
  if (kind === 'paused') return <PauseCircleFilled className="rbh-stat-icon rbh-stat-icon-paused" aria-hidden />;
  if (kind === 'error') {
    return <CloseCircleFilled className="rbh-stat-icon rbh-stat-icon-error" aria-hidden />;
  }
  if (kind === 'warning') {
    return <ExclamationCircleFilled className="rbh-stat-icon rbh-stat-icon-warning" aria-hidden />;
  }
  return <LoadingOutlined spin className="rbh-stat-icon rbh-stat-icon-loading" aria-hidden />;
}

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

/**
 * LISA 任务列表的内联统计条：单行 grid、无卡片外壳；
 * 数字 20px 主色在上、标签 14px 在下，每项左侧 1px 竖线，整块底部一条分隔线。
 * 传入 onClick 的项渲染为可点击筛选按钮（支持 hover/active/focus-visible 反馈）。
 * 规则全部收敛在 `.rbh-stat-inline` 作用域内，不影响详情页/预览页的 antd Statistic。
 */
export function StatisticInline({ items, className }: StatisticInlineProps) {
  const idPrefix = useId();
  return (
    <div className={className ? `rbh-stat-inline ${className}` : 'rbh-stat-inline'}>
      {items.map(({ key, title, value, icon, accent, active, ariaLabel, onClick }) => {
        const titleNode = icon ? <span className="rbh-stat-inline-label">{icon}{title}</span> : title;
        if (!onClick) {
          return <Statistic key={key} title={titleNode} value={value ?? EMPTY_TEXT} />;
        }
        const valueId = `${idPrefix}-${key}`;
        const accentClass = accent ? ` rbh-stat-inline-accent-${accent}` : '';
        const activeClass = active ? ' rbh-stat-inline-button-active' : '';
        return (
          <button
            key={key}
            type="button"
            className={`rbh-stat-inline-button${accentClass}${activeClass}`}
            aria-pressed={Boolean(active)}
            aria-label={ariaLabel}
            aria-describedby={valueId}
            onClick={onClick}
          >
            {active && <span className="rbh-stat-selected-badge"><FilterFilled aria-hidden />已筛选</span>}
            <Statistic
              title={titleNode}
              value={value ?? EMPTY_TEXT}
              valueRender={(node) => <span id={valueId}>{node}</span>}
            />
          </button>
        );
      })}
    </div>
  );
}
