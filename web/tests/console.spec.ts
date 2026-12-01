import { expect, test } from '@playwright/test';
import type { FilesystemResource } from '../src/services/tiering';
import { controlPolicyEvents, controlResourceEvents } from './resource-events';

test('sidebar groups Lustre resources above data tiering without collapsing', async ({ page }) => {
  await page.goto('/console/');
  await expect(page.getByRole('link', { name: 'Robinhood', exact: true })).toBeVisible();

  const nav = page.getByRole('navigation', { name: '控制台导航' });
  const groups = nav.locator('.ant-menu-item-group-title');
  await expect(groups).toHaveText(['存储资源', '数据分层']);
  await expect(nav.getByRole('link', { name: 'Lustre 集群' })).toBeVisible();
  await expect(nav.getByRole('link', { name: '分层策略' })).toBeVisible();
  await expect(nav.getByRole('link', { name: '执行记录' })).toBeVisible();
  await groups.first().click();
  await expect(nav.getByRole('link', { name: 'Lustre 集群' })).toBeVisible();
  await nav.getByRole('link', { name: 'Lustre 集群' }).click();
  await expect(page.getByRole('heading', { name: 'Lustre 集群' })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(nav.getByRole('link')).toHaveText(['Lustre 集群', '分层策略', '执行记录']);
  await expect(nav.getByRole('link', { name: 'Lustre 集群' })).toHaveAttribute('aria-current', 'page');
  await nav.getByRole('link', { name: '分层策略' }).click();
  await expect(page.getByRole('heading', { name: '分层策略' })).toBeVisible();
  await expect(page.getByRole('link', { name: '预览迁移' })).toHaveCount(0);
});

test('retired migration preview bookmarks return to the policies list', async ({ page }) => {
  await page.goto('/console/#/policies/preview');
  await expect(page).toHaveURL(/#\/policies$/);
  await expect(page.getByRole('heading', { name: '分层策略', exact: true })).toBeVisible();
});

test('the daemon serves the compiled console and its real read APIs', { tag: '@daemon' }, async ({ page, request }) => {
  const [policyResponse, resourceResponse] = await Promise.all([
    request.get('/api/policies?configuredOnly=true'),
    request.get('/api/filesystems'),
  ]);
  expect(policyResponse.ok()).toBe(true);
  expect(resourceResponse.ok()).toBe(true);
  const resources: FilesystemResource[] = await resourceResponse.json();
  const policies: {
    id: number;
    revision: number;
    definition: {
      metadata: { name: string };
      spec: {
        enabled?: boolean;
        target: { filesystem: string };
        rules: {
          entries: {
            decision: string;
            action?: { type: string; params?: { sourcePool: string; targetPool: string } };
          }[];
        };
      };
    };
  }[] = await policyResponse.json();
  await page.goto('/console/');
  await expect(page.getByRole('heading', { name: '分层策略' })).toBeVisible();
  const sample = policies.find(({ definition }) => definition.spec.rules.entries.some(
    (rule) => rule.decision !== 'skip' && rule.action?.type === 'lustre.pool_migrate' &&
      rule.action.params?.sourcePool && rule.action.params?.targetPool,
  ));
  if (process.env.RBH_CONSOLE_REQUIRE_LIVE_DATA === '1') {
    expect(sample, 'the daemon must have a saved policy with an explicit pool pair').toBeDefined();
    expect(resources.some(({ pools }) => (pools?.filter(({ eligible }) => eligible).length ?? 0) >= 2),
      'the daemon must report two eligible pools on a Lustre filesystem').toBe(true);
  }
  if (sample) {
    const { id, revision, definition: { metadata, spec } } = sample;
    await page.getByRole('searchbox', { name: '搜索策略' }).fill(metadata.name);
    const row = page.getByRole('row').filter({ has: page.getByRole('cell', { name: metadata.name, exact: true }) });
    const pair = spec.rules.entries.find((rule) => rule.action?.type === 'lustre.pool_migrate' &&
      rule.action.params?.sourcePool && rule.action.params?.targetPool)?.action?.params;
    await expect(row).toContainText(`${pair?.sourcePool} → ${pair?.targetPool}`);
    await expect(row).toContainText(spec.enabled === false ? '已停用' : '已启用');
    await expect(row.getByRole('cell').nth(0)).toHaveText(String(id));
    await expect(row.getByRole('cell').nth(2)).toHaveText(String(revision));
  }
  await page.getByRole('link', { name: 'Lustre 集群' }).click();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Lustre 集群' })).toBeVisible();
  const detailLink = (id: string) => {
    const query = new URLSearchParams({ filesystem: id });
    return page.getByRole('link', { name: '详情', exact: true }).and(page.locator(`a[href$="?${query}"]`));
  };
  for (const resource of resources) {
    const row = page.getByRole('row').filter({ has: detailLink(resource.id) });
    await expect(row).toContainText(resource.mountPath);
    if (resource.pools?.length) {
      const pools = row.getByRole('button', { name: `查看 ${resource.pools.length} 个存储池` });
      await pools.click();
      for (const pool of resource.pools.filter(({ eligible }) => eligible)) {
        await expect(page.getByText(pool.name, { exact: true })).toBeVisible();
      }
      await pools.click();
    }
  }
  if (!resources.length) {
    await expect(page.getByText('暂无 Lustre 资源')).toBeVisible();
  }
  const mounted = resources.find(({ tieringAvailable }) => tieringAvailable);
  if (mounted) {
    const detail = detailLink(mounted.id);
    const name = await page.getByRole('row').filter({ has: detail }).getByRole('link').first().innerText();
    await detail.click();
    await page.getByRole('tab', { name: '存储池', exact: true }).click();
    const pool = mounted.pools?.find(({ eligible }) => eligible);
    if (pool) {
      const poolTable = page.getByRole('region', { name: '存储池容量' });
      await expect(poolTable.getByRole('cell', { name: pool.name, exact: true })).toBeVisible();
    }
    await page.getByRole('tab', { name: '挂载信息' }).click();
    await page.reload();
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
    await expect(page.getByText(mounted.mount?.source ?? '未取得', { exact: true })).toBeVisible();
  }
});

test('policies show saved values and distinguish empty, filtered, and failed requests', async ({ page }) => {
  const sendPolicyEvent = await controlPolicyEvents(page);
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems/management', (route) => route.fulfill({ json: {
    canCreateMount: false, resources: [], availableMounts: [],
  } }));
  let status = 200;
  let revision = 7;
  let retired = false;
  let active = true;
  let enabled = false;
  await page.route('**/api/policies?configuredOnly=true&includeLatestRun=true', (route) =>
    route.fulfill({
      status,
      json: status !== 200 ? { error: '数据库不可用' } : retired ? [] : [
        {
          id: 42,
          revision,
          idExact: '42',
          revisionExact: String(revision),
          latestRun: { id: '501', revision: '6', state: active ? 'running' : 'finished', startedAt: '2026-11-28T06:15:00Z' },
          definition: {
            metadata: { name: '按访问时间降温' },
            spec: {
              enabled,
              target: { filesystem: 'lab-a' },
              rules: {
                defaults: { action: { type: 'lustre.pool_migrate', params: { sourcePool: 'hot', targetPool: 'warm' } } },
                entries: [
                  { decision: 'skip' },
                  { decision: 'execute', action: { params: { targetPool: 'cold' } } },
                ],
              },
            },
          },
        },
        {
          id: 5,
          revision: 1,
          idExact: '5',
          revisionExact: '1',
          definition: {
            metadata: { name: '原生归档' },
            spec: {
              target: { filesystem: 'lab-a' },
              rules: { entries: [{ decision: 'execute', action: { type: 'lustre.hsm.archive' } }] },
            },
          },
        },
      ],
    }),
  );
  await page.route('**/api/policies/42', (route) => {
    expect(route.request().method()).toBe('PATCH');
    expect(route.request().headers()['if-match']).toBe(`"${revision}"`);
    enabled = route.request().postDataJSON().enabled;
    revision += 1;
    return route.fulfill({ json: { idExact: '42', revisionExact: String(revision) } });
  });
  await page.goto('/console/#/policies');
  const row = page.getByRole('row').filter({ hasText: '按访问时间降温' });
  await expect(row).toContainText('42');
  await expect(row).toContainText('7');
  await expect(row).toContainText('lab-a');
  await expect(row).toContainText('hot → cold');
  await expect(row).toContainText('已停用');
  await expect(page.getByRole('columnheader').first()).toHaveText('策略 ID');
  await expect(page.getByRole('columnheader').nth(1)).toHaveText('策略名称');
  await expect(page.locator('.ant-statistic-title')).toHaveText(['已启用策略', '已停用策略', '近 24 小时全局完成对象']);
  await expect(page.locator('.ant-statistic-content').nth(0)).toHaveText('0');
  await expect(page.locator('.ant-statistic-content').nth(1)).toHaveText('1');
  await row.getByRole('button', { name: '启用' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '启用' }).click();
  await expect(row.getByRole('button', { name: '停用' })).toBeVisible();
  await expect(row.getByRole('button', { name: '启用' })).toHaveCount(0);
  await expect(page.locator('.ant-statistic-content').nth(0)).toHaveText('1');
  await row.getByRole('button', { name: '停用' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '停用' }).click();
  await expect(row.getByRole('button', { name: '启用' })).toBeVisible();
  await expect(page.locator('.ant-statistic-content').nth(1)).toHaveText('1');

  await expect(row).toContainText('派发中');
  await expect(row.getByRole('link', { name: '#501' })).toHaveAttribute('href', '#/runs/501');
  const deleteButton = row.getByRole('button', { name: '删除' });
  await expect(deleteButton).toBeDisabled();
  await expect(page.getByText('原生归档')).toHaveCount(0);
  const runState = page.getByRole('combobox', { name: '当前或最近运行状态' });
  await runState.press('ArrowDown');
  const options = page.locator(`[id="${await runState.getAttribute('aria-controls')}"]`);
  await options.getByRole('option', { name: '未执行' }).click();
  await expect(page.getByText('没有符合筛选条件的策略')).toBeVisible();
  await page.getByRole('button', { name: '重置筛选' }).click();
  await page.getByRole('searchbox', { name: '搜索策略' }).fill('无匹配');
  await expect(page.getByText('没有符合筛选条件的策略')).toBeVisible();
  await page.getByRole('button', { name: '重置筛选' }).click();
  await expect(page.getByRole('button', { name: '刷新', exact: true })).toHaveCount(0);
  // A transition committed between the initial REST snapshot and the initial SSE open
  // must be picked up when the EventSource opens.
  revision = 10;
  await sendPolicyEvent('open');
  await expect(row).toContainText('10');
  revision = 11;
  await sendPolicyEvent('policy', '42');
  await expect(row).toContainText('11');
  status = 503;
  await sendPolicyEvent('policy', '42');
  await expect(page.getByRole('alert')).toContainText('数据库不可用');
  status = 200;
  active = false;
  await page.getByRole('button', { name: '重试' }).click();
  let pendingOperation = true;
  await page.route('**/api/policies/42', (route) => {
    const request = route.request();
    expect(request.method()).toBe('DELETE');
    expect(request.headers()['if-match']).toBe('"11"');
    if (!request.headers().authorization) return route.fulfill({ status: 401, json: { error: '需要令牌' } });
    expect(request.headers().authorization).toBe('Bearer test-writer');
    if (pendingOperation) return route.fulfill({ status: 409, json: { activeRunIdExact: '501' } });
    retired = true;
    return route.fulfill({ status: 204 });
  });
  const dialog = page.getByRole('dialog', { name: '删除' });
  const confirm = dialog.getByRole('button', { name: '删除' });
  const submitWithToken = async () => {
    await deleteButton.click();
    await expect(dialog).toContainText('按访问时间降温');
    await confirm.click();
    await dialog.getByLabel('策略写入令牌').fill('test-writer');
    await confirm.click();
  };
  await submitWithToken();
  await expect(dialog).toContainText('策略有活动执行或待核对操作');
  await expect(dialog.getByRole('link', { name: '查看执行记录' })).toHaveAttribute('href', '#/runs/501');
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('button', { name: '取消' }).click();
  pendingOperation = false;
  await submitWithToken();
  await expect(page.getByText('暂无分层策略')).toBeVisible();
});

test('editable active policy fits all compact actions without horizontal overflow', async ({ page }) => {
  await controlPolicyEvents(page);
  await page.route('**/api/runs/statistics', (route) => route.fulfill({
    json: {
      total: 1, queued: 0, running: 1, paused: 0,
      completedLastDay: 0, completedObjects: 0, failedObjects: 0, completedLogicalBytes: '0',
    },
  }));
  await page.route('**/api/policies?configuredOnly=true&includeLatestRun=true', (route) => route.fulfill({
    json: [
      {
        id: 77,
        revision: 7,
        idExact: '77',
        revisionExact: '7',
        latestRun: { id: '501', revision: '7', state: 'running', startedAt: '2026-11-28T06:15:00Z' },
        definition: {
          apiVersion: 'hsm.storage.io/v1alpha3',
          kind: 'Policy',
          metadata: { name: '活跃可编辑策略' },
          spec: {
            enabled: true,
            target: {
              filesystem: 'lab-a',
              objectType: 'file',
              where: true,
              directoryScope: { root: '/team', excludedSubtrees: [] },
            },
            trigger: { type: 'periodic', interval: '1h' },
            objective: { type: 'exhaust' },
            rules: {
              defaults: { action: { type: 'lustre.pool_migrate', params: { sourcePool: 'hot', targetPool: 'cold', maxFileBytes: '1MiB' } } },
              exclude: [],
              entries: [{ name: '迁移', priority: 1, match: true, decision: 'execute' }],
            },
            execution: {
              activation: { mode: 'enforced' },
              budget: { run: { maxOperations: 10, maxSubmitAttempts: 10, maxObjectLogicalBytes: '1MiB', maxDuration: '1m' } },
            },
          },
        },
      },
    ],
  }));
  await page.goto('/console/#/policies');
  const row = page.getByRole('row').filter({ hasText: '活跃可编辑策略' });
  await expect(row.getByRole('link', { name: '编辑', exact: true })).toBeVisible();
  await expect(row.getByRole('button', { name: '停用' })).toBeVisible();
  await expect(row.getByRole('link', { name: '查看当前运行' })).toHaveAttribute('href', '#/runs/501');
  await expect(row.getByRole('button', { name: '删除' })).toBeDisabled();
  const actionCell = row.getByRole('cell').last();
  const overflow = await actionCell.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

test('Lustre resource list shows separate cluster and filesystem columns, pool counts and pool failures', async ({ page }) => {
  const send = await controlResourceEvents(page);
  let mountMissing = false;
  let readOnly = false;
  let filesystemFails = false;
  let observedAt = Math.floor(Date.now() / 1000);
  let managementFails = false;
  let externalMount = false;
  await page.route('**/api/filesystems/management', (route) => managementFails
    ? route.fulfill({ status: 503, json: { error: '无法读取注册信息' } })
    : route.fulfill({
      json: {
        canCreateMount: false, availableMounts: externalMount ? [{ path: '/mnt/external', source: '10.1.2.3@tcp:/external' }] : [],
        resources: [{
          id: 'lab-a', name: 'lab', cluster: { id: 'cluster-one', name: '测试集群' }, owner: 'external', source: '10.1.2.3@tcp:/oldlab',
          path: '/mnt/lab', mounted: !mountMissing, lastMountError: '连接超时',
        }],
      },
    }));
  const collections: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/filesystems/refresh') collections.push(request.method());
  });
  await page.route('**/api/filesystems', (route) => route.fulfill({
    json: [{
      id: 'lab-a',
      mountPath: '/mnt/lab',
      mountStatus: mountMissing ? 'unmounted' : 'mounted',
      collectionStatus: mountMissing ? 'unavailable' : filesystemFails ? 'error' : 'partial',
      observedAt,
      mount: mountMissing ? null : { source: '10.1.2.3@tcp:/lab', readOnly },
      capacity: { status: 'missing', attemptedAt: observedAt, sample: null, reason: null },
      pools: mountMissing || filesystemFails ? null : [
        { name: 'cold', eligible: true, ostIndices: [8], reason: null, capacity: { status: 'collected', attemptedAt: observedAt, sample: null, reason: null } },
        { name: 'empty', eligible: false, ostIndices: [], reason: 'pool_has_no_osts', capacity: { status: 'collected', attemptedAt: observedAt, sample: null, reason: null } },
        { name: 'hot', eligible: true, ostIndices: [1, 2], reason: null, capacity: { status: 'collected', attemptedAt: observedAt, sample: null, reason: null } },
        { name: 'unknown', eligible: false, ostIndices: null, reason: '采集失败', capacity: { status: 'error', attemptedAt: observedAt, sample: null, reason: '采集失败' } },
      ],
      tieringAvailable: !mountMissing && !readOnly && !filesystemFails,
      reason: mountMissing ? 'not_a_lustre_mount' : readOnly ? 'read_only_mount' : filesystemFails ? 'probe_failed' : null,
    }],
  }));
  await page.goto('/console/#/resources');
  await expect(page.getByText('管理已接入的 Lustre 集群、文件系统和存储池。')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Lustre 文件系统' })).toBeVisible();
  await expect(page.getByRole('columnheader')).toHaveText([
    '文件系统', '集群名称', '挂载路径', '挂载状态', '健康状态',
    '总容量 / 使用率', '存储池数', '操作',
  ]);
  const metrics = page.locator('.lustre-metrics');
  await expect(metrics.locator('.lustre-metric-label')).toHaveText(['正常集群', '异常集群', '未归属文件系统']);
  await expect(metrics.locator('.lustre-metric-value')).toHaveText(['0 个集群', '1 个集群', '0 个文件系统']);
  await page.getByRole('button', { name: '筛选正常集群' }).click();
  await expect(page.getByText('没有符合筛选条件的文件系统')).toBeVisible();
  await page.getByRole('button', { name: '筛选正常集群' }).click();
  await expect(page.getByText('本机 Lustre Client · 当前节点', { exact: true })).toHaveCount(0);
  const row = page.getByRole('row').filter({ hasText: '测试集群' });
  const cells = row.getByRole('cell');
  await expect(cells.nth(0)).toHaveText('lab');
  await expect(cells.nth(1)).toHaveText('测试集群');
  await expect(cells.nth(2)).toHaveText('/mnt/lab');
  await expect(cells.nth(4).getByText('异常', { exact: true })).toBeVisible();
  await expect(row.getByRole('link', { name: '详情' })).toHaveAttribute('href', '#/resources/detail?filesystem=lab-a');
  const pools = row.getByRole('button', { name: '查看 4 个存储池' });
  await pools.click();
  await expect(page.getByText('cold', { exact: true })).toBeVisible();
  await expect(page.getByText('hot', { exact: true })).toBeVisible();
  await pools.click();
  await row.getByRole('button', { name: '存储池异常' }).click();
  await expect(page.getByText('unknown · 采集失败')).toBeVisible();
  await expect(page.getByText('empty · pool_has_no_osts')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '刷新资源' })).toHaveCount(0);

  readOnly = true;
  observedAt -= 301;
  await send('snapshot', 'lab-a');
  await expect(cells.nth(3)).toHaveText('已挂载');
  await expect(cells.nth(4).getByText('异常', { exact: true })).toBeVisible();
  await expect(cells.nth(4)).toContainText('挂载为只读');
  await expect(metrics.locator('.lustre-metric-value')).toHaveText(['0 个集群', '1 个集群', '0 个文件系统']);

  mountMissing = true;
  await send('snapshot', 'lab-a');
  await expect(row).toContainText('未挂载');
  await expect(metrics.locator('.lustre-metric-value')).toHaveText(['0 个集群', '1 个集群', '0 个文件系统']);
  await expect(cells.nth(0)).toHaveText('lab');
  await expect(cells.nth(1)).toHaveText('测试集群');
  await expect(cells.nth(5)).toContainText('—');
  await expect(cells.nth(6)).toHaveText('—');
  await expect(row.getByRole('button', { name: '存储池异常' })).toHaveCount(0);
  await expect(row).toContainText('配置路径未挂载 Lustre');
  await row.getByRole('button', { name: '挂载异常' }).press('Enter');
  await expect(page.getByText('连接超时', { exact: true })).toBeVisible();

  managementFails = true;
  await send('management', '*');
  await expect(page.getByRole('alert')).toContainText('无法读取注册信息');
  await expect(cells.nth(1)).toContainText('测试集群');
  await expect(page.getByRole('button', { name: '添加文件系统' })).toHaveCount(0);
  managementFails = false;
  externalMount = true;
  mountMissing = false;
  await send('disconnect');
  await expect(page.getByText('/mnt/external', { exact: true })).toBeVisible({ timeout: 8_000 });
  await expect(metrics.locator('.lustre-metric-value')).toHaveText(['0 个集群', '1 个集群', '1 个文件系统']);
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(collections).toEqual([]);

  await page.getByRole('button', { name: '筛选异常集群' }).click();
  await expect(page.getByRole('button', { name: '筛选异常集群' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.lustre-metric-active')).toContainText('异常集群');
  await expect(page.getByRole('button', { name: '筛选正常集群' })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('row').filter({ hasText: '测试集群' })).toBeVisible();
  await expect(page.getByText('/mnt/external', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '筛选未归属文件系统' }).click();
  await expect(page.getByText('/mnt/external', { exact: true })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: '测试集群' })).toHaveCount(0);
  await page.getByRole('button', { name: '筛选未归属文件系统' }).click();
  await expect(page.getByRole('row').filter({ hasText: '测试集群' })).toBeVisible();
  await expect(page.getByText('/mnt/external', { exact: true })).toBeVisible();
  await expect(page.getByText(/个资源（以文件系统为单位）/)).toHaveCount(0);

  mountMissing = false;
  readOnly = false;
  filesystemFails = true;
  await send('snapshot', 'lab-a');
  await expect(row.getByRole('button', { name: '文件系统异常' })).toBeVisible();
  await row.getByRole('button', { name: '文件系统异常' }).click();
  await expect(page.getByRole('tooltip').getByText('采集任务失败', { exact: true })).toBeVisible();
  await expect(metrics.locator('.lustre-metric-value')).toHaveText(['0 个集群', '1 个集群', '1 个文件系统']);
});

test('policy overview statistics and run history coalesce repeated SSE notifications without starving delayed requests', async ({ page }) => {
  const sendPolicyEvent = await controlPolicyEvents(page);
  let totalRuns = 1;
  let latestRunId = 101;
  let summaryRequests = 0;
  let historyRequests = 0;
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const definition = {
    apiVersion: 'hsm.storage.io/v1alpha3',
    kind: 'Policy',
    metadata: { name: 'sse-coalesce', description: '高并发刷新测试' },
    spec: {
      enabled: true,
      target: { filesystem: 'lab-a', objectType: 'file', directoryScope: { root: '/data', excludedSubtrees: ['/data/tmp'] } },
      trigger: { type: 'periodic', interval: '1m' },
      objective: { type: 'exhaust' },
      rules: {
        defaults: { action: { type: 'lustre.pool_migrate', params: { sourcePool: 'hot', targetPool: 'cold' } } },
        entries: [{ name: 'rule-1', decision: 'execute', match: { field: 'object.size', op: 'gte', value: 1024 } }],
      },
      execution: { activation: { mode: 'preview' }, budget: { run: { maxOperations: 10, maxSubmitAttempts: 10 } } },
    },
  };

  await page.route(/\/api\/policies\/42(?:\?|$)/, (route) => route.fulfill({
    json: {
      id: 42,
      revision: 1,
      idExact: '42',
      revisionExact: '1',
      definition,
      resourceBindings: [],
      latestRun: { id: String(latestRunId), revision: '1', state: 'previewed', startedAt: '2026-12-01T08:00:00Z' },
    },
  }));
  await page.route('**/api/policies/42/revisions/1/definition', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(definition),
  }));
  await page.route(/\/api\/runs\/summary(?:\?|$)/, async (route) => {
    summaryRequests += 1;
    await delay(250);
    return route.fulfill({
      json: {
        total: totalRuns, queued: 0, running: 0, paused: 0, ended: totalRuns, exceptionRuns: 0,
        completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
      },
    });
  });
  await page.route(/\/api\/runs(?:\?|$)/, async (route) => {
    historyRequests += 1;
    await delay(250);
    return route.fulfill({
      json: {
        items: [{
          idExact: String(latestRunId), policyIdExact: '42', revisionExact: '1', policyName: 'sse-coalesce',
          state: 'previewed', reason: null, candidateCount: 0, estimatedBytesExact: '0', triggerSource: 'scheduled',
          createdAt: '2026-12-01T08:00:00Z', startedAt: '2026-12-01T08:00:00Z', finishedAt: '2026-12-01T08:00:01Z',
          activationMode: 'preview', policyMode: 'continuous',
        }],
        nextCursor: null,
      },
    });
  });

  await page.goto('/console/#/policies/42');
  await expect(page.getByRole('heading', { name: 'sse-coalesce', exact: true })).toBeVisible();
  await expect(page.getByText('历史执行')).toBeVisible();

  // Fire repeated run notifications faster than the 250ms API latency; in-flight requests must complete and converge.
  for (let i = 2; i <= 5; i += 1) {
    totalRuns = i;
    latestRunId = 100 + i;
    await sendPolicyEvent('run', '42');
    await delay(80);
  }
  await expect(page.locator('.ant-statistic-content-value').first()).toHaveText('5', { timeout: 5_000 });
  expect(summaryRequests).toBeLessThanOrEqual(4);

  await page.getByRole('tab', { name: '执行历史' }).click();
  await expect(page.getByRole('link', { name: '#105' })).toBeVisible({ timeout: 5_000 });
  for (let i = 6; i <= 8; i += 1) {
    totalRuns = i;
    latestRunId = 100 + i;
    await sendPolicyEvent('run', '42');
    await delay(80);
  }
  await expect(page.getByRole('link', { name: '#108' })).toBeVisible({ timeout: 5_000 });
  expect(historyRequests).toBeLessThanOrEqual(4);
});

test('policy execution history disables pagination during delayed page loads and prevents duplicate cursors on consecutive Next clicks', async ({ page }) => {
  const sendPolicyEvent = await controlPolicyEvents(page);
  const requestedCursors: (string | null)[] = [];
  let releasePage2: (() => void) | undefined;
  const page2Gate = new Promise<void>((resolve) => {
    releasePage2 = resolve;
  });

  const definition = {
    apiVersion: 'hsm.storage.io/v1alpha3',
    kind: 'Policy',
    metadata: { name: 'pagination-guard', description: '分页防重复游标测试' },
    spec: {
      enabled: true,
      target: { filesystem: 'lab-a', objectType: 'file' },
      trigger: { type: 'periodic', interval: '1m' },
      objective: { type: 'exhaust' },
      rules: {
        defaults: { action: { type: 'lustre.pool_migrate', params: { sourcePool: 'hot', targetPool: 'cold' } } },
        entries: [{ name: 'rule-1', decision: 'execute', match: { field: 'object.size', op: 'gte', value: 1024 } }],
      },
      execution: { activation: { mode: 'preview' }, budget: { run: { maxOperations: 10, maxSubmitAttempts: 10 } } },
    },
  };

  const makeRun = (idExact: string) => ({
    idExact, policyIdExact: '42', revisionExact: '1', policyName: 'pagination-guard',
    state: 'previewed', reason: null, candidateCount: 0, estimatedBytesExact: '0', triggerSource: 'scheduled',
    createdAt: '2026-12-01T08:00:00Z', startedAt: '2026-12-01T08:00:00Z', finishedAt: '2026-12-01T08:00:01Z',
    activationMode: 'preview', policyMode: 'continuous',
  });

  await page.route(/\/api\/policies\/42(?:\?|$)/, (route) => route.fulfill({
    json: {
      id: 42,
      revision: 1,
      idExact: '42',
      revisionExact: '1',
      definition,
      resourceBindings: [],
      latestRun: { id: '301', revision: '1', state: 'previewed', startedAt: '2026-12-01T08:00:00Z' },
    },
  }));
  await page.route('**/api/policies/42/revisions/1/definition', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(definition),
  }));
  await page.route(/\/api\/runs\/summary(?:\?|$)/, (route) => route.fulfill({
    json: {
      total: 3, queued: 0, running: 0, paused: 0, ended: 3, exceptionRuns: 0,
      completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
    },
  }));
  await page.route(/\/api\/runs(?:\?|$)/, async (route) => {
    const beforeId = new URL(route.request().url()).searchParams.get('beforeId');
    requestedCursors.push(beforeId);
    if (beforeId === null) {
      return route.fulfill({ json: { items: [makeRun('301')], nextCursor: '301' } });
    }
    if (beforeId === '301') {
      await page2Gate;
      return route.fulfill({ json: { items: [makeRun('201')], nextCursor: '201' } });
    }
    if (beforeId === '201') {
      return route.fulfill({ json: { items: [makeRun('101')], nextCursor: null } });
    }
    return route.fulfill({ status: 400, json: { error: `unexpected cursor ${beforeId}` } });
  });

  try {
    await page.goto('/console/#/policies/42');
    await page.getByRole('tab', { name: '执行历史' }).click();
    await expect(page.getByRole('link', { name: '#301' })).toBeVisible();
    await expect(page.getByText('第 1 页')).toBeVisible();

    const prevButton = page.getByRole('button', { name: '上一页' });
    const nextButton = page.getByRole('button', { name: '下一页' });
    await expect(nextButton).toBeEnabled();

    await nextButton.click();
    await expect(page.getByText('第 2 页')).toBeVisible();
    await expect(nextButton).toBeDisabled();
    await expect(prevButton).toBeDisabled();
    await nextButton.click({ force: true });
    await expect(page.getByText('第 2 页')).toBeVisible();
    expect(requestedCursors).toEqual([null, '301']);

    releasePage2?.();
    await expect(page.getByRole('link', { name: '#201' })).toBeVisible();
    await expect(nextButton).toBeEnabled();
    await expect(prevButton).toBeEnabled();

    await nextButton.click();
    await expect(page.getByRole('link', { name: '#101' })).toBeVisible();
    await expect(page.getByText('第 3 页')).toBeVisible();
    await expect(nextButton).toBeDisabled();
    expect(requestedCursors).toEqual([null, '301', '201']);

    await sendPolicyEvent('run', '42');
    await expect(page.getByRole('link', { name: '#101' })).toBeVisible();
    await expect(page.getByText('第 3 页')).toBeVisible();
  } finally {
    releasePage2?.();
  }
});
