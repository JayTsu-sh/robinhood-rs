import { expect, test, type Locator, type Page } from '@playwright/test';
import { newWizardValues, policyDocument } from '../src/domain/tieringPolicy';
import type { Capacity, FilesystemResource } from '../src/services/tiering';
import { drawerTitle } from './page-title';
import { installMockEventSource } from './resource-events';

// 列表页、向导与详情抽屉都订阅 /api/policies/events：静态服务没有该端点，统一用可控桩替代。
test.beforeEach(async ({ page }) => { await installMockEventSource(page); });

const capacity: Capacity = { status: 'missing', attemptedAt: null, sample: null, reason: null };

const runSummary = {
  total: 0, queued: 0, running: 0, paused: 0, ended: 0,
  exceptionRuns: 0, completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
};

/** 与向导一致的两块 Lustre 文件系统，保证文件系统与源池/目标池可选。 */
const filesystems: FilesystemResource[] = ['lab-a', 'lab-b'].map((id) => ({
  id, mountPath: `/mnt/${id}`, mountStatus: 'mounted', collectionStatus: 'collected',
  observedAt: null, mount: null, capacity, tieringAvailable: true, reason: null,
  pools: ['hot', 'cold'].map((name, index) => ({ name, eligible: true, ostIndices: [index], reason: null, capacity })),
}));

/** 策略定义：列表行与详情抽屉共用同一份可编辑定义。 */
function definition(name: string, filesystem = 'lab-a') {
  return {
    metadata: { name },
    spec: {
      enabled: false,
      target: { filesystem },
      rules: { entries: [{ decision: 'execute', action: {
        type: 'lustre.pool_migrate', params: { sourcePool: 'hot', targetPool: 'cold' },
      } }] },
    },
  };
}

function policyRow(id: number, name: string, filesystem = 'lab-a') {
  return { id, revision: 1, idExact: String(id), revisionExact: '1', definition: definition(name, filesystem) };
}

/** 列表页首屏接口桩：策略列表（按 includeLatestRun 识别）、统计与文件系统。 */
async function mockPolicies(page: Page, rows: () => unknown[]) {
  await page.route((url) => url.pathname === '/api/policies' && url.searchParams.has('includeLatestRun'),
    (route) => route.fulfill({ json: rows() }));
  await page.route(/\/api\/runs\/summary(?:\?|$)/, (route) => route.fulfill({ json: runSummary }));
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: filesystems }));
  // 策略详情抽屉内嵌运行历史：静态服务下给空页，避免 404 干扰断言。
  await page.route((url) => url.pathname === '/api/runs', (route) =>
    route.fulfill({ json: { items: [], nextCursor: null } }));
}

const statValue = (page: Page, label: string) => page.locator('.rbh-stat-inline .ant-statistic')
  .filter({ hasText: label }).locator('.ant-statistic-content-value');

/** 草稿表只在策略表之外单独成块，按表块标题定位，避免与统计条的「本地草稿」混淆。 */
const draftPanel = (page: Page) => page.locator('.rbh-table-panel').filter({ hasText: '本地草稿' });

/**
 * 等元素连续两帧位置不再变化（最多约 1s）。抽屉/下拉的过渡未结束时打开浮层，
 * 浮层会按触发器的中间帧对齐，偶发落到卡片背后导致点击被遮挡。
 */
async function settle(locator: Locator) {
  await locator.evaluate((el) => new Promise<void>((resolve) => {
    let lastX = Number.NaN;
    let stable = 0;
    let frames = 0;
    const tick = () => {
      const { x } = el.getBoundingClientRect();
      stable = Math.abs(x - lastX) < 0.5 ? stable + 1 : 0;
      lastX = x;
      frames += 1;
      if (stable >= 2 || frames >= 60) resolve();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }));
}

async function select(page: Page, label: string, option: string) {
  // 上一个下拉的关闭动画未结束时再打开下一个，两个浮层会互相干扰。
  await expect(page.locator('.ant-select-dropdown:visible')).toHaveCount(0);
  const control = page.getByLabel(label, { exact: false }).and(page.getByRole('combobox'));
  await settle(control);
  await control.press('ArrowDown');
  const list = page.locator(`[id="${await control.getAttribute('aria-controls')}"]`);
  const escaped = option.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await list.getByRole('option', { name: new RegExp(`^${escaped}(?:$| (?:可用|容量))`) }).click();
}

/** 完整的向导初始值：恢复草稿要求 values 含 interval/rules/限额等全部字段。 */
const draftBase = {
  ...newWizardValues(), filesystem: 'lab-a', sourcePool: 'hot', targetPool: 'cold',
};

/**
 * 预置一份「新建」草稿：键名与 draftKey('new', undefined) 一致。
 * addInitScript 的回调在页面上下文执行，不能直接引用 Node 侧的常量，
 * 所以把完整初始值以序列化参数注入。
 */
async function prepareDraftSeed(page: Page, name: string) {
  await page.addInitScript(({ draftName, values }) => {
    localStorage.setItem('rbh.console.policy-draft.v1.new', JSON.stringify({
      version: 1,
      values: { ...values, name: draftName },
      settings: { enabled: false, mode: 'preview' },
      confirmed: 0,
      savedAt: 1,
    }));
  }, { draftName: name, values: draftBase });
}

test('a draft saved in the wizard appears in the resident list and count without a reload', async ({ page }) => {
  await mockPolicies(page, () => []);
  await page.goto('/console/#/policies');
  await expect(draftPanel(page)).toHaveCount(0);
  await expect(statValue(page, '本地草稿')).toHaveText('0');

  await page.getByRole('link', { name: '新建策略' }).click();
  await expect(drawerTitle(page, '新建策略')).toBeVisible();
  await page.getByLabel('策略名称').fill('session-draft');
  await page.getByRole('button', { name: '保存草稿' }).click();
  await expect(page.getByText('草稿已保存到当前浏览器')).toBeVisible();

  // 表单有未保存修改，关闭向导会先确认离开。
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: '取消' }).click();
  await expect(drawerTitle(page, '新建策略')).toHaveCount(0);
  await expect(page).toHaveURL(/#\/policies$/);

  // 不刷新页面：常驻列表已重读 localStorage，草稿行与计数同时出现。
  await expect(draftPanel(page).getByRole('link', { name: 'session-draft' })).toBeVisible();
  await expect(statValue(page, '本地草稿')).toHaveText('1');
});

test('removing a restored draft updates the resident list and the draft count', async ({ page }) => {
  await prepareDraftSeed(page, '会话中的草稿');
  await mockPolicies(page, () => []);
  await page.goto('/console/#/policies');
  const draftLink = page.getByRole('link', { name: '会话中的草稿' });
  await expect(draftLink).toBeVisible();
  await expect(statValue(page, '本地草稿')).toHaveText('1');

  await draftLink.click();
  await expect(drawerTitle(page, '新建策略')).toBeVisible();
  await expect(page.getByLabel('策略名称')).toHaveValue('会话中的草稿');

  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: '重置表单' }).click();
  await expect(page.getByLabel('策略名称')).toHaveValue('');

  await page.getByRole('button', { name: '关闭抽屉' }).click();
  await expect(drawerTitle(page, '新建策略')).toHaveCount(0);
  // 删除草稿后常驻列表与计数同步归零，无需刷新页面。
  await expect(page.getByRole('link', { name: '会话中的草稿' })).toHaveCount(0);
  await expect(statValue(page, '本地草稿')).toHaveText('0');
});

test('saving a draft as a policy replaces the draft row with the saved policy', async ({ page }) => {
  let saved = false;
  // 保存后的详情抽屉会解析完整定义（trigger/execution 等），用领域函数生成真实文档，避免手写字段缺失。
  const savedDefinition = policyDocument(
    { ...draftBase, name: 'draft-promoted' }, { enabled: false, mode: 'preview' });
  const savedRow = {
    id: 77, revision: 1, idExact: '77', revisionExact: '1',
    definition: savedDefinition, resourceBindings: [],
  };
  await mockPolicies(page, () => (saved ? [savedRow] : []));
  await page.route('**/api/policies', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    saved = true;
    return route.fulfill({ json: { idExact: '77', revisionExact: '1' } });
  });
  await page.route(/\/api\/policies\/77(?:\?|$)/, (route) => route.fulfill({ json: savedRow }));
  await page.route('**/api/policies/77/revisions/1/definition', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(savedDefinition),
  }));

  await page.goto('/console/#/policies');
  await page.getByRole('link', { name: '新建策略' }).click();
  await page.getByLabel('策略名称').fill('draft-promoted');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  await page.getByRole('button', { name: '保存草稿' }).click();
  await expect(page.getByText('草稿已保存到当前浏览器')).toBeVisible();
  // 草稿先出现在列表里；转成已保存策略后同一行必须消失。
  await expect(draftPanel(page).getByRole('link', { name: 'draft-promoted' })).toBeVisible();

  for (let step = 0; step < 5; step += 1) await page.getByRole('button', { name: '下一步' }).click();
  await page.getByRole('button', { name: '保存策略' }).click();
  const savedDrawer = drawerTitle(page, 'draft-promoted');
  await expect(savedDrawer).toBeVisible();
  await expect(draftPanel(page)).toHaveCount(0);
  await expect(statValue(page, '本地草稿')).toHaveText('0');

  // 关闭详情抽屉会补偿刷新列表：同一策略以已保存行出现，草稿不再出现。
  await savedDrawer.getByRole('button', { name: '关闭抽屉' }).click();
  await expect(savedDrawer).toHaveCount(0);
  const row = page.getByRole('row').filter({ hasText: 'draft-promoted' });
  await expect(row).toContainText('已停用');
  await expect(statValue(page, '已保存策略')).toHaveText('1');
});

test('the filesystem-scoped view hides unrelated drafts and normalizes the draft filter', async ({ page }) => {
  await prepareDraftSeed(page, '会话中的草稿');
  await mockPolicies(page, () => [policyRow(11, 'lab-a-policy', 'lab-a')]);
  await page.goto('/console/#/policies?filesystem=lab-a&enabled=draft');

  await expect(page.getByRole('row').filter({ hasText: 'lab-a-policy' })).toBeVisible();
  // 文件系统作用域视图不展示无关的本地草稿。
  await expect(page.getByRole('link', { name: '会话中的草稿' })).toHaveCount(0);
  await expect(draftPanel(page)).toHaveCount(0);
  // 残留的 ?enabled=draft 归一化为「全部」：工具栏无草稿标签、列筛选未点亮。
  const leading = page.locator('.rbh-policies-leading');
  await expect(leading.getByText('文件系统 lab-a')).toBeVisible();
  await expect(leading.getByText('草稿', { exact: true })).toHaveCount(0);
  const statusHeader = page.getByRole('columnheader', { name: '启用状态' });
  await expect(statusHeader.locator('.ant-table-filter-trigger.active')).toHaveCount(0);

  // 作用域视图的列筛选也不再提供「草稿」选项。
  await statusHeader.locator('.ant-table-filter-trigger').click();
  const dropdown = page.locator('.ant-table-filter-dropdown:visible');
  await expect(dropdown.getByText('草稿', { exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
});

test('filtering by policy id hides unrelated drafts', async ({ page }) => {
  await prepareDraftSeed(page, '会话中的草稿');
  await mockPolicies(page, () => [policyRow(11, 'target-policy'), policyRow(12, 'other-policy', 'lab-b')]);
  await page.goto('/console/#/policies?policy=11');

  await expect(page.getByRole('row').filter({ hasText: 'target-policy' })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'other-policy' })).toHaveCount(0);
  await expect(page.locator('.rbh-policies-leading').getByText('策略 ID 11')).toBeVisible();
  // 按策略 ID 过滤的视图同样不展示无关草稿。
  await expect(page.getByRole('link', { name: '会话中的草稿' })).toHaveCount(0);
  await expect(draftPanel(page)).toHaveCount(0);
});
