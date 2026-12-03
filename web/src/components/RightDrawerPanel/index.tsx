import { CloseOutlined } from '@ant-design/icons';
import { Button, Drawer, Typography } from 'antd';
import type { DrawerProps } from 'antd';
import { useId, type ReactNode } from 'react';
import '../../styles/components.css';

export type RightDrawerPanelProps = {
  open: boolean;
  onClose: () => void;
  /** 抽屉标题；同时作为 dialog 的可访问名称。 */
  title: ReactNode;
  /** 副标题：真实字段（如「策略 #7 · 修订 2」），不得复读标题。 */
  subTitle?: ReactNode;
  /** 标题行右侧的状态标签。 */
  status?: ReactNode;
  /** 默认 720：新建/编辑策略等表单的阅读宽度（680-760），比详情抽屉窄。 */
  width?: number;
  /** 内容区：表单自己负责「内容滚动 + sticky footer」的布局。 */
  children: ReactNode;
  drawerProps?: Omit<DrawerProps, 'open' | 'onClose' | 'width' | 'title' | 'closable' | 'mask' | 'placement'>;
};

/**
 * 创建、编辑表单的强阻塞抽屉：显示遮罩，禁止点击外部或 Esc 退出。
 * 底部操作条由表单内容自己布局，关闭仅通过明确的关闭或取消入口触发。
 */
export default function RightDrawerPanel({
  open, onClose, title, subTitle, status, width = 720, children, drawerProps,
}: RightDrawerPanelProps) {
  const titleId = useId();

  return (
    <Drawer
      className="rbh-drawer-panel"
      placement="right"
      width={width}
      closable={false}
      mask
      destroyOnHidden
      open={open}
      onClose={onClose}
      aria-labelledby={titleId}
      {...drawerProps}
      maskClosable={false}
      keyboard={false}
      styles={{ ...drawerProps?.styles, wrapper: { maxWidth: '92vw', ...drawerProps?.styles?.wrapper } }}
    >
      <div className="rbh-drawer-panel-body">
        <div className="rbh-drawer-panel-header">
          <div className="rbh-drawer-panel-heading">
            <div className="rbh-drawer-panel-title-line">
              <Typography.Title level={4} id={titleId} className="rbh-drawer-panel-title" ellipsis>{title}</Typography.Title>
              {status && <span className="rbh-drawer-panel-status">{status}</span>}
            </div>
            {subTitle && <Typography.Text type="secondary" className="rbh-drawer-panel-subtitle">{subTitle}</Typography.Text>}
          </div>
          <Button type="text" aria-label="关闭抽屉" icon={<CloseOutlined aria-hidden />} onClick={onClose} />
        </div>
        <div className="rbh-drawer-panel-content">{children}</div>
      </div>
    </Drawer>
  );
}
