import type { ReactNode } from 'react';
import { CloseCircleFilled, FilterFilled } from '@ant-design/icons';
import { Tag } from 'antd';

/** 三个列表共用的统计筛选回显，关闭只移除对应统计条件。 */
export default function StatisticFilterTag({ label, onClear }: { label: string; onClear: () => void }) {
  return <Tag className="rbh-statistic-filter-tag">
    <FilterFilled aria-hidden />
    {label}
    <button type="button" className="ant-tag-close-icon" aria-label={`清除${label}筛选`} onClick={onClear}>
      <CloseCircleFilled aria-hidden />
    </button>
  </Tag>;
}

/** 条件按加入顺序传入，后加入的 Tag 向左追加，固定控件保持在右侧。 */
export function ToolbarFilterTags({ children }: { children: ReactNode }) {
  return <div className="rbh-toolbar-filter-tags">{children}</div>;
}
