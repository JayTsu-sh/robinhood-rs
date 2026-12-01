import { RedoOutlined } from '@ant-design/icons';
import { Button, Tooltip } from 'antd';
import type { ToolbarRefreshConfig } from '../typing';
import { isToolHidden } from '../typing';

/** 工具栏「刷新」：图标按钮 + Tooltip，与 LISA Toolbar/components/Refresh 一致。 */
export default function Refresh({
  onClick,
  loading,
  disabled,
  title = '刷新',
  hidden,
  show,
}: ToolbarRefreshConfig) {
  if (isToolHidden({ hidden, show })) {
    return null;
  }
  return (
    <Tooltip title={title}>
      <Button
        icon={<RedoOutlined aria-hidden />}
        aria-label={title}
        loading={loading}
        disabled={disabled}
        onClick={onClick}
      />
    </Tooltip>
  );
}
