import { CloseOutlined } from '@ant-design/icons';
import { Button, Drawer, Flex, Grid, Tabs, Typography } from 'antd';
import type { DrawerProps } from 'antd';
import { useEffect, useId, useRef, type ReactNode } from 'react';
import '../../styles/components.css';

export interface RightDrawerDetailTab {
  key: string;
  label: ReactNode;
  children?: ReactNode;
}

export type RightDrawerDetailProps = {
  open: boolean;
  onClose: () => void;
  /** 抽屉标题；同时作为 dialog 的可访问名称。 */
  title: ReactNode;
  /** LISA 详情头部左侧 40×40 圆角图标；容器与配色由组件统一。 */
  icon?: ReactNode;
  /** 副标题：必须是真实字段（挂载路径、策略名/开始时间等），不得复读标题。 */
  subTitle?: ReactNode;
  /** 标题行右侧的状态标签（如「已启用/已停用」），与标题同一水平线垂直居中。 */
  status?: ReactNode;
  /** 标题与页签之间的通栏区域（读取失败提示、详情摘要等）。 */
  banner?: ReactNode;
  tabs?: RightDrawerDetailTab[];
  tabBarExtraContent?: ReactNode;
  activeKey?: string;
  onTabChange?: (key: string) => void;
  /** 无页签时直接展示分组内容。 */
  children?: ReactNode;
  /** 默认 1000：详情抽屉在 1440 下收窄 100px，同时保证存储池/OST/MDT 全部列不横滚。 */
  width?: number;
  /** 切换页签时卸载未激活内容；运行详情的明细表用它控制请求范围。 */
  destroyInactiveTabs?: boolean;
  drawerProps?: Omit<DrawerProps, 'open' | 'onClose' | 'width' | 'title' | 'closable' | 'mask' | 'placement'>;
};

/**
 * 命中这些容器（任意抽屉、弹窗、气泡、下拉）的点击不算「点击抽屉外」。
 *
 * 详情抽屉内部还会叠加 680 表单抽屉、中弹确认框与 Popover，
 * 它们都由 Portal 渲染在 body 下，需要统一排除，避免嵌套操作把外层详情关掉。
 */
export const overlaySelector = [
  '.ant-drawer',
  '.ant-modal-root',
  '.ant-popover',
  '.ant-popconfirm',
  '.ant-dropdown',
  '.ant-select-dropdown',
  '.ant-picker-dropdown',
  '.ant-tooltip',
  '.ant-message',
  '.ant-notification',
].join(', ');

/**
 * 点击的链接是否正好指向当前地址：hash 路由下「点当前详情自己的链接」不会改变 hash，
 * 若把它当成点外关闭，就会在毫无导航的情况下把抽屉关掉。
 *
 * 必须比较完整 hash（含 query），只比 pathname 会把同一详情的不同页签误判成同一条。
 */
export function targetsCurrentHash(nodes: EventTarget[]): boolean {
  const anchor = nodes.find((node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement);
  if (!anchor) return false;
  const href = anchor.getAttribute('href');
  if (!href) return false;
  try {
    return new URL(href, window.location.href).hash === window.location.hash;
  } catch {
    return false;
  }
}

/**
 * LISA `RightDrawerDetail` 的移植版本：右侧详情抽屉，承载「标题 + Tabs」。
 *
 * 与原实现的差异：
 * - 去掉 intl、权限与 less 依赖，标题/页签文案由调用方直接传入；
 * - `mask={false}` 时 `maskClosable` 不生效，因此显式监听文档点击实现「点击抽屉外关闭」；
 * - 宽度可配（默认 1000，最多 92vw）：antd 5 的 `style` 落在抽屉根节点（rootStyle），
 *   限制面板宽度必须用 `styles.wrapper`（即 .ant-drawer-content-wrapper）。
 * - 头部只承载标题/状态/副标题与关闭按钮，操作入口由调用方放进页签内容。
 */
export default function RightDrawerDetail({
  open, onClose, title, icon, subTitle, status, banner, tabs, tabBarExtraContent, activeKey, onTabChange, children,
  width = 1000, destroyInactiveTabs = false, drawerProps,
}: RightDrawerDetailProps) {
  const titleId = useId();
  const screens = Grid.useBreakpoint();
  const stackedExtra = Boolean(tabBarExtraContent) && screens.md === false;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    // 点击常让按钮自身当场被卸载（如「清除筛选」点完筛选条整块消失、
    // 「重新检查」点完 Alert 重渲染）。事件冒泡到 document 时 target 已脱离文档，
    // `target.closest()` 只能查到自己，会被误判成「点击抽屉外」并关掉详情；
    // 因此改为在 capture 阶段留存派发时固定的 composedPath()，冒泡阶段据此判断。
    let path: EventTarget[] = [];
    let hashBefore = '';
    function rememberPath(event: MouseEvent) {
      path = event.composedPath();
      hashBefore = window.location.hash;
      // 行内链接指向当前详情自身时地址栏不会变化；若放行，会在历史上再压一条相同记录，
      // 浏览器返回到列表要按两次。capture 阶段 preventDefault，React Router 会尊重它。
      if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
        && targetsCurrentHash(path)) {
        event.preventDefault();
      }
    }
    function handleClick() {
      const nodes = path;
      const navigated = hashBefore !== window.location.hash;
      path = [];
      // 同一次点击已经修改了地址栏（品牌链接、侧边栏菜单、列表里另一行详情、
      // 统计卡筛选等）：由那次导航说了算，不能再补一次「回列表」把它覆盖掉。
      if (navigated) return;
      // 点击的是当前详情自身的链接（href 与地址栏完整 hash 相同）：地址栏不会变化，
      // 不能因此把抽屉关掉。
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
      className="rbh-drawer-detail"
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
      <div className="rbh-drawer-detail-body">
        <div className="rbh-drawer-detail-header">
          {icon && <span className="rbh-drawer-detail-icon" aria-hidden="true">{icon}</span>}
          <div className="rbh-drawer-detail-heading">
            <div className="rbh-drawer-detail-title-line">
              {/* 标题单行省略：390 宽不换行、不横向滚动；可访问名称仍是完整标题。 */}
              <Typography.Title level={4} id={titleId} className="rbh-drawer-detail-title" ellipsis>{title}</Typography.Title>
              {status && <span className="rbh-drawer-detail-status">{status}</span>}
            </div>
            {subTitle && <Typography.Text type="secondary" className="rbh-drawer-detail-subtitle">{subTitle}</Typography.Text>}
          </div>
          {/* 头部只有关闭按钮：详情自己的操作入口放在页签内容里，不放标题行。 */}
          <Flex gap={8} align="center" wrap justify="flex-end" className="rbh-drawer-detail-actions">
            <Button type="text" aria-label="关闭抽屉" icon={<CloseOutlined aria-hidden />} onClick={onClose} />
          </Flex>
        </div>
        <div className="rbh-drawer-detail-content">
          {banner}
          {stackedExtra && <div className="rbh-drawer-detail-stacked-extra">{tabBarExtraContent}</div>}
          {children ?? <Tabs className="rbh-tabs rbh-drawer-detail-tabs" activeKey={activeKey} onChange={onTabChange}
            items={tabs} tabBarExtraContent={stackedExtra ? undefined : tabBarExtraContent} destroyOnHidden={destroyInactiveTabs} />}
        </div>
      </div>
    </Drawer>
  );
}
