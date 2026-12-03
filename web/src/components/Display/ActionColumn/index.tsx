import { LoadingOutlined, MoreOutlined } from '@ant-design/icons';
import { Dropdown, Space, Spin, Tooltip, Typography } from 'antd';
import type { MenuProps } from 'antd';
import type { ReactNode } from 'react';
import { useState } from 'react';
import { isToolHidden } from '../Toolbar/typing';
import '../../../styles/components.css';

export type ActionColumnItem = {
  key: string;
  /** 中文操作名；不再走 component.button.{key} 的国际化 */
  title: ReactNode;
  /** 悬停提示，如禁用原因 */
  tooltipTitle?: ReactNode;
  disabled?: boolean;
  /**
   * 危险操作：内联文本操作与下拉项都使用危险色。
   * 内联位传了 node 时由调用方自行给节点上危险色（如 danger Button）。
   */
  danger?: boolean;
  /** 显隐：hidden 优先，show=false 等价于 hidden */
  hidden?: boolean;
  show?: boolean;
  /** 外部控制的 loading（内部 async 自动 loading 之外的补充） */
  loading?: boolean;
  /**
   * 内联项的现成节点（如带 href 的 Link、danger Button）。
   * 传了 node 时内联位直接渲染该节点；
   * 没有 handle 的 node-only 动作被收进下拉时同样渲染该节点，避免点击无响应；
   * 不传 node 则沿用 Typography.Link + handle 的文本操作。
   */
  node?: ReactNode;
  handle?: (event?: React.MouseEvent<HTMLElement>) => void | Promise<unknown>;
};

export type ActionColumnProps = {
  actions: ActionColumnItem[];
  /** 内联展示数量，其余进下拉；为 0 时全部进下拉 */
  showNum?: number;
  /** 自定义下拉触发元素 */
  moreNode?: ReactNode;
  /** 当前操作列下拉菜单的局部样式类。 */
  menuClassName?: string;
  /** 内联项间距，默认 16 */
  spaceSize?: number;
};

/**
 * 表格操作列：前 showNum 项内联，其余收进「⋮」下拉。
 *
 * LISA 形态：主操作是蓝色文字链接，右侧单个竖排三点图标（无边框/无背景）；
 * 危险操作在菜单里用危险色。操作区内的点击都阻断冒泡，避免误触整行点击。
 *
 * 移植自 LISA `Display/ActionColumn`：去掉 Access/permissionCode，改用 action.hidden 控制显隐；
 * 保留 loading 与异步 handle 语义（返回 Promise 时按钮自 loading，且防重复点击）。
 * 内联项可用 `node` 提供现成节点，便于保留链接/按钮语义。
 */
export default function ActionColumn({ actions, showNum = 2, moreNode, menuClassName, spaceSize = 16 }: ActionColumnProps) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<Record<string, boolean>>({});

  const visibleActions = actions.filter((item) => item && !isToolHidden(item));
  const inlineActions = showNum > 0 ? visibleActions.slice(0, showNum) : [];
  const dropdownActions = visibleActions.slice(inlineActions.length);

  const isLoading = (item: ActionColumnItem) => Boolean(item.loading || pending[item.key]);

  async function run(item: ActionColumnItem) {
    if (item.disabled || isLoading(item) || !item.handle) {
      return;
    }
    setOpen(false);
    const result = item.handle();
    if (result instanceof Promise) {
      setPending((old) => ({ ...old, [item.key]: true }));
      try {
        await result;
      } catch {
        // 失败提示由调用方负责，这里只保证 loading 复位
      } finally {
        setPending((old) => ({ ...old, [item.key]: false }));
      }
    }
  }

  const menuItems: MenuProps['items'] = dropdownActions.map((item) => {
    // node-only 动作没有 handle：下拉项直接渲染节点，保留原有的链接/按钮语义；
    // 有 handle 的动作仍用标题文本，危险色与禁用态由菜单项本身提供。
    const content = item.node && !item.handle ? item.node : item.title;
    return {
      key: item.key,
      disabled: Boolean(item.disabled) || Boolean(pending[item.key]),
      danger: Boolean(item.danger),
      icon: isLoading(item) ? <LoadingOutlined spin /> : undefined,
      label: item.tooltipTitle ? (
        <Tooltip title={item.tooltipTitle} placement="right">
          {/* 禁用菜单项不接收指针事件，提示触发节点需显式接收悬停。 */}
          <span style={{ display: 'block', pointerEvents: 'auto' }}>{content}</span>
        </Tooltip>
      ) : (
        content
      ),
    };
  });

  return (
    <div className="rbh-action-column" onClick={(event) => event.stopPropagation()}>
      <Space size={spaceSize} wrap>
        {inlineActions.map((item) => (item.node ? (
          <span key={item.key} className="rbh-action-inline">{item.node}</span>
        ) : (
          <Tooltip key={item.key} title={item.tooltipTitle}>
            <Spin
              spinning={isLoading(item)}
              indicator={item.loading ? <LoadingOutlined spin /> : undefined}
              size="small"
            >
              <Typography.Link type={item.danger ? 'danger' : undefined}
                onClick={() => void run(item)} disabled={item.disabled}>
                {item.title}
              </Typography.Link>
            </Spin>
          </Tooltip>
        )))}
        {dropdownActions.length > 0 && (
          <Dropdown
            trigger={['click']}
            placement="bottomRight"
            open={open}
            onOpenChange={setOpen}
            menu={{
              className: menuClassName,
              items: menuItems,
              onClick: ({ key }) => {
                const target = dropdownActions.find((item) => item.key === key);
                if (target) {
                  void run(target);
                }
              },
            }}
          >
            {moreNode ?? (
              <button type="button" className="rbh-action-more" aria-label="更多操作" aria-expanded={open}>
                <MoreOutlined className="rbh-action-more-icon" aria-hidden />
              </button>
            )}
          </Dropdown>
        )}
      </Space>
    </div>
  );
}
