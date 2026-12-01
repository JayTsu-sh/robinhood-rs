import type { Page } from '@playwright/test';

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * LISA 外壳的页面标题由 PageContainer 渲染成 span.ant-page-header-heading-title，
 * 不输出 heading 语义，因此按真实标记精确定位，而不是 getByRole('heading')。
 */
export function pageTitle(page: Page, name: string) {
  return page.locator('.ant-page-header-heading-title').filter({ hasText: new RegExp(`^${escapeRegExp(name)}$`) });
}

/**
 * 详情抽屉（RightDrawerDetail）：标题 h4 经 aria-labelledby 成为 antd Drawer
 * 面板（role="dialog"）的可访问名称，因此按 dialog 名称定位，
 * 同时可拿它做作用域，避开列表页上同名的链接/按钮。
 */
export function drawerTitle(page: Page, name: string) {
  return page.getByRole('dialog', { name: new RegExp(`^${escapeRegExp(name)}$`) });
}
