import { expect, test, type Page } from '@playwright/test';
import { drawerTitle } from './page-title';

type Viewport = { width: number; height: number };

const capacity = { status: 'missing', attemptedAt: null, sample: null, reason: null } as const;

const policy = {
  id: 42,
  revision: 7,
  idExact: '42',
  revisionExact: '7',
  definition: {
    metadata: { name: '按访问时间降温' },
    spec: {
      enabled: false,
      target: { filesystem: 'lab-a' },
      trigger: { type: 'manual' },
      // toTieringPolicy 只保留能推导出 源池→目标池 的策略，缺 pair 会被整行过滤。
      rules: {
        defaults: { action: { type: 'lustre.pool_migrate', params: { sourcePool: 'hot', targetPool: 'warm' } } },
        entries: [{ decision: 'execute', action: { params: { targetPool: 'cold' } } }],
      },
    },
  },
};

async function stub(page: Page) {
  await page.route('**/api/filesystems/management', (route) => route.fulfill({ json: {
    canCreateMount: false, resources: [], availableMounts: [],
  } }));
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: [{
    id: 'lab-a',
    mountPath: '/mnt/lab-a',
    mountStatus: 'mounted',
    collectionStatus: 'collected',
    observedAt: null,
    mount: null,
    capacity,
    tieringAvailable: true,
    reason: null,
    pools: ['hot', 'cold'].map((name, index) => ({ name, eligible: true, ostIndices: [index], reason: null, capacity })),
  }] }));
  await page.route('**/api/runs/summary', (route) => route.fulfill({ json: {
    total: 0, queued: 0, running: 0, paused: 0, awaitingApproval: 0, ended: 0,
    exceptionRuns: 0, completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
  } }));
  await page.route('**/api/policies?configuredOnly=true&includeLatestRun=true', (route) =>
    route.fulfill({ json: [policy] }));
  await page.route((url) => url.pathname === '/api/policies/42', (route) => route.fulfill({ json: policy }));
  await page.route('**/api/execution-profiles', (route) => route.fulfill({
    json: [{ name: 'builtin-preview', revision: 1 }],
  }));
  await page.route('**/api/authorization-policies', (route) => route.fulfill({
    json: [{ name: 'builtin-preview', revision: 1 }],
  }));
}

/** 详情内容区不得横向溢出：收窄后描述列表 / 表格应自行换行或内部滚动。 */
async function expectContentFits(page: Page) {
  const content = page.locator('.ant-drawer-content .rbh-drawer-detail-content').last();
  await expect(content).toBeVisible();
  expect(await content.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
}

/**
 * 抽屉宽度在设计值与 92vw 之间取小。antd 5 的 Drawer `style` 落在根节点，
 * 必须用 `styles.wrapper` 才能约束 .ant-drawer-content-wrapper 的宽度。
 */
async function expectDrawerWidth(page: Page, design: number) {
  const wrapper = page.locator('.ant-drawer-content-wrapper').last();
  const box = await wrapper.boundingBox();
  expect(box).not.toBeNull();
  const expected = Math.min(design, 0.92 * page.viewportSize()!.width);
  expect(box!.width).toBeLessThanOrEqual(expected + 1);
  expect(box!.width).toBeGreaterThanOrEqual(expected - 1);
}

const run = {
  idExact: '77', policyIdExact: '42', revisionExact: '3', policyName: '执行时的策略',
  state: 'finished', reason: null, candidateCount: 0, estimatedBytesExact: '0',
  requestedBy: 'operator', createdAt: '2026-11-28T06:15:00Z', startedAt: null,
  activationMode: 'enforced', policyMode: 'continuous', hasPendingOperations: false,
  operationResults: { matchedCount: 0, pendingCount: 0, completedLogicalBytes: '0', byState: {} },
};

test('detail and form drawers cap their width at min(design, 92vw) on wide and narrow viewports', async ({ page }) => {
  await stub(page);
  const viewports: Viewport[] = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.goto('/console/#/policies');
    await page.getByRole('link', { name: '按访问时间降温' }).click();
    await expect(drawerTitle(page, '按访问时间降温')).toBeVisible();
    // 详情：桌面 1000，窄屏回落到 92vw；内容区不得横向溢出。
    await expectDrawerWidth(page, 1000);
    await expectContentFits(page);
    await page.getByRole('button', { name: '关闭抽屉' }).click();
    await expect(drawerTitle(page, '按访问时间降温')).toHaveCount(0);
    await page.getByRole('link', { name: '新建策略' }).click();
    await expect(drawerTitle(page, '新建策略')).toBeVisible();
    // 表单：桌面 720，窄屏回落到 92vw。
    await expectDrawerWidth(page, 720);
    await page.getByRole('button', { name: '关闭抽屉' }).click();
    await expect(drawerTitle(page, '新建策略')).toHaveCount(0);
  }
});

test('run detail content fits the drawer at wide and narrow viewports', async ({ page }) => {
  await page.route('**/api/runs/summary', (route) => route.fulfill({ json: {
    total: 0, queued: 0, running: 0, paused: 0, awaitingApproval: 0, ended: 0,
    exceptionRuns: 0, completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
  } }));
  await page.route(/\/api\/runs(?:\?|$)/, (route) => route.fulfill({ json: { items: [run], nextCursor: null } }));
  await page.route('**/api/runs/77', (route) => route.fulfill({ json: run }));
  await page.route('**/api/runs/77/telemetry', (route) => route.fulfill({ json: { controls: [], completions: [] } }));
  const viewports: Viewport[] = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.goto('/console/#/runs/77');
    await expect(drawerTitle(page, '运行 #77')).toBeVisible();
    await expectContentFits(page);
  }
});
