import { Button } from 'antd';
import type { ToolbarButtonConfig } from '../typing';
import { isToolHidden } from '../typing';

/** 工具栏「删除」：默认普通按钮（批量删除场景），默认文案 删除。 */
export default function Delete({ title = '删除', hidden, show, ...buttonProps }: ToolbarButtonConfig) {
  if (isToolHidden({ hidden, show })) {
    return null;
  }
  return (
    <Button key="delete" {...buttonProps}>
      {title}
    </Button>
  );
}
