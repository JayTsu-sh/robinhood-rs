import { Flex } from 'antd';
import type { ReactNode } from 'react';
import { Fragment } from 'react';
import Create from './components/Create';
import Delete from './components/Delete';
import Refresh from './components/Refresh';
import Search from './components/Search';
import type {
  ToolbarButtonConfig,
  ToolbarFilterConfig,
  ToolbarRefreshConfig,
  ToolbarSearchConfig,
} from './typing';
import { isToolHidden } from './typing';
import '../../../styles/components.css';

export const TOOLBAR_TOOLS = ['create', 'delete', 'search', 'filter', 'refresh'] as const;

export type ToolbarToolName = (typeof TOOLBAR_TOOLS)[number];

export type ToolbarProps = {
  create?: ToolbarButtonConfig | false;
  delete?: ToolbarButtonConfig | false;
  search?: ToolbarSearchConfig | false;
  filter?: ToolbarFilterConfig | false;
  refresh?: ToolbarRefreshConfig | false;
  /** 左侧工具顺序，默认 创建/删除 */
  leftTools?: ToolbarToolName[];
  /** 右侧工具顺序，默认 筛选/搜索/刷新 */
  rightTools?: ToolbarToolName[];
  /** 右侧额外节点（如统计标签） */
  extra?: ReactNode;
  className?: string;
};

const DEFAULT_LEFT_TOOLS: ToolbarToolName[] = ['create', 'delete'];
const DEFAULT_RIGHT_TOOLS: ToolbarToolName[] = ['filter', 'search', 'refresh'];

function renderFilter(filter?: ToolbarFilterConfig | false) {
  if (!filter || isToolHidden(filter)) {
    return null;
  }
  if (filter.node) {
    return <>{filter.node}</>;
  }
  return filter.render ? <>{filter.render()}</> : null;
}

/**
 * 表格工具栏：左侧创建/删除，右侧筛选/搜索/刷新。
 *
 * 移植自 LISA `Display/Toolbar`，用 props.hidden/disabled 取代 Access 权限包裹，
 * 只渲染调用方真正传入了回调的工具。
 */
export default function Toolbar({
  create,
  delete: deletion,
  search,
  filter,
  refresh,
  leftTools = DEFAULT_LEFT_TOOLS,
  rightTools = DEFAULT_RIGHT_TOOLS,
  extra,
  className,
}: ToolbarProps) {
  const mapping: Record<ToolbarToolName, (() => ReactNode) | undefined> = {
    create: create ? () => <Create {...create} /> : undefined,
    delete: deletion ? () => <Delete {...deletion} /> : undefined,
    search: search ? () => <Search {...search} /> : undefined,
    filter: filter ? () => renderFilter(filter) : undefined,
    refresh: refresh ? () => <Refresh {...refresh} /> : undefined,
  };

  const visibleLeft = leftTools.filter((name) => mapping[name]);
  const visibleRight = rightTools.filter((name) => mapping[name]);
  const toolbarClassName = className ? `rbh-toolbar ${className}` : 'rbh-toolbar';

  return (
    <Flex className={toolbarClassName} align="center" justify="space-between" gap={12} wrap>
      <Flex align="center" gap={6} wrap>
        {visibleLeft.map((name) => (
          <Fragment key={name}>{mapping[name]?.()}</Fragment>
        ))}
      </Flex>
      <Flex align="center" gap={6} wrap>
        {extra}
        {visibleRight.map((name) => (
          <Fragment key={name}>{mapping[name]?.()}</Fragment>
        ))}
      </Flex>
    </Flex>
  );
}
