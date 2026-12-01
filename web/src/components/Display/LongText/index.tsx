import { Tooltip, Typography } from 'antd';
import type { TooltipProps } from 'antd';
import type { ParagraphProps } from 'antd/es/typography/Paragraph';
import type { ReactNode } from 'react';
import '../../../styles/components.css';

const { Paragraph } = Typography;

export type LongTextProps = Omit<ParagraphProps, 'ellipsis' | 'children'> & {
  /** 文本内容；为空时不展示 tooltip/原生 title */
  text: ReactNode;
  maxWidth?: number | string;
  /** 省略行数，默认 1 行 */
  rows?: number;
  tooltipProps?: TooltipProps;
  /** default：用原生 title 兜底；tooltip：用 antd Tooltip 展示全文 */
  fullType?: 'default' | 'tooltip';
  /** 是否在省略时展示全文，默认 true */
  showFull?: boolean;
};

/**
 * 长文本单元格：默认单行省略，省略时悬停展示全文。
 *
 * 移植自 LISA `Display/LongText`。与 LISA 的差异：不再依赖 onEllipsis 回调
 * （LISA 里该状态实际未被使用），改为「有内容且允许展示全文」即挂载全文，
 * 避免反复渲染时省略状态被判成已省略的问题。父级需是 block 盒子。
 */
export default function LongText({
  text,
  maxWidth,
  rows = 1,
  tooltipProps = {},
  fullType = 'default',
  showFull = true,
  style,
  ...rest
}: LongTextProps) {
  const { styles: tooltipStyles, ...restTooltipProps } = tooltipProps;
  const hasText = text !== undefined && text !== null && text !== '';
  const fullEnabled = hasText && showFull;
  const isTooltip = fullEnabled && fullType === 'tooltip';
  const isDefault = fullEnabled && fullType === 'default';

  return (
    <div className="rbh-long-text">
      <Tooltip
        title={<div className="rbh-scroll-bar">{text}</div>}
        placement="topLeft"
        // 未启用 tooltip 时只隐藏浮层，保留悬停行为，避免 open 状态被外部反复改写
        styles={isTooltip ? tooltipStyles : { root: { display: 'none' } }}
        {...(isTooltip ? restTooltipProps : {})}
      >
        <Paragraph ellipsis={{ rows }} style={{ maxWidth, ...style }} {...rest}>
          <span title={isDefault && typeof text === 'string' ? text : undefined}>{text}</span>
        </Paragraph>
      </Tooltip>
    </div>
  );
}
