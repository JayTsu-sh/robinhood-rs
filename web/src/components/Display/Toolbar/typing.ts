import type { ButtonProps } from 'antd';
import type { ReactNode } from 'react';

/** 显隐开关：hidden 优先，同时兼容 LISA 的 show 写法 */
export type ToolVisibility = {
  hidden?: boolean;
  show?: boolean;
};

export function isToolHidden({ hidden, show }: ToolVisibility): boolean {
  if (hidden !== undefined) return hidden;
  return show === false;
}

export type ToolbarButtonConfig = Omit<ButtonProps, 'children'> &
  ToolVisibility & {
    /** 中文按钮文案，缺省由各按钮自身给出 */
    title?: ReactNode;
  };

export type ToolbarSearchConfig = ToolVisibility & {
  /** 半受控值：外部变化时同步到输入框 */
  value?: string;
  /** 触发搜索（Input.Search 回车/点击图标） */
  trigger?: (value: string) => void;
  /** 值变更（每次输入） */
  onChange?: (value: string) => void;
  placeholder?: string;
  width?: number;
  /** frontend：输入即触发；backend：仅回车/点击触发（默认） */
  type?: 'frontend' | 'backend';
};

export type ToolbarFilterConfig = ToolVisibility & {
  /** 直接给出筛选节点 */
  node?: ReactNode;
  /** 或延迟渲染筛选节点 */
  render?: () => ReactNode;
};

export type ToolbarRefreshConfig = ToolVisibility & {
  onClick?: () => void;
  loading?: boolean;
  disabled?: boolean;
  /** Tooltip 文案 */
  title?: string;
};
