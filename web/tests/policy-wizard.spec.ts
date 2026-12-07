import { expect, test, type Locator, type Page } from '@playwright/test';
import type { Capacity, FilesystemResource } from '../src/services/tiering';
import { drawerTitle, pageTitle } from './page-title';
import { controlResourceEvents, installMockEventSource } from './resource-events';
import { selectFilesystem } from './select-filesystem';

// 列表页与详情抽屉订阅 /api/policies/events：静态服务没有该端点，统一用可控桩替代。
test.beforeEach(async ({ page }) => { await installMockEventSource(page); });

/**
 * 等元素连续两帧位置不再变化（最多约 1s）。抽屉/下拉的过渡未结束时打开浮层，
 * 浮层会按触发器的中间帧对齐，CI 上偶发落到卡片背后导致点击被遮挡。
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
  const escaped = option.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${escaped}(?:$| (?:可用|容量))`);
  await expect(async () => {
    if ((await control.getAttribute('aria-expanded')) !== 'true') {
      await control.press('ArrowDown');
    }
    const list = page.locator(`[id="${await control.getAttribute('aria-controls')}"]`);
    const item = list.getByRole('option', { name: pattern });
    await expect(item).toBeVisible({ timeout: 2_000 });
    await item.click({ timeout: 2_000 });
  }).toPass({ timeout: 10_000 });
}

async function mockWizardResources(page: Page, readHeatFilesystems: string[] = []) {
  await page.route('**/api/filesystems/management', (route) => route.fulfill({ json: {
    resources: ['lab-a', 'lab-b'].map((id) => ({ id, name: id, cluster: { id: 'lab', name: '研发集群' } })),
    canCreateMount: false, availableMounts: [],
  } }));
  const capacity: Capacity = { status: 'missing', attemptedAt: null, sample: null, reason: null };
  await page.route('**/api/filesystems', (route) => route.fulfill({
    json: ['lab-a', 'lab-b'].map((id): FilesystemResource => ({
      id, mountPath: `/mnt/${id}`, mountStatus: 'mounted', collectionStatus: 'collected',
      observedAt: null, mount: null, capacity, tieringAvailable: true, reason: null,
      readHeatConfigured: readHeatFilesystems.includes(id),
      pools: ['hot', 'cold'].map((name, index) => ({ name, eligible: true, ostIndices: [index], reason: null, capacity })),
    })),
  }));
}

const runSummary = {
  total: 0, queued: 0, running: 0, paused: 0, ended: 0,
  exceptionRuns: 0, completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
};

/**
 * 列表页首屏接口桩：策略列表与全局统计。
 * 无后端（CI 的静态服务）时缺任一个都会让列表 useInventory 落 error 态，
 * InventoryPage 只在 ready 时渲染 children，工具栏里的「新建策略」按钮就不会出现。
 */
async function mockPolicyOverview(page: Page, policies: Record<string, unknown>[] = []) {
  await page.route('**/api/policies?configuredOnly=*&includeLatestRun=true', (route) =>
    route.fulfill({ json: policies }),
  );
  await page.route('**/api/runs/summary', (route) => route.fulfill({ json: runSummary }));
}

test('a new migration rule requires an explicit match for remaining candidates', async ({ page }) => {
  await mockWizardResources(page);
  await mockPolicyOverview(page);
  await page.route('**/api/policies/preview', (route) => route.fulfill({
    json: { revision: null, candidateCount: 0, estimatedBytes: 0 },
  }));
  await page.goto('/console/#/policies/new');
  await page.getByLabel('策略名称').fill('explicit-migration-rule');
  await select(page, 'Lustre 集群', '研发集群');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  const next = () => page.getByRole('button', { name: '下一步' }).click();
  await next();
  await next();

  await next();
  await expect(page.getByText('请选择规则匹配方式')).toBeVisible();
  await select(page, '匹配方式 1', '按条件匹配');
  await next();
  await expect(page.getByText('请添加至少一条规则条件')).toBeVisible();
  await select(page, '匹配方式 1', '匹配前面规则尚未命中的候选文件');
  await expect(page.getByText('这是第一条规则，将匹配所有通过文件筛选的候选文件。')).toBeVisible();
  await next();
  await next();
  await next();
  const preview = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/policies/preview');
  await page.getByRole('button', { name: '预览匹配结果' }).click();
  expect((await preview).postDataJSON().spec.rules.entries).toEqual([
    { name: '规则 1', priority: 1, match: true, decision: 'execute' },
  ]);
});

test('filter and tiering condition pickers prioritize different fields and start without a threshold', async ({ page }) => {
  await mockWizardResources(page);
  await mockPolicyOverview(page);
  await page.goto('/console/#/policies/new');
  await page.getByLabel('策略名称').fill('condition-field-context');
  await select(page, 'Lustre 集群', '研发集群');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  const next = () => page.getByRole('button', { name: '下一步' }).click();
  await next();

  await page.getByRole('button', { name: '添加条件' }).first().click();
  await next();
  await expect(page.getByText('请选择条件字段')).toBeVisible();
  const filterField = page.getByRole('combobox', { name: '文件属性' });
  await filterField.press('ArrowDown');
  const filterOptions = page.locator(`[id="${await filterField.getAttribute('aria-controls')}"]`);
  await expect(filterOptions.getByRole('option').first()).toHaveText('文件名');
  await expect(filterOptions.getByRole('option', { name: /读取.*热度/ })).toHaveCount(0);
  await expect(filterOptions.getByRole('option', { name: '项目 ID' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await select(page, '文件属性', '文件大小');
  await expect(page.getByLabel('数值', { exact: true })).toHaveValue('');
  await page.getByLabel('数值', { exact: true }).fill('64');
  await next();

  await select(page, '匹配方式 1', '按条件匹配');
  await page.getByRole('button', { name: '添加条件' }).click();
  const ruleField = page.getByRole('combobox', { name: '规则依据' });
  await ruleField.press('ArrowDown');
  const ruleOptions = page.locator(`[id="${await ruleField.getAttribute('aria-controls')}"]`);
  await expect(ruleOptions.getByRole('option').first()).toHaveText('距上次修改');
  await expect(ruleOptions.getByRole('option', { name: '项目 ID' })).toHaveCount(0);
  await expect(ruleOptions.getByRole('option', { name: '读取次数热度（未配置读取热度采样）' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await select(page, '规则依据', '距上次修改');
  await expect(page.getByLabel('数值', { exact: true })).toHaveValue('');
  await page.getByLabel('数值', { exact: true }).fill('30');
  await select(page, '匹配方式 1', '匹配前面规则尚未命中的候选文件');
  await expect(ruleField).toHaveCount(0);
  await select(page, '匹配方式 1', '按条件匹配');
  await expect(page.getByLabel('数值', { exact: true })).toHaveValue('30');
});

test('a heat rule uses a numeric score and previews minimum residence and deferred files', async ({ page }) => {
  await mockWizardResources(page, ['lab-a']);
  await mockPolicyOverview(page);
  await page.route('**/api/policies/preview', (route) => route.fulfill({ json: {
    revision: null, candidateCount: 0, estimatedBytes: 0,
    readHeat: {
      clients: ['reader-a'], decay: { periodSeconds: 60, percentage: 80 }, maxAgeSeconds: 120,
      deferredByReason: { heat_sample_missing: 2, heat_sample_stale: 1 },
    },
    sampleFiles: [
      { fid: '1', paths: ['/team/fresh'], rule: null, outcome: 'residence_pending' },
      { fid: '2', paths: ['/team/stale'], rule: null, outcome: 'condition_unknown', heatReason: 'heat_sample_stale' },
    ],
  } }));
  await page.goto('/console/#/policies/new');
  await page.getByLabel('策略名称').fill('heat-tiering');
  await select(page, 'Lustre 集群', '研发集群');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'cold');
  await select(page, '目标池', 'hot');
  const next = () => page.getByRole('button', { name: '下一步' }).click();
  await next();
  await next();
  await select(page, '匹配方式 1', '按条件匹配');
  await page.getByRole('button', { name: '添加条件' }).click();
  await select(page, '规则依据', '读取次数热度');
  await page.getByLabel('热度阈值').fill('0');
  await next();
  await next();
  await select(page, '执行模式', '实际迁移');
  await next();
  await expect(page.getByText('热度驱动的实际迁移需要设置源池最短驻留时间')).toBeVisible();
  await page.getByLabel('源池最短驻留时间').fill('24');
  await next();

  const request = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/policies/preview');
  await page.getByRole('button', { name: '预览匹配结果' }).click();
  const definition = (await request).postDataJSON();
  const { spec } = definition;
  expect(spec.rules.entries[0].match).toEqual({ all: [{ field: 'lustre.heat.readsample', op: 'gte', value: 0 }] });
  expect(spec.rules.defaults.action.params.minResidence).toBe('24h');
  const result = page.getByRole('region', { name: '预览结果' });
  await expect(result).toContainText('reader-a');
  await expect(result).toContainText('缺少读取热度样本');
  await expect(result.getByRole('row', { name: /\/team\/fresh/ })).toContainText('尚未满足源池最短驻留时间');
  await expect(result.getByRole('row', { name: /\/team\/stale/ })).toContainText('读取热度样本已过期');

  spec.rules.entries[0].match = { field: 'lustre.heat.readbyte', op: 'gte', value: 4096 };
  await page.route(/\/api\/policies\/86(?:\?|$)/, (route) => route.fulfill({
    json: { id: 86, idExact: '86', revision: 1, revisionExact: '1', definition },
  }));
  // Open the existing API policy in a fresh document instead of leaving the unsaved draft through its hash router.
  await page.goto('/console/?open=api-policy#/policies/86/edit');
  await expect(page.getByLabel('策略名称')).toHaveValue('heat-tiering');
  await next();
  await next();
  await expect(page.getByText('读取字节热度', { exact: true })).toBeVisible();
  await expect(page.getByLabel('热度阈值')).toHaveValue('4096');
  await next();
  await next();
  await expect(page.getByLabel('源池最短驻留时间')).toHaveValue('24');
  await next();
  const editPreview = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/policies/preview');
  await page.getByRole('button', { name: '预览匹配结果' }).click();
  expect((await editPreview).postDataJSON()).toEqual(definition);
});

test('switching to a filesystem without read heat blocks activation and preserves preview', async ({ page }) => {
  await mockWizardResources(page, ['lab-a']);
  await mockPolicyOverview(page);
  await page.route('**/api/policies/preview', (route) => route.fulfill({
    json: { revision: null, candidateCount: 0, estimatedBytes: 0 },
  }));
  await page.goto('/console/#/policies/new');
  await page.getByLabel('策略名称').fill('heat-capability-changed');
  await select(page, 'Lustre 集群', '研发集群');
  await select(page, 'Lustre 文件系统', 'lab-a');
  const choosePools = async () => {
    await select(page, '源池', 'cold');
    await select(page, '目标池', 'hot');
  };
  await choosePools();
  const next = () => page.getByRole('button', { name: '下一步' }).click();
  await next();
  await next();
  await select(page, '匹配方式 1', '按条件匹配');
  await page.getByRole('button', { name: '添加条件' }).click();
  await select(page, '规则依据', '读取次数热度');
  await page.getByLabel('热度阈值').fill('5');

  const back = () => page.getByRole('button', { name: '上一步' }).click();
  await back();
  await back();
  await select(page, 'Lustre 文件系统', 'lab-b');
  await choosePools();
  await next();
  await next();
  await expect(page.getByLabel('热度阈值')).toHaveValue('5');
  await next();
  await next();
  await select(page, '执行模式', '实际迁移');
  await page.getByLabel('源池最短驻留时间').fill('24');
  await next();
  await expect(page.getByText('当前文件系统未配置读取热度采样，无法启用实际迁移')).toBeVisible();
  await expect(page.getByRole('button', { name: '保存策略' })).toBeDisabled();

  const preview = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/policies/preview');
  await page.getByRole('button', { name: '预览匹配结果' }).click();
  const { spec } = (await preview).postDataJSON();
  expect(spec.target.filesystem).toBe('lab-b');
  expect(spec.execution.activation.mode).toBe('enforced');
  expect(spec.rules.entries[0].match).toEqual({ all: [{ field: 'lustre.heat.readsample', op: 'gte', value: 5 }] });

  await back();
  await select(page, '执行模式', '只评估');
  await next();
  await expect(page.getByRole('button', { name: '保存策略' })).toBeEnabled();
});

test('the wizard validates filesystem changes and discards unsaved forms without draft actions', async ({ page }) => {
  await mockWizardResources(page);
  await mockPolicyOverview(page);
  await page.goto('/console/#/policies');
  await page.getByRole('link', { name: '新建策略' }).click();
  await expect(drawerTitle(page, '新建策略')).toBeVisible();
  await expect(page.getByRole('radio', { name: '集群内分层' })).toBeChecked();
  await expect(page.getByRole('radio', { name: /跨存储分层.*暂未开放/ })).toBeDisabled();
  await page.getByRole('button', { name: '下一步' }).click();
  await expect(page.getByText('请输入策略名称')).toBeVisible();
  await page.getByLabel('策略名称').fill('daily-tiering');
  await expect(page.getByRole('combobox', { name: 'Lustre 文件系统' })).toBeDisabled();
  await select(page, 'Lustre 集群', '研发集群');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByLabel('起始目录').fill('/team');
  await page.getByRole('button', { name: '添加排除目录' }).click();
  await page.getByLabel('排除子目录 1').fill('/team/archive');
  await expect(page.getByRole('button', { name: /保存草稿|恢复草稿/ })).toHaveCount(0);
  // 强阻塞背景导航；只能从表单自身明确关闭，仍保留未保存内容确认。
  const formDrawer = drawerTitle(page, '新建策略');
  await page.keyboard.press('Escape');
  await page.locator('.ant-drawer:has(.rbh-drawer-panel) > .ant-drawer-mask').click({ position: { x: 10, y: 200 } });
  await expect(formDrawer.getByLabel('起始目录')).toHaveValue('/team');
  page.once('dialog', (dialog) => dialog.dismiss());
  await formDrawer.getByRole('button', { name: '关闭抽屉' }).click();
  await expect(formDrawer).toBeVisible();
  page.once('dialog', (dialog) => dialog.accept());
  await formDrawer.getByRole('button', { name: '关闭抽屉' }).click();
  await expect(formDrawer).toHaveCount(0);
  await page.evaluate(() => {
    localStorage.setItem('rbh.console.policy-draft.v1.new.legacy', JSON.stringify({
      version: 1,
      slot: 'legacy',
      values: {
        name: 'legacy-draft-name',
        filesystem: 'lab-a',
        sourcePool: 'hot',
        targetPool: 'cold',
        scoped: true,
        root: '/legacy',
        excludedSubtrees: [],
        include: { join: 'all', clauses: [] },
        exclude: { join: 'any', clauses: [] },
        rules: [],
      },
      settings: { enabled: false, mode: 'preview' },
    }));
  });
  await page.goto('/console/#/policies/new?draft=legacy');
  await expect(page.getByLabel('策略名称')).toHaveValue('');
  await expect(page.getByRole('button', { name: /保存草稿|恢复草稿/ })).toHaveCount(0);
  await page.getByLabel('策略名称').fill('fresh-tiering');
  await select(page, 'Lustre 集群', '研发集群');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  await select(page, 'Lustre 文件系统', 'lab-b');
  await expect(page.getByText('选择源池', { exact: true })).toBeVisible();
  await expect(page.getByText('选择目标池', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '下一步' }).click();
  await expect(page.getByText('请选择有效源池')).toBeVisible();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: '重置表单' }).click();
  await expect(page.getByLabel('策略名称')).toHaveValue('');
  await expect(page.getByRole('button', { name: '恢复草稿' })).toHaveCount(0);
});

test('unassigned resources cannot start a policy and a failed membership read can be retried', async ({ page }) => {
  await mockWizardResources(page);
  await mockPolicyOverview(page);
  let available = false;
  await page.route('**/api/filesystems/management', (route) => available
    ? route.fulfill({ json: { resources: [{ id: 'lab-a', name: 'lustre', cluster: null }], availableMounts: [] } })
    : route.fulfill({ status: 503, json: { error: 'unavailable' } }));
  await page.goto('/console/#/policies/new');
  const drawer = drawerTitle(page, '新建策略');
  await expect(drawer.getByText('集群信息暂不可用', { exact: true })).toBeVisible();
  available = true;
  await drawer.getByRole('button', { name: '重试' }).click();
  await expect(drawer.getByText('未归属 / lustre', { exact: false })).toBeVisible();
  await expect(drawer.getByRole('combobox', { name: 'Lustre 集群' })).toBeDisabled();
  await expect(drawer.getByRole('combobox', { name: 'Lustre 文件系统' })).toBeDisabled();
});

test('the policy form drawer keeps a sticky footer and preserves list filters when closed', async ({ page }) => {
  await mockWizardResources(page);
  await mockPolicyOverview(page, Array.from({ length: 12 }, (_, index) => ({
    id: 100 + index, revision: 1, idExact: String(100 + index), revisionExact: '1',
    definition: {
      metadata: { name: `策略 ${String(index + 1).padStart(2, '0')}` },
      spec: {
        target: { filesystem: 'lab-a' },
        rules: { entries: [{ decision: 'execute', action: {
          type: 'lustre.pool_migrate', params: { sourcePool: 'hot', targetPool: 'cold' },
        } }] },
      },
    },
  })));

  // 视口压矮，保证首屏表单就超过内容区高度，才能验证「内部滚动 + sticky footer」。
  await page.setViewportSize({ width: 1440, height: 420 });
  await page.goto('/console/#/policies?filesystem=lab-a');
  await expect(page.getByRole('row').filter({ hasText: '策略 01' })
    .getByRole('link', { name: '研发集群 / lab-a', exact: true })).toHaveAttribute('href', '#/resources/detail?filesystem=lab-a');
  await page.locator('.ant-pagination-item-2').click();
  await expect(page.locator('.ant-pagination-item-active')).toHaveText('2');

  await page.getByRole('link', { name: '新建策略' }).click();
  const drawer = drawerTitle(page, '新建策略');
  await expect(drawer).toBeVisible();
  await expect(drawer.getByLabel('策略名称')).toBeVisible();
  await expect(page.locator('.ant-drawer:has(.rbh-drawer-panel) > .ant-drawer-mask')).toBeVisible();
  await drawer.getByLabel('策略名称').fill('保留表单内容');
  await page.keyboard.press('Escape');
  await expect(drawer).toBeVisible();
  await page.locator('.ant-drawer:has(.rbh-drawer-panel) > .ant-drawer-mask').click({ position: { x: 10, y: 200 } });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByLabel('策略名称')).toHaveValue('保留表单内容');
  await drawer.getByLabel('策略名称').fill('');
  // 表单抽屉宽度收在 920-960：步骤条竖排后加宽以容纳整行，仍略窄于详情抽屉（1000）。
  const drawerBox = await drawer.boundingBox();
  expect(drawerBox).not.toBeNull();
  expect(drawerBox!.width).toBeGreaterThanOrEqual(920);
  expect(drawerBox!.width).toBeLessThanOrEqual(961);

  // 长表单在抽屉内部滚动；footer 固定在抽屉下沿，不遮挡滚到底后的最后一行字段。
  const scroll = drawer.locator('.rbh-wizard-scroll');
  expect(await scroll.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await scroll.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  expect(await scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  const footer = drawer.locator('.rbh-wizard-footer');
  const lastField = drawer.getByLabel('目标池').and(drawer.getByRole('combobox'));
  const [footerBox, lastFieldBox] = await Promise.all([footer.boundingBox(), lastField.boundingBox()]);
  expect(footerBox).not.toBeNull();
  expect(lastFieldBox).not.toBeNull();
  expect(lastFieldBox!.y + lastFieldBox!.height).toBeLessThanOrEqual(footerBox!.y + 1);
  // footer 也贴住抽屉底边：它 sticky 在滚动区之外，而不是跟着内容滚走。
  expect(Math.abs(footerBox!.y + footerBox!.height - (drawerBox!.y + drawerBox!.height))).toBeLessThanOrEqual(1);

  // 取消不改列表状态：地址保留 ?filesystem=，分页仍在第 2 页。
  page.once('dialog', (dialog) => dialog.accept());
  await drawer.getByRole('button', { name: '取消' }).click();
  await expect(page).toHaveURL(/#\/policies\?filesystem=lab-a$/);
  await expect(drawer).toHaveCount(0);
  await expect(page.locator('.ant-pagination-item-active')).toHaveText('2');
  await expect(page.getByRole('row').filter({ hasText: '策略 11' })).toBeVisible();

  // 「关闭抽屉」按钮同样保留筛选与分页。
  await page.getByRole('link', { name: '新建策略' }).click();
  await expect(drawerTitle(page, '新建策略')).toBeVisible();
  await page.getByRole('button', { name: '关闭抽屉' }).click();
  await expect(page).toHaveURL(/#\/policies\?filesystem=lab-a$/);
  await expect(page.locator('.ant-pagination-item-active')).toHaveText('2');
});

test('the wizard retries a failed preview and displays exact bytes and directory scope outcomes', async ({ page }) => {
  await mockWizardResources(page);
  await page.route('**/api/policies/preview', (route) => route.fulfill({
    json: {
      revision: null,
      candidateCount: 2,
      estimatedBytes: 9007199254740992,
      estimatedBytesExact: '9007199254740993',
      directoryScope: {
        excludedByReason: { link_outside_scope: 4, link_in_excluded_subtree: 5 },
        deferredByReason: { incomplete_link_evidence: 6 },
      },
    },
  }));

  await page.route('**/api/policies/preview', (route) => route.fulfill({
    status: 400, json: { error: '目标池暂不可用' },
  }), { times: 1 });

  await page.goto('/console/#/policies/new');
  await page.getByLabel('策略名称').fill('tiering-preview');
  await select(page, 'Lustre 集群', '研发集群');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  for (let step = 0; step < 5; step += 1) {
    if (step === 2) await select(page, '匹配方式 1', '匹配前面规则尚未命中的候选文件');
    await page.getByRole('button', { name: '下一步' }).click();
  }
  const calculate = page.getByRole('button', { name: '预览匹配结果' });
  const result = page.getByRole('region', { name: '预览结果' });
  await calculate.click();
  await expect(page.getByText('目标池暂不可用', { exact: true })).toBeVisible();
  await expect(result).toHaveCount(0);

  await calculate.click();
  const totalSize = result.getByText('8 PiB', { exact: true });
  await expect(totalSize).toBeVisible();
  await totalSize.focus();
  await expect(page.getByRole('tooltip')).toHaveText('9,007,199,254,740,993 B');
  await expect(page.getByText('预览失败', { exact: true })).toHaveCount(0);
  await expect(result).toContainText('链接位于范围外');
  await expect(result).toContainText('链接位于排除子树');
  await expect(result).toContainText('无法确认文件的所有路径');
  await expect(result).not.toContainText('资源修订');
  await expect(result).not.toContainText('ActionContract');
});

test('step 5, preview, and policy details omit governance and resource revision blocks', async ({ page }, testInfo) => {
  await mockWizardResources(page);
  const removedResourceRequests: string[] = [];
  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname;
    if (/^\/api\/(?:execution-profiles|authorization-policies|approval-policies|system-safety-policies|action-contracts)(?:\/|$)/.test(pathname)) {
      removedResourceRequests.push(pathname);
    }
  });
  let previewPayload: Record<string, unknown> | undefined;
  let savedPayload: Record<string, unknown> | undefined;
  await page.route('**/api/policies/preview', (route) => {
    previewPayload = route.request().postDataJSON() as Record<string, unknown>;
    return route.fulfill({
      json: {
        revision: null,
        candidateCount: 0,
        estimatedBytes: 0,
        estimatedBytesExact: '0',
      },
    });
  });
  await page.route('**/api/policies', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    savedPayload = route.request().postDataJSON() as Record<string, unknown>;
    return route.fulfill({ json: { idExact: '42', revisionExact: '1' } });
  });
  await page.route(/\/api\/policies\/42(?:\?|$)/, (route) => route.fulfill({
    json: {
      id: 42,
      revision: 1,
      idExact: '42',
      revisionExact: '1',
      definition: savedPayload,
    },
  }));
  await page.route('**/api/policies/42/revisions/1/definition', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(savedPayload),
  }));
  await page.route(/\/api\/runs\/summary(?:\?|$)/, (route) => route.fulfill({
    json: {
      total: 0, queued: 0, running: 0, paused: 0, ended: 0, exceptionRuns: 0,
      completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
    },
  }));

  await page.goto('/console/#/policies/new');
  await page.getByLabel('策略名称').fill('enforced-no-governance');
  await select(page, 'Lustre 集群', '研发集群');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  for (let step = 0; step < 4; step += 1) {
    if (step === 2) await select(page, '匹配方式 1', '匹配前面规则尚未命中的候选文件');
    await page.getByRole('button', { name: '下一步' }).click();
  }

  const assertStep5OnlyExecutionMode = async () => {
    await expect(page.getByLabel('执行模式')).toBeVisible();
    for (const removed of [
      '执行与治理资源', '执行配置', '授权策略', '审批策略', '执行配置全局并发上限',
      '并发准入', '服务端准入', '文件保护', 'builtin-preview', '正式执行前需要操作员批准',
    ]) {
      await expect(page.getByText(removed)).toHaveCount(0);
    }
  };

  // Dry-run (preview) mode
  await assertStep5OnlyExecutionMode();
  // Live (enforced) mode
  await select(page, '执行模式', '实际迁移');
  await assertStep5OnlyExecutionMode();
  expect(removedResourceRequests).toEqual([]);

  await page.getByRole('button', { name: '下一步' }).click();
  for (const removed of ['执行配置', '授权策略', '审批策略', '逐次运行审批']) {
    await expect(page.getByText(removed)).toHaveCount(0);
  }
  await page.getByRole('button', { name: '预览匹配结果' }).click();
  const previewResult = page.getByRole('region', { name: '预览结果' });
  await expect(previewResult).toBeVisible();
  await expect(previewResult).not.toContainText('资源修订');
  await expect(previewResult).not.toContainText('ActionContract');

  for (const payload of [previewPayload]) {
    const spec = payload?.spec as { execution?: Record<string, unknown>; governance?: unknown } | undefined;
    expect(spec).toBeDefined();
    expect(spec).not.toHaveProperty('governance');
    expect(spec?.execution).toBeDefined();
    expect(spec?.execution).not.toHaveProperty('profileRef');
    expect(spec?.execution).not.toHaveProperty('requireOperatorApproval');
  }

  await page.getByRole('button', { name: '保存策略' }).click();
  await expect(page.getByRole('heading', { name: 'enforced-no-governance', exact: true })).toBeVisible();
  await expect(page.getByText('保存者')).toHaveCount(0);
  const savedSpec = savedPayload?.spec as { execution?: Record<string, unknown>; governance?: unknown } | undefined;
  expect(savedSpec).not.toHaveProperty('governance');
  expect(savedSpec?.execution).not.toHaveProperty('profileRef');

  await expect(page.getByRole('heading', { name: '运行汇总', exact: true })).toBeVisible();
  await page.getByRole('heading', { name: '策略配置', exact: true }).scrollIntoViewIfNeeded();
  await expect(page.getByRole('button', { name: '刷新', exact: true })).toHaveCount(0);
  await expect(page.getByText('基本与目标')).toHaveCount(0);
  for (const label of ['排除子目录', '启动方式']) {
    await expect(page.getByText(label, { exact: true })).toHaveCount(1);
  }
  for (const removed of ['执行配置', '授权策略', '审批策略', '逐次运行审批']) {
    await expect(page.getByText(removed)).toHaveCount(0);
  }
  // 策略概览中四张配置卡片按步骤顺序纵向堆叠、不并排；单次 evaluate 同步读取避免抽屉动画帧差。
  const expectedSectionTitles = ['基本信息', '文件筛选', '冷热分层', '触发策略', '执行参数'];
  const sectionCards = await page.evaluate((titles) => {
    const titleSet = new Set(titles);
    return Array.from(document.querySelectorAll('.rbh-policy-config-card'))
      .map((card) => {
        const title = card.querySelector('h2')?.textContent?.trim() ?? '';
        if (!titleSet.has(title)) return null;
        const rect = card.getBoundingClientRect();
        return { title, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      })
      .filter((entry): entry is { title: string; x: number; y: number; width: number; height: number } => entry !== null);
  }, expectedSectionTitles);
  expect(sectionCards.map((card) => card.title)).toEqual(expectedSectionTitles);
  for (const card of sectionCards) {
    expect(card.width).toBeGreaterThan(0);
    expect(card.height).toBeGreaterThan(0);
  }
  for (let i = 1; i < sectionCards.length; i += 1) {
    const previous = sectionCards[i - 1];
    const current = sectionCards[i];
    expect(current.y).toBeGreaterThanOrEqual(previous.y + previous.height - 1);
    expect(Math.abs(current.x - previous.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(current.width - previous.width)).toBeLessThanOrEqual(2);
  }
  const configuration = page.locator('.rbh-policy-config-sections');
  await expect(configuration.locator('.rbh-policy-migration-direction strong')).toHaveText(['hot', 'cold']);
  await expect(configuration.locator('.rbh-policy-migration-direction > div > span')).toHaveText(['源池', '目标池']);
  await expect(configuration.getByRole('heading', { name: '每轮限制', exact: true })).toBeVisible();
  await expect(configuration.getByRole('heading', { name: '执行控制', exact: true })).toBeVisible();
  await expect(configuration.locator('.rbh-policy-config-card')).toHaveCount(5);
  for (const label of ['描述', '文件系统', '迁移方向', '包含子目录', '排除子目录', '纳入条件', '排除条件', '启动方式', '每天允许迁移的时间', '每轮最多安排迁移的文件数', '每轮最多迁移尝试次数', '每轮安排迁移的文件总大小上限', '评估完成后最多执行多久', '每个文件的大小上限', '优先处理哪些文件', '每个文件最多重试次数', '同一文件系统最多同时迁移的文件数', '执行模式']) {
    await expect(configuration.locator('dt').filter({ hasText: label }).first()).toBeVisible();
  }
  await expect(configuration.getByLabel('起始目录', { exact: true })).toBeVisible();
  await expect(configuration.getByRole('heading', { name: '目录范围', exact: true })).toBeVisible();
  await expect(configuration.getByRole('heading', { name: '文件筛选条件', exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('policy-configuration.png'), animations: 'disabled' });
  await configuration.locator('.rbh-policy-config-basics').screenshot({ path: testInfo.outputPath('policy-basic-information.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await expect(configuration.locator('.rbh-policy-migration-direction')).toHaveCSS('flex-direction', 'column');
  await expect.poll(() => configuration.locator('.rbh-policy-config-basics .rbh-policy-config-fields > div').first()
    .evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length)).toBe(1);
  await expect(page.getByText('资源修订')).toHaveCount(0);
  await expect(page.getByText('ActionContract')).toHaveCount(0);

  // 编辑入口：直接进入编辑向导路由（抽屉内不再放「编辑策略」链接）。
  await page.goto('/console/#/policies/42/edit');
  for (let step = 0; step < 4; step += 1) {
    await page.getByRole('button', { name: '下一步' }).click();
  }
  await assertStep5OnlyExecutionMode();
  expect(removedResourceRequests).toEqual([]);
});

test('create navigation preserves contiguous confirmations after early preview validation and reset', async ({ page }) => {
  await mockWizardResources(page);
  await page.goto('/console/#/policies/new');
  await page.getByLabel('策略名称').fill('linear-confirmations');
  await select(page, 'Lustre 集群', '研发集群');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  const titles = page.locator('.rbh-wizard-steps .ant-steps-item-title');
  await titles.nth(3).click({ force: true });
  await expect(page.getByLabel('策略名称')).toBeVisible();
  await page.getByRole('button', { name: '预览', exact: true }).click();
  await expect(page.getByRole('button', { name: '保存策略' })).toBeDisabled();
  await expect(page.getByText('尚无已确认配置', { exact: true })).toBeVisible();
  await expect(page.locator('.rbh-wizard-form').getByText('执行参数', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '返回步骤' }).click();
  await expect(page.getByLabel('策略名称')).toHaveValue('linear-confirmations');
  for (let i = 0; i < 3; i++) {
    if (i === 2) await select(page, '匹配方式 1', '匹配前面规则尚未命中的候选文件');
    await page.getByRole('button', { name: '下一步' }).click();
  }
  await page.getByLabel('周期', { exact: true }).fill('');
  for (let i = 0; i < 3; i++) await page.getByRole('button', { name: '上一步' }).click();
  await page.getByLabel('描述').fill('unconfirmed edit');
  await page.getByRole('button', { name: '预览', exact: true }).click();
  await page.getByRole('button', { name: '预览匹配结果' }).click();
  await expect(page.getByLabel('周期', { exact: true })).toBeVisible();
  await page.getByLabel('周期', { exact: true }).fill('1');
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByRole('button', { name: '下一步' }).click();
  await expect(page.getByRole('button', { name: '保存策略' })).toBeDisabled();
  await expect(page.getByRole('button', { name: '返回步骤' })).toHaveCount(0);
  await page.getByRole('button', { name: '上一步' }).click();
  await expect(page.getByLabel('执行模式')).toBeVisible();
  await page.getByRole('button', { name: '预览', exact: true }).click();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: '重置表单' }).click();
  await expect(page.getByLabel('策略名称')).toHaveValue('');
  await page.getByLabel('策略名称').fill('reset-confirmations');
  await select(page, 'Lustre 集群', '研发集群');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  for (let i = 0; i < 5; i++) {
    if (i === 2) await select(page, '匹配方式 1', '匹配前面规则尚未命中的候选文件');
    await page.getByRole('button', { name: '下一步' }).click();
  }
  await expect(page.getByRole('button', { name: '保存策略' })).toBeEnabled();
  await expect(page.getByRole('button', { name: '返回步骤' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '上一步' })).toBeVisible();
});

test('edit navigation preserves unsaved values and preview origin with visible narrow labels', async ({ page }) => {
  await mockWizardResources(page);
  const definition = {
    apiVersion: 'hsm.storage.io/v1alpha3',
    kind: 'Policy',
    metadata: { name: 'api-tiering' },
    spec: {
      enabled: true,
      target: {
        filesystem: 'lab-a',
        objectType: 'file',
        directoryScope: { root: '/projects/archive' },
        where: { all: [{ field: 'object.size', op: 'lte', value: '16MiB' }] },
      },
      trigger: { type: 'manual' },
      objective: { type: 'exhaust' },
      rules: {
        defaults: { action: { type: 'lustre.pool_migrate', params: { sourcePool: 'hot', targetPool: 'cold', maxFileBytes: '16MiB' } } },
        exclude: [],
        entries: [{ name: '降温', priority: 1, match: true, decision: 'execute' }],
      },
      execution: {
        activation: { mode: 'enforced' },
        budget: { run: { maxOperations: 2, maxSubmitAttempts: 2, maxObjectLogicalBytes: '32MiB', maxDuration: '3m' } },
      },
    },
  };
  const row = { id: 98, idExact: '98', revision: 1, revisionExact: '1', definition, resourceBindings: [] };
  await mockPolicyOverview(page, [row]);
  await page.route(/\/api\/policies\/98(?:\?|$)/, (route) => route.fulfill({ json: row }));
  await page.route('**/api/runs/summary?policyId=98', (route) => route.fulfill({ json: runSummary }));


  await page.goto('/console/#/policies/98/edit');
  await page.getByLabel('描述').fill('unsaved navigation');
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('描述')).toHaveValue('unsaved navigation');
  await page.locator('.ant-drawer:has(.rbh-drawer-panel) > .ant-drawer-mask').click({ position: { x: 10, y: 200 } });
  await expect(page.getByLabel('描述')).toHaveValue('unsaved navigation');
  const titles = page.locator('.rbh-wizard-steps .ant-steps-item-title');
  await titles.nth(4).click();
  await expect(page.getByLabel('执行模式')).toBeVisible();
  await page.getByRole('button', { name: '预览', exact: true }).click();
  await expect(page.getByRole('button', { name: '保存策略' })).toBeEnabled();
  await page.getByRole('button', { name: '返回步骤' }).click();
  await expect(page.getByLabel('执行模式')).toBeVisible();
  await titles.nth(0).click();
  await expect(page.getByLabel('描述')).toHaveValue('unsaved navigation');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(titles).toHaveText(['基本信息', '文件筛选', '冷热分类', '触发策略', '执行参数', '确认与预览']);
  for (const title of await titles.all()) {
    await title.scrollIntoViewIfNeeded();
    await expect(title).toBeVisible();
    expect(await title.evaluate((el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
  }
});

test('a policy with no excludedSubtrees field opens in the wizard with its directory scope', async ({ page }) => {
  await mockWizardResources(page);
  const definition = {
    apiVersion: 'hsm.storage.io/v1alpha3',
    kind: 'Policy',
    metadata: { name: 'api-tiering' },
    spec: {
      enabled: true,
      target: {
        filesystem: 'lab-a',
        objectType: 'file',
        directoryScope: { root: '/projects/archive' },
        where: { all: [{ field: 'object.size', op: 'lte', value: '16MiB' }] },
      },
      trigger: { type: 'manual' },
      objective: { type: 'exhaust' },
      rules: {
        defaults: { action: { type: 'lustre.pool_migrate', params: { sourcePool: 'hot', targetPool: 'cold', maxFileBytes: '16MiB' } } },
        exclude: [],
        entries: [{ name: '降温', priority: 1, match: true, decision: 'execute' }],
      },
      execution: {
        activation: { mode: 'enforced' },
        budget: { run: { maxOperations: 2, maxSubmitAttempts: 2, maxObjectLogicalBytes: '32MiB', maxDuration: '3m' } },
      },
    },
  };
  const row = { id: 98, idExact: '98', revision: 1, revisionExact: '1', definition };
  await mockPolicyOverview(page, [row]);
  await page.route(/\/api\/policies\/98(?:\?|$)/, (route) => route.fulfill({ json: row }));
  await page.route('**/api/runs/summary?policyId=98', (route) => route.fulfill({ json: runSummary }));

  await page.goto('/console/#/policies/98/edit');
  await expect(page.getByLabel('策略名称')).toHaveValue('api-tiering');
  await page.getByRole('button', { name: '下一步' }).click();
  await expect(page.getByLabel('起始目录')).toHaveValue('/projects/archive');
  await expect(page.getByLabel('排除子目录 1')).toHaveCount(0);
  await expect(page.getByLabel('数值', { exact: true })).toHaveValue('16');
  await page.getByRole('button', { name: '下一步' }).click();
  await expect(page.getByText('匹配前面规则尚未命中的候选文件', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '下一步' }).click();
  await expect(page.getByLabel('启动方式')).toBeVisible();
});

test('non-editable policy overview preserves directory scope and trigger fallback', async ({ page }) => {
  const nonEditableDefinition = {
    apiVersion: 'hsm.storage.io/v1alpha3',
    kind: 'Policy',
    metadata: { name: 'custom-readonly', description: '超出向导范围' },
    spec: {
      enabled: false,
      target: {
        filesystem: 'lab-a',
        objectType: 'file',
        directoryScope: { root: '/projects/archive', recursive: true, excludedSubtrees: ['/projects/archive/tmp'] },
      },
      trigger: { type: 'periodic', interval: '2h' },
      objective: { type: 'exhaust' },
      rules: {
        entries: [{
          name: 'native-archive',
          decision: 'execute',
          match: { field: 'object.size', op: 'gte', value: 1024 },
          action: { type: 'lustre.hsm.archive', params: { archiveId: 1 } },
        }],
      },
      execution: { activation: { mode: 'preview' } },
    },
  };
  await page.route(/\/api\/policies\/99(?:\?|$)/, (route) => route.fulfill({
    json: {
      id: 99,
      revision: 1,
      idExact: '99',
      revisionExact: '1',
      definition: nonEditableDefinition,
    },
  }));
  await page.route('**/api/policies/99/revisions/1/definition', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(nonEditableDefinition),
  }));
  await page.route(/\/api\/runs\/summary(?:\?|$)/, (route) => route.fulfill({
    json: {
      total: 0, queued: 0, running: 0, paused: 0, ended: 0, exceptionRuns: 0,
      completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
    },
  }));

  await page.goto('/console/#/policies/99');
  await page.getByRole('heading', { name: '策略配置', exact: true }).scrollIntoViewIfNeeded();
  await expect(page.getByText(/此策略超出向导的可编辑范围/)).toBeVisible();
  await expect(page.getByText('起始目录', { exact: true })).toBeVisible();
  await expect(page.getByText('/projects/archive', { exact: true })).toBeVisible();
  await expect(page.getByText('排除子目录', { exact: true })).toBeVisible();
  await expect(page.getByText('/projects/archive/tmp', { exact: true })).toBeVisible();
  await expect(page.getByText('启动方式', { exact: true })).toBeVisible();
  await expect(page.getByText('2h', { exact: true })).toBeVisible();
  nonEditableDefinition.spec.target.directoryScope.recursive = false;
  await page.reload();
  await expect(page.getByText('/projects/archive', { exact: true })).toBeVisible();
  // Excluded subtrees are matched before the recursive flag, so they still explain rejections.
  await expect(page.getByText('排除子目录', { exact: true })).toBeVisible();
  await expect(page.getByText('/projects/archive/tmp', { exact: true })).toBeVisible();
  const recursion = page.locator('.ant-descriptions-item').filter({ hasText: '包含子目录' });
  await expect(recursion).toContainText('否');
  await expect(page.getByText('启动方式', { exact: true })).toBeVisible();
  nonEditableDefinition.spec.target.directoryScope.excludedSubtrees = [];
  await page.reload();
  await expect(page.getByText('排除子目录', { exact: true })).toHaveCount(0);
  await expect(recursion).toContainText('否');
});

test('wizard disambiguates whitespace-equivalent filesystem names, hides pool timestamps, restricts time comparisons, shows dry-run label, and defaults to enabled', async ({ page }) => {
  const notify = await controlResourceEvents(page);
  const sample = {
    observedAt: 1_764_576_000,
    totalBytes: 1024,
    usedBytes: 768,
    availableBytes: 256,
    usedRatio: 0.75,
  };
  const capacity: Capacity = { status: 'collected', attemptedAt: sample.observedAt, sample, reason: null };
  const registrations = [
    { id: 'lab-a', name: 'project  data', cluster: { id: 'c-east', name: '生产  集群' } },
    { id: 'lab-b', name: 'project data', cluster: { id: 'c-dev', name: '测试集群' } },
    { id: 'lab-c', name: 'project   data', cluster: { id: 'c-west', name: '生产 集群' } },
    { id: 'unassigned', name: 'unassigned', cluster: null },
  ];
  await page.route('**/api/filesystems', (route) => route.fulfill({
    json: registrations.map(({ id }) => ({
      id, mountPath: `/mnt/${id}`, mountStatus: 'mounted', collectionStatus: 'collected',
      observedAt: sample.observedAt, mount: { source: '10.0.0.1@tcp:/lustre', readOnly: false },
      capacity, tieringAvailable: true, reason: null,
      pools: (id === 'lab-b' ? ['east-hot', 'east-cold'] : ['hot', 'cold']).map((name, index) => ({ name, eligible: true, ostIndices: [index], reason: null, capacity })),
    })),
  }));
  await page.route('**/api/filesystems/management', (route) => route.fulfill({
    json: {
      canCreateMount: false,
      availableMounts: [],
      resources: registrations.map((registration) => ({
        ...registration, owner: 'deployment', path: `/mnt/${registration.id}`,
        source: '10.0.0.1@tcp:/lustre', options: [], autoMount: false, desiredMounted: true, mounted: true,
      })),
    },
  }));
  await mockPolicyOverview(page);
  let submitted: Record<string, unknown> | undefined;
  await page.route('**/api/policies', async (route) => {
    if (route.request().method() === 'POST') {
      expect(route.request().headers()['x-rbh-cluster-id']).toBe('c-west');
      submitted = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 201,
        json: { id: 88, revision: 1, idExact: '88', revisionExact: '1', definition: submitted },
      });
      return;
    }
    await route.fulfill({ json: [] });
  });
  await page.route(/\/api\/policies\/88(?:\?|$)/, (route) => route.fulfill({
    json: { id: 88, revision: 1, idExact: '88', revisionExact: '1', definition: submitted },
  }));

  await page.goto('/console/#/policies/new');
  await page.getByLabel('策略名称').fill('fs-name-policy');
  const selectedLabel = '生产 集群 / project data [ID:lab-c]';
  await select(page, 'Lustre 集群', '测试集群');
  await page.getByRole('combobox', { name: 'Lustre 文件系统' }).click();
  await expect(page.getByTestId('filesystem-option-lab-c')).toHaveCount(0);
  await expect(page.getByTestId('filesystem-option-unassigned')).toHaveCount(0);
  await page.getByTestId('filesystem-option-lab-b').click();
  await select(page, '源池', 'east-hot');
  await select(page, '目标池', 'east-cold');
  await select(page, 'Lustre 集群', '生产 集群 [ID:c-west]');
  await expect(page.getByText('选择文件系统', { exact: true })).toBeVisible();
  await expect(page.getByLabel('源池').and(page.getByRole('combobox'))).toBeDisabled();
  await expect(page.getByLabel('目标池').and(page.getByRole('combobox'))).toBeDisabled();
  await select(page, 'Lustre 文件系统', 'project data');

  // 源池下拉项仅展示可用容量，不展示观测/创建时间。
  const sourceControl = page.getByLabel('源池').and(page.getByRole('combobox'));
  await settle(sourceControl);
  await sourceControl.press('ArrowDown');
  const sourceList = page.locator(`[id="${await sourceControl.getAttribute('aria-controls')}"]`);
  const hotOption = sourceList.getByRole('option', { name: /^hot/ });
  await expect(hotOption).toContainText('可用 256 B');
  await expect(hotOption).not.toContainText('·');
  await hotOption.click();
  await select(page, '目标池', 'cold');
  await page.getByRole('button', { name: '下一步' }).click();

  // 文件筛选策略选择时间条件时，不提供「=」「≠」。
  await page.getByRole('button', { name: '添加条件' }).first().click();
  await select(page, '文件属性', '最后修改时间');
  const opControl = page.getByLabel('比较').and(page.getByRole('combobox'));
  await settle(opControl);
  await opControl.press('ArrowDown');
  const opList = page.locator(`[id="${await opControl.getAttribute('aria-controls')}"]`);
  await expect(opList.getByRole('option')).toHaveText(['超过', '<', '≤', '>', '≥']);
  await page.keyboard.press('Escape');
  await page.getByLabel('数值', { exact: true }).fill('1');
  await page.getByRole('button', { name: '下一步' }).click();
  await select(page, '匹配方式 1', '匹配前面规则尚未命中的候选文件');
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByRole('button', { name: '下一步' }).click();

  // 确认与预览：执行模式显示「只评估」（不出现「仅预览」），且提示新策略保存为启用状态。
  await expect(page.getByText('只评估', { exact: true })).toBeVisible();
  await expect(page.getByText('仅预览')).toHaveCount(0);
  await expect(page.getByText('新策略保存为启用状态')).toBeVisible();
  const wizard = drawerTitle(page, '新建策略');
  await expect(wizard.getByText(selectedLabel, { exact: true })).toBeVisible();
  const west = registrations.find((r) => r.id === 'lab-c')!.cluster!;
  west.name = '西区集群';
  await notify('management', '*');
  await expect(wizard.getByText('西区集群 / project data', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '保存策略' }).click();
  await expect(page).toHaveURL(/#\/policies\/88$/);
  expect(submitted).toMatchObject({
    spec: { enabled: true, target: { filesystem: 'lab-c' } },
  });
  const detail = drawerTitle(page, 'fs-name-policy');
  await detail.getByRole('heading', { name: '策略配置', exact: true }).scrollIntoViewIfNeeded();
  const filesystemLink = detail.getByRole('link', { name: '西区集群 / project data', exact: true });
  await expect(filesystemLink).toBeVisible();
  await expect(filesystemLink).toHaveAttribute('href', '#/resources/detail?filesystem=lab-c');
  west.name = '归档集群';
  await notify('management', '*');
  await expect(detail.getByRole('link', { name: '归档集群 / project data', exact: true }))
    .toHaveAttribute('href', '#/resources/detail?filesystem=lab-c');
  await expect(detail.getByRole('button', { name: '导出策略 JSON' })).toHaveCount(0);
  await expect(detail.getByText('策略原文', { exact: true })).toHaveCount(0);
  await expect(detail.getByRole('button', { name: '启用', exact: true })).toHaveCount(0);
  await expect(detail.getByRole('button', { name: '停用', exact: true })).toHaveCount(0);
  await expect(detail.getByRole('button', { name: '立即运行' })).toHaveCount(0);
});

test('wizard refreshes mounted filesystems and pools while preserving unsaved fields', async ({ page }) => {
  const notify = await controlResourceEvents(page);
  await mockWizardResources(page);
  await mockPolicyOverview(page);
  const capacity: Capacity = { status: 'missing', attemptedAt: null, sample: null, reason: null };
  let mounted = false;
  let names = ['hot', 'cold'];
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: [{
    id: 'lab-a', mountPath: '/mnt/lab-a', mountStatus: mounted ? 'mounted' : 'abnormal',
    collectionStatus: mounted ? 'collected' : 'pending', tieringAvailable: mounted, capacity,
    pools: names.map((name, index) => ({ name, eligible: true, ostIndices: [index], capacity })),
  }] }));
  await page.goto('/console/#/policies/new');
  await page.getByLabel('策略名称').fill('live-pools');
  await expect(page.getByRole('combobox', { name: 'Lustre 集群' })).toBeDisabled();
  mounted = true;
  await notify('snapshot', 'lab-a');
  await select(page, 'Lustre 集群', '研发集群');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByLabel('起始目录').fill('/team');
  names = ['hot', 'archive'];
  await notify('snapshot', 'lab-a');
  await expect(page.getByLabel('策略名称')).toHaveValue('live-pools');
  await expect(page.getByText('选择目标池', { exact: true })).toBeVisible();
  await select(page, '目标池', 'archive');
  await page.getByRole('button', { name: '下一步' }).click();
  await expect(page.getByLabel('起始目录')).toHaveValue('/team');
});

test('cluster conflict waits for fresh membership and preserves unrelated configuration', async ({ page }) => {
  await mockWizardResources(page);
  await mockPolicyOverview(page);
  let release: (() => void) | undefined;
  let delayed = false;
  let reads = 0;
  await page.route('**/api/filesystems/management', async (route) => {
    reads += 1;
    if (delayed) await new Promise<void>((resolve) => { release = resolve; });
    await route.fulfill({ json: {
      resources: ['lab-a', 'lab-b'].map((id) => ({
        id, name: id, cluster: { id: delayed ? 'new' : 'lab', name: delayed ? '归档集群' : '研发集群' },
      })), availableMounts: [],
    } });
  });
  await page.route('**/api/policies', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    delayed = true;
    return route.fulfill({ status: 400, json: { field: 'clusterId', error: '集群归属已变更' } });
  });
  await page.goto('/console/#/policies/new');
  await page.getByLabel('策略名称').fill('conflict-recovery');
  await page.getByLabel('描述').fill('keep-description');
  await select(page, 'Lustre 集群', '研发集群');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByLabel('起始目录').fill('/saved-scope');
  await page.getByRole('button', { name: '下一步' }).click();
  await select(page, '匹配方式 1', '匹配前面规则尚未命中的候选文件');
  for (let step = 0; step < 3; step += 1) await page.getByRole('button', { name: '下一步' }).click();
  const before = reads;
  await page.getByRole('button', { name: '保存策略' }).click();
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect(page.getByRole('combobox', { name: 'Lustre 集群' })).toBeDisabled();
  expect(release).toBeDefined();
  release!();
  await select(page, 'Lustre 集群', '归档集群');
  await expect(page.getByLabel('策略名称')).toHaveValue('conflict-recovery');
  await expect(page.getByLabel('描述')).toHaveValue('keep-description');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  await page.getByRole('button', { name: '下一步' }).click();
  await expect(page.getByLabel('起始目录')).toHaveValue('/saved-scope');
});

test('partial conflict refresh stays locked through an independent membership retry and delayed inventory', async ({ page }) => {
  const notify = await controlResourceEvents(page);
  await mockWizardResources(page);
  await mockPolicyOverview(page);
  let conflict = false;
  let failMembership = true;
  let holdInventory = true;
  let release: (() => void) | undefined;
  await page.route('**/api/filesystems', async (route) => {
    if (conflict && holdInventory) {
      holdInventory = false;
      await new Promise<void>((resolve) => { release = resolve; });
    }
    await route.fallback();
  });
  let membershipReads = 0;
  await page.route('**/api/filesystems/management', async (route) => {
    membershipReads += 1;
    if (conflict && failMembership) {
      failMembership = false;
      return route.fulfill({ status: 503, json: { error: 'membership-refresh-failed' } });
    }
    await route.fulfill({ json: {
      resources: [{ id: 'lab-a', name: 'lab-a', cluster: {
        id: conflict ? 'new' : 'lab', name: conflict ? '归档集群' : '研发集群',
      } }], availableMounts: [],
    } });
  });
  await page.route('**/api/policies', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    conflict = true;
    return route.fulfill({ status: 400, json: { field: 'clusterId', error: '集群归属已变更' } });
  });
  await page.goto('/console/#/policies/new');
  await page.getByLabel('策略名称').fill('partial-recovery');
  await page.getByLabel('描述').fill('keep-description');
  await select(page, 'Lustre 集群', '研发集群');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByLabel('起始目录').fill('/saved-scope');
  await page.getByRole('button', { name: '下一步' }).click();
  await select(page, '匹配方式 1', '匹配前面规则尚未命中的候选文件');
  for (let step = 0; step < 3; step += 1) await page.getByRole('button', { name: '下一步' }).click();
  await page.getByRole('button', { name: '保存策略' }).click();
  await expect(page.getByText('membership-refresh-failed', { exact: true })).toBeVisible();
  await expect.poll(() => Boolean(release)).toBe(true);
  const reads = membershipReads;
  await notify('management', '*');
  await expect.poll(() => membershipReads).toBeGreaterThan(reads);
  await expect(page.getByText('集群信息暂不可用', { exact: true })).toHaveCount(0);
  const cluster = page.getByRole('combobox', { name: 'Lustre 集群' });
  await expect(cluster).toBeDisabled();
  release!();
  await expect(page.getByText('重新加载失败', { exact: true })).toBeVisible();
  await expect(cluster).toBeDisabled();
  // Even editing unrelated fields must retain the conflict retry action and lock.
  await page.getByLabel('描述').fill('updated-description');
  await page.getByRole('alert').filter({ hasText: '保存失败' }).getByRole('button', { name: '重试' }).click();
  await select(page, 'Lustre 集群', '归档集群');
  await expect(page.getByLabel('策略名称')).toHaveValue('partial-recovery');
  await expect(page.getByLabel('描述')).toHaveValue('updated-description');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  await page.getByRole('button', { name: '下一步' }).click();
  await expect(page.getByLabel('起始目录')).toHaveValue('/saved-scope');
});

test('standalone conditions, flat exclusions, and numeric sizes retain their policy syntax when edited', async ({ page }) => {
  await mockWizardResources(page);
  await mockPolicyOverview(page);
  const definition = {
    apiVersion: 'hsm.storage.io/v1alpha3',
    kind: 'Policy',
    metadata: { name: 'standalone-conditions' },
    spec: {
      enabled: true,
      target: {
        filesystem: 'lab-a',
        objectType: 'file',
        directoryScope: { root: '/cases', excludedSubtrees: ['/cases/excluded'] },
        where: { field: 'object.path', op: 'glob', value: '/cases/*' },
      },
      trigger: { type: 'manual' },
      objective: { type: 'exhaust' },
      rules: {
        defaults: { action: { type: 'lustre.pool_migrate', params: { sourcePool: 'hot', targetPool: 'cold', maxFileBytes: '16MiB' } } },
        exclude: [
          { field: 'object.uid', op: 'eq', value: 1000 },
          { field: 'object.gid', op: 'eq', value: 2000 },
          { field: 'object.project_id', op: 'eq', value: 42 },
        ],
        entries: [
          { name: '保留小文件', priority: 2, decision: 'skip', match: { all: [{ field: 'object.size', op: 'lt', value: 4_194_304 }] } },
          { name: '大文件降温', priority: 1, decision: 'execute', match: { field: 'object.size', op: 'gte', value: 8_388_608 } },
        ],
      },
      execution: {
        activation: { mode: 'preview' },
        budget: { run: { maxOperations: 8, maxSubmitAttempts: 8, maxObjectLogicalBytes: '64MiB', maxDuration: '2m' } },
      },
    },
  };
  const row = { id: 78, idExact: '78', revision: 1, revisionExact: '1', definition };
  await page.route(/\/api\/policies\/78(?:\?|$)/, (route) => route.fulfill({ json: row }));
  await page.route('**/api/runs/summary?*', (route) => route.fulfill({ json: runSummary }));

  await page.goto('/console/#/policies/78/edit');
  const next = () => page.getByRole('button', { name: '下一步' }).click();
  const amounts = page.getByLabel('数值', { exact: true });
  await next();
  const pattern = page.getByLabel('文件系统内路径', { exact: true });
  await expect(pattern).toHaveValue('/cases/*');
  await pattern.fill('/cases/*.dat');
  await expect(amounts.first()).toHaveValue('1000');
  await expect(amounts.nth(2)).toHaveValue('42');
  await expect(page.getByText('Lustre 扫描未采集项目 ID。')).toBeVisible();
  await amounts.first().fill('1001');
  await next();
  await expect(amounts.nth(1)).toHaveValue('8388608');
  await amounts.nth(1).fill('9000000');
  for (let step = 0; step < 3; step += 1) await next();

  const saving = page.waitForRequest((request) => request.method() === 'PUT' && new URL(request.url()).pathname === '/api/policies/78');
  await page.getByRole('button', { name: '保存策略' }).click();
  const request = await saving;
  const expected = structuredClone(definition);
  expected.spec.target.where.value = '/cases/*.dat';
  expected.spec.rules.exclude[0].value = 1001;
  expected.spec.rules.entries[1].match.value = 9_000_000;
  expect(request.postDataJSON()).toEqual(expected);
  await expect(page).toHaveURL(/#\/policies\/78$/);
});

test('legacy time comparisons follow their original rules and conditions across edits and reordering', async ({ page }) => {
  const notify = await controlResourceEvents(page);
  await mockWizardResources(page);
  await mockPolicyOverview(page);
  const legacyDefinition = {
    apiVersion: 'hsm.storage.io/v1alpha3',
    kind: 'Policy',
    metadata: { name: 'legacy-time-policy', description: '旧描述' },
    spec: {
      enabled: true,
      target: {
        filesystem: 'lab-a',
        objectType: 'file',
        directoryScope: { root: '/', excludedSubtrees: [] },
        where: { any: [
          { field: 'object.last_access', op: 'eq', value: '1d' },
          { field: 'object.last_access', op: 'eq', value: '2d' },
        ] },
      },
      trigger: { type: 'periodic', interval: '1h' },
      objective: { type: 'exhaust' },
      rules: {
        defaults: { action: { type: 'lustre.pool_migrate', params: { sourcePool: 'hot', targetPool: 'cold', maxFileBytes: '10GiB' } } },
        exclude: [],
        entries: [
          { name: '保留最近文件', priority: 2, decision: 'skip',
            match: { all: [{ field: 'object.last_modified', op: 'ne', value: '3d' }] } },
          { name: '迁移旧文件', priority: 1, decision: 'execute',
            match: { all: [{ field: 'object.last_modified', op: 'ne', value: '7d' }] } },
        ],
      },
      execution: {
        activation: { mode: 'preview' },
        budget: { run: { maxOperations: 100, maxSubmitAttempts: 100, maxObjectLogicalBytes: '100GiB', maxDuration: '30m' } },
      },
    },
  };
  let savedDefinition: Record<string, unknown> | undefined;
  await page.route(/\/api\/policies\/77(?:\?|$)/, async (route) => {
    if (route.request().method() === 'PUT') {
      savedDefinition = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        json: { id: 77, revision: 2, idExact: '77', revisionExact: '2', definition: savedDefinition },
      });
      return;
    }
    await route.fulfill({
      json: { id: 77, revision: 1, idExact: '77', revisionExact: '1', definition: savedDefinition ?? legacyDefinition },
    });
  });

  await page.goto('/console/#/policies/77/edit');
  await page.getByLabel('描述').fill('调整规则顺序');
  await page.route('**/api/filesystems/management', (route) => route.fulfill({ json: {
    resources: [{ id: 'lab-a', name: 'lab-a', cluster: null }], availableMounts: [],
  } }));
  await notify('management', '*');
  await expect(page.locator('.ant-select-selection-item').filter({ hasText: '未归属 / lab-a' })).toBeVisible();
  await expect(page.locator('.ant-select-selection-item').filter({ hasText: /^hot$/ })).toBeVisible();
  await expect(page.locator('.ant-select-selection-item').filter({ hasText: /^cold$/ })).toBeVisible();
  const next = () => page.getByRole('button', { name: '下一步' }).click();
  const comparisons = page.getByRole('combobox', { name: '比较', exact: true });
  await next();
  await page.getByLabel('数值').first().fill('2');
  await next();
  await expect(comparisons.first()).toHaveAttribute('aria-invalid', 'true');
  await expect(comparisons.nth(1)).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByText('时间条件不支持等于或不等于')).toBeVisible();
  // Deleting an earlier row must preserve the remaining condition's identity.
  await page.getByRole('button', { name: '删除条件 1' }).click();
  await next();
  await page.getByRole('button', { name: '上移规则 2' }).click();
  await page.getByLabel('规则名称 1').fill('优先迁移');
  // Swapping thresholds preserves the multiset, but changes both rules.
  await page.getByLabel('数值').nth(0).fill('3');
  await page.getByLabel('数值').nth(1).fill('7');
  await next();
  await expect(comparisons.nth(0)).toHaveAttribute('aria-invalid', 'true');
  await expect(comparisons.nth(1)).toHaveAttribute('aria-invalid', 'true');
  await page.getByLabel('数值').nth(0).fill('7');
  await page.getByLabel('数值').nth(1).fill('3');
  await next();
  await next();
  await next();
  await page.getByRole('button', { name: '保存策略' }).click();
  await expect(page).toHaveURL(/#\/policies\/77$/);
  const [retain, migrate] = legacyDefinition.spec.rules.entries;
  expect(savedDefinition).toEqual({
    ...legacyDefinition,
    metadata: { ...legacyDefinition.metadata, description: '调整规则顺序' },
    spec: {
      ...legacyDefinition.spec,
      target: { ...legacyDefinition.spec.target, where: { any: [legacyDefinition.spec.target.where.any[1]] } },
      rules: { ...legacyDefinition.spec.rules, entries: [
        { ...migrate, name: '优先迁移', priority: 2 }, { ...retain, priority: 1 },
      ] },
    },
  });
});

test('the compiled wizard previews and saves a real enabled revision, with exact read-only export and edit conflicts', { tag: '@daemon' }, async ({ page, request, baseURL }) => {
  const token = process.env.RBH_CONSOLE_WIZARD_TEST_TOKEN;
  const filesystem = process.env.RBH_CONSOLE_WIZARD_TEST_FS;
  test.skip(!token || !filesystem, 'requires the isolated writer, indexed fixture, and pools described in tests/README.md');
  test.setTimeout(90_000);
  const origin = new URL(baseURL!);
  expect(origin.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)).toBe(true);
  const writer = { headers: { Authorization: `Bearer ${token}` }, maxRedirects: 0 };
  const name = `wizard-${Date.now()}`;
  const next = () => page.getByRole('button', { name: '下一步' }).click();
  const previous = () => page.getByRole('button', { name: '上一步' }).click();
  async function saveWithWriter() {
    await page.getByRole('button', { name: '保存策略' }).click();
    const writer = page.getByRole('dialog', { name: '策略写入凭据' });
    await writer.getByLabel('策略写入令牌').fill(token!);
    await writer.getByRole('button', { name: '提交保存' }).click();
  }
  const result = page.getByRole('region', { name: '预览结果' });
  async function preview(expected: number) {
    await page.getByRole('button', { name: '预览匹配结果' }).click();
    await expect(result.locator('.ant-statistic-content').first()).toHaveText(String(expected));
  }

  await page.goto('/console/#/policies/new');
  await page.getByLabel('策略名称').fill(name);
  await selectFilesystem(page, filesystem!);
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  await next();
  await page.getByLabel('起始目录').fill('/team');
  await page.getByRole('button', { name: '添加排除目录' }).click();
  await page.getByLabel('排除子目录 1').fill('/team/archive');
  await page.getByRole('button', { name: '添加条件' }).last().click();
  await select(page, '文件属性', '文件大小');
  await select(page, '比较', '=');
  await select(page, '单位', 'B');
  await page.getByLabel('数值').fill('200');
  await next();
  await page.getByLabel('规则名称 1').fill('保留优先');
  await select(page, '动作 1', '保留');
  await select(page, '匹配方式 1', '匹配前面规则尚未命中的候选文件');
  await page.getByRole('button', { name: '添加规则' }).click();
  await page.getByLabel('规则名称 2').fill('迁移候选');
  await select(page, '匹配方式 2', '按条件匹配');
  await page.getByRole('button', { name: '添加条件' }).last().click();
  await select(page, '规则依据', '距上次修改');
  await select(page, '单位', '秒');
  await page.getByLabel('数值').fill('1');
  await next();
  await page.getByLabel('限制每天允许迁移的时间').check();
  await page.getByLabel('结束时刻').fill('22:00');
  await next();
  await expect(page.getByText('结束时刻须有效且不同于开始时刻')).toBeVisible();
  await page.getByLabel('结束时刻').fill('06:00');
  await next();
  await page.getByLabel('每轮最多安排迁移的文件数').fill('11');
  await next();
  await expect(page.getByText(/22:00–06:00.*跨午夜/)).toBeVisible();
  await preview(0);

  await previous();
  await previous();
  await previous();
  await page.getByRole('button', { name: '上移规则 2' }).click();
  await expect(page.getByLabel('规则名称 1')).toHaveValue('迁移候选');
  await expect(page.getByText('尚无已确认配置')).toHaveCount(0);
  await expect(result).toHaveCount(0);
  await next();
  await next();
  await next();
  await expect(result).toHaveCount(0);
  await preview(1);
  expect((await (await request.get('/api/policies')).json()).some(
    ({ definition }: { definition: { metadata: { name: string } } }) => definition.metadata.name === name,
  )).toBe(false);

  await saveWithWriter();
  const savedDrawer = drawerTitle(page, name);
  await expect(savedDrawer).toBeVisible();
  await expect(savedDrawer.getByText('已启用', { exact: true })).toBeVisible();
  await expect(savedDrawer.getByRole('button', { name: '启用', exact: true })).toHaveCount(0);
  await expect(savedDrawer.getByRole('button', { name: '停用', exact: true })).toHaveCount(0);
  await expect(savedDrawer.getByRole('button', { name: '立即运行' })).toHaveCount(0);
  const pathMatch = /\/policies\/(\d+)$/.exec(page.url());
  expect(pathMatch).not.toBeNull();
  const id = pathMatch![1];
  const path = `/api/policies/${id}`;
  const current = await (await request.get(path)).json();
  expect(current.definition.spec.enabled).toBe(true);
  expect(current.definition.spec.execution.budget.run.maxOperations).toBe(11);
  expect(current.definition.spec.rules.entries.map(({ name }: { name: string }) => name)).toEqual(['迁移候选', '保留优先']);
  expect(await (await request.get(`${path}/runs`)).json()).toEqual([]);
  const savedPreview = await (await request.post(`${path}/preview`)).json();
  expect(savedPreview).toMatchObject({ revision: 1, candidateCount: 1, estimatedBytes: 100 });
  await page.reload();
  await expect(page.getByText('迁移候选')).toBeVisible();
  // 编辑入口：直接进入编辑向导路由（抽屉内不再放「编辑策略」链接）。
  await page.goto(`/console/#/policies/${id}/edit`);
  await page.getByLabel('描述').fill('浏览器尚未保存的修改');
  for (let i = 0; i < 5; i += 1) await next();

  current.definition.metadata.description = '另一个操作员的修改';
  const second = await request.put(path, {
    ...writer, headers: { ...writer.headers, 'If-Match': '"1"' }, data: current.definition,
  });
  expect(second.ok(), await second.text()).toBe(true);
  await saveWithWriter();
  await expect(page.getByText('修订冲突 · 当前修订 2')).toBeVisible();
  await expect(page.getByText('浏览器尚未保存的修改')).toBeVisible();
  await page.route(`**${path}`, (route) => route.fulfill({
    status: 503, json: { error: '暂时无法读取当前修订' },
  }), { times: 1 });
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: '重新加载' }).click();
  await expect(page.getByText('暂时无法读取当前修订')).toBeVisible();
  await expect(page.getByText('浏览器尚未保存的修改')).toBeVisible();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: '重新加载' }).click();
  await expect(page.getByLabel('描述')).toHaveValue('另一个操作员的修改');

  const unsupported = structuredClone(current.definition);
  unsupported.metadata.name = `${name}-readonly`;
  unsupported.spec.execution.budget.run.maxObjectLogicalBytes = 'exact-budget';
  const raw = JSON.stringify(unsupported).replace('"exact-budget"', '9007199254740993');
  const created = await request.post('/api/policies', {
    ...writer, headers: { ...writer.headers, 'Content-Type': 'application/json' }, data: raw,
  });
  expect(created.ok(), await created.text()).toBe(true);
  const readOnly = await created.json();
  // This navigation deliberately leaves the reloaded, unmodified editor.
  await page.goto(`/console/#/policies/${readOnly.id}/revisions/1`);
  await page.getByRole('heading', { name: '策略配置', exact: true }).scrollIntoViewIfNeeded();
  await expect(page.getByText(/此策略超出向导的可编辑范围/)).toBeVisible();
  await expect(page.getByText('起始目录', { exact: true })).toBeVisible();
  await expect(page.getByText('排除子目录', { exact: true })).toBeVisible();
  await expect(page.getByText('启动方式', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '导出策略 JSON' })).toHaveCount(0);
  await expect(page.getByText('策略原文', { exact: true })).toHaveCount(0);

  const active = structuredClone(current.definition);
  active.metadata.name = `${name}-enabled`;
  active.spec.enabled = true;
  active.spec.execution.activation.mode = 'preview';
  delete active.spec.target.directoryScope;
  const activeResponse = await request.post('/api/policies', { ...writer, data: active });
  expect(activeResponse.ok(), await activeResponse.text()).toBe(true);
  const { id: activeId } = await activeResponse.json();
  await page.goto(`/console/#/policies/${activeId}/edit`);
  await page.getByLabel('描述').fill('编辑后仍启用');
  for (let i = 0; i < 5; i += 1) await next();
  await saveWithWriter();
  // 保存后落到策略详情抽屉（RightDrawerDetail），按 dialog 名称断言全文。
  await expect(drawerTitle(page, active.metadata.name)).toBeVisible();
  const edited = await (await request.get(`/api/policies/${activeId}`)).json();
  expect(edited).toMatchObject({ revision: 2, definition: { spec: { enabled: true } } });
});

test('read-only migration resolves override pools with labels and icons on narrow screens', async ({ page }) => {
  await mockWizardResources(page);
  await mockPolicyOverview(page);
  const definition = {
    apiVersion: 'hsm.storage.io/v1alpha3', kind: 'Policy', metadata: { name: 'override-migration' },
    spec: { enabled: true, target: { filesystem: 'lab-a', objectType: 'file' },
      trigger: { type: 'manual' }, objective: { type: 'exhaust' },
      rules: {
        defaults: { action: { type: 'lustre.pool_migrate', params: { sourcePool: 'fast_flash_01', targetPool: 'default_pool' } } },
        entries: [{ name: 'override', decision: 'execute', action: { type: 'lustre.pool_migrate', params: { targetPool: 'archive_pool_01' } } }],
      }, execution: { activation: { mode: 'preview' } } },
  };
  await page.route(/\/api\/policies\/99(?:\?|$)/, route => route.fulfill({ json: { idExact: '99', revisionExact: '1', definition } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/console/#/policies/99');
  await expect(page.getByText(/此策略超出向导的可编辑范围/)).toBeVisible();
  const direction = page.locator('.rbh-policy-migration-direction');
  await expect(direction).toContainText('源池');
  await expect(direction).toContainText('目标池');
  await expect(direction).toContainText('fast_flash_01');
  await expect(direction).toContainText('archive_pool_01');
  await expect(direction).not.toContainText('default_pool');
  await expect(direction.locator('.rbh-policy-pool-icon')).toHaveCount(2);
  await settle(direction);
  for (const name of ['fast_flash_01', 'archive_pool_01']) {
    const box = await direction.getByText(name, { exact: true }).boundingBox();
    expect(box).not.toBeNull();
    expect(box!.height).toBeLessThanOrEqual(52);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  }
});
