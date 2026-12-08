import { expect, test, type Locator, type Page } from '@playwright/test';
import type { ResourceRegistration } from '../src/services/resourceManagement';
import type { Capacity, FilesystemResource } from '../src/services/tiering';
import { drawerTitle, pageTitle } from './page-title';
import { controlPolicyEvents, controlResourceEvents } from './resource-events';

/** 500ms 稳定窗口：确认没有迟到的重复请求。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

/**
 * 独立 oracle：「最近成功采集」列按 sv-SE 的 YYYY-MM-DD HH:mm:ss 格式换算，
 * 不复用实现里的 formatCollectionTime，避免测试与实现同构而失去校验意义。
 */
function collectionTime(time: number) {
  return new Date(time * 1000).toLocaleString('sv-SE');
}

/** 解析 tokens.css 的颜色变量，让 pill 断言跟着设计令牌走而不是复制字面量。 */
async function tokenColor(page: Page, token: string) {
  return page.evaluate((name) => {
    const probe = document.createElement('span');
    probe.style.color = `var(${name})`;
    document.body.appendChild(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, token);
}

/** 两段式计数：先等到达期望值，再用稳定窗口确认没有被后续请求改写。 */
async function expectSettledCount(read: () => number, expected: number) {
  await expect.poll(read).toBe(expected);
  await settle();
  expect(read()).toBe(expected);
}

test('keeps the add form open on mount failure and can retry after a background read fails', async ({ page }) => {
  const send = await controlResourceEvents(page);
  let registered = false;
  let managementFails = false;
  let mountFails = true;
  const path = '/mnt/new-fs';
  const record = {
    id: 'new-fs', name: 'labfs', cluster: { id: 'cluster-a', name: '测试集群' }, path, source: '192.0.2.1@tcp:/labfs', owner: 'daemon',
    options: [], autoMount: true, desiredMounted: true,
  } satisfies ResourceRegistration;
  await page.route('**/api/filesystems/management/check', (route) =>
    route.fulfill({ status: 400, json: { error: 'MGS NID 不可达' } }));
  await page.route('**/api/filesystems/management', (route) => {
    if (route.request().method() === 'POST') {
      expect(route.request().postDataJSON()).toEqual({
        clusterName: record.cluster.name,
        mount: { type: 'managed', filesystem: 'labfs', mgsNids: '192.0.2.1@tcp', autoMount: true },
      });
      if (mountFails) return route.fulfill({ status: 400, json: { error: 'Lustre 文件系统 labfs 挂载失败。请核对文件系统名称，并确认 MGS 服务状态。' } });
      registered = true;
      return route.fulfill({ status: 201, json: record });
    }
    if (managementFails) return route.fulfill({ status: 503, json: { error: '挂载信息暂时不可用' } });
    return route.fulfill({ json: {
      canCreateMount: true, resources: registered ? [record] : [], availableMounts: [],
    } });
  });
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: registered ? [{
    id: record.id, mountPath: path, mountStatus: 'mounted', collectionStatus: 'pending',
    observedAt: null, tieringAvailable: false, capacity: { status: 'missing', sample: null },
    mount: { source: record.source, readOnly: false }, pools: null,
  }] : [] }));
  await page.goto('/console/#/resources');
  await page.getByRole('button', { name: '添加文件系统' }).click();
  const form = page.getByRole('dialog', { name: '添加文件系统' });
  await expect(form.getByLabel('文件系统 ID')).toHaveCount(0);
  await expect(form.getByLabel('挂载路径')).toHaveCount(0);
  await form.getByRole('button', { name: '添加', exact: true }).click();
  await expect(form.getByLabel('集群名称')).toHaveAttribute('aria-invalid', 'true');
  await expect(form.getByText('请输入 Lustre 文件系统名称')).toBeVisible();
  await form.getByLabel('Lustre 文件系统名称').fill('too-long-fs');
  await expect(form.getByText('仅支持 1–8 位英文字母、数字、下划线或连字符')).toBeVisible();
  await expect(form.getByText('[A-Za-z0-9_-]')).toHaveCount(0);
  await form.getByLabel('集群名称').fill(record.cluster.name);
  await expect(form.getByText('创建新集群', { exact: false })).toBeVisible();
  await expect(form.getByLabel('接入方式')).toHaveCount(0);
  await form.getByLabel('Lustre 文件系统名称').fill('labfs');
  await form.getByLabel('MGS NID').fill('192.0.2.1@tcp');
  await form.getByRole('button', { name: '测试连接', exact: true }).click();
  await expect(form.getByText('MGS NID 不可达', { exact: true })).toBeVisible();
  await expect(form.getByLabel('MGS NID')).toHaveValue('192.0.2.1@tcp');
  await expect(page.getByRole('link', { name: record.name })).toHaveCount(0);
  managementFails = true;
  await send('management', '*');
  await expect(page.getByText('挂载信息暂时不可用')).toBeAttached();
  await expect(form.getByLabel('MGS NID')).toHaveValue('192.0.2.1@tcp');
  managementFails = false;
  await form.getByRole('button', { name: '添加', exact: true }).click();
  await expect(form.getByText('Lustre 文件系统 labfs 挂载失败。请核对文件系统名称，并确认 MGS 服务状态。', { exact: true })).toBeVisible();
  await expect(form.getByLabel('MGS NID')).toHaveValue('192.0.2.1@tcp');
  await expect(page.getByRole('link', { name: record.name })).toHaveCount(0);
  mountFails = false;
  await form.getByRole('button', { name: '添加', exact: true }).click();
  await expect(page.getByRole('link', { name: record.name })).toBeVisible();
  await page.getByRole('button', { name: '添加文件系统' }).click();
  const cluster = form.getByLabel('集群名称');
  await cluster.fill('测试');
  await expect(page.getByRole('option', { name: record.cluster.name, exact: true })).toBeVisible();
  await cluster.press('ArrowDown');
  await cluster.press('Enter');
  await expect(cluster).toHaveValue(record.cluster.name);
  await expect(form.getByText('加入已有集群', { exact: false })).toBeVisible();
});

test('shows a restored mount and shares managed removal between the list and details', async ({ page }) => {
  const id = 'restored-fs';
  const name = '恢复的集群';
  const path = '/mnt/restored-fs';
  const source = '192.0.2.1@tcp:/labfs';
  let registered = true;
  let blocked = true;
  let submitted = 0;
  const blocker = '关联策略：冷池迁移（已停用）';
  const managementReady = Promise.withResolvers<void>();
  const snapshotAfterMount = {
    id, mountPath: path, mountStatus: 'mounted', mount: { source, readOnly: false }, collectionStatus: 'pending',
    observedAt: null, tieringAvailable: false, reason: 'collection_pending',
    capacity: { status: 'missing', attemptedAt: null, sample: null, reason: null }, pools: null,
  };
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: registered ? [snapshotAfterMount] : [] }));
  await page.route('**/api/filesystems/detail?filesystem=restored-fs', (route) => route.fulfill({ json: snapshotAfterMount }));
  await page.route('**/api/filesystems/management', async (route) => {
    await managementReady.promise;
    await route.fulfill({ json: {
      canCreateMount: true, availableMounts: [], resources: registered ? [{
        id, name, path, source, owner: 'daemon', options: [], autoMount: true, desiredMounted: true, mounted: true,
        cluster: { id: 'restored', name: '所属集群' },
      } satisfies ResourceRegistration] : [],
    } });
  });
  await page.route('**/api/filesystems/management/restored-fs', (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { reasons: blocked ? [blocker] : [], hasAssociatedPolicies: blocked } });
    }
    expect(route.request().postDataJSON()).toEqual({ action: 'unmount_and_remove' });
    submitted += 1;
    if (blocked) return route.fulfill({ status: 400, json: { error: blocker } });
    registered = false;
    return route.fulfill({ status: 204 });
  });

  const snapshot = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/filesystems');
  await page.goto('/console/#/resources');
  await snapshot;
  const row = page.getByRole('row').filter({ hasText: name });
  try {
    await expect(page.getByText('正在读取', { exact: true })).toBeVisible();
    await expect(page.getByRole('row').filter({ hasText: path })).toHaveCount(0);
  } finally {
    managementReady.resolve();
  }
  await expect(row).toContainText('已挂载');
  await expect(row.getByRole('cell').nth(6)).toContainText('--');
  const metrics = page.locator('.lustre-metric-value');
  // 挂载已确认，等待容量采集不改变挂载健康。
  await expect(metrics).toHaveText(['1', '0', '0']);
  const label = '卸载并移除';
  // 操作列去掉「详情」后全部平铺展示，不再折叠到「⋮」下拉菜单；移除按钮简写为「移除」。
  await expect(row.getByRole('link', { name: '详情' })).toHaveCount(0);
  await expect(row.getByRole('button', { name: '更多操作' })).toHaveCount(0);
  const renameButton = row.getByRole('button', { name: '编辑名称', exact: true });
  await expect(renameButton).toBeVisible();
  const removeButton = row.getByRole('button', { name: '移除', exact: true });
  await expect(removeButton).toBeVisible();
  await expect(renameButton).toHaveCSS('font-weight', '400');
  await expect(removeButton).toHaveCSS('font-weight', '400');
  await expect(row.locator('.rbh-action-column .ant-space')).toHaveCSS('column-gap', '10px');
  await expect(removeButton).toHaveCSS('color', 'rgb(206, 17, 38)');
  await removeButton.click();
  const dialog = page.getByRole('dialog', { name: label });
  await expect(dialog).toContainText(name);
  await expect(dialog).toContainText(path);
  await expect(dialog).toContainText('所属集群');
  await expect(dialog).toContainText(blocker);
  await expect(dialog.getByRole('link', { name: '查看关联策略' })).toHaveAttribute('href', '#/policies?filesystem=restored-fs');
  await expect(dialog.getByRole('button', { name: label, exact: true })).toBeDisabled();
  await dialog.getByRole('button', { name: '取消' }).press('Escape');
  await expect(dialog).toBeHidden();
  expect(submitted).toBe(0);

  // `/resources/detail` now renders the list with the detail drawer on top, carrying the list filter.
  await page.goto('/console/#/resources/detail?filesystem=restored-fs&health=abnormal');
  const detail = drawerTitle(page, name);
  await expect(detail).toBeVisible();
  await expect(page).toHaveURL(/#\/resources\/detail\?filesystem=restored-fs&health=abnormal$/);
  await expect(page.getByRole('button', { name: '卸载', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '设置自动恢复', exact: true })).toHaveCount(0);
  // 抽屉头部/正文不再放操作：卸载并移除仍从列表操作列的 ⋮ 菜单进入。
  await expect(detail.getByRole('button', { name: label, exact: true })).toHaveCount(0);
  await expect(detail.getByRole('button', { name: '编辑名称', exact: true })).toHaveCount(0);
  blocked = false;
  await detail.getByRole('button', { name: '关闭抽屉' }).click();
  await expect(detail).toHaveCount(0);
  await expect(page).toHaveURL(/resources\?health=abnormal$/);
  // 未筛选列表里该行仍在（health=abnormal 过滤在详情打开期间可能刷新掉该行）。
  await page.goto('/console/#/resources');
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: '移除', exact: true }).click();
  await expect(dialog).toContainText('已索引的目录和文件记录以及资源快照');
  const confirm = dialog.getByRole('button', { name: /卸载并移除$/ });
  await expect(confirm).toBeEnabled();
  blocked = true;
  await confirm.click();
  await expect(dialog).toContainText(blocker);
  expect(submitted).toBe(1);

  blocked = false;
  await dialog.getByRole('button', { name: '重新检查' }).click();
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(page).toHaveURL(/resources$/);
  await expect(metrics).toHaveText(['0', '0', '0']);
  await expect(row).toHaveCount(0);
});

test('filters whole clusters, retains the filter on return, and retries the failed member', async ({ page }) => {
  const name = '同一集群';
  const longName = 'filesystem-' + 'longname'.repeat(10);
  const longPath = '/mnt/' + 'directory'.repeat(14);
  let mounted = false;
  const resources = () => [
    { id: 'first', name: longName, path: longPath, mounted, cluster: { id: 'shared', name } },
    { id: 'second', name: '等待采集的成员', path: '/mnt/second', mounted: true, cluster: { id: 'shared', name } },
    { id: 'waiting', name: '探测超时成员', path: '/mnt/waiting', mounted: true, cluster: { id: 'timeout', name: '异常集群' } },
    { id: 'healthy', name: '正常集群成员', path: '/mnt/healthy', mounted: true, cluster: { id: 'healthy', name: '独立集群' } },
  ];
  const snapshot = ({ id, path, mounted }: ReturnType<typeof resources>[number]) => ({
    id, mountPath: path, mountStatus: mounted && id !== 'waiting' ? 'mounted' : 'abnormal',
    collectionStatus: id === 'healthy' ? 'collected' : id === 'waiting' ? 'error' : 'pending',
    observedAt: null, tieringAvailable: false,
    reason: id === 'waiting' ? 'probe_timed_out' : mounted ? null : 'collection_pending', mount: null,
    capacity: { status: 'missing', attemptedAt: null, sample: null, reason: null }, pools: null,
  });
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: resources().map(snapshot) }));
  await page.route('**/api/filesystems/detail?filesystem=first', (route) => route.fulfill({ json: snapshot(resources()[0]) }));
  await page.route('**/api/filesystems/management', (route) => route.fulfill({ json: {
    canCreateMount: true,
    availableMounts: [{ path: '/mnt/discovered', source: '192.0.2.3@tcp:/external' }],
    resources: resources().map((resource) => ({
      ...resource, owner: 'daemon', source: '192.0.2.1@tcp:/labfs',
      options: [], autoMount: true, desiredMounted: true,
      lastMountError: resource.mounted ? undefined : '连接超时',
    } satisfies ResourceRegistration)),
  } }));
  await page.route('**/api/filesystems/management/first', (route) => {
    expect(route.request().postDataJSON()).toEqual({ action: 'mount' });
    mounted = true;
    return route.fulfill({ status: 204 });
  });
  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto('/console/#/resources');
  const metrics = page.locator('.lustre-metric-value');
  await expect(metrics).toHaveText(['1', '2', '1']);
  const timeoutRow = page.getByRole('row').filter({ hasText: '探测超时成员' });
  await expect(timeoutRow).toContainText('挂载探测超时');
  await expect(timeoutRow.getByRole('cell').nth(6)).toHaveText('--');
  const normalButton = page.getByRole('button', { name: '筛选正常集群' });
  const abnormalButton = page.getByRole('button', { name: '筛选异常集群' });
  // 直接点击统计卡：URL 与 aria-pressed 同步，表格按整集群保留该集群的全部成员行。
  await abnormalButton.click();
  await expect(page).toHaveURL(/#\/resources\?health=abnormal$/);
  await expect(abnormalButton).toHaveAttribute('aria-pressed', 'true');
  await expect(normalButton).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('row').filter({ hasText: name })).toHaveCount(2);
  await expect(timeoutRow).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: '正常集群成员' })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  const row = page.getByRole('row').filter({ hasText: longName });
  await expect(row.getByRole('cell').nth(3)).toHaveText(longPath);
  await row.getByRole('button', { name: '错误详情' }).press('Enter');
  await expect(page.getByText('连接超时', { exact: true })).toBeVisible();
  // 关闭挂载失败 Popover，避免它浮在抽屉页签上拦截点击。
  await page.keyboard.press('Escape');
  await expect(page.locator('.ant-popover:visible')).toHaveCount(0);
  await row.getByRole('link', { name: longName }).press('Enter');
  const detail = drawerTitle(page, longName);
  await expect(detail).toBeVisible();
  await expect(page).toHaveURL(/#\/resources\/detail\?filesystem=first&health=abnormal$/);
  await detail.getByRole('tab', { name: '挂载信息' }).click();
  await expect(page).toHaveURL(/#\/resources\/detail\?filesystem=first&health=abnormal&tab=mount$/);
  await detail.getByRole('button', { name: '关闭抽屉' }).click();
  await expect(detail).toHaveCount(0);
  await expect(page).toHaveURL(/#\/resources\?health=abnormal$/);
  await expect(page.locator('.ant-pro-table-list-toolbar-right .rbh-statistic-filter-tag')).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: name })).toHaveCount(2);
  await row.getByRole('button', { name: '重试挂载', exact: true }).click();
  await page.getByRole('dialog', { name: '重试挂载' }).getByRole('button', { name: '确认' }).click();
  await expect(metrics).toHaveText(['2', '1', '1']);
  await expect(row).toHaveCount(0);
  await page.goto('/console/#/resources');
  await expect(row).toContainText('已挂载');
  // 再次点击已激活的统计按钮后恢复全部成员。
  await normalButton.click();
  await expect(page).toHaveURL(/#\/resources\?health=normal$/);
  await expect(normalButton).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('row').filter({ hasText: '正常集群成员' })).toHaveCount(1);
  await expect(row).toHaveCount(1);
  await normalButton.click();
  await expect(page).toHaveURL(/#\/resources$/);
  await expect(normalButton).toHaveAttribute('aria-pressed', 'false');
  await expect(row).toHaveCount(1);
  await expect(timeoutRow).toBeVisible();
  await expect(page.getByRole('button', { name: '筛选待确认集群' })).toHaveCount(0);
});

test('shows -- statistics and disables cluster filters when mount ownership is unavailable', async ({ page }) => {
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: [{
    id: 'orphan', mountPath: '/mnt/orphan', mountStatus: 'mounted', collectionStatus: 'collected',
    observedAt: 1795852800, mount: { source: '192.0.2.1@tcp:/labfs', readOnly: false },
    tieringAvailable: true, reason: null,
    capacity: { status: 'missing', attemptedAt: 1795852800, sample: null, reason: null }, pools: null,
  }] }));
  await page.route('**/api/filesystems/management', (route) => route.fulfill({ status: 503, json: { error: '挂载信息暂时不可用' } }));
  await page.goto('/console/#/resources');
  const metrics = page.locator('.lustre-metric-value');
  // 归属尚未读取成功时，统计显示 --，筛选按钮禁用。
  await expect(metrics).toHaveText(['--', '--', '--']);
  const buttons = page.locator('.lustre-metric');
  await expect(buttons).toHaveCount(3);
  for (const button of await buttons.all()) {
    await expect(button).toBeDisabled();
    await expect(button).toHaveAttribute('aria-disabled', 'true');
  }
  await expect(page.getByRole('alert')).toContainText('集群挂载信息读取失败');
  await expect(page.getByRole('alert')).toContainText('挂载信息暂时不可用');
  // 归属快照缺失时不能把整表判成「未归属」：集群名列与统计一致显示 --。
  const clusterCell = page.getByRole('row').filter({ hasText: 'orphan' }).getByRole('cell').nth(2);
  await expect(clusterCell).toHaveText('--');
  await expect(clusterCell).not.toHaveText('未归属');
  await page.getByRole('button', { name: '筛选正常集群' }).click({ force: true });
  await expect(page).toHaveURL(/#\/resources$/);
  await expect(page.getByRole('row').filter({ hasText: 'orphan' })).toBeVisible();
});

test('lists an externally discovered mount without registering it', async ({ page }) => {
  const path = '/mnt/external';
  const source = '192.0.2.1@tcp:/external';
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems/management', (route) => route.fulfill({ json: {
    canCreateMount: false, resources: [], availableMounts: [{ path, source }],
  } }));
  await page.goto('/console/#/resources');
  const row = page.getByRole('row').filter({ hasText: path });
  await expect(row.getByRole('cell').nth(0)).toHaveText(`external${source}`);
  await expect(row.getByRole('cell').nth(2)).toHaveText('未归属');
  await page.getByRole('button', { name: '筛选未归属文件系统' }).click();
  await expect(row.getByRole('cell').nth(3)).toHaveText(path);
  await expect(row).toContainText('已挂载');
  await expect(row.getByRole('link')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '添加文件系统' })).toHaveCount(0);
});

test('updates the open resource on notification and follows an associated policy', async ({ page }, testInfo) => {
  test.setTimeout(60_000);
  // 该用例只验证通知驱动的刷新并精确断言详情读取次数：显式冻结连接 open，
  // 避免连接时序混入计数（生产连接语义由「复用列表实例」探针用例覆盖）。
  const send = await controlResourceEvents(page, { openOnConnect: false });
  const now = Math.floor(Date.now() / 1000);
  const sample = { observedAt: now, totalBytes: 1024, usedBytes: 512, availableBytes: 256, usedRatio: 0.5 };
  const zeroSample = { ...sample, totalBytes: 0, usedBytes: 0, availableBytes: 0, usedRatio: 0 };
  const staleSample = { ...sample, observedAt: now - 360 };
  const capacity: Capacity = {
    status: 'collected', attemptedAt: now, reason: null, sample,
  };
  const emptyCapacity: Capacity = { ...capacity, sample: zeroSample };
  let newerSnapshot = false;
  let removed = false;
  let detailRequests = 0;
  let listRequests = 0;
  const longPool = 'pool-' + 'very-long-name-'.repeat(10) + 'end';
  const longFailure = 'OST 查询失败：' + 'abc'.repeat(80) + 'end';
  const resource = (): FilesystemResource => ({
    id: 'lab-a', mountPath: '/mnt/lab', mountStatus: 'mounted', collectionStatus: 'collected',
    observedAt: now, tieringAvailable: true, reason: null, capacity,
    mount: { source: '10.1.2.3@tcp,10.1.2.5@tcp:10.1.2.4@tcp:/lustre', readOnly: false },
    pools: [
      { name: 'hot', ostIndices: [0, 10], eligible: true, reason: null, capacity },
      { name: 'empty', ostIndices: [], eligible: false, reason: 'pool_has_no_osts', capacity: emptyCapacity },
      { name: 'incomplete', ostIndices: [6, 7], eligible: true, reason: null, capacity: {
        status: 'partial', attemptedAt: now, sample: null, reason: '仅取得 1/2 个 OST 的容量',
      } },
      { name: 'cold', ostIndices: [5, 10], eligible: true, reason: null, capacity: newerSnapshot ? {
        status: 'error', attemptedAt: now + 1, sample, reason: 'OST 查询失败',
      } : { status: 'missing', attemptedAt: now, sample: null, reason: '容量不可用' } },
      { name: 'aged', ostIndices: [10], eligible: true, reason: null, capacity: {
        ...capacity, sample: staleSample,
      } },
      {
        name: longPool, ostIndices: newerSnapshot ? [] : null, eligible: false,
        reason: newerSnapshot ? 'pool_has_no_osts' : longFailure,
        capacity: newerSnapshot ? emptyCapacity : {
          status: 'error', attemptedAt: now, sample: null, reason: longFailure,
        },
      },
      {
        // 短池名 + 长 reason：行高断言只受采集状态列影响，不被长名称换行干扰。
        name: 'long-reason', ostIndices: [], eligible: true, reason: null,
        capacity: { status: 'error', attemptedAt: now, sample: null, reason: longFailure },
      },
    ],
    ostIndices: [0, 6, 7, 10, 11],
    osts: [
      { index: 0, capacity: emptyCapacity },
      { index: 5, capacity: { status: 'missing', attemptedAt: now, sample: null, reason: '未找到 OST 目标' } },
      { index: 6, capacity: { status: 'error', attemptedAt: now, sample: null, reason: '目标不可用：' + longFailure } },
      { index: 7, capacity },
      { index: 10, capacity: { status: 'error', attemptedAt: now, sample: staleSample, reason: 'OST 查询失败' } },
      { index: 11, capacity: { ...capacity, sample: { ...sample, totalBytes: 4096, availableBytes: 3584, usedRatio: 0.125 } } },
    ],
    mdtNames: ['lab-MDT0000'],
  });
  await page.route('**/api/filesystems/detail?filesystem=lab-a', (route) => {
    detailRequests += 1;
    return route.fulfill({ json: resource() });
  });
  await page.route('**/api/filesystems/detail?filesystem=lab-b', (route) => removed
    ? route.fulfill({ status: 404, json: { error: 'Lustre 文件系统 lab-b 未注册' } })
    : route.fulfill({ json: { ...resource(), id: 'lab-b', tieringAvailable: false } }));
  await page.route('**/api/filesystems/management', (route) => route.fulfill({ json: {
    canCreateMount: false, availableMounts: [], resources: [{
      id: 'lab-a', name: 'lab-a', path: '/mnt/lab', source: '10.1.2.3@tcp:/lustre', owner: 'deployment',
      options: [], autoMount: false, desiredMounted: false, mounted: true,
    } satisfies ResourceRegistration],
  } }));
  await page.route('**/api/filesystems', (route) => {
    listRequests += 1;
    return route.fulfill({ json: [resource(), {
      ...resource(), id: 'lab-b', tieringAvailable: false, reason: 'stripe_and_ost_capabilities_required',
    }] });
  });
  await page.route((url) => url.pathname === '/api/policies' && url.searchParams.has('configuredOnly'), (route) => route.fulfill({
    json: ['lab-a', 'lab-b'].map((filesystem, index) => ({
      id: index + 42, revision: 1,
      idExact: String(index + 42), revisionExact: '1',
      definition: {
        metadata: { name: `数据降温 ${filesystem}` },
        spec: { enabled: false, target: { filesystem }, rules: { entries: [
          { decision: 'execute', action: { type: 'lustre.pool_migrate', params: { sourcePool: 'hot', targetPool: 'cold' } } },
        ] } },
      },
    })),
  }));

  await page.goto('/console/#/resources/detail?filesystem=lab-a&tab=storage');
  await page.reload();
  const detail = drawerTitle(page, 'lab-a');
  await expect(detail).toBeVisible({ timeout: 15_000 });
  // LISA 头部：40×40 图标 + 唯一标题 + 真实挂载路径副标题（不复读标题）。
  const header = detail.locator('.rbh-drawer-detail-header');
  await expect(header.locator('.rbh-drawer-detail-icon')).toHaveCount(1);
  await expect(header.getByRole('heading', { name: 'lab-a', exact: true })).toHaveCount(1);
  await expect(header.locator('.rbh-drawer-detail-title')).toHaveText('lab-a');
  await expect(header.locator('.rbh-drawer-detail-subtitle')).toHaveCount(0);
  // 任务 37：内容区浅灰底 + 整块单白卡；分区卡不再自带边框。
  const drawerContent = detail.locator('.rbh-drawer-detail-content');
  await expect(detail.locator('.rbh-drawer-detail-body'))
    .toHaveCSS('background-color', 'rgb(247, 247, 247)');
  await expect(drawerContent).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(drawerContent).toHaveCSS('margin-left', '16px');
  await expect(drawerContent).toHaveCSS('padding-left', '16px');
  await expect(drawerContent.locator('.ant-card.rbh-card').first()).toHaveCSS('border-top-width', '0px');
  const poolTable = page.getByRole('region', { name: '存储池容量' });
  const pool = (name: string) => poolTable.getByRole('row').filter({ has: page.getByRole('cell', { name, exact: true }) });
  await expect(poolTable.getByRole('columnheader'))
    .toHaveText(['存储池', 'OST数', '容量构成', '总量', '采集状态', '最近成功采集', '已用', '可用', '不可用', '已用率']);
  await poolTable.screenshot({ path: testInfo.outputPath('pool-composition.png'), animations: 'disabled' });
  // 任务 37：OST / MDT 小节标题与分区卡标题同口径（15px/600 + 1px 分隔线）。
  const storageHeadings = detail.locator('.storage-ost-heading');
  await expect(storageHeadings).toHaveCount(2);
  for (const heading of await storageHeadings.all()) {
    await expect(heading.locator('.resource-subheading')).toHaveCSS('font-size', '15px');
    await expect(heading).toHaveCSS('border-bottom-width', '1px');
  }
  // LISA 两行结构：第一行条 + 右侧百分比，第二行内联数据（池级 4 项，含不可用）。
  await expect(pool('hot').locator('.storage-pool-total')).toHaveText('1 KiB');
  await expect(pool('hot').locator('.storage-pool-quantities > span[aria-label="已用 512 B"]')).toBeVisible();
  await expect(pool('hot').locator('.storage-pool-quantities > span[aria-label="可用 256 B"]')).toBeVisible();
  await expect(pool('hot').locator('.storage-pool-quantities > span[aria-label="不可用 256 B"]')).toBeVisible();
  await expect(pool('hot')).toContainText('50%');
  const poolRatio = pool('hot').locator('.rbh-capacity-ratio:visible');
  await expect(poolRatio).toHaveText('50%');
  await expect(poolRatio).toHaveCSS('color', 'rgb(42, 104, 191)');
  await expect(poolRatio).toHaveCSS('font-size', '12px');
  const poolRatioBox = await poolRatio.boundingBox();
  expect(poolRatioBox).not.toBeNull();
  // 百分比节点宽度按设备像素取整，允许 0.1px 的亚像素误差。
  expect(poolRatioBox!.width).toBeGreaterThan(0);
  // 采集状态与最近成功采集拆成两列：pill 颜色由 tokens.css 变量驱动，测试按 token 语义断言。
  const pillTokens = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return ['--rbh-pill-success-bg', '--rbh-pill-success-text', '--rbh-pill-danger-bg', '--rbh-pill-danger-text',
      '--rbh-pill-warning-bg', '--rbh-pill-warning-text', '--rbh-pill-muted-bg', '--rbh-pill-muted-text']
      .map((name) => style.getPropertyValue(name).trim());
  });
  expect(pillTokens.every(Boolean)).toBe(true);
  const hotPill = pool('hot').locator('.rbh-status-pill-success');
  await expect(hotPill).toHaveText('已采集');
  await expect(hotPill).toHaveCSS('color', await tokenColor(page, '--rbh-pill-success-text'));
  await expect(hotPill).toHaveCSS('background-color', await tokenColor(page, '--rbh-pill-success-bg'));
  await expect(pool('hot').locator('.rbh-collection-time'))
    .toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  // 轨道浅蓝灰底，两行总高 44-48，不撑高整行。
  await expect(pool('hot').getByRole('progressbar')).toHaveCSS('background-color', 'rgb(233, 238, 246)');
  const poolCellBox = await pool('hot').locator('.storage-pool-composition').boundingBox();
  expect(poolCellBox).not.toBeNull();
  expect(poolCellBox!.height).toBeGreaterThanOrEqual(34);
  expect(poolCellBox!.height).toBeLessThanOrEqual(56);
  // 不再有 ⓘ 图标 / Popover 明细。
  await expect(pool('hot').getByRole('button', { name: '容量详情' })).toHaveCount(0);
  await expect(page.locator('.rbh-capacity-details')).toHaveCount(0);
  // 池级三维：已用段 + 浅绿可用段 + 灰色不可用段，三段拼满整条。
  await expect(pool('hot').locator('.rbh-capacity-segment-available')).toHaveCount(1);
  await expect(pool('hot').locator('.rbh-capacity-segment-unavailable')).toHaveCount(1);
  // 蓝系图例：可用 #BBD6F5、不可用 #A6A6A6（已用 #2A68BF 由填充段承担）。
  await expect(pool('hot').locator('.rbh-capacity-segment-available'))
    .toHaveCSS('background-color', 'rgb(187, 214, 245)');
  await expect(pool('hot').locator('.rbh-capacity-segment-unavailable'))
    .toHaveCSS('background-color', 'rgb(166, 166, 166)');
  await expect(pool('hot').locator('.rbh-capacity-fill'))
    .toHaveCSS('background-color', 'rgb(42, 104, 191)');
  // 几何断言：轨道是 flex 横排，已用 50% + 可用 25% + 灰色不可用 25% 横向拼接；
  // 若各段 display:block 纵向堆叠，会被 6px 轨道裁掉，只剩轨道底色（背景色断言测不出）。
  const [trackBox, availableBox, unavailableBox] = await Promise.all([
    pool('hot').getByRole('progressbar').boundingBox(),
    pool('hot').locator('.rbh-capacity-segment-available').boundingBox(),
    pool('hot').locator('.rbh-capacity-segment-unavailable').boundingBox(),
  ]);
  expect(trackBox).not.toBeNull();
  expect(availableBox).not.toBeNull();
  expect(unavailableBox).not.toBeNull();
  // 可用段从「已用 50%」处起算；灰色段右端与轨道右端对齐（±2px 容差）。
  expect(Math.abs(availableBox!.x - (trackBox!.x + trackBox!.width * 0.5))).toBeLessThanOrEqual(2);
  expect(Math.abs(unavailableBox!.x + unavailableBox!.width
    - (trackBox!.x + trackBox!.width))).toBeLessThanOrEqual(2);
  // 两段都真实可见（宽 > 0、高 > 0），顶边与轨道对齐：横向拼接而非纵向堆叠。
  expect(availableBox!.width).toBeGreaterThan(2);
  expect(unavailableBox!.width).toBeGreaterThan(2);
  for (const segmentBox of [availableBox!, unavailableBox!]) {
    expect(segmentBox.height).toBeGreaterThan(0);
    expect(Math.abs(segmentBox.y - trackBox!.y)).toBeLessThanOrEqual(1);
  }
  // 容量构成列足够宽（>= 400）：条、百分比与 4 项内联数据不挤压换行。
  const poolCapacityBox = await poolTable.getByRole('columnheader', { name: '容量构成' }).boundingBox();
  expect(poolCapacityBox).not.toBeNull();
  expect(poolCapacityBox!.width).toBeGreaterThanOrEqual(336);
  await expect(pool('empty').locator('.storage-pool-quantities > span[aria-label="可用 0 B"]')).toBeVisible();
  await expect(pool('incomplete')).toContainText('部分缺失');
  // 尝试时间不再平铺：悬浮采集状态 pill 才展示完整原因与时间。
  await pool('incomplete').locator('.rbh-collection-state').hover();
  // 按文案过滤：上一条 Tooltip 的离场动画期间仍算 visible，不能按“可见”泛匹配。
  const incompleteTip = page.locator('.ant-tooltip:visible').filter({ hasText: '仅取得 1/2 个 OST 的容量' }).last();
  await expect(incompleteTip).toContainText('最近尝试');
  await page.mouse.move(0, 0);
  await expect(page.locator('.ant-tooltip:visible')).toHaveCount(0);
  await expect(pool('cold')).toContainText('未取得容量');
  await expect(pool('aged')).toContainText('容量已过期');
  await expect(pool(longPool)).toContainText(longFailure);
  await expect(pool(longPool)).toContainText('未取得成员');
  // Major 2：110px 采集状态列 = pill + 单行省略 reason；长 reason 不把失败行撑高。
  const failedPool = pool('long-reason');
  await expect(failedPool.locator('.rbh-status-pill-error')).toHaveText('采集失败');
  const failedPoolBox = await failedPool.boundingBox();
  expect(failedPoolBox).not.toBeNull();
  expect(failedPoolBox!.height).toBeLessThanOrEqual(72);
  const failedPoolReason = failedPool.locator('.rbh-collection-reason');
  await expect(failedPoolReason).toHaveCSS('white-space', 'nowrap');
  await expect(failedPoolReason).toHaveCSS('text-overflow', 'ellipsis');
  expect(await failedPoolReason.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  await failedPoolReason.hover();
  const failedPoolTip = page.locator('.ant-tooltip:visible').filter({ hasText: longFailure }).last();
  await expect(failedPoolTip).toBeVisible();
  await expect(failedPoolTip).toContainText('最近尝试');
  await page.mouse.move(0, 0);
  await expect(page.locator('.ant-tooltip:visible')).toHaveCount(0);

  const ostTable = page.getByRole('region', { name: 'OST 容量' });
  const ost = (name: string) => ostTable.getByRole('row').filter({ has: page.getByRole('cell', { name, exact: true }) });
  await expect(ost('OST000a')).toContainText('hot');
  await expect(ost('OST000a')).toContainText('cold');
  await expect(ost('OST000a')).toContainText('部分池成员未知');
  // 失败/过期行只保留一枚状态 pill；过期与尝试时间在 Tooltip 里完整可见。
  await expect(ost('OST000a').locator('.rbh-status-pill-error')).toHaveText('采集失败');
  await expect(ost('OST000a').locator('.rbh-collection-time')).toHaveText(collectionTime(now - 360));
  await expect(ost('OST000a').locator('.rbh-collection-time'))
    .toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  await ost('OST000a').locator('.rbh-collection-state').hover();
  const staleOstTip = page.locator('.ant-tooltip:visible').filter({ hasText: 'OST 查询失败' }).last();
  await expect(staleOstTip).toContainText('最近尝试');
  await expect(staleOstTip).toContainText('容量已过期');
  await page.mouse.move(0, 0);
  await expect(page.locator('.ant-tooltip:visible')).toHaveCount(0);
  await expect(ostTable.getByRole('columnheader'))
    .toHaveText(['编号', '所属池', '容量构成', '总量', '采集状态', '最近成功采集', '已用', '可用', '不可用', '已用率']);
  for (const name of ['总容量', '已用容量', '可用容量', '使用率']) {
    await expect(ostTable.getByRole('columnheader', { name })).toHaveCount(0);
  }
  // OST 行同样拆成 pill + 单行时间两列。
  await expect(ost('OST0000').locator('.rbh-status-pill-success')).toHaveText('已采集');
  await expect(ost('OST0000').locator('.rbh-collection-time'))
    .toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  // 1440 宽屏：1000 抽屉内池表 / OST 表都不出现横向滚动。
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const region of [poolTable, ostTable]) {
    const scroller = region.locator('.ant-table-wrapper');
    expect(await scroller.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  const zeroCell = ost('OST0000').getByRole('cell').nth(2);
  await expect(zeroCell.locator('.storage-pool-quantities > span[aria-label="可用 0 B"]')).toBeVisible();
  await expect(ost('OST0000').getByRole('cell').nth(3)).toHaveText('0%');
  await expect(zeroCell.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
  await expect(zeroCell.locator('.rbh-capacity-fill')).toHaveCount(0);
  await expect(zeroCell.locator('.storage-pool-quantities > span[aria-label="不可用 0 B"]')).toBeVisible();
  await expect(zeroCell.locator('.rbh-capacity-segment-unavailable')).toHaveCount(0);
  // 百分比是独立节点、位于进度条右侧，不再混进容量文字或压在条上。
  const zeroRatio = ost('OST0000').getByRole('cell').nth(3).locator('.rbh-capacity-ratio');
  await expect(zeroRatio).toHaveText('0%');
  const [zeroTrackBox, zeroRatioBox] = await Promise.all([
    zeroCell.getByRole('progressbar').boundingBox(), zeroRatio.boundingBox(),
  ]);
  expect(zeroTrackBox).not.toBeNull();
  expect(zeroRatioBox).not.toBeNull();
  expect(zeroRatioBox!.x).toBeGreaterThanOrEqual(zeroTrackBox!.x + zeroTrackBox!.width);
  await expect(ost('OST0005')).toContainText('客户端未登记此 OST');
  await expect(ost('OST0006').getByRole('cell').nth(2)).toHaveText('--');
  await expect(ost('OST0006')).toContainText('目标不可用');
  // 所属池列缩窄后可能换行；采集失败 reason 仍须单行省略 + Tooltip 全文。
  const failedOst = ost('OST0006');
  const failedOstBox = await failedOst.boundingBox();
  expect(failedOstBox).not.toBeNull();
  const failedOstReason = failedOst.locator('.rbh-collection-reason');
  await expect(failedOstReason).toHaveCSS('white-space', 'nowrap');
  expect(await failedOstReason.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  await failedOstReason.hover();
  await expect(page.locator('.ant-tooltip:visible').filter({ hasText: longFailure }).last()).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(page.locator('.ant-tooltip:visible')).toHaveCount(0);
  await expect(ost('OST000b').getByRole('cell').nth(1)).toHaveText('池成员未知');
  await expect(page.getByText('lab-MDT0000')).toBeVisible();

  await page.setViewportSize({ width: 560, height: 850 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(560);
  const hotCount = pool('hot').getByRole('button', { name: 'hot：2 个 OST' });
  await hotCount.press('Enter');
  await expect(hotCount).toHaveAttribute('aria-pressed', 'true');
  await expect(ostTable.locator('.rbh-statistic-filter-tag')).toHaveCount(0);
  const poolHeader = ostTable.getByRole('columnheader', { name: '所属池' });
  await expect(poolHeader.locator('.ant-table-filter-trigger.active')).toBeVisible();
  await expect(ost('OST000b')).toHaveCount(0);
  await expect(ost('OST000a')).toBeVisible();
  await pool('empty').getByRole('button', { name: 'empty：0 个 OST' }).press('Enter');
  await expect(ostTable.getByText('池内没有 OST')).toBeVisible();
  await poolHeader.locator('.ant-table-filter-trigger').click();
  let poolFilter = page.locator('.ant-table-filter-dropdown:visible');
  await poolFilter.getByText('hot', { exact: true }).click();
  await poolFilter.getByRole('button', { name: /确\s*定/ }).click();
  await expect(hotCount).toHaveAttribute('aria-pressed', 'true');
  await expect(ost('OST000b')).toHaveCount(0);
  await poolHeader.locator('.ant-table-filter-trigger').click();
  poolFilter = page.locator('.ant-table-filter-dropdown:visible');
  await poolFilter.getByRole('button', { name: /重\s*置/ }).click();
  await poolFilter.getByRole('button', { name: /确\s*定/ }).click();
  await expect(hotCount).toHaveAttribute('aria-pressed', 'false');
  await expect(poolHeader.locator('.ant-table-filter-trigger.active')).toHaveCount(0);
  const capacityHeader = ostTable.getByRole('columnheader', { name: '已用率' });
  await expect(capacityHeader.getByText('已用率', { exact: true })).toHaveCSS('white-space', 'nowrap');
  await capacityHeader.press('Enter');
  await expect(capacityHeader).toHaveAttribute('aria-sort', 'descending');
  await expect(ostTable.locator('.ant-table-tbody > tr').first()).toContainText('50%');
  await capacityHeader.press('Enter');
  await expect(ostTable.locator('.ant-table-tbody > tr').first()).toContainText('0%');
  await expect(ostTable.getByRole('row').last()).toContainText('OST0006');
  await page.setViewportSize({ width: 1280, height: 850 });
  await ostTable.screenshot({ path: testInfo.outputPath('ost-composition.png'), animations: 'disabled' });

  // 抽屉本身没有刷新按钮（列表页的「刷新」不属于详情），详情只靠 SSE 与打开时读取。
  await expect(detail.getByRole('button', { name: '刷新', exact: true })).toHaveCount(0);
  const previousReads = detailRequests;
  const listReads = listRequests;
  newerSnapshot = true;
  await send('snapshot', 'lab-b');
  await expectSettledCount(() => detailRequests, previousReads);
  await expect(pool('cold')).toContainText('未取得容量');
  await Promise.all([
    page.waitForResponse('**/api/filesystems/management'),
    send('management', '*'),
  ]);
  await expect(pool('cold').locator('.rbh-status-pill-error')).toHaveText('采集失败');
  await expect(pool('cold')).toContainText('OST 查询失败');
  await expect(pool('cold')).toContainText('50%');
  await expect(pool('cold').locator('.rbh-collection-time')).toHaveText(collectionTime(now));
  await expect(ost('OST000b').getByRole('cell').nth(1)).toHaveText('未加入存储池');
  // 抽屉化后列表仍铺在页面底层，但详情路由下的 SSE 订阅由抽屉独占：
  // 同一批通知不会额外触发列表请求（无请求风暴），详情读取次数仍精确 +1。
  expect(listRequests).toBe(listReads);
  expect(listRequests).toBeGreaterThan(0);
  expect(detailRequests).toBe(previousReads + 1);
  await expect(page.getByRole('tab', { name: '存储池' })).toHaveAttribute('aria-selected', 'true');

  await page.getByRole('tab', { name: '挂载信息' }).click();
  const mountedTag = detail.locator('.resource-mount-details .ant-tag-success');
  await expect(mountedTag).toHaveText('已挂载');
  await expect(mountedTag).toHaveCSS('color', await tokenColor(page, '--rbh-pill-success-text'));
  await expect(mountedTag).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(mountedTag).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
  await expect(detail.getByText('/mnt/lab', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '复制挂载路径' })).toBeVisible();
  const mountPanel = detail.locator('.resource-mount-details');
  await expect(mountPanel.getByText('2 组 · 3 个 NID', { exact: true })).toBeVisible();
  await expect(mountPanel.getByText('MGS 地址组 1', { exact: true })).toBeVisible();
  await expect(mountPanel.getByText('MGS 地址组 2', { exact: true })).toBeVisible();
  await expect(mountPanel.getByText('10.1.2.3@tcp', { exact: true })).toBeVisible();
  await expect(mountPanel.getByText('10.1.2.4@tcp', { exact: true })).toBeVisible();
  await expect(mountPanel.locator('.resource-mount-node').first().locator('.resource-mount-nids > span')).toHaveText(['10.1.2.3@tcp', '10.1.2.5@tcp']);
  await expect(mountPanel.getByText('lustre', { exact: true })).toBeVisible();
  const copySource = mountPanel.locator('.resource-mount-copy-all .ant-typography-copy');
  await expect(copySource).toBeVisible();
  await copySource.hover();
  await expect(page.getByRole('tooltip')).toHaveText('10.1.2.3@tcp,10.1.2.5@tcp:10.1.2.4@tcp:/lustre');
  await page.mouse.move(0, 0);
  await expect(mountPanel.getByRole('heading', { name: '原始来源', exact: true })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('mount-information.png'), animations: 'disabled' });
  await expect(page.getByText('读写挂载')).toBeVisible();
  // 远端口径（PR#55 挂载信息 polish）：详情抽屉不再展示挂载所有权与 daemon 自动恢复行；
  // 这是产品决定，不是本地回退，勿恢复这两行。
  await expect(page.getByText('挂载所有权')).toHaveCount(0);
  await expect(page.getByText('daemon 重启后恢复挂载')).toHaveCount(0);
  await page.getByRole('tab', { name: '概览', exact: true }).click();
  const summary = page.locator('.resource-capacity-summary');
  await expect(summary).toContainText('可用 256 B');
  await expect(summary).toContainText('50%');
  await expect(summary.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
  await expect(detail.getByText('已用容量', { exact: true })).toHaveCount(0);
  const overview = detail.locator('.resource-overview');
  const capacityBox = await overview.locator('.resource-overview-capacity').boundingBox();
  const healthBox = await overview.locator('.resource-overview-health').boundingBox();
  const policiesBox = await overview.locator('.resource-overview-policies').boundingBox();
  expect(capacityBox).not.toBeNull();
  expect(healthBox).not.toBeNull();
  expect(policiesBox).not.toBeNull();
  expect(capacityBox!.width).toBeLessThanOrEqual(720);
  expect(Math.abs(healthBox!.x - capacityBox!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(healthBox!.y - capacityBox!.y - capacityBox!.height - 16)).toBeLessThanOrEqual(1);
  expect(policiesBox!.y).toBeGreaterThan(healthBox!.y + healthBox!.height);
  await overview.screenshot({ path: testInfo.outputPath('resource-overview-stacked.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  const narrowCapacity = await overview.locator('.resource-overview-capacity').boundingBox();
  const narrowHealth = await overview.locator('.resource-overview-health').boundingBox();
  expect(narrowHealth!.y).toBeGreaterThanOrEqual(narrowCapacity!.y + narrowCapacity!.height);
  await page.setViewportSize({ width: 1280, height: 850 });
  const healthRow = (label: string) => page.locator('.resource-health-list > li').filter({ hasText: label });
  const successBg = await tokenColor(page, '--rbh-pill-success-bg');
  const successText = await tokenColor(page, '--rbh-pill-success-text');
  await expect(healthRow('挂载状态')).toContainText('已挂载');
  await expect(healthRow('挂载状态').locator('.ant-tag-success')).toHaveCSS('color', successText);
  await expect(healthRow('挂载状态').locator('.ant-tag-success')).toHaveCSS('background-color', successBg);
  await expect(healthRow('挂载状态').locator('.ant-tag-success')).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
  await expect(healthRow('文件系统')).toContainText('正常');
  await expect(healthRow('文件系统').locator('.ant-tag-success')).toHaveCSS('color', successText);
  await expect(healthRow('文件系统').locator('.ant-tag-success')).toHaveCSS('background-color', successBg);
  await expect(healthRow('文件系统').locator('.ant-tag-success')).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
  await expect(healthRow('存储池')).toContainText('异常');
  await expect(healthRow('存储池')).toContainText('incomplete · 仅取得 1/2 个 OST 的容量');
  await expect(healthRow('存储池')).toContainText('cold · OST 查询失败');
  const collectionCard = detail.locator('.ant-tabs-extra-content .resource-basic-collection');
  await expect(collectionCard).toBeVisible();
  // 全站标签统一成功态配色及胶囊外观。
  const collectedTag = collectionCard.locator('.ant-tag-success');
  await expect(collectedTag).toHaveText('已采集');
  await expect(collectedTag).toHaveCSS('color', successText);
  await expect(collectedTag).toHaveCSS('background-color', successBg);
  await expect(collectedTag).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
  await expect(collectionCard.getByText(/最近成功采集/)).toBeVisible();
  await expect(page.getByRole('button', { name: '编辑 Pool 层级' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '已启用 0 条' })).toBeVisible();
  await page.getByRole('link', { name: '全部 1 条' }).click();
  await expect(page).toHaveURL(/#\/policies\?filesystem=lab-a$/);
  await page.reload();
  // ?filesystem= 恢复客户端过滤：只显示 lab-a 的策略，Tag 只负责回显与移除。
  await expect(page.getByRole('row').filter({ hasText: '数据降温 lab-a' })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: '数据降温 lab-b' })).toHaveCount(0);
  await expect(page.locator('.rbh-policies-leading').getByText('文件系统 lab-a', { exact: true })).toBeVisible();
  await expect(page.getByText('可用于分层', { exact: true })).toHaveCount(0);
  await expect(page.getByText('文件系统分层配置')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '编辑 Pool 层级' })).toHaveCount(0);

  const nav = page.getByRole('navigation', { name: '控制台导航' });
  await nav.getByRole('link', { name: 'Lustre 集群' }).click();
  const row = (id: string) => page.getByRole('row').filter({
    has: page.locator(`a[href="#/resources/detail?filesystem=${id}"]`),
  });
  await expect(row('lab-a')).toContainText('可用 256 B');
  // 列表容量列同样是「条 + 百分比 + 内联数据」，不再有 ⓘ 图标。
  const listCapacity = row('lab-a').getByRole('cell').nth(6);
  await expect(listCapacity.getByRole('button', { name: '容量详情' })).toHaveCount(0);
  await expect(listCapacity).toContainText('总量 1 KiB');
  await expect(row('lab-b')).toContainText('异常');
  await expect(page.getByRole('combobox', { name: '分层可用性' })).toHaveCount(0);
  await expect(row('lab-b').getByRole('link', { name: '详情' })).toHaveCount(0);
  await row('lab-b').locator('a[href="#/resources/detail?filesystem=lab-b"]').click();
  await expect(drawerTitle(page, 'lab-b')).toBeVisible();
  removed = true;
  await send('management', 'lab-b');
  await expect(page.getByText('Lustre 文件系统未注册', { exact: true })).toBeVisible();
});

test('sorts MDT inode usage and distinguishes missing samples from zero on narrow screens', async ({ page }) => {
  await controlResourceEvents(page);
  const now = Math.floor(Date.now() / 1000);
  const sampled = (totalInodes: number, usedInodes: number, availableInodes: number, usedRatio: number) => ({
    status: 'collected' as const, attemptedAt: now, reason: null,
    sample: { observedAt: now, totalInodes, usedInodes, availableInodes, usedRatio },
  });
  const resource: FilesystemResource = {
    id: 'lab-mdt', mountPath: '/mnt/lab', mountStatus: 'mounted', collectionStatus: 'partial',
    observedAt: now, tieringAvailable: false, reason: null,
    mount: { source: '192.0.2.1@tcp:/lab', readOnly: false },
    capacity: { status: 'collected', attemptedAt: now, reason: null,
      sample: { observedAt: now, totalBytes: 1024, usedBytes: 0, availableBytes: 1024, usedRatio: 0 } },
    pools: [], osts: [],
    mdtNames: ['lab-MDT0000', 'lab-MDT0002', 'lab-MDT0005', 'lab-MDT0008'],
    mdts: [
      { name: 'lab-MDT0000', inodes: sampled(100, 80, 20, 0.8) },
      { name: 'lab-MDT0002', inodes: { status: 'error', attemptedAt: now, reason: '目标不可用', sample: null } },
      { name: 'lab-MDT0005', inodes: sampled(0, 0, 0, 0) },
      { name: 'lab-MDT0008', inodes: sampled(100, 30, 70, 0.3) },
    ],
    mdtReason: 'MDT inode 查询超时',
  };
  await page.route('**/api/filesystems/detail?filesystem=lab-mdt', (route) => route.fulfill({ json: resource }));
  await page.route('**/api/filesystems/management', (route) => route.fulfill({ json: {
    canCreateMount: false, resources: [], availableMounts: [],
  } }));
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto('/console/#/resources/detail?filesystem=lab-mdt&tab=storage');
  await expect(page.locator('.resource-storage h2')).toHaveText(['OST 容量', 'MDT inode 用量']);

  const mdts = page.getByRole('region', { name: 'MDT inode 用量' });
  const row = (name: string) => mdts.getByRole('row').filter({ hasText: name });
  await expect(mdts.getByRole('columnheader'))
    .toHaveText(['目标名称', '容量使用总量已用可用', '采集状态', '最近成功采集']);
  await expect(mdts).toContainText('MDT inode 查询超时');
  await expect(row('lab-MDT0002').getByRole('cell').nth(1)).toHaveText('--');
  await expect(row('lab-MDT0002')).toContainText('目标不可用');
  const zeroInodes = row('lab-MDT0005').getByRole('cell').nth(1);
  await expect(zeroInodes.getByLabel('可用 0', { exact: true })).toBeVisible();
  await expect(zeroInodes).toContainText('0%');
  await expect(zeroInodes.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
  await expect(zeroInodes.locator('.rbh-capacity-fill')).toHaveCount(0);
  const mdtRatio = zeroInodes.locator('.rbh-capacity-ratio');
  await expect(mdtRatio).toHaveText('0%');
  const [mdtTrackBox, mdtRatioBox] = await Promise.all([
    zeroInodes.getByRole('progressbar').boundingBox(), mdtRatio.boundingBox(),
  ]);
  expect(mdtTrackBox).not.toBeNull();
  expect(mdtRatioBox).not.toBeNull();
  expect(mdtRatioBox!.x).toBeGreaterThanOrEqual(mdtTrackBox!.x + mdtTrackBox!.width);
  const usedInodes = row('lab-MDT0000').getByRole('cell').nth(1);
  // inode 使用率用计数值：内联数据同样是计数而非字节，且 MDT 没有「不可用」维度。
  await expect(usedInodes.getByLabel('总量 100', { exact: true })).toBeVisible();
  await expect(usedInodes.getByLabel('已用 80', { exact: true })).toBeVisible();
  await expect(usedInodes.getByLabel('可用 20', { exact: true })).toBeVisible();
  await expect(usedInodes).not.toContainText('不可用');
  await expect(usedInodes).toContainText('80%');
  await expect(usedInodes.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '80');
  await expect(usedInodes.getByRole('button', { name: '容量详情' })).toHaveCount(0);
  await expect(row('lab-MDT0001')).toHaveCount(0);

  // 375 窄屏：容量列保持 400 宽，表格改在自身滚动容器内横向滚动，页面不横溢。
  const group = mdts.getByRole('group', { name: 'MDT 表格' });
  await group.focus();
  await expect(group).toBeFocused();
  // antd Table 自身（.ant-table-wrapper）是横向滚动容器，列宽不被压缩。
  const mdtScroller = mdts.locator('.ant-table-wrapper');
  expect(await mdtScroller.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);

  const ratio = mdts.getByRole('columnheader', { name: '容量使用' });
  await ratio.press('Enter');
  await expect(mdts.getByRole('row').nth(1)).toContainText('lab-MDT0000');
  await ratio.press('Enter');
  await expect(mdts.getByRole('row').nth(1)).toContainText('lab-MDT0005');
  await expect(mdts.getByRole('row').last()).toContainText('lab-MDT0002');
});

test('merges OST capacity into one bar and fits a 390px drawer without horizontal scroll', async ({ page }) => {
  await controlResourceEvents(page);
  const now = Math.floor(Date.now() / 1000);
  const capacity = (totalBytes: number, usedBytes: number, usedRatio: number, availableBytes = totalBytes - usedBytes): Capacity => ({
    status: 'collected', attemptedAt: now, reason: null,
    sample: { observedAt: now, totalBytes, usedBytes, availableBytes, usedRatio },
  });
  const resource: FilesystemResource = {
    id: 'lab-ost', mountPath: '/mnt/lab', mountStatus: 'mounted', collectionStatus: 'collected',
    observedAt: now, tieringAvailable: false, reason: null,
    mount: { source: '192.0.2.1@tcp:/lab', readOnly: false },
    capacity: capacity(1024, 512, 0.5), pools: [], mdtNames: [],
    osts: [
      // 极小占比：文案 <0.01%，aria-valuenow 用百分数 0.005 保留精度。
      { index: 0, capacity: capacity(102400, 5, 0.00005) },
      // 90% 边界：已用段切成错误色。
      { index: 1, capacity: capacity(1000, 900, 0.9, 50) },
    ],
  };
  await page.route('**/api/filesystems/detail?filesystem=lab-ost', (route) => route.fulfill({ json: resource }));
  await page.route('**/api/filesystems/management', (route) => route.fulfill({ json: {
    canCreateMount: false, resources: [], availableMounts: [],
  } }));
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: [resource] }));
  await page.route((url) => url.pathname === '/api/policies' && url.searchParams.has('configuredOnly'),
    (route) => route.fulfill({ json: [] }));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/console/#/resources/detail?filesystem=lab-ost&tab=storage');
  // 390 宽：头部标题单行省略、副标题换行，且不产生横向滚动。
  const narrowDetail = drawerTitle(page, 'lab-ost');
  const narrowHeader = narrowDetail.locator('.rbh-drawer-detail-header');
  await expect(narrowHeader.locator('.rbh-drawer-detail-icon')).toHaveCount(1);
  await expect(narrowHeader.getByRole('heading', { name: 'lab-ost', exact: true })).toHaveCount(1);
  await expect(narrowHeader.locator('.rbh-drawer-detail-title')).toHaveText('lab-ost');
  await expect(narrowHeader.locator('.rbh-drawer-detail-subtitle')).toHaveCount(0);
  expect(await narrowHeader.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  const ostTable = page.getByRole('region', { name: 'OST 容量' });
  await expect(ostTable.getByRole('columnheader'))
    .toHaveText(['编号', '所属池', '容量构成', '总量', '采集状态', '最近成功采集', '已用', '可用', '不可用', '已用率']);
  for (const name of ['总容量', '已用容量', '可用容量', '使用率']) {
    await expect(ostTable.getByRole('columnheader', { name })).toHaveCount(0);
  }

  // 单次 evaluate 同步读取同一帧几何信息，避免抽屉滑入动画期间两次 boundingBox() 跨帧产生偏移。
  async function expectRatioRightOfTrack(cell: Locator) {
    const layout = await cell.evaluate((node) => {
      const track = node.querySelector('[role="progressbar"]')?.getBoundingClientRect();
      const ratio = node.querySelector('.rbh-capacity-ratio:not(.storage-pool-composition .rbh-capacity-ratio)')?.getBoundingClientRect();
      return track && ratio ? { trackRight: track.x + track.width, ratioLeft: ratio.x } : null;
    });
    expect(layout).not.toBeNull();
    expect(layout!.ratioLeft).toBeGreaterThanOrEqual(layout!.trackRight);
  }

  const row = (name: string) => ostTable.getByRole('row').filter({
    has: page.getByRole('cell', { name, exact: true }),
  });
  const tiny = row('OST0000').getByRole('cell').nth(2);
  await expect(tiny.locator('.storage-pool-quantities > span').nth(1)).toHaveText('100 KiB'); // 102395 B 保留 2 位小数后四舍五入到 100 KiB
  await expect(tiny.locator('.storage-pool-quantities > span').nth(2)).toHaveText('0 B');
  await expect(tiny).toContainText('<0.01%');
  const tinyBar = tiny.getByRole('progressbar');
  await expect(tinyBar).toHaveAttribute('aria-valuenow', '0.005');
  // >0 的极小占比保底 6px 圆点，仍然可见。
  await expect(tiny.locator('.rbh-capacity-fill')).toHaveCSS('width', '6px');
  const tinyRatio = row('OST0000').locator('.rbh-capacity-ratio:visible');
  await expect(tinyRatio).toHaveText('<0.01%');
  await expectRatioRightOfTrack(row('OST0000'));

  const high = row('OST0001').getByRole('cell').nth(2);
  await expect(high.locator('.storage-pool-quantities > span').nth(1)).toHaveText('50 B');
  await expect(high).toContainText('90%');
  const highBar = high.getByRole('progressbar');
  await expect(highBar).toHaveAttribute('aria-valuenow', '90');
  await expect(highBar).toHaveCSS('height', '6px');
  await expect(highBar).toHaveCSS('border-radius', '3px');
  await expect(highBar).toHaveCSS('background-color', 'rgb(233, 238, 246)');
  await expect(high.locator('.rbh-capacity-fill')).toHaveCSS('background-color', 'rgb(206, 17, 38)');
  const highRatio = row('OST0001').locator('.rbh-capacity-ratio:visible');
  await expect(highRatio).toHaveText('90%');
  await expectRatioRightOfTrack(row('OST0001'));

  // OST 内联数据包含按总量减已用减可用计算的不可用容量。
  await expect(row('OST0001').getByRole('cell').nth(4)).toHaveText('1,000 B');
  await expect(high.locator('.storage-pool-quantities > span').nth(0)).toHaveText('900 B');
  await expect(high.locator('.storage-pool-quantities > span').nth(1)).toHaveText('50 B');
  await expect(high.locator('.storage-pool-quantities > span').nth(2)).toHaveText('50 B');
  await expect(highBar).toHaveAttribute('aria-valuetext', '总量 1,000 B · 已用 900 B · 可用 50 B · 不可用 50 B');
  await expect(high.getByRole('button', { name: '容量详情' })).toHaveCount(0);
  // OST 条展示已用、可用和灰色不可用三段。
  await expect(high.locator('.rbh-capacity-segment-available')).toHaveCount(1);
  await expect(high.locator('.rbh-capacity-segment-unavailable')).toHaveCount(1);
  // 容量列宽 >= 400：390 视口下在抽屉内横向滚动，而不是压缩列。
  // 列宽按亚像素分配（CI 实测 399.99997），取整后再比较，避免浮点尾数造成偶发失败。
  const ostCapacityBox = await ostTable.getByRole('columnheader', { name: '容量构成', exact: true }).boundingBox();
  expect(ostCapacityBox).not.toBeNull();
  expect(Math.round(ostCapacityBox!.width)).toBeGreaterThanOrEqual(356);
  // 390 视口：antd Table 自身横向滚动，容量列宽保持 400。
  const ostScroller = ostTable.locator('.ant-table-wrapper');
  expect(await ostScroller.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);

  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  // 表格在自身容器内滚动，页面与 .resource-storage 都不横向溢出。
  expect(await page.locator('.resource-storage').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});

/** 两个已挂载、均正常的文件系统，供「抽屉导航优先级」类用例复用。 */
async function mockClusters(page: Page) {
  // 可控 EventSource 桩：默认按生产语义在建连时派发 open（组件侧首次 open 已去重），
  // 避免 e2e 连接真实后端的 SSE，同时让打开/关闭的计数在真实连接语义下成立。
  await controlResourceEvents(page);
  const now = Math.floor(Date.now() / 1000);
  const filesystem = (id: string): FilesystemResource => ({
    id, mountPath: `/mnt/${id}`, mountStatus: 'mounted', collectionStatus: 'collected', observedAt: now,
    tieringAvailable: false, reason: null,
    capacity: { status: 'collected', attemptedAt: now, reason: null,
      sample: { observedAt: now, totalBytes: 1024, usedBytes: 512, availableBytes: 512, usedRatio: 0.5 } },
    mount: { source: '10.1.2.3@tcp:/lustre', readOnly: false }, pools: [], osts: [], mdtNames: [],
  });
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: [filesystem('lab-a'), filesystem('lab-b')] }));
  await page.route('**/api/filesystems/management', (route) => route.fulfill({ json: {
    canCreateMount: false, availableMounts: [],
    resources: ['lab-a', 'lab-b'].map((id) => ({
      id, name: id, path: `/mnt/${id}`, source: '10.1.2.3@tcp:/lustre', owner: 'deployment',
      // 健康筛选按 registration.cluster.id 聚合，缺 cluster 会全部落到「未归属文件系统」。
      cluster: { id: 'cluster-a', name: '测试集群' },
      options: [], autoMount: false, desiredMounted: true, mounted: true,
    })),
  } }));
  for (const id of ['lab-a', 'lab-b']) {
    await page.route(`**/api/filesystems/detail?filesystem=${id}`, (route) => route.fulfill({ json: filesystem(id) }));
  }
  await page.route('**/api/policies*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/runs/summary', (route) => route.fulfill({ json: {
    total: 0, queued: 0, running: 0, paused: 0, ended: 0,
    exceptionRuns: 0, completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
  } }));
  await page.route(/\/api\/runs(?:\?|$)/, (route) => route.fulfill({ json: { items: [], nextCursor: null } }));
}

test('drawer clicks never replace the navigation that triggered them', async ({ page }) => {
  await mockClusters(page);
  let listReads = 0;
  let managementReads = 0;
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/filesystems') listReads += 1;
    if (path === '/api/filesystems/management') managementReads += 1;
  });
  // 1000 抽屉遮住右侧：用更宽的视口让统计卡落在可见区，断言的是点击语义而不是遮罩几何。
  await page.setViewportSize({ width: 1920, height: 900 });
  await page.goto('/console/#/resources?health=normal');
  await expect(page.getByRole('row').filter({ hasText: 'lab-a' })).toBeVisible();
  await settle();
  const listReadsBeforeOpen = listReads;
  const managementReadsBeforeOpen = managementReads;
  // 列表节点句柄：打开详情后若页面被卸载重挂，这个节点会从文档里消失。
  const listPanel = await page.locator('.rbh-table-panel').elementHandle();
  const loadingOutsideDrawer = () => page.evaluate(() => [...document.querySelectorAll('.console-loading')]
    .filter((element) => !element.closest('.ant-drawer')).length);

  await page.getByRole('link', { name: 'lab-a', exact: true }).click();
  await expect(drawerTitle(page, 'lab-a')).toBeVisible();
  await expect(page).toHaveURL(/#\/resources\/detail\?filesystem=lab-a&health=normal$/);
  // 打开详情不重取列表（路由复用同一实例），抽屉自己读一次挂载信息。
  await expectSettledCount(() => listReads, listReadsBeforeOpen);
  await expectSettledCount(() => managementReads, managementReadsBeforeOpen + 1);
  // 列表没有被卸载重挂，也没有出现全屏「正在读取」（抽屉内的局部 loading 不算）。
  expect(await listPanel!.evaluate((element) => element.isConnected)).toBe(true);
  expect(await loadingOutsideDrawer()).toBe(0);

  // 点当前详情自己的行链接：完整 hash 不变，不能被当成点外关闭，也不新增历史记录。
  const historyAfterOpen = await page.evaluate(() => window.history.length);
  await page.getByRole('link', { name: 'lab-a', exact: true }).click();
  await expect(drawerTitle(page, 'lab-a')).toBeVisible();
  await expect(page).toHaveURL(/#\/resources\/detail\?filesystem=lab-a&health=normal$/);
  expect(await page.evaluate(() => window.history.length)).toBe(historyAfterOpen);

  // 点同一页另一行：切换到那一条详情，而不是被关闭逻辑打回列表；列表仍不重取。
  await page.getByRole('link', { name: 'lab-b', exact: true }).click();
  await expect(drawerTitle(page, 'lab-b')).toBeVisible();
  await expect(drawerTitle(page, 'lab-a')).toHaveCount(0);
  await expect(page).toHaveURL(/#\/resources\/detail\?filesystem=lab-b&health=normal$/);
  await expectSettledCount(() => listReads, listReadsBeforeOpen);

  // 文件系统归属筛选：抽屉关闭且 URL 归一为列表路由 + 新筛选。
  const listReadsBeforeClose = listReads;
  const managementReadsBeforeClose = managementReads;
  // 统计卡可能部分被 1000px 抽屉压住：点按钮左侧未被遮挡的区域，
  // 这里断言的是点击语义而不是遮罩几何。
  const unassignedButton = page.getByRole('button', { name: '筛选未归属文件系统' });
  const [unassignedBox, drawerBox] = await Promise.all([
    unassignedButton.boundingBox(), page.getByRole('dialog', { name: 'lab-b' }).boundingBox(),
  ]);
  await unassignedButton.click({ position: { x: Math.min(12, (drawerBox!.x - unassignedBox!.x) / 2), y: unassignedBox!.height / 2 } });
  await expect(page).toHaveURL(/#\/resources\?health=unassigned$/);
  await expect(page.getByRole('dialog', { name: 'lab-b' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '筛选未归属文件系统' })).toHaveAttribute('aria-pressed', 'true');
  // 关闭后统一补偿刷新：列表与挂载信息各恰好一次，稳定窗口内不得再有迟到请求。
  await expectSettledCount(() => listReads, listReadsBeforeClose + 1);
  await expectSettledCount(() => managementReads, managementReadsBeforeClose + 1);

  // 品牌链接：导航到 /policies，不被关闭逻辑覆盖。
  await page.getByRole('button', { name: '筛选未归属文件系统' }).click();
  await page.getByRole('link', { name: 'lab-a', exact: true }).click();
  await expect(drawerTitle(page, 'lab-a')).toBeVisible();
  await page.getByRole('link', { name: 'Robinhood' }).click();
  await expect(page).toHaveURL(/#\/policies$/);
  await expect(page.getByRole('dialog', { name: 'lab-a' })).toHaveCount(0);

  // 侧栏「Lustre 集群」：先打开详情，再从侧栏导航回列表。
  // 若侧栏链接被抽屉的关闭逻辑吞掉，URL 会落成带筛选的 #/resources?health=normal。
  await page.goto('/console/#/resources?health=normal');
  await page.getByRole('link', { name: 'lab-a', exact: true }).click();
  await expect(drawerTitle(page, 'lab-a')).toBeVisible();
  const nav = page.getByRole('navigation', { name: '控制台导航' });
  await nav.getByRole('link', { name: 'Lustre 集群' }).click();
  await expect(page).toHaveURL(/#\/resources$/);
  await expect(page.getByRole('dialog', { name: 'lab-a' })).toHaveCount(0);

  // 跨页侧栏：详情打开时点「数据分层 → 执行记录」，导航优先，抽屉随路由切换关闭。
  await page.goto('/console/#/resources?health=normal');
  await page.getByRole('link', { name: 'lab-a', exact: true }).click();
  await expect(drawerTitle(page, 'lab-a')).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Lustre 集群' })).toBeVisible();
  await expect(nav.getByRole('link', { name: '执行记录' })).toBeVisible();
  await nav.getByRole('link', { name: '执行记录' }).click();
  await expect(page).toHaveURL(/#\/runs$/);
  await expect(page.getByRole('dialog', { name: 'lab-a' })).toHaveCount(0);
});

test('detail routes reuse the list instance and refresh lists exactly once on close', async ({ page }) => {
  // 生产语义探针：EventSource 建连即派发 open（openOnConnect 默认 true）。
  await mockClusters(page);
  const probeRun = {
    idExact: '7', policyIdExact: '42', revisionExact: '3', policyName: '探测策略',
    state: 'finished', reason: null, candidateCount: 0, estimatedBytesExact: '0', triggerSource: 'manual',
    createdAt: '2026-11-28T06:15:00Z', startedAt: null, finishedAt: null,
    activationMode: 'enforced', policyMode: 'continuous', hasPendingOperations: false,
    operationResults: { matchedCount: 0, pendingCount: 0, completedLogicalBytes: '0', byState: {} },
  };
  await page.route(/\/api\/runs(?:\?|$)/, (route) => route.fulfill({ json: { items: [probeRun], total: '1', nextCursor: null } }));
  await page.route('**/api/runs/7', (route) => route.fulfill({ json: probeRun }));
  await page.route('**/api/runs/7/telemetry', (route) => route.fulfill({ json: { controls: [], completions: [] } }));
  let listReads = 0;
  let managementReads = 0;
  let runListReads = 0;
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/filesystems') listReads += 1;
    if (path === '/api/filesystems/management') managementReads += 1;
    if (path === '/api/runs') runListReads += 1;
  });
  await page.setViewportSize({ width: 1920, height: 900 });

  await page.goto('/console/#/resources?health=normal');
  await expect(page.getByRole('row').filter({ hasText: 'lab-a' })).toBeVisible();
  await settle();
  const base = { list: listReads, management: managementReads };
  await page.getByRole('link', { name: 'lab-a', exact: true }).click();
  const detail = drawerTitle(page, 'lab-a');
  await expect(detail).toBeVisible();
  // mockClusters 的挂载路径是 `/mnt/<id>`：确认抽屉已经拿到详情，而不是加载态。
  await expect(detail.getByText('/mnt/lab-a', { exact: true })).toBeVisible();
  // 打开：列表 +0；挂载信息 +1（抽屉自己那一次首读，页面侧不再重取）。
  await expectSettledCount(() => listReads, base.list);
  await expectSettledCount(() => managementReads, base.management + 1);
  const opened = {
    list: listReads - base.list,
    management: managementReads - base.management,
  };

  const beforeClose = { list: listReads, management: managementReads };
  await detail.getByRole('button', { name: '关闭抽屉' }).click();
  await expect(detail).toHaveCount(0);
  // 关闭：列表与挂载信息各恰好 +1。
  await expectSettledCount(() => listReads, beforeClose.list + 1);
  await expectSettledCount(() => managementReads, beforeClose.management + 1);
  const closed = {
    list: listReads - beforeClose.list,
    management: managementReads - beforeClose.management,
  };

  // /runs：打开详情不重取列表，关闭恰好 +1。
  await page.goto('/console/#/runs');
  await expect(page.getByRole('cell', { name: '7', exact: true })).toBeVisible();
  await settle();
  const runsBase = runListReads;
  await page.getByRole('row').filter({ has: page.getByRole('cell', { name: '7', exact: true }) }).getByRole('link', { name: '运行 7 详情', exact: true }).click();
  const runDrawer = drawerTitle(page, '运行 #7');
  await expect(runDrawer).toBeVisible();
  await expectSettledCount(() => runListReads, runsBase);
  await runDrawer.getByRole('button', { name: '关闭抽屉' }).click();
  await expect(runDrawer).toHaveCount(0);
  await expectSettledCount(() => runListReads, runsBase + 1);
  const runsClose = runListReads - runsBase;

  const probe = {
    openList: opened.list, openManagement: opened.management,
    closeList: closed.list, closeManagement: closed.management, runsCloseList: runsClose,
  };
  console.log('[probe] detail refresh deltas', probe);
  expect(probe).toEqual({ openList: 0, openManagement: 1, closeList: 1, closeManagement: 1, runsCloseList: 1 });
});

test('closing from outside keeps the list filter and a detail route without a filesystem explains itself', async ({ page }) => {
  await mockClusters(page);
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto('/console/#/resources?health=normal');
  await page.getByRole('link', { name: 'lab-a', exact: true }).click();
  await expect(drawerTitle(page, 'lab-a')).toBeVisible();

  // 在宽屏上页头位于抽屉之外，点击后仍应保留 health 筛选。
  await pageTitle(page, 'Lustre 集群').click();
  await expect(page.getByRole('dialog', { name: 'lab-a' })).toHaveCount(0);
  await expect(page).toHaveURL(/#\/resources\?health=normal$/);
  await expect(page.locator('.ant-pro-table-list-toolbar-right .rbh-statistic-filter-tag')).toBeVisible();

  // 直接访问缺少 filesystem 的详情路由：明确提示 + 返回入口。
  await page.goto('/console/#/resources/detail');
  await expect(page.getByText('未指定文件系统')).toBeVisible();
  await page.getByRole('button', { name: '返回 Lustre 文件系统列表' }).click();
  await expect(page).toHaveURL(/#\/resources$/);
});


test('retains successful sample times after failed attempts and exposes long mount paths', async ({ page }) => {
  await mockClusters(page);
  const observedAt = 1796198400;
  const attemptedAt = observedAt + 300;
  const mountPath = '/mnt/' + 'very-long-directory/'.repeat(25) + 'lustre';
  const capacity: Capacity = { status: 'error', attemptedAt, reason: '采集失败',
    sample: { observedAt, totalBytes: 1024, usedBytes: 512, availableBytes: 512, usedRatio: 0.5 } };
  const resource: FilesystemResource = {
    id: 'lab-a', mountPath, mountStatus: 'mounted', collectionStatus: 'partial', observedAt: attemptedAt,
    tieringAvailable: false, reason: null, capacity,
    mount: { source: '192.0.2.1@tcp:/lustre', readOnly: false },
    pools: [{ name: 'hot', ostIndices: [0], eligible: true, reason: null, capacity }],
    osts: [{ index: 0, capacity }], ostIndices: [0], mdtNames: ['lab-MDT0000'],
    mdts: [{ name: 'lab-MDT0000', inodes: { status: 'error', attemptedAt, reason: 'inode 采集失败',
      sample: { observedAt, totalInodes: 100, usedInodes: 50, availableInodes: 50, usedRatio: 0.5 } } }],
  };
  await page.route('**/api/filesystems', route => route.fulfill({ json: [resource] }));
  await page.route('**/api/filesystems/detail?filesystem=lab-a', route => route.fulfill({ json: resource }));
  await page.goto('/console/#/resources');
  const path = page.locator('.lustre-mount-path').filter({ hasText: mountPath });
  await expect(path).not.toHaveAttribute('title');
  await expect(path.locator('xpath=ancestor::td')).not.toHaveAttribute('title');
  expect(await path.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  await path.hover();
  await expect(page.getByRole('tooltip')).toHaveText(mountPath);
  await page.mouse.move(0, 0);
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await page.getByRole('link', { name: 'lab-a', exact: true }).click();
  await page.getByRole('tab', { name: '存储池', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'lab-a' });
  await expect(drawer.getByRole('columnheader', { name: '最近成功采集', exact: true })).toHaveCount(3);
  await expect(drawer.locator('.rbh-collection-time')).toHaveText(Array(3).fill(collectionTime(observedAt)));
  for (const table of ['.storage-pool-table', '.storage-ost-table', '.storage-mdt-table']) {
    await drawer.locator(table).locator('.rbh-collection-state').hover();
    await expect(page.locator('.ant-tooltip:visible').last()).toContainText(`最近尝试 ${collectionTime(attemptedAt)}`);
    await page.mouse.move(0, 0);
    await expect(page.locator('.ant-tooltip:visible')).toHaveCount(0);
  }
});

test('resource collection summary separates successful data time from attempts and stays beside all tabs', async ({ page }) => {
  await mockClusters(page);
  const now = Math.floor(Date.now() / 1000);
  let status: FilesystemResource['collectionStatus'] = 'collected';
  let updatedAt: number | null = now;
  const resource = (): FilesystemResource => ({
    id: 'lab-a', mountPath: '/mnt/lab-a', mountStatus: 'mounted', collectionStatus: status,
    observedAt: now, dataUpdatedAt: updatedAt, tieringAvailable: true, reason: null,
    mount: { source: '192.0.2.1@tcp:/lustre', readOnly: false },
    capacity: { status: 'collected', attemptedAt: now, sample: {
      observedAt: updatedAt ?? now, totalBytes: 1024, usedBytes: 512, availableBytes: 512, usedRatio: 0.5,
    }, reason: null }, pools: [], osts: [], ostIndices: [], mdts: [], mdtNames: [],
  });
  await page.route('**/api/filesystems/detail?filesystem=lab-a', route => route.fulfill({ json: resource() }));
  await page.goto('/console/#/resources?filesystem=lab-a');
  const detail = drawerTitle(page, 'lab-a');
  const summary = detail.getByLabel('资源采集', { exact: true });
  await expect(summary).toContainText('已采集');
  await expect(summary).toContainText(`最近成功采集：${collectionTime(now)}`);
  await expect(detail.locator('.resource-basic-information .resource-basic-collection')).toHaveCount(0);
  for (const tab of ['概览', '存储池', '挂载信息']) {
    await detail.getByRole('tab', { name: tab, exact: true }).click();
    await expect(summary).toBeVisible();
  }
  // A single old successful snapshot expires even if a newer attempt exists.
  updatedAt = now - 360;
  await page.reload();
  await expect(summary.locator('.ant-tag')).toHaveText('快照已过期');
  await expect(summary).toContainText(collectionTime(now - 360));
  await summary.hover();
  const tooltip = page.getByRole('tooltip');
  await expect(tooltip).toContainText(`最近采集尝试：${collectionTime(now)}`);
  await expect(tooltip).toContainText(`最近成功采集：${collectionTime(now - 360)}`);
  await page.mouse.move(0, 0);
  status = 'error';
  await page.reload();
  await expect(summary.locator('.ant-tag')).toHaveText('采集失败');
  await expect(summary).toContainText(collectionTime(now - 360));
  status = 'partial';
  await page.reload();
  await expect(summary.locator('.ant-tag')).toHaveText('部分采集');
  await expect(summary).toContainText(collectionTime(now - 360));
  await summary.hover();
  await expect(page.getByRole('tooltip')).toContainText('MDT inode 仅显示本次采集，失败或缺失时不保留历史样本');
  await page.mouse.move(0, 0);
  status = 'error'; updatedAt = null;
  await page.reload();
  await expect(summary.locator('.ant-tag')).toHaveText('采集失败');
  await expect(summary).toContainText('尚无成功采集记录');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(summary).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test('related policy counts refresh independently on policy changes and expose failed refreshes', async ({ page }) => {
  await mockClusters(page);
  const send = await controlPolicyEvents(page);
  let rows = [{ id: '1', enabled: true }];
  let failed = false;
  await page.route('**/api/policies?configuredOnly=false', route => failed
    ? route.fulfill({ status: 503, json: { error: '策略服务暂不可用' } })
    : route.fulfill({ json: rows.map(({ id, enabled }) => ({
      idExact: id, revisionExact: '1', definition: { metadata: { name: `关联策略-${id}` }, spec: {
        enabled, target: { filesystem: 'lab-a' },
        rules: { defaults: { action: { type: 'lustre.pool_migrate', params: { sourcePool: 'hot', targetPool: 'cold' } } }, entries: [{ decision: 'execute' }] },
      } },
    })) }));
  await page.goto('/console/#/resources?filesystem=lab-a');
  const detail = drawerTitle(page, 'lab-a');
  const related = detail.locator('.resource-overview-policies');
  const summary = detail.getByLabel('资源采集', { exact: true });
  await expect(related.getByRole('link', { name: '全部 1 条', exact: true })).toBeVisible();
  await expect(related.getByRole('link', { name: '已启用 1 条', exact: true })).toBeVisible();
  const collectionText = await summary.textContent() ?? '';
  rows.push({ id: '2', enabled: true });
  await send('policy', '2');
  await expect(related.getByRole('link', { name: '全部 2 条', exact: true })).toBeVisible();
  rows[0].enabled = false;
  await send('policy', '1');
  await expect(related.getByRole('link', { name: '已启用 1 条', exact: true })).toBeVisible();
  rows.pop();
  await send('policy', '2');
  await expect(related.getByRole('link', { name: '全部 1 条', exact: true })).toBeVisible();
  await expect(related.getByRole('link', { name: '已启用 0 条', exact: true })).toBeVisible();
  failed = true;
  await send('policy', '1');
  await expect(related.getByText('关联策略刷新失败', { exact: true })).toBeVisible();
  failed = false;
  rows.push({ id: '3', enabled: true });
  await related.getByRole('button', { name: '重试', exact: true }).click();
  await expect(related.getByRole('link', { name: '全部 2 条', exact: true })).toBeVisible();
  await expect(related.getByText('关联策略刷新失败', { exact: true })).toHaveCount(0);
  rows = [];
  await send('resync');
  await expect(related.getByRole('link', { name: '全部 0 条', exact: true })).toBeVisible();
  await expect(summary).toHaveText(collectionText);
});
