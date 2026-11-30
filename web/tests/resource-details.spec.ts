import { expect, test, type Page } from '@playwright/test';
import type { Capacity, FilesystemResource } from '../src/services/tiering';
import { drawerTitle } from './page-title';
import { controlResourceEvents } from './resource-events';

/** 500ms 稳定窗口：确认没有迟到的重复请求。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

/** 两段式计数：先等到达期望值，再用稳定窗口确认没有被后续请求改写。 */
async function expectSettledCount(read: () => number, expected: number) {
  await expect.poll(read).toBe(expected);
  await settle();
  expect(read()).toBe(expected);
}

test('creates a Lustre mount even when a background read fails during editing', async ({ page }) => {
  const send = await controlResourceEvents(page);
  let registered = false;
  let managementFails = false;
  const path = '/mnt/new-fs';
  const record = {
    id: 'new-fs', name: 'labfs', cluster: { id: 'cluster-a', name: '测试集群' }, path, source: '192.0.2.1@tcp:/labfs', owner: 'daemon',
    options: [], autoMount: true, desiredMounted: true, tiers: {},
  };
  await page.route('**/api/filesystems/management', (route) => {
    if (route.request().method() === 'POST') {
      expect(route.request().postDataJSON()).toEqual({
        id: record.id, clusterName: record.cluster.name,
        mount: { type: 'managed', filesystem: 'labfs', mgsNids: '192.0.2.1@tcp', path, autoMount: true, mountNow: true },
      });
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
  await form.getByLabel('文件系统 ID').fill(record.id);
  await form.getByRole('button', { name: '添加', exact: true }).click();
  await expect(form.getByLabel('集群名称')).toHaveAttribute('aria-invalid', 'true');
  await form.getByLabel('集群名称').fill(record.cluster.name);
  await expect(form.getByText('创建新集群', { exact: false })).toBeVisible();
  await expect(form.getByLabel('接入方式')).toHaveCount(0);
  await form.getByLabel('Lustre 文件系统名称').fill('labfs');
  await form.getByLabel('MGS NID').fill('192.0.2.1@tcp');
  await form.getByLabel('挂载路径').fill(path);
  managementFails = true;
  await send('management', '*');
  await expect(page.getByText('挂载信息暂时不可用')).toBeAttached();
  await expect(form.getByLabel('文件系统 ID')).toHaveValue(record.id);
  managementFails = false;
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
  const staleSnapshot = {
    id, mountPath: path, mountStatus: 'unmounted', mount: null, collectionStatus: 'unavailable',
    observedAt: 1795852800, tieringAvailable: false, previewAvailable: false, reason: 'not_a_lustre_mount',
    capacity: { status: 'missing', attemptedAt: 1795852800, sample: null, reason: 'not_a_lustre_mount' }, pools: null,
  };
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: registered ? [staleSnapshot] : [] }));
  await page.route('**/api/filesystems/detail?filesystem=restored-fs', (route) => route.fulfill({ json: staleSnapshot }));
  await page.route('**/api/filesystems/management', async (route) => {
    await managementReady.promise;
    await route.fulfill({ json: {
      canCreateMount: true, availableMounts: [], resources: registered ? [{
        id, name, path, source, owner: 'daemon', options: [], autoMount: true, desiredMounted: true, mounted: true, tiers: {},
        cluster: { id: 'restored', name: '所属集群' },
      }] : [],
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
  await expect(row).toContainText('正在等待首次资源快照');
  const metrics = page.locator('.lustre-metric-value');
  await expect(metrics).toHaveText(['0']);
  const label = '卸载并移除';
  await row.getByRole('button', { name: label, exact: true }).click();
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
  blocked = false;
  await detail.getByRole('button', { name: label, exact: true }).click();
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
  await expect(page).toHaveURL(/resources\?health=abnormal$/);
  await expect(metrics).toHaveText(['0']);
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
    { id: 'waiting', name: '待确认集群成员', path: '/mnt/waiting', mounted: true, cluster: { id: 'pending', name: '待确认集群' } },
    { id: 'healthy', name: '正常集群成员', path: '/mnt/healthy', mounted: true, cluster: { id: 'healthy', name: '独立集群' } },
  ];
  const snapshot = ({ id, path }: ReturnType<typeof resources>[number]) => ({
    id, mountPath: path, mountStatus: id === 'healthy' ? 'mounted' : 'unknown',
    collectionStatus: id === 'healthy' ? 'collected' : 'pending',
    observedAt: null, tieringAvailable: false, previewAvailable: false, reason: null, mount: null,
    capacity: { status: 'missing', attemptedAt: null, sample: null, reason: null }, pools: null,
  });
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: resources().map(snapshot) }));
  await page.route('**/api/filesystems/detail?filesystem=first', (route) => route.fulfill({ json: snapshot(resources()[0]) }));
  await page.route('**/api/filesystems/management', (route) => route.fulfill({ json: {
    canCreateMount: true,
    availableMounts: [{ path: '/mnt/discovered', source: '192.0.2.3@tcp:/external' }],
    resources: resources().map((resource) => ({
      ...resource, owner: 'daemon', source: '192.0.2.1@tcp:/labfs',
      options: [], autoMount: true, desiredMounted: true, tiers: {},
      lastMountError: resource.mounted ? undefined : '连接超时',
    })),
  } }));
  await page.route('**/api/filesystems/management/first', (route) => {
    expect(route.request().postDataJSON()).toEqual({ action: 'mount' });
    mounted = true;
    return route.fulfill({ status: 204 });
  });
  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto('/console/#/resources');
  const metrics = page.locator('.lustre-metric-value');
  await expect(metrics).toHaveText(['1']);
  await expect(page.getByText('待确认集群成员')).toBeVisible();
  // 集群统计已隐藏：用 URL 深链验证整集群筛选，行过滤与响应式行为不变。
  await page.goto('/console/#/resources?health=abnormal');
  await expect(page.getByRole('row').filter({ hasText: name })).toHaveCount(2);
  await expect(page.getByText('待确认集群成员')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  const row = page.getByRole('row').filter({ hasText: longName });
  await expect(row.getByRole('cell').nth(2)).toHaveText(longPath);
  await row.getByRole('button', { name: '挂载异常' }).press('Enter');
  await expect(page.getByText('连接超时', { exact: true })).toBeVisible();
  await row.getByRole('link', { name: longName }).press('Enter');
  const detail = drawerTitle(page, longName);
  await expect(detail).toBeVisible();
  await expect(page).toHaveURL(/#\/resources\/detail\?filesystem=first&health=abnormal$/);
  await detail.getByRole('tab', { name: '挂载信息' }).click();
  await expect(page).toHaveURL(/#\/resources\/detail\?filesystem=first&health=abnormal&tab=mount$/);
  await detail.getByRole('button', { name: '关闭抽屉' }).click();
  await expect(detail).toHaveCount(0);
  await expect(page).toHaveURL(/#\/resources\?health=abnormal$/);
  await expect(page.getByRole('button', { name: '清除筛选' })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: name })).toHaveCount(2);
  await row.getByRole('button', { name: '重试挂载' }).click();
  await page.getByRole('dialog', { name: '重试挂载' }).getByRole('button', { name: '确认' }).click();
  await expect(metrics).toHaveText(['1']);
  await expect(row).toHaveCount(0);
  await page.goto('/console/#/resources');
  await expect(row).toContainText('已挂载');
  await page.goto('/console/#/resources?health=normal');
  await expect(page.getByRole('row').filter({ hasText: '正常集群成员' })).toBeVisible();
  await expect(row).toHaveCount(0);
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
  await expect(row.getByRole('cell').nth(1)).toHaveText('未归属');
  await page.getByRole('button', { name: '筛选未归属文件系统' }).click();
  await expect(row.getByRole('cell').nth(2)).toHaveText(path);
  await expect(row).toContainText('已挂载');
  await expect(row.getByRole('link')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '添加文件系统' })).toHaveCount(0);
});

test('updates the open resource on notification and follows an associated policy', async ({ page }) => {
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
  let tier = 'hot';
  const longPool = 'pool-' + 'very-long-name-'.repeat(10) + 'end';
  const longFailure = 'OST 查询失败：' + 'abc'.repeat(80) + 'end';
  const resource = (): FilesystemResource => ({
    id: 'lab-a', mountPath: '/mnt/lab', mountStatus: 'mounted', collectionStatus: 'collected',
    observedAt: now, tieringAvailable: true, previewAvailable: true, reason: null, capacity,
    mount: { source: '10.1.2.3@tcp:/lustre', readOnly: false },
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
    ],
    ostIndices: [0, 6, 7, 10, 11],
    osts: [
      { index: 0, capacity: emptyCapacity },
      { index: 5, capacity: { status: 'missing', attemptedAt: now, sample: null, reason: '未找到 OST 目标' } },
      { index: 6, capacity: { status: 'error', attemptedAt: now, sample: null, reason: '目标不可用' } },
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
      options: [], autoMount: false, desiredMounted: false, mounted: true, tiers: { hot: tier },
    }],
  } }));
  await page.route('**/api/filesystems/management/lab-a', (route) => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({ action: 'set_tier', pool: 'hot', tier: 'warm' });
    tier = 'warm';
    return route.fulfill({ status: 204 });
  });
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
  await expect(detail).toBeVisible();
  // LISA 头部：40×40 图标 + 唯一标题 + 真实挂载路径副标题（不复读标题）。
  const header = detail.locator('.rbh-drawer-detail-header');
  await expect(header.locator('.rbh-drawer-detail-icon')).toHaveCount(1);
  await expect(header.getByRole('heading', { name: 'lab-a', exact: true })).toHaveCount(1);
  await expect(header.locator('.rbh-drawer-detail-title')).toHaveText('lab-a');
  await expect(header.locator('.rbh-drawer-detail-subtitle')).toHaveText('挂载于 /mnt/lab');
  const poolTable = page.getByRole('region', { name: '存储池容量' });
  const pool = (name: string) => poolTable.getByRole('row').filter({ has: page.getByRole('cell', { name, exact: true }) });
  await expect(poolTable.getByRole('columnheader')).toHaveText(['池名称', 'OST 数量', '容量使用', '最近成功采集']);
  // LISA 两行结构：百分比在条右侧，第二行只显示可用值与 info 入口。
  await expect(pool('hot')).toContainText('可用 256 B');
  await expect(pool('hot')).toContainText('50%');
  await pool('hot').getByRole('button', { name: '存储池容量使用率明细' }).click();
  const poolDetails = page.locator('.rbh-capacity-details:visible');
  await expect(poolDetails.locator('dt')).toHaveText(['总量', '已用', '可用', '不可用']);
  await expect(poolDetails.locator('dd')).toHaveText(['1 KiB', '512 B', '256 B', '256 B']);
  await page.keyboard.press('Escape');
  await expect(poolDetails).toBeHidden();
  await expect(pool('empty')).toContainText('可用 0 B');
  await expect(pool('incomplete')).toContainText('部分缺失');
  await expect(pool('incomplete')).toContainText('最近尝试');
  await expect(pool('cold')).toContainText('未取得容量');
  await expect(pool('aged')).toContainText('容量已过期');
  await expect(pool(longPool)).toContainText(longFailure);
  await expect(pool(longPool)).toContainText('未取得成员');

  const ostTable = page.getByRole('region', { name: 'OST 容量' });
  const ost = (name: string) => ostTable.getByRole('row').filter({ has: page.getByRole('cell', { name, exact: true }) });
  await expect(ost('OST000a')).toContainText('hot');
  await expect(ost('OST000a')).toContainText('cold');
  await expect(ost('OST000a')).toContainText('部分池成员未知');
  await expect(ost('OST000a')).toContainText('容量已过期');
  await expect(ost('OST000a')).toContainText(new Intl.DateTimeFormat('zh-CN', {
    dateStyle: 'medium', timeStyle: 'medium', timeZone: await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
  }).format((now - 360) * 1000));
  await expect(ostTable.getByRole('columnheader')).toHaveText(['编号', '所属池', '容量使用', '采集状态']);
  for (const name of ['总容量', '已用容量', '可用容量', '使用率']) {
    await expect(ostTable.getByRole('columnheader', { name })).toHaveCount(0);
  }
  const zeroCell = ost('OST0000').getByRole('cell').nth(2);
  await expect(zeroCell).toContainText('可用 0 B');
  await expect(zeroCell).toContainText('0%');
  await expect(zeroCell.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
  await expect(zeroCell.locator('.rbh-capacity-fill')).toHaveCount(0);
  // 百分比是独立节点、位于进度条右侧，不再混进容量文字或压在条上。
  const zeroRatio = zeroCell.locator('.rbh-capacity-ratio');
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
  await expect(ost('OST000b').getByRole('cell').nth(1)).toHaveText('池成员未知');
  await expect(page.getByText('lab-MDT0000')).toBeVisible();

  await page.setViewportSize({ width: 560, height: 850 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(560);
  const hotCount = pool('hot').getByRole('button', { name: 'hot：2 个 OST' });
  await hotCount.press('Enter');
  await expect(hotCount).toHaveAttribute('aria-pressed', 'true');
  await expect(ostTable.getByText('筛选存储池 hot')).toBeVisible();
  await expect(ost('OST000b')).toHaveCount(0);
  await expect(ost('OST000a')).toBeVisible();
  await pool('empty').getByRole('button', { name: 'empty：0 个 OST' }).press('Enter');
  await expect(ostTable.getByText('池内没有 OST')).toBeVisible();
  await ostTable.getByRole('button', { name: '清除筛选' }).press('Enter');
  const capacityHeader = ostTable.getByRole('columnheader', { name: '容量使用' });
  await capacityHeader.press('Enter');
  await expect(capacityHeader).toHaveAttribute('aria-sort', 'descending');
  await expect(ostTable.getByRole('row').nth(1)).toContainText('50%');
  await capacityHeader.press('Enter');
  await expect(ostTable.getByRole('row').nth(1)).toContainText('0%');
  await expect(ostTable.getByRole('row').last()).toContainText('OST0006');
  await page.setViewportSize({ width: 1280, height: 850 });

  // 抽屉本身没有刷新按钮（列表页的「刷新」不属于详情），详情只靠 SSE 与打开时读取。
  await expect(detail.getByRole('button', { name: '刷新', exact: true })).toHaveCount(0);
  const previousReads = detailRequests;
  const listReads = listRequests;
  const mountsRead = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/filesystems/management');
  newerSnapshot = true;
  await send('snapshot', 'lab-b');
  await send('management', '*');
  await mountsRead;
  await expect(pool('cold')).toContainText('未取得容量');
  await Promise.all([
    page.waitForResponse('**/api/filesystems/management'),
    send('snapshot', 'lab-a'),
  ]);
  await expect(pool('cold')).toContainText('容量已过期');
  await expect(pool('cold')).toContainText('OST 查询失败');
  await expect(pool('cold')).toContainText('50%');
  await expect(ost('OST000b').getByRole('cell').nth(1)).toHaveText('未加入存储池');
  // 抽屉化后列表仍铺在页面底层，但详情路由下的 SSE 订阅由抽屉独占：
  // 同一批通知不会额外触发列表请求（无请求风暴），详情读取次数仍精确 +1。
  expect(listRequests).toBe(listReads);
  expect(listRequests).toBeGreaterThan(0);
  expect(detailRequests).toBe(previousReads + 1);
  await expect(page.getByRole('tab', { name: '存储池' })).toHaveAttribute('aria-selected', 'true');

  await page.getByRole('tab', { name: '挂载信息' }).click();
  await expect(detail.getByText('/mnt/lab', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '复制挂载路径' })).toBeVisible();
  await expect(page.getByText('10.1.2.3@tcp:/lustre')).toBeVisible();
  await expect(page.getByText('读写挂载')).toBeVisible();
  await page.getByRole('tab', { name: '概览', exact: true }).click();
  const summary = page.locator('.resource-capacity-summary');
  await expect(summary).toContainText('可用 256 B');
  await expect(summary).toContainText('50%');
  await expect(summary.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
  await expect(detail.getByText('已用容量', { exact: true })).toHaveCount(0);
  const healthRow = (label: string) => page.locator('.resource-health-list > li').filter({ hasText: label });
  await expect(healthRow('挂载点')).toContainText('已挂载');
  await expect(healthRow('文件系统')).toContainText('正常');
  await expect(healthRow('存储池')).toContainText('异常');
  await expect(healthRow('存储池')).toContainText('incomplete · 仅取得 1/2 个 OST 的容量');
  await expect(healthRow('存储池')).toContainText('cold · OST 查询失败');
  await expect(page.getByRole('button', { name: '编辑 Pool 层级' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '已启用 0 条' })).toBeVisible();
  await page.getByRole('link', { name: '全部关联 1 条' }).click();
  await expect(page).toHaveURL(/#\/policies\?filesystem=lab-a$/);
  await page.reload();
  await expect(page.getByRole('row').filter({ hasText: '数据降温 lab-a' })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: '数据降温 lab-b' })).toHaveCount(0);
  await expect(page.getByText('可用于分层', { exact: true })).toBeVisible();
  const tierRow = (name: string) => page.getByRole('row').filter({ has: page.getByRole('cell', { name, exact: true }) });
  await expect(tierRow('hot')).toContainText('热层');
  await page.getByRole('button', { name: '编辑 Pool 层级' }).click();
  const editor = page.getByRole('dialog', { name: '编辑 Pool 层级' });
  await editor.getByRole('combobox', { name: /Pool$/ }).press('ArrowDown');
  await page.getByRole('option', { name: 'hot', exact: true }).click();
  await editor.getByRole('combobox', { name: '应用侧层级' }).press('ArrowDown');
  await page.getByRole('option', { name: '温层' }).click();
  await editor.getByRole('button', { name: '确认' }).click();
  await expect(tierRow('hot')).toContainText('温层');

  const nav = page.getByRole('navigation', { name: '控制台导航' });
  const storageGroup = nav.locator('.ant-menu-submenu-title').filter({ hasText: '存储资源' });
  // 新外壳把「Lustre 文件系统」收进 SubMenu，未展开时链接不可点。
  if (await storageGroup.getAttribute('aria-expanded') !== 'true') await storageGroup.click();
  await nav.getByRole('link', { name: 'Lustre 文件系统' }).click();
  const row = (id: string) => page.getByRole('row').filter({
    has: page.locator(`a[href="#/resources/detail?filesystem=${id}"]`),
  });
  await expect(row('lab-a')).toContainText('可用 256 B');
  await expect(row('lab-b')).toContainText('异常');
  await expect(page.getByRole('combobox', { name: '分层可用性' })).toHaveCount(0);
  await row('lab-b').getByRole('link', { name: '详情' }).click();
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
    observedAt: now, tieringAvailable: false, previewAvailable: false, reason: null,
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
  await expect(mdts.getByRole('columnheader')).toHaveText(['目标名称', '容量使用', '采集状态']);
  await expect(mdts).toContainText('MDT inode 查询超时');
  await expect(row('lab-MDT0002').getByRole('cell').nth(1)).toHaveText('--');
  await expect(row('lab-MDT0002')).toContainText('目标不可用');
  const zeroInodes = row('lab-MDT0005').getByRole('cell').nth(1);
  await expect(zeroInodes).toContainText('可用 0');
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
  await expect(usedInodes).toContainText('可用 20');
  await expect(usedInodes).toContainText('80%');
  await expect(usedInodes.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '80');
  // inode 使用率用计数值：Popover 四行同样是计数而非字节。
  await usedInodes.getByRole('button', { name: 'MDT inode 使用率明细' }).click();
  const mdtDetails = page.locator('.rbh-capacity-details:visible');
  await expect(mdtDetails.locator('dt')).toHaveText(['总量', '已用', '可用', '不可用']);
  await expect(mdtDetails.locator('dd')).toHaveText(['100', '80', '20', '0']);
  await page.keyboard.press('Escape');
  await expect(mdtDetails).toBeHidden();
  await expect(row('lab-MDT0001')).toHaveCount(0);

  // 合并列后 375 宽不再需要横向滚动：表格与抽屉内容都不得溢出。
  const group = mdts.getByRole('group', { name: 'MDT 表格' });
  await group.focus();
  await expect(group).toBeFocused();
  const scroller = mdts.locator('.ant-table-wrapper');
  expect(await scroller.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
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
  const capacity = (totalBytes: number, usedBytes: number, usedRatio: number): Capacity => ({
    status: 'collected', attemptedAt: now, reason: null,
    sample: { observedAt: now, totalBytes, usedBytes, availableBytes: totalBytes - usedBytes, usedRatio },
  });
  const resource: FilesystemResource = {
    id: 'lab-ost', mountPath: '/mnt/lab', mountStatus: 'mounted', collectionStatus: 'collected',
    observedAt: now, tieringAvailable: false, previewAvailable: false, reason: null,
    mount: { source: '192.0.2.1@tcp:/lab', readOnly: false },
    capacity: capacity(1024, 512, 0.5), pools: [], mdtNames: [],
    osts: [
      // 极小占比：文案 <0.01%，aria-valuenow 用百分数 0.005 保留精度。
      { index: 0, capacity: capacity(102400, 5, 0.00005) },
      // 90% 边界：已用段切成错误色。
      { index: 1, capacity: capacity(1000, 900, 0.9) },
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
  await expect(narrowHeader.locator('.rbh-drawer-detail-subtitle')).toHaveText('挂载于 /mnt/lab');
  expect(await narrowHeader.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  const ostTable = page.getByRole('region', { name: 'OST 容量' });
  await expect(ostTable.getByRole('columnheader')).toHaveText(['编号', '所属池', '容量使用', '采集状态']);
  for (const name of ['总容量', '已用容量', '可用容量', '使用率']) {
    await expect(ostTable.getByRole('columnheader', { name })).toHaveCount(0);
  }

  const row = (name: string) => ostTable.getByRole('row').filter({
    has: page.getByRole('cell', { name, exact: true }),
  });
  const tiny = row('OST0000').getByRole('cell').nth(2);
  await expect(tiny).toContainText('可用 100 KiB'); // 102395 B 保留 2 位小数后四舍五入到 100 KiB
  await expect(tiny).toContainText('<0.01%');
  const tinyBar = tiny.getByRole('progressbar');
  await expect(tinyBar).toHaveAttribute('aria-valuenow', '0.005');
  // >0 的极小占比保底 2px，仍然可见。
  await expect(tiny.locator('.rbh-capacity-fill')).toHaveCSS('width', '2px');
  const tinyRatio = tiny.locator('.rbh-capacity-ratio');
  await expect(tinyRatio).toHaveText('<0.01%');
  const [tinyTrackBox, tinyRatioBox] = await Promise.all([tinyBar.boundingBox(), tinyRatio.boundingBox()]);
  expect(tinyTrackBox).not.toBeNull();
  expect(tinyRatioBox).not.toBeNull();
  expect(tinyRatioBox!.x).toBeGreaterThanOrEqual(tinyTrackBox!.x + tinyTrackBox!.width);

  const high = row('OST0001').getByRole('cell').nth(2);
  await expect(high).toContainText('可用 100 B');
  await expect(high).toContainText('90%');
  const highBar = high.getByRole('progressbar');
  await expect(highBar).toHaveAttribute('aria-valuenow', '90');
  await expect(highBar).toHaveCSS('height', '6px');
  await expect(highBar).toHaveCSS('border-radius', '3px');
  await expect(high.locator('.rbh-capacity-fill')).toHaveCSS('background-color', 'rgb(206, 17, 38)');
  const highRatio = high.locator('.rbh-capacity-ratio');
  await expect(highRatio).toHaveText('90%');
  const [highTrackBox, highRatioBox] = await Promise.all([highBar.boundingBox(), highRatio.boundingBox()]);
  expect(highTrackBox).not.toBeNull();
  expect(highRatioBox).not.toBeNull();
  expect(highRatioBox!.x).toBeGreaterThanOrEqual(highTrackBox!.x + highTrackBox!.width);

  // 390 宽：Popover 四行完整落在视口内，明细不换行截断。
  await high.getByRole('button', { name: 'OST 容量使用率明细' }).click();
  const narrowDetails = page.locator('.rbh-capacity-details:visible');
  await expect(narrowDetails.locator('dt')).toHaveText(['总量', '已用', '可用', '不可用']);
  const detailsBox = await narrowDetails.boundingBox();
  expect(detailsBox).not.toBeNull();
  expect(detailsBox!.x).toBeGreaterThanOrEqual(0);
  expect(detailsBox!.x + detailsBox!.width).toBeLessThanOrEqual(390);
  expect(await narrowDetails.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(narrowDetails).toBeHidden();

  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  expect(await ostTable.locator('.ant-table-wrapper').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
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
    tieringAvailable: false, previewAvailable: false, reason: null,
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
    total: 0, queued: 0, running: 0, paused: 0, awaitingApproval: 0, ended: 0,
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
  // 850 抽屉遮住右侧：用更宽的视口让统计卡落在可见区，断言的是点击语义而不是遮罩几何。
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

  // 文件系统归属筛选（集群统计已隐藏）：抽屉关闭且 URL 归一为列表路由 + 新筛选。
  const listReadsBeforeClose = listReads;
  const managementReadsBeforeClose = managementReads;
  await page.getByRole('button', { name: '筛选未归属文件系统' }).click();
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

  // 侧栏「Lustre 文件系统」：先打开详情，再从侧栏导航回列表。
  // 若侧栏链接被抽屉的关闭逻辑吞掉，URL 会落成带筛选的 #/resources?health=normal。
  await page.goto('/console/#/resources?health=normal');
  await page.getByRole('link', { name: 'lab-a', exact: true }).click();
  await expect(drawerTitle(page, 'lab-a')).toBeVisible();
  const nav = page.getByRole('navigation', { name: '控制台导航' });
  const storage = nav.locator('.ant-menu-submenu-title').filter({ hasText: '存储资源' });
  if (await storage.getAttribute('aria-expanded') !== 'true') await storage.click();
  await nav.getByRole('link', { name: 'Lustre 文件系统' }).click();
  await expect(page).toHaveURL(/#\/resources$/);
  await expect(page.getByRole('dialog', { name: 'lab-a' })).toHaveCount(0);

  // 跨页侧栏：详情打开时点「数据分层 → 执行记录」，导航优先，抽屉随路由切换关闭。
  await page.goto('/console/#/resources?health=normal');
  await page.getByRole('link', { name: 'lab-a', exact: true }).click();
  await expect(drawerTitle(page, 'lab-a')).toBeVisible();
  const tiering = nav.locator('.ant-menu-submenu-title').filter({ hasText: '数据分层' });
  if (await tiering.getAttribute('aria-expanded') !== 'true') await tiering.click();
  await nav.getByRole('link', { name: '执行记录' }).click();
  await expect(page).toHaveURL(/#\/runs$/);
  await expect(page.getByRole('dialog', { name: 'lab-a' })).toHaveCount(0);
});

test('detail routes reuse the list instance and refresh lists exactly once on close', async ({ page }) => {
  // 生产语义探针：EventSource 建连即派发 open（openOnConnect 默认 true）。
  await mockClusters(page);
  const probeRun = {
    idExact: '7', policyIdExact: '42', revisionExact: '3', policyName: '探测策略',
    state: 'finished', reason: null, candidateCount: 0, estimatedBytesExact: '0', requestedBy: 'operator',
    createdAt: '2026-11-28T06:15:00Z', startedAt: null, finishedAt: null,
    activationMode: 'enforced', policyMode: 'continuous', hasPendingOperations: false,
    operationResults: { matchedCount: 0, pendingCount: 0, completedLogicalBytes: '0', byState: {} },
  };
  await page.route(/\/api\/runs(?:\?|$)/, (route) => route.fulfill({ json: { items: [probeRun], nextCursor: null } }));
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
  await expect(page.getByRole('link', { name: '#7', exact: true })).toBeVisible();
  await settle();
  const runsBase = runListReads;
  await page.getByRole('link', { name: '#7', exact: true }).click();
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
  await page.goto('/console/#/resources?health=normal');
  await page.getByRole('link', { name: 'lab-a', exact: true }).click();
  await expect(drawerTitle(page, 'lab-a')).toBeVisible();

  // 点抽屉外的页头标题：关闭抽屉，回列表并保留 health 筛选。
  await page.locator('.ant-page-header-heading-title').filter({ hasText: 'Lustre 文件系统' }).click();
  await expect(page.getByRole('dialog', { name: 'lab-a' })).toHaveCount(0);
  await expect(page).toHaveURL(/#\/resources\?health=normal$/);
  await expect(page.getByRole('button', { name: '清除筛选' })).toBeVisible();

  // 直接访问缺少 filesystem 的详情路由：明确提示 + 返回入口。
  await page.goto('/console/#/resources/detail');
  await expect(page.getByText('未指定文件系统')).toBeVisible();
  await page.getByRole('button', { name: '返回 Lustre 文件系统列表' }).click();
  await expect(page).toHaveURL(/#\/resources$/);
});
