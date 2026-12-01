import { CloseOutlined } from '@ant-design/icons';
import { Button, Drawer, Typography } from 'antd';
import type { DrawerProps } from 'antd';
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { overlaySelector, targetsCurrentHash } from '@/components/RightDrawerDetail';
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
 * LISA 右侧表单抽屉壳：与详情抽屉同为无遮罩右侧抽屉，但语义是「填表」而不是「看详情」——
 * 只有标题行 + 内容区，不含页签；底部操作条由表单内容自己 sticky 在抽屉下沿。
 *
 * 与 `RightDrawerForm`（ProComponents DrawerForm 封装）的分工：那个负责 LISA 常规
 * 「标题 + 字段 + 提交按钮」表单；这里给需要自定义滚动区与 footer（如策略向导）的长表单用。
 *
 * 点击抽屉外关闭的判定与 RightDrawerDetail 共用同一套浮层排除规则：
 * 嵌在抽屉里的下拉、弹窗、气泡点击不会误关抽屉；点当前地址自身的链接也不会。
 */
export default function RightDrawerPanel({
  open, onClose, title, subTitle, status, width = 720, children, drawerProps,
}: RightDrawerPanelProps) {
  const titleId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    let path: EventTarget[] = [];
    let hashBefore = '';
    function rememberPath(event: MouseEvent) {
      path = event.composedPath();
      hashBefore = window.location.hash;
      // 指向当前表单自身地址的链接不会改变 hash，放行会在历史里重复压栈。
      if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
        && targetsCurrentHash(path)) {
        event.preventDefault();
      }
    }
    function handleClick() {
      const nodes = path;
      const navigated = hashBefore !== window.location.hash;
      path = [];
      // 同一次点击已经触发导航（列表行、侧栏菜单等）：由那次导航接管抽屉切换。
      if (navigated) return;
      if (targetsCurrentHash(nodes)) return;
      if (nodes.some((node) => node instanceof Element && node.matches(overlaySelector))) return;
      closeRef.current();
    }
    // 打开抽屉的那次点击仍在派发中，推迟到下一个任务再挂监听。
    const timer = window.setTimeout(() => {
      document.addEventListener('click', rememberPath, true);
      document.addEventListener('click', handleClick);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('click', rememberPath, true);
      document.removeEventListener('click', handleClick);
    };
  }, [open]);

  return (
    <Drawer
      className="rbh-drawer-panel"
      placement="right"
      width={width}
      closable={false}
      mask={false}
      destroyOnHidden
      open={open}
      onClose={onClose}
      aria-labelledby={titleId}
      {...drawerProps}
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
