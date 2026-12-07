import { readFile } from 'node:fs/promises';
import { devices, expect, test } from '@playwright/test';
import { drawerTitle } from './page-title';
import { installMockEventSource } from './resource-events';

// 列表页与详情抽屉订阅 /api/policies/events：静态服务没有该端点，统一用可控桩替代。
test.beforeEach(async ({ page }) => { await installMockEventSource(page); });

/** 500ms 稳定窗口：确认没有迟到的重复请求。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

/** 两段式计数：先等到达期望值，再用稳定窗口确认没有被后续请求改写。 */
async function expectSettledCount(read: () => number, expected: number) {
  await expect.poll(read).toBe(expected);
  await settle();
  expect(read()).toBe(expected);
}

const run = {
  idExact: '9007199254740993', policyIdExact: '42', revisionExact: '3', policyName: '执行时的策略',
  state: 'finished', reason: null, candidateCount: 105,
  estimatedBytesExact: '9007199254740993', triggerSource: 'manual',
  createdAt: '2026-11-28T06:15:00Z', startedAt: null, activationMode: 'enforced',
  policyMode: 'continuous', isPoolMigration: true,
};
const file = {
  idExact: '9007199254740995', filesystem: 'lab-a', fid: '[0x200000401:0x67:0x0]',
  action: 'lustre.pool_migrate', attempted: true, sizeExact: '9007199254740993',
  migrationPlan: { sourcePool: 'hot', targetPool: 'cold', stripeCount: 2, stripeSize: 1048576 },
  acceptedAt: null, finishedAt: null, lastCheckedAt: null,
};
const evidence = { source: 'lustre_layout', pool: 'cold', ostIndices: [8, 9], observedAtMicros: 1795852800000000 };

test('execution history opens a pinned run and refreshes operations after dispatch ends', async ({ page }) => {
  test.setTimeout(60_000);
  let reconciled = false;
  let failMetadata = false;
  let runQueries = 0;
  let summaryQueries = 0;
  let listQueries = 0;
  const listRequests: URLSearchParams[] = [];
  const results = () => ({
    matchedCount: 2,
    pendingCount: reconciled ? 0 : 1,
    completedLogicalBytes: reconciled ? file.sizeExact : '0',
    byState: { failed: 1, [reconciled ? 'completed' : 'unknown']: 1 },
  });
  await page.route('**/api/runs/summary', (route) => {
    summaryQueries += 1;
    return route.fulfill({ json: {
      total: 0, queued: 0, running: 0, paused: 0, ended: 0,
      exceptionRuns: 0, completedObjects: 0, failedObjects: 0, completedLastDay: 0,
      completedLogicalBytes: '0',
    } });
  });
  await page.route(/\/api\/runs(?:\?|$)/, (route) => {
    listQueries += 1;
    const filters = new URL(route.request().url()).searchParams;
    listRequests.push(filters);
    if (filters.get('page') === '2') {
      expect(filters.get('page')).toBe('2');
      expect(filters.get('policyName')).toBe('执行时');
    }
    return route.fulfill({ json: {
      items: [filters.get('page') === '2' ? { ...run, idExact: '401' } : {
        ...run, hasPendingOperations: !reconciled, operationResults: results(),
      }],
      total: filters.has('runId') ? '1' : '11', nextCursor: null,
    } });
  });
  await page.route(`**/api/runs/${run.idExact}`, (route) => {
    runQueries++;
    if (failMetadata) return route.fulfill({ status: 503, json: { error: '暂时无法读取运行' } });
    return route.fulfill({ json: {
      ...run, candidateCount: 1, finishedAt: '2026-11-28T06:16:00Z',
      hasPendingOperations: !reconciled, operationResults: results(),
      directoryScope: { excludedByReason: { link_outside_scope: 3 }, deferredByReason: { incomplete_link_evidence: 1 } },
    } });
  });
  await page.route(`**/api/runs/${run.idExact}/telemetry`, (route) => route.fulfill({
    json: { controls: [], completions: [] },
  }));
  await page.route((url) => url.pathname === `/api/runs/${run.idExact}/operations/summary`, (route) =>
    route.fulfill({ json: { ...results(), byReason: [] } }),
  );
  await page.route((url) => url.pathname === `/api/runs/${run.idExact}/operations`, (route) => {
    const filters = new URL(route.request().url()).searchParams;
    if (filters.has('fid')) {
      expect(filters.get('fid')).toBe(file.fid);
      expect(filters.get('reason')).toBeNull();
    }
    const after = filters.get('afterId');
    if (after) expect(after).toBe('9007199254740994');
    const first = !after && !filters.has('fid');
    return route.fulfill({ json: {
      items: [first ? { ...file, idExact: '9007199254740994', fid: '[0x200000401:0x66:0x0]',
        state: 'failed', reason: 'layout_swap_failed', completionEvidence: null } : { ...file, state: reconciled ? 'completed' : 'unknown',
        reason: reconciled ? null : 'migration_reconcile_pending',
        completionEvidence: reconciled ? evidence : null }],
      nextCursor: first ? '9007199254740994' : null,
    } });
  });
  await page.goto('/console/#/policies');
  await page.getByRole('link', { name: '执行记录', exact: true }).click();
  await page.getByLabel('策略名称或修订版本').fill('执行时');
  const firstPageResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/runs' && url.searchParams.get('policyName') === '执行时';
  });
  await page.getByRole('button', { name: '查询', exact: true }).click();
  await firstPageResponse;

  // 下一页 → 上一页：页码与行内容回到第 1 页，每一步只发一次列表请求。
  const firstPageReads = listQueries;
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.locator('.ant-pagination-item-active').filter({ hasText: '2' })).toBeVisible();
  await expect(page.getByRole('cell', { name: '401', exact: true })).toBeVisible();
  await expectSettledCount(() => listQueries, firstPageReads + 1);

  const secondPageReads = listQueries;
  await page.getByRole('button', { name: '上一页' }).click();
  await expect(page.locator('.ant-pagination-item-active').filter({ hasText: '1' })).toBeVisible();
  await expect(page.getByRole('cell', { name: `${run.idExact}`, exact: true })).toBeVisible();
  const pendingRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: run.idExact, exact: true }) });
  await expect(pendingRow).toContainText('已停止安排新迁移');
  await expect(pendingRow.getByText('失败 1 个', { exact: true })).toBeVisible();
  await expect(pendingRow.getByText('结果待确认 1 个', { exact: true })).toBeVisible();
  await expect(pendingRow.getByText('处理中', { exact: false })).toHaveCount(0);
  await expect(page.getByRole('cell', { name: '401', exact: true })).toHaveCount(0);
  // 回退只补一次首页请求（不是重复请求首页）+ 不带 beforeId。
  await expectSettledCount(() => listQueries, secondPageReads + 1);
  expect(listRequests.at(-1)?.get('page')).toBe('1');

  // 回到第 2 页，供「页头刷新回第 1 页」的断言使用。
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.getByRole('cell', { name: '401', exact: true })).toBeVisible();

  // 页头「刷新」是唯一刷新入口：一次同时取统计与列表，列表回到第 1 页。
  await expect(page.getByRole('button', { name: '刷新', exact: true })).toHaveCount(1);
  // 刷新已合并到页头单入口，列表底部不再有第二个「刷新列表」。
  await expect(page.getByRole('button', { name: '刷新列表' })).toHaveCount(0);
  const summaryReads = summaryQueries;
  const listReads = listQueries;
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(page.getByRole('cell', { name: `${run.idExact}`, exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: '401', exact: true })).toHaveCount(0);
  await expect(page.locator('.ant-pagination-item-active').filter({ hasText: '1' })).toBeVisible();
  await expectSettledCount(() => summaryQueries, summaryReads + 1);
  await expectSettledCount(() => listQueries, listReads + 1);
  // 任务 37：页标题 / 统计条 / toolbar / 表格左边缘同一条 16px 基线。
  const [runsTitleBox, runsStatsBox, runsToolbarBox, runsTableBox] = await Promise.all([
    page.locator('.ant-page-header-heading-title').boundingBox(),
    page.locator('.rbh-stat-inline').boundingBox(),
    page.locator('.rbh-runs-table .ant-pro-table-list-toolbar').boundingBox(),
    page.locator('.rbh-runs-table .ant-table').first().boundingBox(),
  ]);
  for (const box of [runsTitleBox, runsStatsBox, runsToolbarBox, runsTableBox]) expect(box).not.toBeNull();
  expect(runsStatsBox!.x).toBe(runsTitleBox!.x);
  expect(runsToolbarBox!.x).toBe(runsTitleBox!.x);
  expect(runsTableBox!.x).toBe(runsTitleBox!.x);

  const listReadsBeforeOpen = listQueries;
  await expect(page.getByRole('columnheader', { name: '操作', exact: true })).toBeVisible();
  const idCell = pendingRow.getByRole('cell', { name: run.idExact, exact: true });
  await expect(idCell.getByRole('link')).toHaveCount(0);
  const listUrl = page.url();
  await idCell.click();
  await expect(page).toHaveURL(listUrl);
  await pendingRow.getByRole('link', { name: /^运行 .+ 详情$/ }).click();
  // 运行详情不再是整页：列表之上打开 1000 抽屉，URL 落到 /runs/<id> 并保留列表筛选（policyName）。
  const detail = drawerTitle(page, `运行 #${run.idExact}`);
  await expect(detail).toBeVisible();
  // LISA 头部：运行图标 + 唯一标题 + 策略名副标题（fixture 无 startedAt，不拼假时间）。
  const detailHeader = detail.locator('.rbh-drawer-detail-header');
  await expect(detailHeader.locator('.rbh-drawer-detail-icon')).toHaveCount(1);
  await expect(detailHeader.getByRole('heading', { name: `运行 #${run.idExact}`, exact: true })).toHaveCount(1);
  await expect(detailHeader.locator('.rbh-drawer-detail-title')).toHaveText(`运行 #${run.idExact}`);
  await expect(detailHeader.locator('.rbh-drawer-detail-subtitle')).toHaveText('执行时的策略');
  // 任务 38：详情头部只有关闭按钮，没有任何操作按钮或链接；运行控制在「执行总览」内容里。
  await expect(detailHeader.getByRole('button')).toHaveCount(1);
  await expect(detailHeader.getByRole('button', { name: '关闭抽屉' })).toBeVisible();
  await expect(detailHeader.getByRole('link')).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`#/runs/${run.idExact}\\?policyName=`));
  // 任务 37：运行详情内容浅灰底 + 单白卡；分区标题距抽屉边界约 32px，卡片只留 1px 分隔线。
  const runContent = detail.locator('.rbh-drawer-detail-content');
  await expect(detail.locator('.rbh-drawer-detail-body'))
    .toHaveCSS('background-color', 'rgb(247, 247, 247)');
  await expect(runContent).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  const runInfoCard = runContent.locator('.ant-card.rbh-card').first();
  await expect(runInfoCard).toHaveCSS('border-top-width', '0px');
  await expect(runInfoCard.locator('.ant-card-head')).toHaveCSS('border-bottom-width', '1px');
  // 两个矩形在同一次页面执行中读取，避免 Drawer 动画推进导致跨帧坐标不可比。
  await expect.poll(() => runInfoCard.locator('.ant-card-head-title').first().evaluate((title) => {
    const drawer = title.closest('[role="dialog"]');
    if (!drawer) return Infinity;
    return Math.abs(title.getBoundingClientRect().x - drawer.getBoundingClientRect().x - 32);
  })).toBeLessThanOrEqual(2);
  // 列表与详情路由复用同一实例：打开详情不重取列表。
  await expectSettledCount(() => listQueries, listReadsBeforeOpen);
  await expect(detail.locator('.rbh-detail-meta').getByText('已停止安排新迁移', { exact: true })).toBeVisible();
  await expect(detail.getByText('还有 1 个文件的结果待确认')).toBeVisible();
  await expect(detail.getByRole('link', { name: '执行时的策略 · 修订 3' }))
    .toHaveAttribute('href', '#/policies/42/revisions/3');
  const logicalSize = detail.getByText('8 PiB', { exact: true });
  await expect(logicalSize).toBeVisible();
  await logicalSize.focus();
  await expect(page.getByRole('tooltip')).toHaveText('9,007,199,254,740,993 B');
  await expect(runContent.getByRole('heading', { level: 2 })).toHaveText(['本轮结果', '评估结果', '文件处理', '运行时间线']);
  const runMetadata = runContent.locator('.ant-descriptions')
    .filter({ has: page.getByRole('heading', { name: '运行信息', exact: true }) });
  for (const [label, value] of [['执行模式', '实际迁移'], ['触发来源', '手动触发'], ['策略模式', '持续运行']]) {
    await expect(runInfoCard.getByText(label, { exact: true })).toHaveCount(0);
    await expect(runMetadata.getByRole('cell', { name: `${label} : ${value}`, exact: true })).toBeVisible();
  }
  await expect(runInfoCard.getByText('已迁移 0 个', { exact: true })).toBeVisible();
  await expect(runInfoCard.getByText('结果待确认 1 个', { exact: true })).toBeVisible();
  await expect(runContent.getByText('链接位于范围外')).toBeVisible();
  await expect.poll(() => detail.getByRole('tabpanel', { name: '执行总览' })
    .evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expect(runContent.getByText('已有 2 个文件的处理记录。')).toBeVisible();
  await expect(runContent.getByText('符合迁移规则的文件数', { exact: true }).locator('..')).toHaveText('符合迁移规则的文件数1');
  await expect(runContent.getByText('迁移前会再次检查文件是否仍符合条件。', { exact: false })).toBeVisible();
  await expect(runContent.getByRole('progressbar')).toHaveCount(0);
  await detail.getByRole('button', { name: '查看逐文件明细' }).click();
  await expect(page).toHaveURL(new RegExp(`#/runs/${run.idExact}\\?policyName=.*tab=operations`));
  // 任务 38：逐文件明细表操作列前移到第二列，与 FID 列一起冻结。
  const operationTable = detail.locator('.console-table .ant-table');
  await expect(operationTable.getByRole('columnheader')).toHaveText([
    'FID / 文件系统', '操作', '处理方式', '处理结果', '检查时记录的路径', '原因', '文件大小',
  ]);
  const operationFixedHeaders = operationTable.locator('.ant-table-thead .ant-table-cell-fix-left');
  await expect(operationFixedHeaders).toHaveCount(2);
  await expect(operationFixedHeaders.nth(0)).toContainText('FID / 文件系统');
  await expect(operationFixedHeaders.nth(1)).toHaveText('操作');
  await detail.getByLabel('文件 FID').fill(file.fid);
  await detail.getByRole('button', { name: '查询', exact: true }).click();
  await expect(detail.getByRole('row').filter({ hasText: file.fid })).toContainText('结果待确认');
  await expect(detail.getByText('正在确认迁移结果', { exact: true })).toBeVisible();

  await page.reload();
  await expect(detail).toBeVisible();
  await expect(detail.getByRole('tab', { name: '逐文件明细' })).toHaveAttribute('aria-selected', 'true');
  await expect(detail.getByLabel('文件 FID')).toHaveValue(file.fid);
  await detail.getByRole('tab', { name: '执行总览' }).click();
  await expect(page).toHaveURL(/[?&]fid=/);
  await detail.getByRole('button', { name: '查看异常明细' }).click();
  await expect(detail.getByRole('tab', { name: '异常明细' })).toHaveAttribute('aria-selected', 'true');
  await expect(detail.getByLabel('文件 FID')).toHaveValue('');
  await expect(page).toHaveURL(new RegExp(`#/runs/${run.idExact}\\?policyName=[^&]+&tab=exceptions$`));
  await detail.getByRole('tab', { name: '逐文件明细' }).click();
  await detail.getByRole('button', { name: '下一页' }).click();
  await expect(detail.getByRole('row').filter({ hasText: file.fid })).toContainText('结果待确认');
  const initialReads = runQueries;
  reconciled = true;
  failMetadata = true;
  // 页头「刷新」是列表页唯一的刷新入口（点在抽屉外会关抽屉）；
  // 运行自身的刷新由抽屉标题行的「刷新运行」承担，且保持在当前分页。
  await detail.getByRole('button', { name: '刷新运行' }).click();
  await expect(detail.getByText('刷新运行状态失败')).toBeVisible();
  await expect(detail.getByRole('row').filter({ hasText: file.fid })).toContainText('已迁移');
  await expect(detail.getByText('第 2 页')).toBeVisible();
  failMetadata = false;
  await detail.getByRole('button', { name: '刷新运行' }).click();
  await expect(detail.getByRole('row').filter({ hasText: file.fid })).toContainText('已迁移');
  await expect(detail.getByText('第 2 页')).toBeVisible();
  expect(runQueries).toBeGreaterThan(initialReads);
  await expect(detail.getByText('还有 1 个文件的结果待确认')).toHaveCount(0);
  await detail.getByRole('button', { name: '查看文件结果' }).click();
  const details = page.getByRole('dialog', { name: '文件结果' });
  await expect(details).toContainText('计划目标池');
  await expect(details).toContainText('核实时所在池');
  await expect(details).toContainText('8、9');
  await details.press('Escape');
  await detail.getByRole('tab', { name: '执行总览' }).click();
  await expect(detail.locator('.rbh-detail-meta').getByText('已结束', { exact: true })).toBeVisible();
  await expect(detail.locator('.ant-timeline').getByText('已停止安排新迁移', { exact: true })).toBeVisible();

  const listReadsBeforeClose = listQueries;
  await detail.getByRole('button', { name: '关闭抽屉' }).click();
  await expect(detail).toHaveCount(0);
  // 关闭只剔除抽屉自己的 query，列表筛选完整回到打开前的地址。
  await expect.poll(() => page.url()).toBe(listUrl);
  // 关闭详情统一补偿一次列表刷新（页头刷新之外不重复），稳定窗口内不得再有迟到请求。
  await expectSettledCount(() => listQueries, listReadsBeforeClose + 1);
});

test('a preview run shows evaluation without dispatch on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.route(/\/api\/runs(?:\?|$)/, (route) => route.fulfill({
    json: { items: [], nextCursor: null },
  }));
  await page.route('**/api/runs/summary', (route) => route.fulfill({ json: {
    total: 0, queued: 0, running: 0, paused: 0, ended: 0, exceptionRuns: 0,
    completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
  } }));
  await page.route('**/api/runs/502', (route) => route.fulfill({ json: {
    ...run, idExact: '502', state: 'previewed', activationMode: 'preview', hasPendingOperations: false,
    startedAt: '2026-11-28T06:16:00Z', finishedAt: '2026-11-28T06:16:00Z',
    operationResults: { matchedCount: 0, pendingCount: 0, completedLogicalBytes: '0', byState: {} },
    directoryScope: { excludedByReason: { link_outside_scope: 3 }, deferredByReason: { incomplete_link_evidence: 1 } },
  } }));
  await page.route('**/api/runs/502/telemetry', (route) => route.fulfill({ json: { controls: [], completions: [] } }));

  await page.goto('/console/#/runs/502');
  const detail = drawerTitle(page, '运行 #502');
  await expect(detail.getByText('评估完成，未移动文件。', { exact: false })).toBeVisible();
  await expect(detail.getByRole('heading', { name: '评估结果' })).toBeVisible();
  await expect(detail.getByText('符合迁移规则的文件数')).toBeVisible();
  await expect(detail.getByText('已确认不符合目录范围（文件数）', { exact: true })).toBeVisible();
  await expect(detail.getByText('暂无法确认是否符合目录范围（文件数）', { exact: true })).toBeVisible();
  await expect(detail.getByRole('progressbar')).toHaveCount(0);
  await expect(detail.getByRole('heading', { name: '文件处理' })).toHaveCount(0);
  const panel = detail.getByRole('tabpanel', { name: '执行总览' });
  expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});

test('an enforced run deferred before evaluation reports zero operations', async ({ page }) => {
  await page.route(/\/api\/runs(?:\?|$)/, (route) => route.fulfill({ json: { items: [], nextCursor: null } }));
  await page.route('**/api/runs/503', (route) => route.fulfill({ json: {
    ...run, idExact: '503', state: 'deferred', triggerSource: 'scheduled', candidateCount: null,
    estimatedBytesExact: null, reason: 'source_pool_below_high_watermark', hasPendingOperations: false,
    operationResults: { matchedCount: 0, pendingCount: 0, completedLogicalBytes: '0', byState: {} },
  } }));
  await page.route('**/api/runs/503/telemetry', (route) => route.fulfill({ json: { controls: [], completions: [] } }));

  await page.goto('/console/#/runs/503');
  const detail = drawerTitle(page, '运行 #503');
  await expect(detail.getByText('源池使用率还没达到启动阈值，本轮暂缓。')).toBeVisible();
  await expect(detail.getByText('本轮没有评估结果。')).toBeVisible();
  await expect(detail.getByText('已迁移 0 个', { exact: true })).toBeVisible();
  await expect(detail.getByText('还没有文件处理记录。')).toBeVisible();
});

test('clicking a run row opens the detail drawer once and keeps inline links intact', async ({ page }) => {
  const wideId = '18446744073709551615';
  const second = { ...run, idExact: '401', policyIdExact: '43', revisionExact: '1', policyName: '第二条策略',
    state: 'running', isPoolMigration: false, reason: 'filesystem_hsm_outstanding_limit' };
  const detailReads: string[] = [];
  await page.route('**/api/runs/summary', (route) => route.fulfill({ json: {
    total: 0, queued: 0, running: 0, paused: 0, ended: 0,
    exceptionRuns: 0, completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
  } }));
  const listRequests: URLSearchParams[] = [];
  await page.route(/\/api\/runs(?:\?|$)/, (route) => {
    listRequests.push(new URL(route.request().url()).searchParams);
    return route.fulfill({ json: { items: [{ ...run, idExact: wideId, revisionExact: wideId, policyName: 'a'.repeat(253) }, second], nextCursor: null } });
  });
  await page.route((url) => url.pathname !== '/api/runs/summary' && /^\/api\/runs\/[^/]+$/.test(url.pathname), (route) => {
    const id = new URL(route.request().url()).pathname.split('/').pop()!;
    detailReads.push(id);
    const source = id === second.idExact ? second : run;
    return route.fulfill({ json: { ...source, idExact: id, hasPendingOperations: false, operationResults: {
      matchedCount: 0, pendingCount: 0, completedLogicalBytes: '0', byState: {},
    } } });
  });
  await page.route(`**/api/runs/${wideId}/operations/summary`, (route) => route.fulfill({ json: {
    matchedCount: 0, pendingCount: 0, completedLogicalBytes: '0', byState: {}, byReason: [],
  } }));
  await page.route(`**/api/runs/${wideId}/operations`, (route) => route.fulfill({ json: { items: [], nextCursor: null } }));
  // 行内策略链接会离开执行记录页；这里只 mock 404，避免打到真实后端。
  await page.route('**/api/policies/43/revisions/1', (route) => route.fulfill({ status: 404, json: { error: '未模拟' } }));
  await page.route('**/api/policies/43', (route) => route.fulfill({ status: 404, json: { error: '未模拟' } }));

  await page.goto('/console/#/runs?policyName=执行时');
  const panel = page.locator('.rbh-runs-table-plain');
  const row = (id: string) => panel.getByRole('row').filter({ has: page.getByRole('cell', { name: id, exact: true }) });
  const first = row(wideId);
  await expect(row(second.idExact)).toContainText('等待其他 Lustre 操作完成');
  await expect(first).toHaveCSS('cursor', 'pointer');
  await expect(first.getByRole('cell').first()).toHaveCSS('cursor', 'text');
  await expect(first.getByRole('link', { name: `运行 ${wideId} 详情`, exact: true })).toHaveText('详情');
  const firstRevision = first.getByRole('link', { name: /a{253}/ });
  const secondRevision = row(second.idExact).getByRole('link', { name: '第二条策略 · 修订 1', exact: true });
  const revisionTooltip = page.getByRole('tooltip').filter({ hasText: '点击查看修订版策略详情' });
  const filteredUrl = page.url();
  await secondRevision.hover();
  await expect(revisionTooltip).toBeVisible();
  await revisionTooltip.click();
  await expect(page).toHaveURL(filteredUrl);
  expect(detailReads).toEqual([]);
  await page.mouse.move(0, 0);
  await expect(revisionTooltip).toBeHidden();
  for (const width of [320, 390, 576, 600, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    for (const id of [wideId, second.idExact]) {
      const action = row(id).getByRole('link', { name: `运行 ${id} 详情`, exact: true });
      await expect(action).toHaveText('详情');
      await expect.poll(() => action.evaluate((el) => {
        const table = el.closest('.ant-table-content')!;
        const container = table.getBoundingClientRect();
        const link = el.getBoundingClientRect();
        return table.scrollLeft === 0
          && link.width > 0
          && link.left >= container.left && link.right <= container.left + table.clientWidth
          && link.left >= 0 && link.right <= document.documentElement.clientWidth
          && link.top >= 0 && link.bottom <= document.documentElement.clientHeight;
      })).toBe(true);
      await expect.poll(() => action.evaluate((el) => {
        const link = el.getBoundingClientRect();
        const hit = document.elementFromPoint(link.left + link.width / 2, link.top + link.height / 2);
        return hit === el || el.contains(hit);
      })).toBe(true);
    }
    const idCell = first.getByRole('cell').first();
    await expect.poll(() => idCell.evaluate((cell) => {
      const value = cell.querySelector('span');
      if (!value) return false;
      const valueRect = value.getBoundingClientRect();
      const cellRect = cell.getBoundingClientRect();
      const policyRect = cell.nextElementSibling?.getBoundingClientRect();
      return valueRect.right <= cellRect.right + 1
        && cell.scrollWidth <= cell.clientWidth + 1
        && (!policyRect || valueRect.right <= policyRect.left + 1);
    })).toBe(true);
    await expect.poll(() => firstRevision.evaluate((link) => {
      const nodes = document.createTreeWalker(link, NodeFilter.SHOW_TEXT);
      while (nodes.nextNode()) {
        const { currentNode } = nodes;
        const revision = currentNode.textContent!.indexOf('修订');
        if (revision < 0) continue;
        const range = document.createRange();
        range.setStart(currentNode, revision);
        range.setEnd(currentNode, currentNode.textContent!.length);
        const visible = link.getBoundingClientRect();
        const scrollport = link.closest('.ant-table-content')!.getBoundingClientRect();
        const lines = Array.from(range.getClientRects());
        return lines.length > 0 && lines.every(({ left, right, top, bottom }) =>
          left >= Math.max(visible.left, scrollport.left) - 1
          && right <= Math.min(visible.right, scrollport.right) + 1
          && top >= visible.top - 1 && bottom <= visible.bottom + 1);
      }
      return false;
    })).toBe(true);
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await secondRevision.focus();
  await expect(revisionTooltip).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(revisionTooltip).toBeHidden();
  await expect(secondRevision).toBeFocused();
  await first.hover();
  await expect(first.getByRole('cell').first()).toHaveCSS('background-color', 'rgb(250, 250, 250)');

  // 统计条：6 槽位栅格，语义色只用于图标，数字统一主色。
  const stats = page.locator('.rbh-stat-inline');
  await expect(stats).toHaveCSS('display', 'grid');
  const statColumns = await stats.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' '));
  expect(statColumns).toHaveLength(6);
  const statSlot = await stats.locator('.rbh-stat-inline-button').first().evaluate((el) => el.getBoundingClientRect().width);
  expect(Math.abs(statSlot - parseFloat(statColumns[0]))).toBeLessThan(1);
  await expect(stats.locator('.ant-statistic-content').first()).toHaveCSS('color', 'rgb(42, 104, 191)');
  await expect(stats.locator('.rbh-stat-icon-warning')).toHaveCSS('color', 'rgb(242, 175, 0)');

  // 筛选两态改列头：原来的「运行状态 / 执行模式」两个下拉不再渲染；
  // 刷新入口在「查询」右侧，全页唯一。
  await expect(page.getByRole('combobox', { name: '运行状态' })).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: '执行模式' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '刷新', exact: true })).toHaveCount(1);
  const [queryBox, refreshBox] = await Promise.all([
    page.getByRole('button', { name: '查询', exact: true }).boundingBox(),
    page.getByRole('button', { name: '刷新', exact: true }).boundingBox(),
  ]);
  expect(queryBox).not.toBeNull();
  expect(refreshBox).not.toBeNull();
  expect(queryBox!.x).toBeLessThan(refreshBox!.x);

  // 列头「运行状态」筛选写回 URL 并交给服务端过滤（本地 onFilter 不删行）。
  const filterByHeader = async (column: string, option: string) => {
    await page.getByRole('columnheader', { name: column }).locator('.ant-table-filter-trigger').click();
    const dropdown = page.locator('.ant-table-filter-dropdown:visible');
    await dropdown.getByText(option, { exact: true }).click();
    await dropdown.getByRole('button', { name: '确定' }).click();
  };
  await filterByHeader('运行状态', '已结束');
  await expect(page).toHaveURL(/runState=finished/);
  await expect.poll(() => listRequests.at(-1)?.get('state')).toBe('finished');
  // 列头「触发 / 模式」同理：activationMode 写回 URL，与已有 state 并存。
  await filterByHeader('触发 / 模式', '实际迁移或执行');
  await expect(page).toHaveURL(/activationMode=enforced/);
  await expect(page).toHaveURL(/runState=finished/);
  await expect.poll(() => listRequests.at(-1)?.get('activationMode')).toBe('enforced');
  await expect.poll(() => listRequests.at(-1)?.get('state')).toBe('finished');

  // 点非链接单元格（运行状态列）→ 整行打开 850 抽屉，URL 带 id 并保留列表筛选。
  await first.getByRole('cell', { name: '已结束', exact: true }).click();
  const detail = drawerTitle(page, `运行 #${wideId}`);
  await expect(detail).toBeVisible();
  // LISA 头部：运行图标 + 唯一标题 + 策略名副标题（fixture 无 startedAt，不拼假时间）。
  const detailHeader = detail.locator('.rbh-drawer-detail-header');
  await expect(detailHeader.locator('.rbh-drawer-detail-icon')).toHaveCount(1);
  await expect(detailHeader.getByRole('heading', { name: `运行 #${wideId}`, exact: true })).toHaveCount(1);
  await expect(detailHeader.locator('.rbh-drawer-detail-title')).toHaveText(`运行 #${wideId}`);
  await expect(detailHeader.locator('.rbh-drawer-detail-subtitle')).toHaveText('执行时的策略');
  await expect.poll(() => detailReads.length).toBe(1);
  const target = await page.evaluate(() => window.location.hash);
  expect(target.startsWith(`#/runs/${wideId}?`)).toBe(true);
  expect(new URLSearchParams(target.split('?')[1]).get('policyName')).toBe('执行时');
  await expect.poll(() => detailReads.length).toBe(1);

  await detail.getByRole('button', { name: '关闭抽屉' }).click();
  await expect(detail).toHaveCount(0);

  // 点行内策略链接：由链接自己的导航生效，整行 handler 不得再补一次运行详情导航。
  await secondRevision.click();
  await expect(page).toHaveURL(/#\/policies\/43\/revisions\/1/);
  expect(detailReads).toEqual([wideId]);
});

test.describe('run history on a touch device', () => {
  const { deviceScaleFactor, isMobile, hasTouch, userAgent } = devices['Pixel 7'];
  test.use({ viewport: { width: 320, height: 844 }, deviceScaleFactor, isMobile, hasTouch, userAgent });

  test('shows a truncated policy name without navigating to its revision', async ({ page }) => {
    const policyName = 'a'.repeat(253);
    await page.route('**/api/runs/summary', route => route.fulfill({ json: {
      total: 2, queued: 0, running: 0, paused: 0, ended: 2, exceptionRuns: 0,
      completedObjects: 0, failedObjects: 0, completedLogicalBytes: '0',
    } }));
    await page.route(/\/api\/runs(?:\?|$)/, route => route.fulfill({ json: {
      items: [{ ...run, policyName }, { ...run, idExact: '401', policyName: 'short' }], total: '2', nextCursor: null,
    } }));
    await page.route('**/api/policies/42/revisions/3', route => route.fulfill({ status: 404, json: { error: '未模拟' } }));
    await page.goto('/console/#/runs');

    const preview = page.getByRole('button', { name: '查看策略全名', exact: true });
    await expect(preview).toHaveCount(1);
    await preview.tap();
    const popover = page.getByRole('tooltip').filter({ hasText: policyName });
    await expect(popover).toBeVisible();
    await expect(popover).toBeInViewport({ ratio: 1 });
    await expect(page).toHaveURL(/#\/runs$/);
    await preview.tap();
    await expect(popover).toBeHidden();
    await page.getByRole('link', { name: `${policyName} · 修订 3`, exact: true }).tap();
    await expect(page).toHaveURL(/#\/policies\/42\/revisions\/3$/);
  });
});

test('runs page and active run controls omit operator approval UI while keeping pause, resume, and cancel', async ({ page }) => {
  let state = 'running';
  const controls: string[] = [];
  await page.route(/\/api\/runs\/summary(?:\?|$)/, (route) => route.fulfill({
    json: {
      total: 3, queued: 0, running: 1, paused: 1, ended: 1, exceptionRuns: 0,
      completedObjects: 5, failedObjects: 0, completedLastDay: 5, completedLogicalBytes: '1024',
    },
  }));
  await page.route(/\/api\/runs(?:\?|$)/, (route) => route.fulfill({
    json: { items: [{ ...run, idExact: '501', state }], nextCursor: null },
  }));
  await page.route('**/api/runs/501', (route) => route.fulfill({
    json: { ...run, idExact: '501', state, hasPendingOperations: false, operationResults: {
      matchedCount: 1, pendingCount: 0, completedLogicalBytes: '1024', byState: { completed: 1 },
    } },
  }));
  await page.route('**/api/runs/501/telemetry', (route) => route.fulfill({
    json: {
      controls: controls.map((action, index) => ({ action, occurredAtMillis: 1_764_310_500_000 + index * 1_000 })),
      completions: [],
    },
  }));
  await page.route('**/api/runs/501/control', (route) => {
    const { action } = route.request().postDataJSON() as { action: string };
    controls.push(action);
    state = action === 'pause' ? 'paused' : action === 'resume' ? 'running' : 'cancelled';
    return route.fulfill({ status: 204 });
  });

  await page.goto('/console/#/runs');
  await expect(page.getByText('待审批')).toHaveCount(0);
  // LISA 版式把运行状态收进列头筛选：下拉里不得再出现「待人工审批」。
  await page.getByRole('columnheader', { name: '运行状态' }).locator('.ant-table-filter-trigger').click();
  await expect(page.locator('.ant-table-filter-dropdown:visible').getByText('待人工审批')).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.getByRole('row').filter({ has: page.getByRole('cell', { name: '501', exact: true }) }).getByRole('link', { name: /^运行 .+ 详情$/ }).click();
  // 列表行和运行详情抽屉同屏都会渲染触发来源，断言限定在抽屉里，避免与列表重名命中。
  const runDrawer = drawerTitle(page, '运行 #501');
  await expect(runDrawer.getByText('请求人')).toHaveCount(0);
  await expect(runDrawer.getByText('触发来源')).toBeVisible();
  await expect(runDrawer.getByText('手动触发')).toBeVisible();
  await expect(runDrawer.getByText('已有 1 个文件的处理记录。')).toBeVisible();
  await expect(runDrawer.getByText('符合迁移规则的文件数', { exact: true }).locator('..')).toHaveText('符合迁移规则的文件数105');
  await expect(runDrawer.getByRole('progressbar')).toHaveCount(0);
  await expect(runDrawer.getByText('本次批准人')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '批准本次运行' })).toHaveCount(0);
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  await page.getByRole('dialog', { name: '暂停' }).getByRole('button', { name: '暂停', exact: true }).click();
  await expect(page.getByRole('button', { name: '恢复', exact: true })).toBeVisible();
  const timeline = runDrawer.locator('.ant-card').filter({ has: page.getByRole('heading', { name: '运行时间线' }) });
  await expect(timeline.getByText('操作员暂停', { exact: true })).toBeVisible();
  await expect(page.getByText('操作员暂停（', { exact: false })).toHaveCount(0);
  await page.getByRole('button', { name: '恢复', exact: true }).click();
  await page.getByRole('dialog', { name: '恢复' }).getByRole('button', { name: '恢复', exact: true }).click();
  await expect(page.getByRole('button', { name: '暂停', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '取消本轮', exact: true }).click();
  await page.getByRole('dialog', { name: '取消本轮' }).getByRole('button', { name: '取消本轮', exact: true }).click();
  await expect(page.getByRole('button', { name: '取消本轮', exact: true })).toHaveCount(0);
  expect(controls).toEqual(['pause', 'resume', 'cancel']);
});

test('current policy run link uses the run ID when it differs from the policy ID', async ({ page }) => {
  const policy = {
    id: 42, idExact: '42', revisionExact: '7',
    definition: { metadata: { name: 'current-run-link' }, spec: {
      enabled: false, target: { filesystem: 'lab-a' }, trigger: { type: 'manual' }, rules: { entries: [] },
    } },
    latestRun: { id: '501', revision: '7', state: 'finished', startedAt: null, triggerSource: 'manual' },
  };
  await page.route('**/api/policies?*', route => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems', route => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems/management', route => route.fulfill({ json: {
    resources: [], availableMounts: [], canCreateMount: false,
  } }));
  await page.route(/\/api\/policies\/42(?:\?|$)/, route => route.fulfill({ json: policy }));
  await page.route(/\/api\/runs\/summary(?:\?|$)/, route => route.fulfill({ json: {
    total: 1, completedObjects: 0, completedLogicalBytes: '0',
  } }));
  await page.goto('/console/#/policies/42');
  const current = drawerTitle(page, 'current-run-link');
  await expect(current.getByRole('link', { name: '查看记录', exact: true })).toHaveAttribute('href', '#/runs/501');
  await expect(page).toHaveURL(/#\/policies\/42$/);
});

test('the built console reads a recorded run and file evidence from the daemon', { tag: '@daemon' }, async ({ page, request }) => {
  test.skip(process.env.RBH_CONSOLE_RUN_HISTORY_TEST !== '1', 'requires the isolated MariaDB run history fixture');
  const response = await request.get('/api/runs?policyName=history-files-&limit=1');
  expect(response.ok()).toBe(true);
  const { items: [record] } = await response.json() as {
    items: { idExact: string; policyIdExact: string; policyName: string; revisionExact: string }[];
  };
  expect(record).toBeDefined();

  await page.goto(`/console/#/runs?policyId=${record.policyIdExact}`);
  await page.getByRole('row').filter({ has: page.getByRole('cell', { name: record.idExact, exact: true }) }).getByRole('link', { name: /^运行 .+ 详情$/ }).click();
  const detail = drawerTitle(page, `运行 #${record.idExact}`);
  await expect(detail).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#/runs/${record.idExact}\\?policyId=${record.policyIdExact}`));
  const revisionLink = detail.getByRole('link', { name: `${record.policyName} · 修订 ${record.revisionExact}` });
  await expect(revisionLink).toBeVisible();
  await detail.getByRole('tab', { name: '逐文件明细' }).click();
  await detail.getByRole('button', { name: '下一页' }).click();
  await expect(detail.getByText('第 2 页')).toBeVisible();
  await detail.getByLabel('文件 FID').fill('0x200000401:0x66:0x0');
  await detail.getByLabel('原因码包含').fill('layout_swap');
  await detail.getByRole('button', { name: '查询', exact: true }).click();
  await expect(detail.getByRole('row').filter({ hasText: '[0x200000401:0x66:0x0]' })).toContainText('失败');
  await expect(detail.getByText('第 1 页')).toBeVisible();
  await page.reload();
  await expect(detail).toBeVisible();
  await expect(detail.getByLabel('原因码包含')).toHaveValue('layout_swap');
  await detail.getByRole('button', { name: '重置筛选' }).click();
  await detail.getByRole('row').filter({ hasText: '[0x200000401:0x1:0x0]' })
    .getByRole('button', { name: '查看文件结果' }).click();
  const drawer = page.getByRole('dialog', { name: '文件结果' });
  await expect(drawer).toContainText('计划源池');
  await expect(drawer).toContainText('hot');
  await expect(drawer).toContainText('8、9');
  await drawer.press('Escape');

  await detail.getByRole('tab', { name: '异常明细' }).click();
  await expect(detail.getByRole('row').filter({ hasText: '[0x200000401:0x66:0x0]' })).toContainText('失败');
  await expect(detail.getByRole('row').filter({ hasText: '[0x200000401:0x1:0x0]' })).toHaveCount(0);
  const reasonSummary = detail.getByRole('table').filter({
    has: page.getByRole('columnheader', { name: '操作数', exact: true }),
  });
  const reason = reasonSummary.getByRole('row').filter({
    has: page.getByRole('cell', { name: 'layout_swap_failed', exact: true }),
  });
  await expect(reason.getByRole('cell', { name: '1', exact: true })).toBeVisible();
  await detail.getByLabel('原因码包含').fill('layout_swap');
  await detail.getByRole('button', { name: '查询', exact: true }).click();
  const anomalyDownload = page.waitForEvent('download');
  await detail.getByRole('link', { name: '导出异常报告' }).click();
  const anomalies = await anomalyDownload;
  expect(anomalies.suggestedFilename()).toBe(`run-${record.idExact}-exceptions.json`);
  const anomalyReport = JSON.parse(await readFile(await anomalies.path(), 'utf8'));
  expect(anomalyReport.scope.filters).toMatchObject({ exceptionsOnly: true, reasonContains: 'layout_swap' });
  expect(anomalyReport.operations).toHaveLength(1);
  expect(anomalyReport.operations[0]).toMatchObject({ fid: '[0x200000401:0x66:0x0]', state: 'failed', finishedAt: null });
  await detail.getByRole('tab', { name: '报告', exact: true }).click();
  await expect(detail.getByText('原因包含「layout_swap」')).toHaveCount(2);
  await expect(detail.getByRole('link', { name: '导出运行报告' }))
    .toHaveAttribute('href', `/api/runs/${record.idExact}/reports/run?reason=layout_swap`);
  await expect(detail.getByRole('cell', { name: '文件结果数 : 1', exact: true })).toHaveCount(2);
  await detail.getByRole('tab', { name: '异常明细' }).click();
  await detail.getByRole('button', { name: '重置筛选' }).click();

  await detail.getByRole('tab', { name: '报告', exact: true }).click();
  const totalSize = detail.getByText('816 PiB', { exact: true });
  await expect(totalSize).toBeVisible();
  await totalSize.focus();
  await expect(page.getByRole('tooltip')).toHaveText('918,734,323,983,581,286 B');
  const fullDownload = page.waitForEvent('download');
  await detail.getByRole('link', { name: '导出运行报告' }).click();
  const full = await fullDownload;
  expect(full.suggestedFilename()).toBe(`run-${record.idExact}.json`);
  const report = JSON.parse(await readFile(await full.path(), 'utf8'));
  expect(report.operationResults).toMatchObject({ matchedCount: 103, pendingCount: 0, completedLogicalBytes: '918734323983581286' });
  expect(report.policyRevision.definition.metadata.name).toBe(record.policyName);
  expect(report.operations).toHaveLength(103);
  expect(new Set(report.operations.map((operation: { filesystem: string }) => operation.filesystem)))
    .toEqual(new Set([report.policyRevision.definition.spec.target.filesystem]));
  expect(report.operations.at(-1).completionEvidence).toEqual(evidence);
  await revisionLink.click();
  const revision = drawerTitle(page, record.policyName);
  await expect(revision).toBeVisible();
  await revision.getByRole('link', { name: '查看当前修订' }).click();
  const current = drawerTitle(page, `${record.policyName}-current`);
  await expect(current).toBeVisible();
  await expect(current.getByRole('link', { name: '查看记录', exact: true }))
    .toHaveAttribute('href', `#/runs/${record.idExact}`);
});

test('closing a run opened from the second page keeps the page number', async ({ page }) => {
  const second = { ...run, idExact: '701', policyName: '第二页策略' };
  const listRequests: URLSearchParams[] = [];
  await page.route(/\/api\/runs\/summary(?:\?|$)/, (route) => route.fulfill({ json: {
    total: 2, queued: 0, running: 0, paused: 0, ended: 2, exceptionRuns: 0,
    completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
  } }));
  await page.route(/\/api\/runs(?:\?|$)/, (route) => {
    const filters = new URL(route.request().url()).searchParams;
    listRequests.push(filters);
    return route.fulfill({ json: filters.get('page') === '2'
      ? { items: [second], total: '11', nextCursor: null }
      : { items: [run], total: '11', nextCursor: null } });
  });
  await page.route(`**/api/runs/${second.idExact}`, (route) => route.fulfill({
    json: { ...second, hasPendingOperations: false, operationResults: {
      matchedCount: 0, pendingCount: 0, completedLogicalBytes: '0', byState: {},
    } },
  }));
  await page.route(`**/api/runs/${second.idExact}/telemetry`, (route) => route.fulfill({
    json: { controls: [], completions: [] },
  }));

  await page.goto('/console/#/runs');
  await expect(page.locator('.ant-pagination-item-active').filter({ hasText: '1' })).toBeVisible();
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.locator('.ant-pagination-item-active').filter({ hasText: '2' })).toBeVisible();
  await expect(page.getByRole('cell', { name: '701', exact: true })).toBeVisible();
  const readsBeforeOpen = listRequests.length;
  const pageTwoFilters = new URLSearchParams(listRequests.at(-1)!);

  await page.getByRole('row').filter({ has: page.getByRole('cell', { name: '701', exact: true }) }).getByRole('link', { name: /^运行 .+ 详情$/ }).click();
  const detail = drawerTitle(page, '运行 #701');
  await expect(detail).toBeVisible();
  // 打开详情不重取列表。
  await expect.poll(() => listRequests.length).toBe(readsBeforeOpen);

  await detail.getByRole('button', { name: '关闭抽屉' }).click();
  await expect(detail).toHaveCount(0);
  // 关闭只补偿当前页：仍在第 2 页，且这次列表请求带的是第 2 页游标而不是回首页。
  await expect(page.locator('.ant-pagination-item-active').filter({ hasText: '2' })).toBeVisible();
  await expect(page.getByRole('cell', { name: '701', exact: true })).toBeVisible();
  await expect.poll(() => listRequests.length).toBe(readsBeforeOpen + 1);
  expect(Object.fromEntries(new URLSearchParams(listRequests.at(-1)!))).toEqual(Object.fromEntries(pageTwoFilters));
});

test('closing a paused run refreshes statistics and the list row together', async ({ page }) => {
  let state = 'running';
  const summary = () => ({
    total: 1, queued: 0, running: state === 'running' ? 1 : 0, paused: state === 'paused' ? 1 : 0,
    ended: 0, exceptionRuns: 0, completedObjects: 0, failedObjects: 0, completedLastDay: 0,
    completedLogicalBytes: '0',
  });
  await page.route(/\/api\/runs\/summary(?:\?|$)/, (route) => route.fulfill({ json: summary() }));
  await page.route(/\/api\/runs(?:\?|$)/, (route) => route.fulfill({
    json: { items: [{ ...run, idExact: '501', state }], nextCursor: null },
  }));
  await page.route('**/api/runs/501', (route) => route.fulfill({
    json: { ...run, idExact: '501', state, hasPendingOperations: false },
  }));
  await page.route('**/api/runs/501/telemetry', (route) => route.fulfill({
    json: { controls: [], completions: [] },
  }));
  await page.route('**/api/runs/501/control', (route) => {
    const { action } = route.request().postDataJSON() as { action: string };
    state = action === 'pause' ? 'paused' : action === 'resume' ? 'running' : 'cancelled';
    return route.fulfill({ status: 204 });
  });

  await page.goto('/console/#/runs');
  const stats = page.locator('.rbh-stat-inline');
  const stat = (label: string) => stats.locator('.ant-statistic')
    .filter({ hasText: label }).locator('.ant-statistic-content-value');
  await expect(stat('处理中')).toHaveText('1');
  await expect(stat('已暂停')).toHaveText('0');

  await page.getByRole('row').filter({ has: page.getByRole('cell', { name: '501', exact: true }) }).getByRole('link', { name: /^运行 .+ 详情$/ }).click();
  const detail = drawerTitle(page, '运行 #501');
  await expect(detail).toBeVisible();
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  await page.getByRole('dialog', { name: '暂停' }).getByRole('button', { name: '暂停', exact: true }).click();
  await expect(detail.getByRole('button', { name: '恢复', exact: true })).toBeVisible();

  await detail.getByRole('button', { name: '关闭抽屉' }).click();
  await expect(detail).toHaveCount(0);
  // 关闭后统计条与列表行同时对齐，而不是只有表格行变成「已暂停」。
  await expect(stat('处理中')).toHaveText('0');
  await expect(stat('已暂停')).toHaveText('1');
  await expect(page.getByRole('row').filter({ hasText: '501' })).toContainText('已暂停');
});


test('run statistics and unified search filter across cursor pages with removable toolbar tags', async ({ page }) => {
  await page.route('**/api/runs/summary', route => route.fulfill({ json: {
    total: 4, running: 1, queued: 0, paused: 1, ended: 2, exceptionRuns: 1,
    completedObjects: 0, failedObjects: 1, completedLastDay: 0, completedLogicalBytes: '0',
  } }));
  const records = [
    { ...run, idExact: '4', policyName: '冷数据归档', revisionExact: '1', state: 'finished' },
    { ...run, idExact: '3', policyName: '热数据迁移', revisionExact: '7', state: 'paused' },
    { ...run, idExact: '2', policyName: '运行中策略', revisionExact: '2', state: 'running' },
    { ...run, idExact: '1', policyName: '失败对象策略', revisionExact: '8', state: 'finished',
      operationResults: { matchedCount: 1, pendingCount: 0, completedLogicalBytes: '0', byState: { failed: 1 } } },
  ];
  const reads: string[] = [];
  await page.route(/\/api\/runs(?:\?|$)/, route => {
    const params = new URL(route.request().url()).searchParams;
    const cursor = params.get('beforeId');
    reads.push(cursor ?? 'first');
    const search = params.get('policyName')?.toLowerCase();
    const filtered = records.filter(row => {
      const group = params.get('group');
      if (group === 'running' && row.state !== 'running') return false;
      if (group === 'paused' && row.state !== 'paused') return false;
      if (group === 'ended' && ['queued', 'running', 'paused'].includes(row.state)) return false;
      if (group === 'exceptions' && !('operationResults' in row && row.operationResults.byState.failed)) return false;
      if (search && !row.policyName.toLowerCase().includes(search) && row.revisionExact !== search) return false;
      return true;
    });
    const index = (Number(params.get('page') ?? 1) - 1) * 10;
    return route.fulfill({ json: { items: filtered.slice(index, index + 10), total: String(filtered.length), nextCursor: null } });
  });
  await page.goto('/console/#/runs');
  for (const [title, icon] of [
    ['处理中', 'loading'], ['已暂停', 'pause-circle'], ['已结束', 'check-circle'], ['有失败、跳过或待确认', 'exclamation-circle'],
  ]) await expect(page.getByRole('button', { name: `筛选${title}`, exact: true }).locator(`.anticon-${icon}`)).toBeVisible();
  await expect(page.getByLabel('策略 ID', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('运行 ID', { exact: true })).toHaveCount(0);
  const beforeSearch = await page.getByLabel('策略名称或修订版本').boundingBox();
  await page.getByRole('button', { name: '筛选已暂停', exact: true }).click();
  await expect(page).toHaveURL(/runGroup=paused/);
  await expect(page.getByRole('row').filter({ hasText: '热数据迁移' })).toBeVisible();
  const tag = page.locator('.ant-pro-table-list-toolbar .ant-tag').filter({ hasText: '已暂停' });
  await expect(tag).toBeVisible();
  const afterSearch = await page.getByLabel('策略名称或修订版本').boundingBox();
  expect(Math.abs(afterSearch!.x - beforeSearch!.x)).toBeLessThanOrEqual(1);
  expect((await tag.boundingBox())!.x).toBeLessThan(afterSearch!.x);
  const selectedMetric = page.getByRole('button', { name: '筛选已暂停', exact: true });
  await expect(selectedMetric).toHaveCSS('background-color', 'rgb(247, 250, 255)');
  await expect(selectedMetric.locator('.rbh-stat-selected-badge')).toHaveText('已筛选');
  await expect(selectedMetric.locator('.rbh-stat-selected-badge .anticon-filter')).toBeVisible();
  await expect(tag).toHaveCSS('border-radius', '2px');
  await expect(tag).toHaveCSS('border-top-width', '0px');
  await expect(tag.locator('.anticon-close-circle')).toBeVisible();
  await tag.locator('.ant-tag-close-icon').click();
  await expect(page).not.toHaveURL(/runGroup=/);
  await page.getByRole('button', { name: '筛选处理中', exact: true }).press('Enter');
  await expect(page.getByRole('row').filter({ hasText: '运行中策略' })).toBeVisible();
  await page.getByRole('button', { name: '筛选处理中', exact: true }).click();
  await page.getByRole('button', { name: '筛选有失败、跳过或待确认', exact: true }).click();
  await expect(page.getByRole('row').filter({ hasText: '失败对象策略' })).toBeVisible();
  await page.getByRole('button', { name: '重置筛选', exact: true }).click();
  await page.getByLabel('策略名称或修订版本').fill('7');
  await page.getByRole('button', { name: '查询', exact: true }).click();
  await expect(page.getByRole('row').filter({ hasText: '热数据迁移' })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: '冷数据归档' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByLabel('策略名称或修订版本')).toHaveValue('7');
  await expect(page.getByRole('row').filter({ hasText: '热数据迁移' })).toBeVisible();
  expect(reads.every(cursor => cursor === 'first')).toBe(true);
});


test('policy-scoped run search preserves the fixed ID and uses one request for an empty page', async ({ page }) => {
  await page.route('**/api/runs/summary', route => route.fulfill({ json: { total: 0 } }));
  const queries: URLSearchParams[] = [];
  await page.route(/\/api\/runs(?:\?|$)/, route => {
    const params = new URL(route.request().url()).searchParams;
    queries.push(params);
    return route.fulfill({ json: { items: params.get('policyName') === 'v7' ? [{ ...run, idExact: '7', revisionExact: '7' }] : [], nextCursor: null } });
  });
  await page.goto('/console/#/runs?policyId=42');
  await expect(page.getByText('暂无执行记录', { exact: true })).toBeVisible();
  await page.getByLabel('策略名称或修订版本').fill('v7');
  await page.getByRole('button', { name: '查询', exact: true }).click();
  await expect(page.getByRole('cell', { name: '7', exact: true })).toBeVisible();
  expect(queries.at(-1)?.get('policyId')).toBe('42');
  expect(queries.at(-1)?.get('policyName')).toBe('v7');
  await expect(page).toHaveURL(/policyId=42.*policyName=v7/);
  const before = queries.length;
  await page.getByLabel('策略名称或修订版本').fill('missing');
  await page.getByRole('button', { name: '查询', exact: true }).click();
  await expect(page.getByText('没有符合筛选条件的运行', { exact: true })).toBeVisible();
  expect(queries.length - before).toBe(1);
  expect(queries.at(-1)?.get('policyId')).toBe('42');
  await page.getByRole('button', { name: '重置筛选', exact: true }).click();
  await expect(page).toHaveURL(/#\/runs\?policyId=42$/);
});

for (const scenario of [
  { group: 'running', state: 'paused', stateLabel: '已暂停', groupLabel: '处理中', row: '1', groupRow: '2' },
  { group: 'ended', state: 'running', stateLabel: '处理中', groupLabel: '已结束', row: '2', groupRow: '3' },
]) {
  test(`run group ${scenario.group} and state ${scenario.state} remain compatible in both selection orders`, async ({ page }) => {
    await page.route('**/api/runs/summary', route => route.fulfill({ json: { total: 3, running: 1, queued: 0, paused: 1, ended: 1, exceptionRuns: 0 } }));
    await page.route(/\/api\/runs(?:\?|$)/, route => {
      const params = new URL(route.request().url()).searchParams;
      const group = params.get('group');
      const rows = [{ ...run, idExact: '3', state: 'finished' }, { ...run, idExact: '2', state: 'running' }, { ...run, idExact: '1', state: 'paused' }]
        .filter(row => (!params.get('state') || row.state === params.get('state'))
          && (!group || (group === 'ended' ? !['queued', 'running', 'paused'].includes(row.state) : row.state === group)));
      return route.fulfill({ json: { items: rows, nextCursor: null } });
    });
    await page.goto(`/console/#/runs?runGroup=${scenario.group}`);
    await expect(page.getByRole('cell', { name: scenario.groupRow, exact: true })).toBeVisible();
    await page.getByRole('columnheader', { name: '运行状态' }).locator('.ant-table-filter-trigger').click();
    const dropdown = page.locator('.ant-table-filter-dropdown:visible');
    await dropdown.getByText(scenario.stateLabel, { exact: true }).click();
    await dropdown.getByRole('button', { name: '确定', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`runState=${scenario.state}`));
    await expect(page).not.toHaveURL(/runGroup=/);
    await expect(page.getByRole('cell', { name: scenario.row, exact: true })).toBeVisible();
    await expect(page.getByRole('cell', { name: scenario.groupRow, exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: new RegExp(`^筛选${scenario.groupLabel}(?:的运行)?$`) }).click();
    await expect(page).toHaveURL(new RegExp(`runGroup=${scenario.group}`));
    await expect(page).not.toHaveURL(/runState=/);
    await expect(page.getByRole('cell', { name: scenario.groupRow, exact: true })).toBeVisible();
    await expect(page.getByRole('cell', { name: scenario.row, exact: true })).toHaveCount(0);
  });
}

test('run group and state column filters clear incompatible conditions in both orders', async ({ page }) => {
  await page.route('**/api/runs/summary', route => route.fulfill({ json: { total: 2, running: 1, queued: 0, paused: 1, ended: 0, exceptionRuns: 0 } }));
  await page.route(/\/api\/runs(?:\?|$)/, route => {
    const params = new URL(route.request().url()).searchParams;
    const rows = [{ ...run, idExact: '2', state: 'running' }, { ...run, idExact: '1', state: 'paused' }]
      .filter(row => (!params.get('state') || row.state === params.get('state'))
        && (!params.get('group') || row.state === params.get('group')));
    return route.fulfill({ json: { items: rows, nextCursor: null } });
  });
  await page.goto('/console/#/runs?runGroup=paused');
  await expect(page.getByRole('cell', { name: '1', exact: true })).toBeVisible();
  await page.getByRole('columnheader', { name: '运行状态' }).locator('.ant-table-filter-trigger').click();
  const dropdown = page.locator('.ant-table-filter-dropdown:visible');
  await dropdown.getByText('处理中', { exact: true }).click();
  await dropdown.getByRole('button', { name: '确定', exact: true }).click();
  await expect(page).toHaveURL(/runState=running/);
  await expect(page).not.toHaveURL(/runGroup=/);
  await expect(page.getByRole('cell', { name: '2', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: '1', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '筛选已暂停', exact: true }).click();
  await expect(page).toHaveURL(/runGroup=paused/);
  await expect(page).not.toHaveURL(/runState=/);
  await expect(page.getByRole('cell', { name: '1', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: '2', exact: true })).toHaveCount(0);
});


test('numbered run pagination shows exact totals, jumps pages, and resets filtered pages', async ({ page }) => {
  await page.route('**/api/runs/summary', route => route.fulfill({ json: { total: 21, running: 0, paused: 0, ended: 21, exceptionRuns: 0 } }));
  const reads: number[] = [];
  await page.route(/\/api\/runs(?:\?|$)/, route => {
    const params = new URL(route.request().url()).searchParams;
    const current = Number(params.get('page') ?? 1);
    reads.push(current);
    const total = params.get('policyName') ? 7 : 21;
    return route.fulfill({ json: { total: String(total), nextCursor: null,
      items: Array.from({ length: Math.max(0, Math.min(10, total - (current - 1) * 10)) }, (_, i) => ({ ...run, idExact: String(total - (current - 1) * 10 - i) })),
    } });
  });
  await page.goto('/console/#/runs');
  await expect(page.getByText('第 1-10 条/总共 21 条', { exact: true })).toBeVisible();
  await page.locator('.ant-pagination-item-3').click();
  await expect(page.getByText('第 21-21 条/总共 21 条', { exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: '1', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '下一页', exact: true })).toBeDisabled();
  await page.getByLabel('策略名称或修订版本').fill('sample');
  await page.getByRole('button', { name: '查询', exact: true }).click();
  await expect(page.getByText('第 1-7 条/总共 7 条', { exact: true })).toBeVisible();
  await expect(page.locator('.ant-pagination-item-active')).toHaveText('1');
  expect(reads).toEqual([1, 3, 1]);
});

for (const numbered of [true]) {
  test(`execution modes use exclusive radio selection, reload, and reset (${numbered ? 'numbered' : 'legacy'} API)`, async ({ page }) => {
    const records = [{ ...run, idExact: '2', activationMode: 'preview' }, { ...run, idExact: '1', activationMode: 'enforced' }];
    const reads: URLSearchParams[] = [];
    await page.route('**/api/runs/summary', route => route.fulfill({ json: {
      total: 2, running: 0, paused: 0, ended: 2, exceptionRuns: 0,
    } }));
    await page.route(/\/api\/runs(?:\?|$)/, route => {
      const params = new URL(route.request().url()).searchParams;
      reads.push(params);
      expect(params.get('state')).toBe('finished');
      const mode = params.get('activationMode');
      expect([null, 'preview', 'enforced']).toContain(mode);
      const items = records.filter(row => !mode || row.activationMode === mode);
      return route.fulfill({ json: { items, nextCursor: null, ...(numbered ? { total: String(items.length) } : {}) } });
    });
    await page.goto('/console/#/runs?runState=finished');
    const open = async () => {
      await page.getByRole('columnheader', { name: '触发 / 模式' }).locator('.ant-table-filter-trigger').click();
      return page.locator('.ant-table-filter-dropdown:visible');
    };
    let dropdown = await open();
    await dropdown.getByText('实际迁移或执行', { exact: true }).click();
    await dropdown.getByRole('button', { name: '确定', exact: true }).click();
    await expect(page.getByRole('cell', { name: '1', exact: true })).toBeVisible();
    await expect(page.getByRole('cell', { name: '2', exact: true })).toHaveCount(0);
    await expect(page.getByText('第 1-1 条/总共 1 条', { exact: true })).toBeVisible();
    dropdown = await open();
    await dropdown.getByText('只评估', { exact: true }).click();
    await dropdown.getByRole('button', { name: '确定', exact: true }).click();
    await expect(page).toHaveURL(/activationMode=preview/);
    await expect(page.getByRole('cell', { name: '2', exact: true })).toBeVisible();
    await expect(page.getByRole('cell', { name: '1', exact: true })).toHaveCount(0);
    expect(reads.at(-1)?.get('activationMode')).toBe('preview');
    await page.reload();
    await expect(page.getByRole('cell', { name: '2', exact: true })).toBeVisible();
    dropdown = await open();
    await expect(dropdown.getByRole('checkbox')).toHaveCount(0);
    await expect(dropdown.getByRole('radio')).toHaveCount(2);
    await expect(dropdown.getByRole('radio').nth(0)).toBeChecked();
    await expect(dropdown.getByRole('radio').nth(1)).not.toBeChecked();
    await dropdown.getByRole('button', { name: '重置', exact: true }).click();
    await dropdown.getByRole('button', { name: '确定', exact: true }).click();
    await expect(page).not.toHaveURL(/activationMode=/);
    await expect(page).toHaveURL(/runState=finished/);
    await expect(page.getByRole('cell', { name: '1', exact: true })).toBeVisible();
    await expect(page.getByRole('cell', { name: '2', exact: true })).toBeVisible();
  });
}

test('numbered history rejects unknown multi-page totals without scanning history', async ({ page }) => {
  let reads = 0;
  await page.route('**/api/runs/summary', route => route.fulfill({ json: { total: 1 } }));
  await page.route(/\/api\/runs(?:\?|$)/, route => {
    reads++;
    return route.fulfill({ json: { items: [run], nextCursor: run.idExact } });
  });
  await page.goto('/console/#/runs');
  await expect(page.getByRole('alert')).toContainText('执行记录接口未返回准确总数，请更新后端后重试');
  await settle();
  expect(reads).toBe(1);
});

test('failed numbered page navigation does not claim an accurate range or total', async ({ page }) => {
  await page.route('**/api/runs/summary', route => route.fulfill({ json: { total: 21 } }));
  let fail = true;
  await page.route(/\/api\/runs(?:\?|$)/, route => {
    const current = Number(new URL(route.request().url()).searchParams.get('page'));
    if (current === 3 && fail) return route.fulfill({ status: 503, json: { error: 'page unavailable' } });
    return route.fulfill({ json: { total: '21', nextCursor: null,
      items: [{ ...run, idExact: current === 3 ? '1' : '21' }] } });
  });
  await page.goto('/console/#/runs');
  await expect(page.getByText('第 1-10 条/总共 21 条', { exact: true })).toBeVisible();
  await page.locator('.ant-pagination-item-3').click();
  const alert = page.getByRole('alert').filter({ hasText: '读取失败' });
  await expect(alert).toContainText('page unavailable');
  await expect(page.getByText('当前页未读取成功，总数待确认', { exact: true })).toBeVisible();
  await expect(page.getByText('第 21-21 条/总共 21 条', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('cell', { name: '21', exact: true })).toHaveCount(0);
  fail = false;
  await alert.getByRole('button', { name: /^重\s*试$/ }).click();
  await expect(page.getByText('第 21-21 条/总共 21 条', { exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: '1', exact: true })).toBeVisible();
});

test('changed pagination membership resets navigation instead of showing shifted rows', async ({ page }) => {
  await page.route('**/api/runs/summary', route => route.fulfill({ json: { total: 21 } }));
  const tokens: (string | null)[] = [];
  let changed = false;
  await page.route(/\/api\/runs(?:\?|$)/, route => {
    const params = new URL(route.request().url()).searchParams;
    tokens.push(params.get('paginationToken'));
    if (tokens.length > 2) return route.fulfill({ status: 503, json: { error: 'redundant reset request' } });
    const requested = Number(params.get('page'));
    const reset = changed && params.get('paginationToken') === 'before';
    const current = reset ? 1 : requested;
    return route.fulfill({ json: { total: changed ? '22' : '21', nextCursor: null,
      paginationToken: changed ? 'after' : 'before', page: current,
      items: [{ ...run, idExact: changed ? '22' : '21' }] } });
  });
  await page.goto('/console/#/runs');
  await expect(page.getByRole('cell', { name: '21', exact: true })).toBeVisible();
  changed = true;
  await page.locator('.ant-pagination-item-2').click();
  await expect(page.getByRole('alert')).toContainText('执行记录已变化，已返回第一页');
  await expect(page.locator('.ant-pagination-item-active')).toHaveText('1');
  await expect(page.getByRole('cell', { name: '22', exact: true })).toBeVisible();
  await expect(page.getByText('第 1-10 条/总共 22 条', { exact: true })).toBeVisible();
  await settle();
  expect(tokens).toEqual([null, 'before']);
  await expect(page.getByRole('cell', { name: '22', exact: true })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: '读取失败' })).toHaveCount(0);
});
