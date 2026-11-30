import { Button } from 'antd';
import type { ToolbarButtonConfig } from '../typing';
import { isToolHidden } from '../typing';

/** 工具栏「创建」：主色按钮，默认文案 创建（LISA component.button.create）。 */
export default function Create({ title = '创建', hidden, show, ...buttonProps }: ToolbarButtonConfig) {
  if (isToolHidden({ hidden, show })) {
    return null;
  }
  return (
    <Button key="create" type="primary" {...buttonProps}>
      {title}
    </Button>
  );
}
