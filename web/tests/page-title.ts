import type { Page } from '@playwright/test';

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * LISA 外壳的页面标题由 PageContainer 渲染成 span.ant-page-header-heading-title，
 * 不输出 heading 语义，因此按真实标记精确定位，而不是 getByRole('heading')。
 */
export function pageTitle(page: Page, name: string) {
  return page.locator('.ant-page-header-heading-title').filter({ hasText: new RegExp(`^${escapeRegExp(name)}$`) });
}
