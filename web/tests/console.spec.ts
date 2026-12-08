import { expect, test } from '@playwright/test';
import type { ResourceRegistration } from '../src/services/resourceManagement';
import type { FilesystemResource } from '../src/services/tiering';
import { drawerTitle, pageTitle } from './page-title';
import { controlPolicyEvents, controlResourceEvents, installMockEventSource } from './resource-events';

// 静态服务没有 SSE 端点：统一装桩，避免用例连真实 /api/policies/events（404 + 5s 重连）。
test.beforeEach(async ({ page }) => { await installMockEventSource(page); });

test('sidebar groups Lustre resources above data tiering without collapsing', async ({ page }) => {
  await page.goto('/console/');
  await expect(page.getByRole('link', { name: 'Robinhood', exact: true })).toBeVisible();

  const nav = page.getByRole('navigation', { name: '控制台导航' });
  // 新外壳把两个分组渲染成 SubMenu 标题，旧的分组标题节点不再存在。
  await expect(nav.locator('.ant-menu-submenu-title')).toHaveText(['存储资源', '数据分层']);
  await expect(nav.locator('.ant-menu-item-group-title')).toHaveCount(0);
  // 分组默认展开（受控 openKeys 初值），子项直接可见，仍可手动收起。
  await expect(nav.getByRole('link', { name: 'Lustre 集群' })).toBeVisible();
  await expect(nav.getByRole('link', { name: '分层策略' })).toBeVisible();
  await expect(nav.getByRole('link', { name: '执行记录' })).toBeVisible();
  await nav.getByRole('link', { name: 'Lustre 集群' }).click();
  await expect(pageTitle(page, 'Lustre 集群')).toBeVisible();

  // 移动端：侧栏收进抽屉，先打开抽屉菜单再导航。
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(nav.getByRole('link', { name: 'Lustre 集群' })).toBeHidden();
  await page.locator('.ant-pro-global-header-collapsed-button').click();
  await expect(nav.getByRole('link', { name: 'Lustre 集群' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Lustre 集群' })).toHaveAttribute('aria-current', 'page');
  await nav.getByRole('link', { name: '分层策略' }).click();
  await expect(pageTitle(page, '分层策略')).toBeVisible();
  await expect(page.getByRole('link', { name: '预览迁移' })).toHaveCount(0);
});

test('retired migration preview bookmarks return to the policies list', async ({ page }) => {
  await page.goto('/console/#/policies/preview');
  await expect(page).toHaveURL(/#\/policies$/);
  await expect(pageTitle(page, '分层策略')).toBeVisible();
});

test('the daemon serves the compiled console and its real read APIs', { tag: '@daemon' }, async ({ page, request }) => {
  const [policyResponse, resourceResponse, registrationResponse] = await Promise.all([
    request.get('/api/policies?configuredOnly=true'),
    request.get('/api/filesystems'),
    request.get('/api/filesystems/management'),
  ]);
  expect(policyResponse.ok()).toBe(true);
  expect(resourceResponse.ok()).toBe(true);
  expect(registrationResponse.ok()).toBe(true);
  const resources: FilesystemResource[] = await resourceResponse.json();
  const { resources: registrations }: { resources: ResourceRegistration[] } = await registrationResponse.json();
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
  await expect(pageTitle(page, '分层策略')).toBeVisible();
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
    const { id, definition: { metadata, spec } } = sample;
    await page.getByRole('searchbox', { name: '搜索策略' }).fill(metadata.name);
    await page.getByRole('searchbox', { name: '搜索策略' }).press('Enter');
    const row = page.getByRole('row').filter({ has: page.getByRole('cell', { name: metadata.name, exact: true }) });
    const pair = spec.rules.entries.find((rule) => rule.action?.type === 'lustre.pool_migrate' &&
      rule.action.params?.sourcePool && rule.action.params?.targetPool)?.action?.params;
    await expect(row).toContainText(`${pair?.sourcePool} → ${pair?.targetPool}`);
    await expect(row).toContainText(spec.enabled === false ? '已停用' : '已启用');
    await expect(row.getByRole('cell').nth(0)).toHaveText(String(id));
    const filesystem = spec.target.filesystem;
    const registration = registrations.find(({ id }) => id === filesystem);
    if (process.env.RBH_CONSOLE_REQUIRE_LIVE_DATA === '1') {
      expect(registration, 'the saved policy must refer to a registered filesystem').toBeDefined();
    }
    const filesystemLink = row.getByRole('cell').nth(3).getByRole('link');
    const label = registration
      ? `${registration.cluster?.name ?? '未归属'} / ${registration.name || filesystem}`
      : `未注册 / ${filesystem}`;
    await expect(filesystemLink).toContainText(label);
    await expect(filesystemLink).toHaveAttribute('href', `#/resources/detail?${new URLSearchParams({ filesystem })}`);
  }
  const nav = page.getByRole('navigation', { name: '控制台导航' });
  await nav.getByRole('link', { name: 'Lustre 集群' }).click();
  await page.reload();
  await expect(pageTitle(page, 'Lustre 集群')).toBeVisible();
  const detailLink = (id: string) => {
    const query = new URLSearchParams({ filesystem: id });
    return page.locator(`a[href$="?${query}"]`);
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
    const drawer = drawerTitle(page, name);
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole('tab', { name: '挂载信息' })).toHaveAttribute('aria-selected', 'true');
    await expect(drawer.getByText(mounted.mount?.source ?? '未取得', { exact: true })).toBeVisible();
  }
});

test('policies show saved values and distinguish empty, filtered, and failed requests', async ({ page }) => {
  await page.route('**/api/policies/migration-alerts', (route) => route.fulfill({ json: [] }));
  // 多阶段用例同时覆盖列表、详情分组及多轮删除鉴权，避免慢机器在末尾超时。
  test.setTimeout(60_000);
  const sendPolicyEvent = await controlPolicyEvents(page);
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems/management', (route) => route.fulfill({ json: {
    canCreateMount: false, resources: [], availableMounts: [],
  } }));
  let status = 200;
  let runId = 501;
  let revision = 7;
  let enabled = false;
  let retired = false;
  let active = true;
  await page.route('**/api/runs/summary', (route) => route.fulfill({ json: {
    total: 0, queued: 0, running: 0, paused: 0, ended: 0,
    exceptionRuns: 0, completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
  } }));
  await page.route('**/api/policies?configuredOnly=true&includeLatestRun=true', (route) =>
    route.fulfill({
      status,
      json: status !== 200 ? { error: '数据库不可用' } : retired ? [] : [
        {
          id: 42,
          revision,
          idExact: '42',
          revisionExact: String(revision),
          latestRun: { triggerSource: 'manual', id: String(runId), revision: '6', state: active ? 'running' : 'finished', startedAt: '2026-11-28T06:15:00Z' },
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
  await page.route(/\/api\/runs\/[0-9]+$/, route => route.fulfill({ json: { triggerSource: 'manual' } }));
  await page.goto('/console/#/policies');
  await expect(page.getByRole('columnheader')).toHaveText([
    'ID', '名称', '操作', '文件系统', '源池 → 目标池', '启用状态', '最近运行',
  ]);
  const policyFixedHeaders = page.locator('.ant-table-thead .ant-table-cell-fix-left');
  await expect(policyFixedHeaders).toHaveCount(3);
  await expect(policyFixedHeaders.nth(0)).toHaveText('ID');
  await expect(policyFixedHeaders.nth(1)).toHaveText('名称');
  await expect(policyFixedHeaders.nth(2)).toHaveText('操作');
  // 任务 37：页标题 / 统计 / toolbar / 表格左边缘落在同一条 16px 基线。
  const [titleBox, statBox, toolbarBox, tableBox] = await Promise.all([
    page.locator('.ant-page-header-heading-title').boundingBox(),
    page.locator('.rbh-stat-inline').boundingBox(),
    page.locator('.rbh-policies-panel .ant-pro-table-list-toolbar-container').boundingBox(),
    page.locator('.rbh-policies-panel .ant-table').first().boundingBox(),
  ]);
  for (const box of [titleBox, statBox, toolbarBox, tableBox]) expect(box).not.toBeNull();
  expect(statBox!.x).toBe(titleBox!.x);
  expect(toolbarBox!.x).toBe(titleBox!.x);
  expect(tableBox!.x).toBe(titleBox!.x);
  await expect(page.getByRole('combobox', { name: '全部状态' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '重置筛选' })).toBeDisabled();
  const header = page.locator('.ant-page-header');
  await expect(header.getByRole('link', { name: '预览迁移' })).toHaveCount(0);
  await expect(header.getByRole('link', { name: '新建策略' })).toHaveCount(0);
  await expect(header.getByRole('button', { name: '刷新' })).toHaveCount(0);
  const create = page.getByRole('link', { name: '新建策略' });
  await expect(create).toHaveAttribute('href', '#/policies/new');
  const row = page.getByRole('row').filter({ hasText: '按访问时间降温' });
  await expect(row).toContainText('42');
  await expect(row).toContainText('lab-a');
  await expect(row).toContainText('hot → cold');
  await expect(row).toContainText('已停用');
  await expect(page.locator('.ant-statistic-title')).toHaveText(['已启用', '已停用']);
  await expect(page.locator('.ant-statistic-content').nth(0)).toHaveText('0');
  await expect(page.locator('.ant-statistic-content').nth(1)).toHaveText('1');
  await row.getByRole('button', { name: '启用' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '启用' }).click();
  await expect(row.getByRole('button', { name: '停用' })).toBeVisible();
  await expect(row.getByRole('button', { name: '启用' })).toHaveCount(0);
  await expect(page.locator('.ant-statistic-content').nth(0)).toHaveText('1');
  await row.getByRole('button', { name: '停用' }).click();
  const disableDialog = page.getByRole('dialog', { name: '停用分层策略', exact: true });
  await expect(disableDialog).toBeVisible();
  await expect(disableDialog.getByText('按访问时间降温', { exact: true })).toBeVisible();
  await expect(disableDialog).not.toContainText('修订');
  await expect(disableDialog.locator('.anticon-info-circle')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: '停用' }).click();
  await expect(row.getByRole('button', { name: '启用' })).toBeVisible();
  await expect(page.locator('.ant-statistic-content').nth(1)).toHaveText('1');

  // 顶部「已启用策略」「已停用策略」统计支持点击筛选（与 Lustre 集群一致），完成对象数保持只读。
  const enabledMetric = page.getByRole('button', { name: '筛选已启用策略' });
  const disabledMetric = page.getByRole('button', { name: '筛选已停用策略' });
  await expect(page.getByRole('button', { name: /完成对象/ })).toHaveCount(0);
  await expect(enabledMetric).toHaveAttribute('aria-pressed', 'false');
  await expect(enabledMetric).toHaveAccessibleDescription('0');
  await expect(disabledMetric).toHaveAccessibleDescription('1');
  await enabledMetric.click();
  await expect(enabledMetric).toHaveAttribute('aria-pressed', 'true');
  await expect(enabledMetric).toContainText('已启用');
  await expect(enabledMetric).toHaveCSS('border-left-color', 'rgb(240, 240, 240)');
  await expect(page).toHaveURL(/#\/policies\?enabled=enabled$/);
  await expect(page.getByText('没有符合筛选条件的策略')).toBeVisible();
  await enabledMetric.click();
  await expect(enabledMetric).toHaveAttribute('aria-pressed', 'false');
  await expect(page).toHaveURL(/#\/policies$/);
  await expect(row).toBeVisible();
  await disabledMetric.click();
  await expect(disabledMetric).toHaveAttribute('aria-pressed', 'true');
  await expect(disabledMetric).toContainText('已停用');
  await expect(page).toHaveURL(/#\/policies\?enabled=disabled$/);
  await expect(row).toBeVisible();
  await disabledMetric.click();
  await expect(disabledMetric).toHaveAttribute('aria-pressed', 'false');
  await expect(page).toHaveURL(/#\/policies$/);

  await expect(row).toContainText('手动触发 · 2026/11/28');
  await row.getByRole('link', { name: '查看记录', exact: true }).hover();
  await expect(page.getByRole('tooltip')).toHaveText('执行记录#501');
  await page.mouse.move(0, 0);
  await expect(page.getByRole('tooltip').filter({ hasText: '执行记录#501' })).toBeHidden();
  await expect(row.locator('.rbh-policy-latest-execution')).toHaveCSS('row-gap', '2px');
  await expect(row.locator('.rbh-policy-latest-execution-status .ant-tag')).toHaveCSS('font-size', '14px');
  await expect(row.locator('.rbh-policy-latest-execution-meta')).toHaveCSS('font-size', '12px');
  await expect(row).toContainText('处理中');
  await expect(row.getByRole('link', { name: '查看记录', exact: true })).toHaveAttribute('href', '#/runs/501');
  await row.getByRole('button', { name: '更多操作' }).click();
  const deleteButton = page.getByRole('menuitem', { name: '删除', exact: true });
  await expect(deleteButton).toBeDisabled();
  // Minor 11：禁用态删除按钮用 Tooltip 说明原因，避免只有 disabled 没有解释。
  await deleteButton.hover();
  await expect(page.getByRole('tooltip').filter({ hasText: '等运行结束、文件结果确认后，就可以删除策略' }))
    .toBeVisible();
  await page.mouse.move(0, 0);
  await expect(page.locator('.ant-tooltip:visible')).toHaveCount(0);
  await row.getByRole('button', { name: '更多操作' }).click();
  await expect(page.getByText('原生归档')).toHaveCount(0);

  // 查询两态：输入先留在草稿，回车或「查询」才生效。
  const search = page.getByRole('searchbox', { name: '搜索策略' });
  await search.fill('无匹配');
  await expect(row).toBeVisible();
  await search.press('Enter');
  await expect(page.getByText('没有符合筛选条件的策略')).toBeVisible();
  await search.fill('');
  await page.getByRole('button', { name: '查询' }).click();
  await expect(row).toBeVisible();

  const runState = page.getByRole('combobox', { name: '当前或最近运行状态' });
  await runState.press('ArrowDown');
  const options = page.locator(`[id="${await runState.getAttribute('aria-controls')}"]`);
  await expect(options.getByRole('option', { name: '暂无运行记录' })).toHaveCount(0);
  await options.getByRole('option', { name: '排队中', exact: true }).click();
  await expect(row).toBeVisible();
  await page.getByRole('button', { name: '查询' }).click();
  await expect(page.getByText('没有符合筛选条件的策略')).toBeVisible();
  await runState.press('ArrowDown');
  await page.locator(`[id="${await runState.getAttribute('aria-controls')}"]`)
    .getByRole('option', { name: '全部运行状态' }).click();
  await page.getByRole('button', { name: '查询' }).click();
  await expect(row).toBeVisible();

  // 工具栏顺序：运行状态 → 搜索 → 查询；刷新按钮已随上游删除，刷新改由 SSE 驱动。
  const [stateBox, searchBox, queryBox] = await Promise.all([
    runState.boundingBox(), search.boundingBox(),
    page.getByRole('button', { name: '查询', exact: true }).boundingBox(),
  ]);
  for (const box of [stateBox, searchBox, queryBox]) expect(box).not.toBeNull();
  expect(stateBox!.x).toBeLessThan(searchBox!.x);
  expect(searchBox!.x).toBeLessThan(queryBox!.x);
  await expect(page.getByRole('button', { name: '刷新', exact: true })).toHaveCount(0);

  // 刷新改由 SSE 驱动：运行通知到达后列表静默更新，且不回第 1 页。
  runId = 502;
  await sendPolicyEvent('run', '42');
  await expect(row.getByRole('link', { name: '查看记录', exact: true })).toBeVisible();

  await page.mouse.move(0, 0);
  await expect(row.getByRole('button', { name: '更多操作' })).toHaveAttribute('aria-expanded', 'false');
  await expect(row.getByRole('button', { name: '更多操作' })).toHaveCSS('color', 'rgb(42, 104, 191)');
  // 操作列更多菜单统一命名为「查看执行记录」，不再出现「运行记录」。
  await row.getByRole('button', { name: '更多操作' }).click();
  const moreMenu = page.locator('.ant-dropdown-menu');
  const historyItem = moreMenu.getByRole('menuitem', { name: '查看执行记录', exact: true });
  await expect(historyItem).toBeVisible();
  await expect(historyItem).toBeEnabled();
  await expect(historyItem).toHaveCSS('color', 'rgb(42, 104, 191)');
  const deleteItem = moreMenu.getByRole('menuitem', { name: '删除', exact: true });
  await expect(deleteItem).toBeDisabled();
  await expect(deleteItem).toHaveCSS('color', 'rgba(0, 0, 0, 0.25)');
  await expect(row.getByRole('button', { name: '更多操作' })).toHaveCSS('color', 'rgb(42, 104, 191)');
  await expect(moreMenu.getByRole('menuitem', { name: '运行记录' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // 策略详情：状态标签上移标题行，操作行上方不再重复「修订 9 / 已停用」两枚 chip。
  await page.route((url) => url.pathname === '/api/policies/42', (route) => route.fulfill({ json: {
    id: 42, revision, idExact: '42', revisionExact: String(revision),
    definition: {
      metadata: { name: '按访问时间降温' },
      spec: {
        enabled: false,
        target: { filesystem: 'lab-a' },
        trigger: { type: 'manual' },
        rules: { entries: [] },
      },
    },
  } }));
  await row.getByRole('link', { name: '按访问时间降温' }).click();
  const policyDetail = drawerTitle(page, '按访问时间降温');
  await expect(policyDetail).toBeVisible();
  const policyHeader = policyDetail.locator('.rbh-drawer-detail-header');
  const policyTitleLine = policyHeader.locator('.rbh-drawer-detail-title-line');
  await expect(policyTitleLine.locator('.rbh-drawer-detail-title')).toHaveText('按访问时间降温');
  await expect(policyTitleLine.locator('.rbh-drawer-detail-status')).toContainText('已停用');
  await expect(policyHeader.locator('.rbh-drawer-detail-subtitle')).toHaveText('策略 #42 · 修订 9切换其他修订');
  await expect(policyHeader.locator('.ant-select-selection-item')).toHaveText('修订 9');
  // 任务 38：详情头部只有关闭按钮，没有任何操作按钮或链接；顶部 banner 区块已删除。
  await expect(policyHeader.getByRole('button')).toHaveCount(2);
  await expect(policyHeader.getByRole('button', { name: '关闭抽屉' })).toBeVisible();
  await expect(policyHeader.getByRole('link')).toHaveCount(0);
  await expect(policyDetail.locator('.rbh-policy-detail-banner')).toHaveCount(0);

  // 修订切换位于标题区，正文不再重复提供入口。
  await expect(policyDetail.getByText('查看历史修订', { exact: true })).toHaveCount(0);
  await policyHeader.getByRole('button', { name: '切换修订', exact: true }).click();
  // 下拉选项可见文本在弹出层的 .ant-select-item 里；role=option 只存在于隐藏的 a11y 列表，不能用它断言可见。
  const revisionDropdown = page.locator('.ant-select-dropdown:visible');
  await expect(revisionDropdown.getByText('修订 8', { exact: true })).toBeVisible();
  await expect(revisionDropdown.getByText('修订 1', { exact: true })).toBeVisible();
  await expect(revisionDropdown.getByText('修订 9', { exact: true })).toBeVisible();
  await policyHeader.getByRole('button', { name: '切换修订', exact: true }).click();
  await expect(policyDetail.getByRole('button', { name: '导出策略 JSON' })).toHaveCount(0);
  await expect(policyDetail.getByText('策略原文', { exact: true })).toHaveCount(0);
  // 任务 37：详情内容浅灰底 + 整块单白卡；最外内容距抽屉边界约 32px。
  await policyDetail.getByRole('heading', { name: '策略配置', exact: true }).scrollIntoViewIfNeeded();
  const policyContent = policyDetail.locator('.rbh-drawer-detail-content');
  await expect(policyDetail.locator('.rbh-drawer-detail-body'))
    .toHaveCSS('background-color', 'rgb(247, 247, 247)');
  await expect(policyContent).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(policyContent).toHaveCSS('margin-left', '16px');
  await expect(policyContent).toHaveCSS('padding-left', '16px');
  // 分区不再各自成卡：卡片透明无边框，只保留标题下的 1px 分隔线。
  const policySection = policyContent.locator('.ant-card.rbh-card').first();
  await expect(policySection).toHaveCSS('border-top-width', '0px');
  await expect(policySection.locator('.ant-card-head')).toHaveCSS('border-bottom-width', '1px');
  const sectionTitle = policySection.locator('.ant-card-head-title').first();
  await expect.poll(() => sectionTitle.evaluate((title) => {
    const drawer = title.closest('[role="dialog"]')!;
    const inset = title.getBoundingClientRect().left - drawer.getBoundingClientRect().left;
    return Math.abs(inset - 33);
  })).toBeLessThanOrEqual(2);
  await policyDetail.getByRole('button', { name: '关闭抽屉' }).click();
  await expect(policyDetail).toHaveCount(0);
  await expect(row).toBeVisible();

  // 策略在别处被改写：修订号前进到 11（删除必须带最新的 If-Match）。
  // 列表没有「当前修订」列，改用最新运行 ID 观察每次 SSE 刷新确实落地。
  revision = 10;
  runId = 503;
  // REST 快照与 SSE 建连之间的提交不能丢：首帧 open 也要触发一次合并刷新。
  await sendPolicyEvent('open');
  await expect(row.getByRole('link', { name: '查看记录', exact: true })).toBeVisible();
  revision = 11;
  runId = 504;
  await sendPolicyEvent('policy', '42');
  await expect(row.getByRole('link', { name: '查看记录', exact: true })).toBeVisible();
  status = 503;
  await sendPolicyEvent('policy', '42');
  await expect(page.getByRole('alert')).toContainText('数据库不可用');
  status = 200;
  active = false;
  await page.getByRole('button', { name: '重试' }).click();
  let pendingOperation = true;
  let deleteRequests = 0;
  await page.route('**/api/policies/42', (route) => {
    const request = route.request();
    expect(request.method()).toBe('DELETE');
    deleteRequests++;
    expect(request.headers()['if-match']).toBe('"11"');
    if (!request.headers().authorization) return route.fulfill({ status: 401, json: { error: '需要令牌' } });
    expect(request.headers().authorization).toBe('Bearer test-writer');
    if (pendingOperation) return route.fulfill({ status: 409, json: { activeRunIdExact: '501' } });
    retired = true;
    return route.fulfill({ status: 204 });
  });
  const dialog = page.getByRole('dialog', { name: '删除' });
  const confirm = dialog.getByRole('button', { name: '删除' });
  const openDeleteConfirmation = async () => {
    await row.getByRole('button', { name: '更多操作' }).click();
    await expect(deleteButton).toBeEnabled();
    await expect(deleteButton).toHaveCSS('color', 'rgb(42, 104, 191)');
    await deleteButton.click();
    await expect(dialog).toContainText('按访问时间降温');
    await expect(confirm).toHaveClass(/\bant-btn-dangerous\b/);
  };
  await openDeleteConfirmation();
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toBeHidden();
  expect(deleteRequests).toBe(0);
  const submitWithToken = async () => {
    await openDeleteConfirmation();
    await confirm.click();
    await dialog.getByLabel('策略写入令牌').fill('test-writer');
    await confirm.click();
  };
  await submitWithToken();
  await expect(dialog).toContainText('策略还有进行中的运行或未确认的结果');
  await expect(dialog.getByRole('link', { name: '查看执行记录' })).toHaveAttribute('href', '#/runs/501');
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('button', { name: '取消' }).click();
  pendingOperation = false;
  await submitWithToken();
  await expect(page.getByText('暂无分层策略')).toBeVisible();
});

test('policy queries return to the first page and the toolbar wraps without overflow at 390px', async ({ page }) => {
  let runDetailRequests = 0;
  page.on('request', (request) => { if (/\/api\/runs\/[0-9]+(?:\?|$)/.test(request.url())) runDetailRequests++; });
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems/management', (route) => route.fulfill({ json: {
    canCreateMount: false, resources: [], availableMounts: [],
  } }));
  await page.route('**/api/runs/summary', (route) => route.fulfill({ json: {
    total: 0, queued: 0, running: 0, paused: 0, ended: 0,
    exceptionRuns: 0, completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
  } }));
  await page.route('**/api/policies?configuredOnly=true&includeLatestRun=true', (route) =>
    route.fulfill({ json: Array.from({ length: 12 }, (_, index) => ({
      id: 100 + index,
      revision: 1,
      idExact: String(100 + index),
      revisionExact: '1',
      ...(index % 2 === 0 ? {} : { latestRun: {
        id: String(900 + index), revision: '1', state: 'finished', startedAt: '2026-11-28T06:15:00Z',
      } }),
      definition: {
        metadata: { name: `策略 ${String(index + 1).padStart(2, '0')}` },
        spec: {
          target: { filesystem: 'lab-a' },
          rules: { entries: [{ decision: 'execute', action: {
            type: 'lustre.pool_migrate', params: { sourcePool: 'hot', targetPool: 'cold' },
          } }] },
        },
      },
    })) }),
  );
  await page.goto('/console/#/policies');
  await expect(page.getByRole('row').filter({ hasText: '策略 01' })).toBeVisible();
  await page.locator('.ant-pagination-item-2').click();
  await expect(page.locator('.ant-pagination-item-active')).toHaveText('2');
  await expect(page.getByRole('row').filter({ hasText: '策略 12' })).toBeVisible();
  await page.getByRole('searchbox', { name: '搜索策略' }).fill('策略');
  await page.getByRole('button', { name: '查询' }).click();
  await expect(page.locator('.ant-pagination-item-active')).toHaveText('1');
  await expect(page.getByRole('row').filter({ hasText: '策略 01' })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: '策略 12' })).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 850 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  const tools = page.locator('.rbh-policies-tools');
  expect(await tools.evaluate((el) => getComputedStyle(el).flexWrap)).toBe('wrap');
  expect(await tools.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  expect(runDetailRequests).toBe(0);
});

test('the enabled status column filters policies and ignores legacy local drafts', async ({ page }) => {
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems/management', (route) => route.fulfill({ json: {
    canCreateMount: false, resources: [], availableMounts: [],
  } }));
  await page.route('**/api/runs/summary', (route) => route.fulfill({ json: {
    total: 0, queued: 0, running: 0, paused: 0, ended: 0,
    exceptionRuns: 0, completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
  } }));
  await page.route('**/api/policies?configuredOnly=true&includeLatestRun=true', (route) =>
    route.fulfill({ json: [
      {
        id: 11, revision: 1, idExact: '11', revisionExact: '1',
        definition: {
          metadata: { name: '夜间降温' },
          spec: {
            enabled: true,
            target: { filesystem: 'lab-a' },
            rules: { entries: [{ decision: 'execute', action: {
              type: 'lustre.pool_migrate', params: { sourcePool: 'hot', targetPool: 'cold' },
            } }] },
          },
        },
      },
      {
        id: 12, revision: 1, idExact: '12', revisionExact: '1',
        definition: {
          metadata: { name: '归档旧数据' },
          spec: {
            enabled: false,
            target: { filesystem: 'lab-b' },
            rules: { entries: [{ decision: 'execute', action: {
              type: 'lustre.pool_migrate', params: { sourcePool: 'warm', targetPool: 'cold' },
            } }] },
          },
        },
      },
    ] }),
  );
  // 旧版本保存的本地草稿不应出现在列表中。
  await page.addInitScript(() => {
    localStorage.setItem('rbh.console.policy-draft.v1.new', JSON.stringify({
      version: 1,
      values: {
        name: '本地草稿策略', filesystem: 'lab-a', sourcePool: 'hot', targetPool: 'cold',
        rules: [], include: { clauses: [] }, exclude: { clauses: [] }, excludedSubtrees: [],
      },
      settings: {}, savedAt: 1,
    }));
  });
  await page.goto('/console/#/policies');
  const enabledRow = page.getByRole('row').filter({ hasText: '夜间降温' });
  const disabledRow = page.getByRole('row').filter({ hasText: '归档旧数据' });
  const draftRow = page.getByRole('row').filter({ hasText: '本地草稿策略' });
  await expect(enabledRow).toBeVisible();
  await expect(disabledRow).toBeVisible();
  await expect(draftRow).toHaveCount(0);

  const statusHeader = page.getByRole('columnheader', { name: '启用状态' });
  const openFilter = async () => {
    await statusHeader.locator('.ant-table-filter-trigger').click();
    return page.locator('.ant-table-filter-dropdown:visible');
  };

  // 选「已停用」：只剩停用策略、草稿表隐藏；URL 与工具栏标签回显筛选来源。
  let dropdown = await openFilter();
  await expect(dropdown.getByText('草稿', { exact: true })).toHaveCount(0);
  await dropdown.getByText('已停用', { exact: true }).click();
  await dropdown.getByRole('button', { name: /确\s*定/ }).click();
  await expect(page).toHaveURL(/enabled=disabled/);
  const selectedMetric = page.getByRole('button', { name: '筛选已停用策略', exact: true });
  await expect(selectedMetric).toHaveCSS('background-color', 'rgb(247, 250, 255)');
  await expect(selectedMetric.locator('.rbh-stat-selected-badge')).toHaveText('已筛选');
  await expect(selectedMetric.locator('.rbh-stat-selected-badge .anticon-filter')).toBeVisible();
  await expect(disabledRow).toBeVisible();
  await expect(enabledRow).toHaveCount(0);
  await expect(draftRow).toHaveCount(0);
  await expect(statusHeader.locator('.ant-table-filter-trigger.active')).toHaveCount(1);
  await expect(page.locator('.ant-pro-table-list-toolbar-right .rbh-statistic-filter-tag').getByText('已停用', { exact: true })).toBeVisible();

  // 重置列筛选：清空 URL 参数并恢复全量。
  dropdown = await openFilter();
  await dropdown.getByRole('button', { name: /重\s*置/ }).click();
  await dropdown.getByRole('button', { name: /确\s*定/ }).click();
  await expect(page).not.toHaveURL(/enabled=/);
  await expect(enabledRow).toBeVisible();
  await expect(disabledRow).toBeVisible();
  await expect(draftRow).toHaveCount(0);
  await expect(statusHeader.locator('.ant-table-filter-trigger.active')).toHaveCount(0);
});

test('policy rows and details show observed reversals and enabling warns about a reverse policy', async ({ page }) => {
  const policy = (id: number, name: string, sourcePool: string, targetPool: string, enabled = true, root = '/team') => ({
    id, idExact: String(id), revision: 1, revisionExact: '1',
    definition: {
      apiVersion: 'hsm.storage.io/v1alpha3', kind: 'Policy', metadata: { name },
      spec: {
        enabled, target: { filesystem: 'lab-a', objectType: 'file', directoryScope: { root } },
        trigger: { type: 'periodic', interval: '1h' }, objective: { type: 'exhaust' },
        rules: { entries: [{ decision: 'execute', match: true,
          action: { type: 'lustre.pool_migrate', params: { sourcePool, targetPool, maxFileBytes: '1MiB' } } }] },
        execution: { activation: { mode: 'enforced' }, budget: { run: {
          maxOperations: 10, maxSubmitAttempts: 10, maxObjectLogicalBytes: '1MiB', maxDuration: '1m',
        } } },
      },
    },
  });
  const cooling = policy(51, '自动降温策略', 'hot', 'cold');
  const warming = policy(52, '自动升温策略', 'cold', 'hot');
  const pending = policy(53, '待启用策略', 'cold', 'hot', false, '/team/');
  const separate = policy(54, '其他目录策略', 'cold', 'hot', true, '/team-other');
  const archived = {
    ...warming, id: 55, idExact: '55', definition: {
      ...warming.definition, metadata: { name: '归档策略' }, spec: {
        ...warming.definition.spec,
        rules: { entries: [{ decision: 'execute', match: true, action: { type: 'lustre.hsm_archive' } }] },
      },
    },
  };
  await controlPolicyEvents(page);
  await page.route('**/api/runs/summary*', (route) => route.fulfill({ json: {
    total: 0, queued: 0, running: 0, paused: 0, completedLastDay: 0, completedObjects: 0,
    failedObjects: 0, completedLogicalBytes: '0',
  } }));
  await page.route('**/api/policies?configuredOnly=true&includeLatestRun=true', (route) =>
    route.fulfill({ json: [cooling, warming, pending, separate] }));
  await page.route('**/api/policies/51?*', (route) => route.fulfill({ json: cooling }));
  await page.route('**/api/policies/52?*', (route) => route.fulfill({ json: warming }));
  await page.route('**/api/policies/55?*', (route) => route.fulfill({ json: archived }));
  await page.route('**/api/policies/migration-alerts', (route) => route.fulfill({ json: [{
    filesystem: 'lab-a', firstPolicyId: '51', secondPolicyId: '52', firstPool: 'cold', secondPool: 'hot',
    affectedFiles: 12, repeatedFiles: 3, latestRunId: '501', latestAt: '2026-11-28T06:15:00Z',
  }, {
    filesystem: 'lab-a', firstPolicyId: '51', secondPolicyId: '55', firstPool: 'cold', secondPool: 'warm',
    affectedFiles: 1, repeatedFiles: 0, latestRunId: '502', latestAt: '2026-11-28T06:16:00Z',
  }] }));

  await page.goto('/console/#/policies');
  for (const name of ['自动降温策略', '自动升温策略']) {
    await expect(page.getByRole('row').filter({ hasText: name }).getByText('检测到反复迁移')).toBeVisible();
  }
  await expect(page.getByRole('row').filter({ hasText: '其他目录策略' }).getByText('乒乓风险')).toHaveCount(0);
  await page.getByRole('link', { name: '自动降温策略', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '自动降温策略' });
  await expect(detail.getByText('检测到反复迁移')).toBeVisible();
  await expect(detail.getByText(/12 个文件发生往返/)).toBeVisible();
  const repeated = detail.getByRole('alert').filter({ hasText: '12 个文件发生往返' });
  await expect(repeated.getByRole('link', { name: '查看迁移记录' })).toHaveAttribute('href', '#/runs/501');
  await detail.getByRole('link', { name: '查看关联策略 · #55' }).click();
  const archivedDetail = page.getByRole('dialog', { name: '归档策略' });
  await expect(archivedDetail).toBeVisible();
  await archivedDetail.getByRole('button', { name: '关闭抽屉' }).click();
  await page.getByRole('link', { name: '自动降温策略', exact: true }).click();
  await detail.getByRole('link', { name: '查看关联策略 · 自动升温策略' }).click();
  const related = page.getByRole('dialog', { name: '自动升温策略' });
  await expect(related.getByText('检测到反复迁移')).toBeVisible();
  await related.getByRole('button', { name: '关闭抽屉' }).click();
  await page.getByRole('row').filter({ hasText: '待启用策略' }).getByRole('button', { name: '启用', exact: true }).click();
  const enable = page.getByRole('dialog', { name: '启用' });
  await expect(enable.getByText('乒乓风险')).toBeVisible();
  await expect(enable.getByText(/请为两条策略设置源池最短驻留时间/)).toBeVisible();
  await enable.getByRole('link', { name: '自动降温策略' }).click();
  await expect(enable).toBeHidden();
  await expect(detail.getByText('检测到反复迁移')).toBeVisible();
});

test('editable active policy fits all compact actions without horizontal overflow', async ({ page }) => {
  await controlPolicyEvents(page);
  await page.route('**/api/runs/summary', (route) => route.fulfill({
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
  await expect(row.getByRole('button', { name: '删除' })).toHaveCount(0);
  await row.getByRole('button', { name: '更多操作' }).click();
  await expect(page.getByRole('menuitem', { name: '删除', exact: true })).toBeDisabled();
  await row.getByRole('button', { name: '更多操作' }).click();
  const actionCell = row.getByRole('cell').filter({ has: page.getByRole('button', { name: '停用', exact: true }) });
  // The sticky column's shadow extends beyond the cell. Measure the controls themselves.
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect.poll(() => actionCell.evaluate((cell) => {
      const bounds = cell.getBoundingClientRect();
      return [...cell.querySelectorAll('a, button')].every((control) => {
        const rect = control.getBoundingClientRect();
        return rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1;
      });
    })).toBe(true);
  }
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
      mountStatus: mountMissing ? 'abnormal' : 'mounted',
      collectionStatus: mountMissing ? 'unavailable' : filesystemFails ? 'error' : 'partial',
      observedAt,
      mount: mountMissing ? null : { source: '10.1.2.3@tcp:/lab', readOnly },
      capacity: {
        status: 'collected', attemptedAt: observedAt, reason: null,
        sample: { observedAt, totalBytes: 1024, usedBytes: 512, availableBytes: 512, usedRatio: 0.5 },
      },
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
  await expect(page.getByText('管理已接入的 Lustre 文件系统、文件系统和存储池。')).toHaveCount(0);
  await expect(pageTitle(page, 'Lustre 集群')).toBeVisible();
  // 小节标题在统计条与表格面板之间；旧的「文件系统列表」标题不再恢复。
  await expect(page.getByRole('heading', { name: 'Lustre 文件系统' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '文件系统列表' })).toHaveCount(0);
  await expect(page.locator('.rbh-table-panel .ant-pro-table-list-toolbar').getByRole('heading')).toHaveCount(0);
  await expect(page.getByRole('columnheader')).toHaveText([
    '文件系统', '操作', '集群名称', '挂载路径', '挂载状态', '健康状态',
    '容量使用', '存储池数',
  ]);
  // 任务 38：名称（文件系统）与操作两列一起冻结在左侧。
  const resourceFixedHeaders = page.locator('.ant-table-thead .ant-table-cell-fix-left');
  await expect(resourceFixedHeaders).toHaveCount(2);
  await expect(resourceFixedHeaders.nth(0)).toHaveText('文件系统');
  await expect(resourceFixedHeaders.nth(1)).toHaveText('操作');
  const metrics = page.locator('.lustre-metrics');
  // 统计按正常集群、异常集群和未归属文件系统展示。
  await expect(metrics.locator('.lustre-metric-label')).toHaveText(['正常集群', '异常集群', '未归属文件系统']);
  await expect(metrics.locator('.lustre-metric')).toHaveCount(3);
  await expect(metrics.getByRole('button', { name: '筛选异常集群', exact: true }).locator('.rbh-stat-icon-error')).toBeVisible();
  await expect(metrics.getByText('正常集群')).toHaveCount(1);
  await expect(metrics.getByText('异常集群')).toHaveCount(1);
  // 6 槽位栅格：每项占 1/6、左对齐，项内保留竖线；数字统一主色，语义色只用于图标。
  await expect(metrics).toHaveCSS('display', 'grid');
  await expect(metrics).toHaveCSS('margin-bottom', '16px');
  await expect(metrics).toHaveCSS('padding-bottom', '24px');
  const columns = await metrics.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' '));
  expect(columns).toHaveLength(6);
  const metric = metrics.locator('.lustre-metric').first();
  await expect(metric).toHaveCSS('padding-left', '10px');
  await expect(metric).toHaveCSS('border-left-width', '1px');
  const slotWidth = await metric.evaluate((el) => el.getBoundingClientRect().width);
  expect(Math.abs(slotWidth - parseFloat(columns[0]))).toBeLessThan(1);
  const metricNumber = metrics.locator('.lustre-metric-value strong').first();
  await expect(metricNumber).toHaveCSS('color', 'rgb(42, 104, 191)');
  await expect(metricNumber).toHaveCSS('font-size', '20px');
  await expect(metricNumber).toHaveCSS('font-weight', '700');
  await expect(metrics.locator('.lustre-metric-value')).toHaveText(['0', '1', '0']);
  await expect(page.getByText('本机 Lustre Client · 当前节点', { exact: true })).toHaveCount(0);
  // 任务 37：统计条 / toolbar / 表格左边缘与页标题同一条 16px 基线。
  const [resourceTitleBox, resourceStatsBox, resourceToolbarBox, resourceTableBox] = await Promise.all([
    page.locator('.ant-page-header-heading-title').boundingBox(),
    metrics.boundingBox(),
    page.locator('.rbh-table-panel .ant-pro-table-list-toolbar-container').boundingBox(),
    page.locator('.rbh-table-panel .ant-table').first().boundingBox(),
  ]);
  for (const box of [resourceTitleBox, resourceStatsBox, resourceToolbarBox, resourceTableBox]) {
    expect(box).not.toBeNull();
  }
  expect(resourceStatsBox!.x).toBe(resourceTitleBox!.x);
  expect(resourceToolbarBox!.x).toBe(resourceTitleBox!.x);
  expect(resourceTableBox!.x).toBe(resourceTitleBox!.x);
  const row = page.getByRole('row').filter({ hasText: '测试集群' });
  const cells = row.getByRole('cell');
  await expect(cells.nth(0)).toHaveText('lab');
  await expect(cells.nth(0).getByRole('link', { name: 'lab', exact: true })).toHaveAttribute('href', '#/resources/detail?filesystem=lab-a');
  await expect(cells.nth(2)).toHaveText('测试集群');
  await expect(cells.nth(3)).toHaveText('/mnt/lab');
  await expect(cells.nth(6).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
  await expect(cells.nth(5).getByText('异常', { exact: true })).toBeVisible();
  // 详情入口收敛到文件系统名称列；操作列不再展示「详情」按钮，主操作为「编辑名称」。
  const actionsCell = cells.nth(1);
  await expect(actionsCell.getByRole('link', { name: '详情' })).toHaveCount(0);
  await expect(actionsCell.getByRole('button', { name: '编辑名称', exact: true })).toBeVisible();
  await expect(actionsCell.getByRole('button', { name: '更多操作' })).toHaveCount(0);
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
  await expect(cells.nth(4)).toHaveText('已挂载');
  await expect(cells.nth(5).getByText('异常', { exact: true })).toBeVisible();
  await expect(cells.nth(5)).toContainText('挂载为只读');
  await expect(cells.nth(6)).toHaveText('--');
  await expect(metrics.locator('.lustre-metric-value')).toHaveText(['0', '1', '0']);

  mountMissing = true;
  await send('snapshot', 'lab-a');
  await expect(cells.nth(4)).toContainText('挂载异常');
  await expect(metrics.locator('.lustre-metric-value')).toHaveText(['0', '1', '0']);
  await expect(cells.nth(0)).toHaveText('lab');
  await expect(cells.nth(2)).toHaveText('测试集群');
  await expect(cells.nth(6)).toContainText('--');
  await expect(cells.nth(7)).toHaveText('--');
  await expect(row.getByRole('button', { name: '存储池异常' })).toHaveCount(0);
  await expect(row).toContainText('配置路径未挂载 Lustre');
  // 挂载与健康状态列居中纵向排版：统一 13px 胶囊标签，辅助操作/说明保留 12px。
  const mountStatusCell = cells.nth(4).locator('.lustre-status-cell');
  const healthStatusCell = cells.nth(5).locator('.lustre-status-cell');
  await expect(mountStatusCell).toHaveCSS('display', 'flex');
  await expect(mountStatusCell).toHaveCSS('flex-direction', 'column');
  await expect(mountStatusCell).toHaveCSS('align-items', 'center');
  await expect(healthStatusCell).toHaveCSS('display', 'flex');
  await expect(healthStatusCell).toHaveCSS('flex-direction', 'column');
  await expect(healthStatusCell).toHaveCSS('align-items', 'center');
  await expect(mountStatusCell.locator('.ant-tag').first()).toHaveCSS('font-size', '13px');
  await expect(mountStatusCell.locator('.ant-tag').first()).toHaveCSS('margin-right', '0px');
  await expect(mountStatusCell.getByRole('button', { name: '错误详情' })).toHaveCSS('font-size', '12px');
  await expect(healthStatusCell.locator('.ant-tag').first()).toHaveCSS('font-size', '13px');
  await expect(healthStatusCell.locator('.lustre-cell-note').first()).toHaveCSS('font-size', '12px');
  await row.getByRole('button', { name: '错误详情' }).press('Enter');
  await expect(page.getByText('连接超时', { exact: true })).toBeVisible();

  managementFails = true;
  await send('management', '*');
  await expect(page.getByRole('alert')).toContainText('无法读取注册信息');
  // stale：刷新失败沿用上一次归属数值，统计筛选仍可用，只提示可能过期。
  await expect(page.getByRole('alert')).toContainText('可能已过期');
  await expect(metrics.locator('.lustre-metric-value')).toHaveText(['0', '1', '0']);
  await expect(page.getByRole('button', { name: '筛选异常集群' })).toBeEnabled();
  await expect(cells.nth(2)).toContainText('测试集群');
  await expect(page.getByRole('button', { name: '添加文件系统' })).toHaveCount(0);
  managementFails = false;
  externalMount = true;
  mountMissing = false;
  await send('disconnect');
  await expect(page.getByText('/mnt/external', { exact: true })).toBeVisible({ timeout: 8_000 });
  await expect(metrics.locator('.lustre-metric-value')).toHaveText(['0', '1', '1']);
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(collections).toEqual([]);

  // 从未筛选的列表验证文件系统归属筛选。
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
  await expect(metrics.locator('.lustre-metric-value')).toHaveText(['0', '1', '1']);
});

test('hosts the add action in the table toolbar and keeps statistics compact at 390px', async ({ page }) => {
  await controlResourceEvents(page);
  await page.route('**/api/filesystems/management', (route) => route.fulfill({ json: {
    canCreateMount: true, availableMounts: [], resources: [],
  } }));
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: [] }));
  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto('/console/#/resources');
  await expect(pageTitle(page, 'Lustre 集群')).toBeVisible();

  const metrics = page.locator('.lustre-metrics');
  await expect(metrics.locator('.lustre-metric-value')).toHaveText(['0', '0', '0']);
  await expect(metrics).toHaveCSS('display', 'grid');
  expect(await metrics.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length)).toBe(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  const panel = page.locator('.rbh-table-panel');
  const toolbar = panel.locator('.ant-pro-table-list-toolbar');
  const add = toolbar.getByRole('button', { name: '添加文件系统' });
  const refresh = toolbar.getByRole('button', { name: '刷新' });
  await expect(add).toBeVisible();
  await expect(refresh).toBeVisible();
  // toolbar 里没有标题节点（小节标题在表格面板之外）：左组只有创建入口，右组是刷新。
  await expect(toolbar.getByRole('heading')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '文件系统列表' })).toHaveCount(0);
  // 页头不再保留同名按钮：整页只有一个入口。
  await expect(page.getByRole('button', { name: '添加文件系统' })).toHaveCount(1);
  expect(await add.evaluate((el) => Boolean(el.closest('.ant-pro-table-list-toolbar-title')))).toBe(true);
  const [addBox, refreshBox] = await Promise.all([add.boundingBox(), refresh.boundingBox()]);
  expect(addBox).not.toBeNull();
  expect(refreshBox).not.toBeNull();
  expect(addBox!.x).toBeLessThan(refreshBox!.x);
  expect(await refresh.evaluate((el) => Boolean(el.closest('.ant-pro-table-list-toolbar-right')))).toBe(true);
  // 任务 34/布局基线：toolbar 与表格间距统一 16px。
  await expect(panel.locator('.ant-pro-table-list-toolbar-container')).toHaveCSS('padding-bottom', '16px');
});

test('zero-padded policy overview coalesces repeated SSE notifications without starving delayed requests', async ({ page }, testInfo) => {
  const sendPolicyEvent = await controlPolicyEvents(page);
  let totalRuns = 1;
  let latestRunId = 101;
  let summaryRequests = 0;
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

  await page.route(/\/api\/policies\/(?:000)?42(?:\?|$)/, (route) => route.fulfill({
    json: {
      id: 42,
      revision: 1,
      idExact: '42',
      revisionExact: '1',
      definition,
      latestRun: { id: String(latestRunId), revision: '1', state: 'previewed', startedAt: '2026-12-01T08:00:00Z' },
    },
  }));
  await page.route('**/api/policies/42/revisions/1/definition', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(definition),
  }));
  await page.route(/\/api\/runs\/summary(?:\?|$)/, async (route) => {
    // 运行统计属于详情抽屉；列表页仅展示策略启停数量。
    if (new URL(route.request().url()).searchParams.get('policyId') === '42') summaryRequests += 1;
    const requestedTotal = totalRuns;
    await delay(250);
    return route.fulfill({
      json: {
        total: requestedTotal, queued: 0, running: 0, paused: 0, ended: requestedTotal, exceptionRuns: 0,
        completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
      },
    });
  });

  await page.goto('/console/#/policies/00042');
  await expect(page.getByRole('heading', { name: 'sse-coalesce', exact: true })).toBeVisible();
  await expect(page.getByText('运行汇总', { exact: true })).toBeVisible();
  const overview = page.locator('.rbh-policy-run-overview');
  await expect(overview.getByRole('heading', { name: '运行汇总' })).toBeVisible();
  await expect(overview.locator('.ant-statistic-content-value').first()).toHaveText('1');
  await expect(overview.locator('.ant-statistic-title')).toHaveText(['运行次数', '已完成文件数', '处理失败', '已完成文件大小']);
  await expect(overview.locator('.ant-statistic-content').first()).toHaveCSS('font-size', '24px');
  await expect(page.getByRole('tab', { name: '运行概览', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '策略配置', exact: true })).toHaveCSS('font-size', '14px');
  await expect(page.getByRole('tab', { name: '策略配置', exact: true })).toHaveCount(0);

  // Fire repeated run notifications faster than the 250ms API latency; in-flight requests must complete and converge.
  for (let i = 2; i <= 5; i += 1) {
    totalRuns = i;
    latestRunId = 100 + i;
    await sendPolicyEvent('run', '42');
    await delay(80);
  }
  // 列表页在抽屉之下同样渲染统计条，断言必须限定到抽屉内，避免命中列表的数值。
  await expect(drawerTitle(page, 'sse-coalesce').locator('.ant-statistic-content-value').first())
    .toHaveText('5', { timeout: 5_000 });
  expect(summaryRequests).toBeGreaterThan(1);
  expect(summaryRequests).toBeLessThanOrEqual(4);
  await page.screenshot({ path: testInfo.outputPath('policy-overview.png'), animations: 'disabled' });
});

test('runs page coalesces delayed SSE refreshes without resetting its page number', async ({ page }) => {
  const send = await controlPolicyEvents(page);
  let count = 1;
  const reads: (string | null)[] = [];
  let summaries = 0;
  await page.route(/\/api\/runs\/summary(?:\?|$)/, async (route) => {
    summaries++;
    const observedCount = count;
    await new Promise((resolve) => setTimeout(resolve, 250));
    await route.fulfill({ json: { total: observedCount, queued: 0, running: 0, paused: 0, ended: observedCount,
      exceptionRuns: 0, completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0' } });
  });
  await page.route(/\/api\/runs(?:\?|$)/, async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get('page');
    reads.push(cursor);
    const observedCount = count;
    await new Promise((resolve) => setTimeout(resolve, 250));
    await route.fulfill({ json: { items: [{ idExact: cursor === '2' ? '201' : '301', policyIdExact: '42',
      revisionExact: '1', policyName: 'live-history', state: 'previewed', candidateCount: observedCount,
      estimatedBytesExact: '0', triggerSource: 'scheduled', activationMode: 'preview',
      createdAt: '2026-12-01T08:00:00Z', startedAt: null, finishedAt: null }],
      total: '11', nextCursor: null } });
  });
  await page.goto('/console/#/runs?policyId=42');
  await expect(page.getByRole('cell', { name: '301', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.getByRole('cell', { name: '201', exact: true })).toBeVisible();
  // 无关策略事件只刷新全局统计，不重读筛选后的列表。
  const readsBeforeUnrelated = reads.length;
  const summariesBeforeUnrelated = summaries;
  count = 9;
  await send('run', '99');
  await expect(page.locator('.ant-statistic-content-value').nth(2)).toHaveText('9');
  expect(summaries).toBeGreaterThan(summariesBeforeUnrelated);
  expect(reads).toHaveLength(readsBeforeUnrelated);
  await expect(page.locator('.ant-pagination-item-active').filter({ hasText: '2' })).toBeVisible();
  const initialReads = reads.length;
  const initialSummaries = summaries;
  for (let i = 2; i <= 8; i++) {
    count = i;
    await send('run', '42');
    // 同一防抖窗口末尾的无关事件不得覆盖已匹配的刷新标记。
    if (i === 8) await send('run', '99');
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  await expect(page.getByRole('row').filter({ has: page.getByRole('cell', { name: '201', exact: true }) })).toContainText('规则 8 个');
  await expect(page.locator('.ant-statistic-content-value').nth(2)).toHaveText('8');
  await expect(page.locator('.ant-pagination-item-active').filter({ hasText: '2' })).toBeVisible();
  expect(reads.slice(initialReads).every((cursor) => cursor === '2')).toBe(true);
  expect(reads.length - initialReads).toBeGreaterThan(0);
  expect(reads.length - initialReads).toBeLessThanOrEqual(5);
  expect(summaries - initialSummaries).toBeLessThanOrEqual(5);
  // resync 必须补偿当前页，即使没有匹配策略 ID 的增量事件。
  count = 10;
  await send('resync');
  await expect(page.getByRole('row').filter({ has: page.getByRole('cell', { name: '201', exact: true }) })).toContainText('规则 10 个');
  await expect(page.locator('.ant-statistic-content-value').nth(2)).toHaveText('10');
  await expect(page.locator('.ant-pagination-item-active').filter({ hasText: '2' })).toBeVisible();
  await page.getByRole('button', { name: '上一页' }).click();
  await expect(page.getByRole('cell', { name: '301', exact: true })).toBeVisible();
  await expect(page.locator('.ant-pagination-item-active').filter({ hasText: '1' })).toBeVisible();
});

test('revision lookup is bounded and navigates historical snapshots while preserving list filters', async ({ page }) => {
  const current = '18446744073709551615';
  const requested: string[] = [];
  const record = (revision: string) => ({ id: 42, idExact: '42', revisionExact: revision,
    definition: { metadata: { name: 'revision-lookup', description: `snapshot-${revision}` },
      spec: { enabled: true, target: { filesystem: 'lab-a' }, trigger: { type: 'manual' }, rules: { entries: [] } } } });
  await page.route('**/api/policies?*', (route) => route.fulfill({ json: [record(current)] }));
  await page.route('**/api/filesystems', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems/management', (route) => route.fulfill({ json: { resources: [], availableMounts: [], canCreateMount: false } }));
  await page.route(/\/api\/runs\/summary(?:\?|$)/, (route) => route.fulfill({ json: {
    total: 0, queued: 0, running: 0, paused: 0, ended: 0, exceptionRuns: 0,
    completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0' } }));
  await page.route(/\/api\/policies\/42(?:\/revisions\/([0-9]+))?(?:\?|$)/, (route) => {
    const match = new URL(route.request().url()).pathname.match(/revisions\/([0-9]+)/);
    const revision = match?.[1] ?? current;
    requested.push(revision);
    return route.fulfill({ json: record(revision) });
  });
  await page.goto('/console/#/policies/42?filesystem=lab-a&keyword=keep');
  const detail = drawerTitle(page, 'revision-lookup');
  await detail.getByRole('heading', { name: '策略配置', exact: true }).scrollIntoViewIfNeeded();
  await expect(detail.getByText(`snapshot-${current}`, { exact: true })).toBeVisible();
  const select = detail.getByRole('combobox', { name: '历史修订' });
  const revisionControl = detail.locator('.rbh-policy-revision-select .ant-select-selector');
  await expect(revisionControl).toHaveCSS('border-top-width', '0px');
  await expect(revisionControl).toHaveCSS('color', 'rgba(0, 0, 0, 0.45)');
  const revisionValue = detail.locator('.rbh-policy-revision-select .ant-select-selection-item');
  await expect(revisionValue).toHaveCSS('color', 'rgba(0, 0, 0, 0.45)');
  await revisionControl.click();
  await expect(page.locator('.ant-select-dropdown:visible')).toHaveCount(0);
  await detail.getByRole('button', { name: '切换修订', exact: true }).click();
  await expect(page.locator('.ant-select-dropdown:visible')).toBeVisible();
  await expect(revisionValue).toHaveCSS('color', 'rgba(0, 0, 0, 0.45)');
  await select.fill('1');
  const dropdown = page.locator('.ant-select-dropdown:visible');
  await expect(dropdown.getByText('修订 1', { exact: true })).toBeVisible();
  await dropdown.getByText('修订 1', { exact: true }).click();
  await expect(page).toHaveURL(/#\/policies\/42\/revisions\/1\?filesystem=lab-a&keyword=keep$/);
  await expect(detail.getByText('snapshot-1', { exact: true })).toBeVisible();
  expect(requested).toContain('1');
  await detail.getByRole('button', { name: '切换修订', exact: true }).click();
  const longestOption = page.locator('.ant-select-dropdown:visible .ant-select-item-option-content').filter({ hasText: `修订 ${current}` });
  await expect(longestOption).toBeVisible();
  await expect.poll(() => longestOption.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const expectPopupFits = async () => {
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      await expect.poll(() => page.locator('.ant-select-dropdown:visible').evaluate(el => {
        const box = el.getBoundingClientRect();
        return Math.max(0, -box.left, box.right - window.innerWidth);
      }), { message: `修订弹层超出 ${width}px 视口的像素数` }).toBeLessThanOrEqual(0);
      await expect.poll(() => longestOption.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
  };
  await expectPopupFits();

  await expect(page.locator('.ant-select-dropdown:visible .ant-select-item-option-selected')).toHaveAttribute('title', '修订 1');
  await detail.getByRole('button', { name: '切换修订', exact: true }).click();
  await detail.getByRole('link', { name: '查看当前修订' }).click();
  await expect(page).toHaveURL(/#\/policies\/42\?filesystem=lab-a&keyword=keep$/);
  await detail.getByRole('heading', { name: '策略配置', exact: true }).scrollIntoViewIfNeeded();
  await expect(detail.getByText(`snapshot-${current}`, { exact: true })).toBeVisible();
  expect(requested.at(-1)).toBe(current);
  await detail.getByRole('button', { name: '切换修订', exact: true }).click();
  await expectPopupFits();
  await detail.getByRole('button', { name: '切换修订', exact: true }).click();
});

test('run history disables pagination during delayed page loads and prevents duplicate requests on consecutive Next clicks', async ({ page }) => {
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
    const beforeId = new URL(route.request().url()).searchParams.get('page');
    requestedCursors.push(beforeId);
    if (beforeId === '1') {
      return route.fulfill({ json: { items: [makeRun('301')], total: '21', nextCursor: null } });
    }
    if (beforeId === '2') {
      await page2Gate;
      return route.fulfill({ json: { items: [makeRun('201')], total: '21', nextCursor: null } });
    }
    if (beforeId === '3') {
      return route.fulfill({ json: { items: [makeRun('101')], total: '21', nextCursor: null } });
    }
    return route.fulfill({ status: 400, json: { error: `unexpected cursor ${beforeId}` } });
  });

  try {
    await page.goto('/console/#/runs?policyId=42');
    await expect(page.getByRole('cell', { name: '301', exact: true })).toBeVisible();
    await expect(page.locator('.ant-pagination-item-active').filter({ hasText: '1' })).toBeVisible();

    const prevButton = page.getByRole('button', { name: '上一页' });
    const nextButton = page.getByRole('button', { name: '下一页' });
    await expect(nextButton).toBeEnabled();

    await nextButton.click();
    await expect(page.locator('.ant-pagination-item-active').filter({ hasText: '2' })).toBeVisible();
    await expect(nextButton).toBeDisabled();
    await expect(prevButton).toBeDisabled();
    await nextButton.click({ force: true });
    await expect(page.locator('.ant-pagination-item-active').filter({ hasText: '2' })).toBeVisible();
    expect(requestedCursors).toEqual(['1', '2']);

    releasePage2?.();
    await expect(page.getByRole('cell', { name: '201', exact: true })).toBeVisible();
    await expect(nextButton).toBeEnabled();
    await expect(prevButton).toBeEnabled();

    await nextButton.click();
    await expect(page.getByRole('cell', { name: '101', exact: true })).toBeVisible();
    await expect(page.locator('.ant-pagination-item-active').filter({ hasText: '3' })).toBeVisible();
    await expect(nextButton).toBeDisabled();
    expect(requestedCursors).toEqual(['1', '2', '3']);
  } finally {
    releasePage2?.();
  }
});


test('menu groups expand on direct loads and reloads while preserving manual collapse during navigation', async ({ page }) => {
  for (const route of ['/resources', '/policies', '/runs']) {
    await page.goto('about:blank');
    await page.goto(`/console/#${route}`);
    const nav = page.getByRole('navigation', { name: '控制台导航' });
    for (const name of ['Lustre 集群', '分层策略', '执行记录']) await expect(nav.getByRole('link', { name, exact: true })).toBeVisible();
    await page.reload();
    for (const name of ['Lustre 集群', '分层策略', '执行记录']) await expect(nav.getByRole('link', { name, exact: true })).toBeVisible();
    await nav.locator('.ant-menu-submenu-title').filter({ hasText: '存储资源' }).click();
    await expect(nav.getByRole('link', { name: 'Lustre 集群' })).toBeHidden();
    await nav.getByRole('link', { name: route === '/runs' ? '分层策略' : '执行记录', exact: true }).click();
    await expect(nav.getByRole('link', { name: 'Lustre 集群' })).toBeHidden();
  }
});


test('policy statistic counts toggle list filters and removable toolbar tags', async ({ page }) => {
  await page.route('**/api/filesystems', route => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems/management', route => route.fulfill({ json: { canCreateMount: false, resources: [], availableMounts: [] } }));
  let globalSummaryReads = 0;
  await page.route('**/api/runs/summary', route => { globalSummaryReads += 1; return route.fulfill({ json: { completedLastDay: 0 } }); });
  await page.route('**/api/policies?configuredOnly=true&includeLatestRun=true', route => route.fulfill({ json: [true, false].map((enabled, i) => ({
    id: i + 1, idExact: String(i + 1), revision: 1, revisionExact: '1',
    definition: { metadata: { name: enabled ? '启用样例' : '停用样例' }, spec: { enabled, target: { filesystem: 'lab-a' },
      rules: { defaults: { action: { type: 'lustre.pool_migrate', params: { sourcePool: 'hot', targetPool: 'cold' } } }, entries: [{ decision: 'execute' }] } } },
  })) }));
  await page.goto('/console/#/policies');
  await expect(page.getByRole('link', { name: '启用样例', exact: true })).toBeVisible();
  await expect(page.locator('.rbh-policy-statistics .ant-statistic-title')).toHaveText(['已启用', '已停用']);
  await expect(page.locator('.ant-pro-table-list-toolbar').getByText(/共 \d+ 条策略|显示 \d+ \/ \d+ 条策略/)).toHaveCount(0);
  expect(globalSummaryReads).toBe(0);
  await page.getByRole('button', { name: '筛选已停用策略', exact: true }).click();
  await expect(page).toHaveURL(/enabled=disabled/);
  await expect(page.getByRole('link', { name: '启用样例', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '停用样例', exact: true })).toBeVisible();
  const tag = page.locator('.ant-pro-table-list-toolbar-right .rbh-statistic-filter-tag').filter({ hasText: '已停用' });
  await expect(tag).toBeVisible();
  await tag.locator('.ant-tag-close-icon').click();
  await expect(page.getByRole('link', { name: '启用样例', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '筛选已启用策略', exact: true }).press('Space');
  await expect(page.getByRole('link', { name: '停用样例', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '筛选已启用策略', exact: true }).click();
  await expect(page.getByRole('link', { name: '停用样例', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '筛选已启用策略', exact: true }).click();
  await page.getByLabel('搜索策略').fill('不会匹配');
  await page.getByRole('button', { name: '查询', exact: true }).click();
  await expect(page.getByText('没有符合筛选条件的策略')).toBeVisible();
  await page.getByRole('button', { name: '重置筛选', exact: true }).click();
  await expect(page.getByLabel('搜索策略')).toHaveValue('');
  await expect(page).not.toHaveURL(/enabled=/);
  await expect(page.getByRole('link', { name: '启用样例', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: '停用样例', exact: true })).toBeVisible();
});

for (const currentStatus of [404, 500, 502]) {
  test(`historical snapshot remains readable when current policy returns ${currentStatus}`, async ({ page }) => {
    const record = { id: 42, idExact: '42', revisionExact: '3',
      definition: { metadata: { name: 'retained-history', description: 'historical snapshot stays available' },
        spec: { enabled: true, target: { filesystem: 'lab-a' }, trigger: { type: 'manual' }, rules: { entries: [] } } } };
    await page.route('**/api/policies?*', route => route.fulfill({ json: [] }));
    await page.route('**/api/filesystems', route => route.fulfill({ json: [] }));
    await page.route('**/api/filesystems/management', route => route.fulfill({ json: { resources: [], availableMounts: [], canCreateMount: false } }));
    await page.route(/\/api\/runs\/summary(?:\?|$)/, route => route.fulfill({ json: { total: 0, completedObjects: 0 } }));
    await page.route(/\/api\/policies\/42(?:\/revisions\/3)?(?:\?|$)/, route =>
      new URL(route.request().url()).pathname.endsWith('/revisions/3')
        ? route.fulfill({ json: record })
        : route.fulfill({ status: currentStatus, json: { error: currentStatus === 502 ? '' : 'current unavailable' } }));
    await page.goto('/console/#/policies/42/revisions/3');
    const detail = drawerTitle(page, 'retained-history');
    await expect(detail.getByText('historical snapshot stays available', { exact: true })).toBeVisible();
    await expect(detail.getByRole('alert').filter({ hasText: '当前修订暂不可用' })).toContainText('当前修订暂不可用，正在显示历史快照');
    await expect(detail.getByRole('link', { name: '查看当前修订' })).toHaveCount(0);
    await expect(detail.getByRole('button', { name: '重试', exact: true })).toBeVisible();
    await detail.getByRole('button', { name: '切换修订', exact: true }).click();
    const dropdown = page.locator('.ant-select-dropdown:visible');
    await expect(dropdown.getByText('修订 3', { exact: true })).toBeVisible();
    await expect(dropdown.getByText('修订 2', { exact: true })).toBeVisible();
    expect(await dropdown.locator('.ant-select-item-option').count()).toBeLessThanOrEqual(30);
  });
}

test('historical snapshot failure remains an error even when current policy is available', async ({ page }) => {
  await page.route('**/api/policies?*', route => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems', route => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems/management', route => route.fulfill({ json: { resources: [], availableMounts: [], canCreateMount: false } }));
  await page.route(/\/api\/policies\/42(?:\/revisions\/3)?(?:\?|$)/, route =>
    new URL(route.request().url()).pathname.endsWith('/revisions/3')
      ? route.fulfill({ status: 500, json: { error: 'historical unavailable' } })
      : route.fulfill({ json: { idExact: '42', revisionExact: '5' } }));
  await page.goto('/console/#/policies/42/revisions/3');
  const detail = drawerTitle(page, '策略 #42');
  await expect(detail.getByRole('alert')).toContainText('读取策略失败');
  await expect(detail.getByRole('alert')).toContainText('historical unavailable');
  await expect(detail.getByRole('combobox', { name: '历史修订' })).toHaveCount(0);
});

for (const delayedStatus of [200, 500, 'malformed revision']) {
  test(`historical snapshot renders before supplementary discovery completes (${delayedStatus})`, async ({ page }) => {
    const record = (revision: string) => ({ id: 42, idExact: '42', revisionExact: revision,
      definition: { metadata: { name: 'independent-history', description: 'snapshot is immediately readable' },
        spec: { enabled: true, target: { filesystem: 'lab-a' }, trigger: { type: 'manual' }, rules: { entries: [] } } } });
    await page.route('**/api/policies?*', route => route.fulfill({ json: [] }));
    await page.route('**/api/filesystems', route => route.fulfill({ json: [] }));
    await page.route('**/api/filesystems/management', route => route.fulfill({ json: { resources: [], availableMounts: [], canCreateMount: false } }));
    await page.route(/\/api\/runs\/summary(?:\?|$)/, route => route.fulfill({ json: { total: 0, completedObjects: 0 } }));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let snapshots = 0;
    let discoveries = 0;
    await page.route(/\/api\/policies\/42(?:\/revisions\/3)?(?:\?|$)/, async route => {
      if (new URL(route.request().url()).pathname.endsWith('/revisions/3')) {
        snapshots++;
        return route.fulfill({ json: record('3') });
      }
      discoveries++;
      if (discoveries === 1) {
        await gate;
        if (delayedStatus === 500) return route.fulfill({ status: 500, json: { error: 'discovery failed' } });
        if (delayedStatus === 'malformed revision') return route.fulfill({ json: record('invalid') });
      }
      return route.fulfill({ json: record('5') });
    });
    try {
      await page.goto('/console/#/policies/42/revisions/3');
      const detail = drawerTitle(page, 'independent-history');
      // The gate remains closed: this assertion cannot pass if snapshot
      // rendering still waits for the supplementary request or its timeout.
      await expect(detail.getByText('snapshot is immediately readable', { exact: true })).toBeVisible();
      await expect(detail.getByText('正在读取当前修订', { exact: true })).toBeVisible();
      await expect(detail.getByRole('link', { name: '查看当前修订' })).toHaveCount(0);
      expect(discoveries).toBe(1);
      await detail.getByRole('button', { name: '切换修订', exact: true }).click();
      let dropdown = page.locator('.ant-select-dropdown:visible');
      await expect(dropdown.getByText('修订 3', { exact: true })).toBeVisible();
      await expect(dropdown.getByText('修订 5', { exact: true })).toHaveCount(0);
      await detail.getByRole('button', { name: '切换修订', exact: true }).click();
      release();
      if (delayedStatus !== 200) {
        const warning = detail.getByRole('alert').filter({ hasText: '当前修订暂不可用' });
        await expect(warning).toBeVisible();
        await expect(detail.getByText('snapshot is immediately readable', { exact: true })).toBeVisible();
        await warning.getByRole('button', { name: /^重\s*试$/ }).click();
      }
      await expect(detail.getByRole('link', { name: '查看当前修订' })).toBeVisible();
      await expect(detail.getByText('正在读取当前修订', { exact: true })).toHaveCount(0);
      await detail.getByRole('button', { name: '切换修订', exact: true }).click();
      dropdown = page.locator('.ant-select-dropdown:visible');
      await expect(dropdown.getByText('修订 5', { exact: true })).toBeVisible();
      expect(snapshots).toBe(1);
      expect(discoveries).toBe(delayedStatus === 200 ? 1 : 2);
      await expect(detail.getByText('snapshot is immediately readable', { exact: true })).toBeVisible();
    } finally {
      release();
    }
  });
}

test('late supplementary metadata cannot replace another policy after navigation', async ({ page }) => {
  const record = (id: string, revision: string) => ({ id: Number(id), idExact: id, revisionExact: revision,
    definition: { metadata: { name: `history-${id}`, description: `snapshot-${id}` },
      spec: { enabled: true, target: { filesystem: 'lab-a' }, trigger: { type: 'manual' }, rules: { entries: [] } } } });
  await page.route('**/api/policies?*', route => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems', route => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems/management', route => route.fulfill({ json: { resources: [], availableMounts: [], canCreateMount: false } }));
  await page.route(/\/api\/runs\/summary(?:\?|$)/, route => route.fulfill({ json: { total: 0, completedObjects: 0 } }));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let lateResponseSent = false;
  await page.route(/\/api\/policies\/(42|43)(?:\/revisions\/(2|3))?(?:\?|$)/, async route => {
    const parts = new URL(route.request().url()).pathname.split('/');
    const id = parts[3];
    if (parts[4] === 'revisions') return route.fulfill({ json: record(id, parts[5]) });
    if (id === '42') await gate;
    await route.fulfill({ json: record(id, id === '42' ? '99' : '7') });
    if (id === '42') lateResponseSent = true;
  });
  try {
    await page.goto('/console/#/policies/42/revisions/3');
    await expect(drawerTitle(page, 'history-42').getByText('snapshot-42', { exact: true })).toBeVisible();
    await page.goto('/console/#/policies/43/revisions/2');
    const detail = drawerTitle(page, 'history-43');
    await expect(detail.getByText('snapshot-43', { exact: true })).toBeVisible();
    await expect(detail.getByRole('link', { name: '查看当前修订' })).toBeVisible();
    release();
    await expect.poll(() => lateResponseSent).toBe(true);
    await detail.getByRole('button', { name: '切换修订', exact: true }).click();
    const dropdown = page.locator('.ant-select-dropdown:visible');
    await expect(dropdown.getByText('修订 7', { exact: true })).toBeVisible();
    await expect(dropdown.getByText('修订 99', { exact: true })).toHaveCount(0);
    await expect(detail.getByText('snapshot-43', { exact: true })).toBeVisible();
  } finally {
    release();
  }
});

for (const mismatch of ['current policy ID', 'snapshot policy ID', 'snapshot revision']) {
  test(`rejects mismatched ${mismatch}`, async ({ page }) => {
    const record = (id: string, revision: string) => ({ idExact: id, revisionExact: revision,
      definition: { metadata: { name: 'identity-history', description: 'correct historical snapshot' },
        spec: { enabled: true, target: { filesystem: 'lab-a' }, trigger: { type: 'manual' }, rules: { entries: [] } } } });
    await page.route('**/api/policies?*', route => route.fulfill({ json: [] }));
    await page.route('**/api/filesystems', route => route.fulfill({ json: [] }));
    await page.route('**/api/filesystems/management', route => route.fulfill({ json: { resources: [], availableMounts: [], canCreateMount: false } }));
    await page.route(/\/api\/runs\/summary(?:\?|$)/, route => route.fulfill({ json: { total: 0, completedObjects: 0 } }));
    await page.route(/\/api\/policies\/42(?:\/revisions\/3)?(?:\?|$)/, route => {
      const snapshot = new URL(route.request().url()).pathname.endsWith('/revisions/3');
      const id = mismatch === (snapshot ? 'snapshot policy ID' : 'current policy ID') ? '43' : '42';
      const revision = snapshot ? (mismatch === 'snapshot revision' ? '4' : '3') : '99';
      return route.fulfill({ json: record(id, revision) });
    });
    await page.goto('/console/#/policies/42/revisions/3');
    if (mismatch !== 'current policy ID') {
      const error = mismatch === 'snapshot revision' ? '策略响应修订不匹配' : '策略响应 ID 不匹配';
      await expect(drawerTitle(page, '策略 #42').getByRole('alert')).toContainText(error);
      await expect(page.getByText('correct historical snapshot', { exact: true })).toHaveCount(0);
    } else {
      const detail = drawerTitle(page, 'identity-history');
      await expect(detail.getByText('correct historical snapshot', { exact: true })).toBeVisible();
      await expect(detail.getByRole('button', { name: '重试', exact: true })).toBeVisible();
      await expect(detail.getByRole('link', { name: '查看当前修订' })).toHaveCount(0);
      await detail.getByRole('button', { name: '切换修订', exact: true }).click();
      await expect(page.locator('.ant-select-dropdown:visible').getByText('修订 99', { exact: true })).toHaveCount(0);
    }
  });
}

for (const [id, prefix] of [['42', '000'], ['9007199254740993', '000'], ['18446744073709551615', '000'], ['18446744073709551615', '%2B000']]) {
  const routeId = `${prefix}${id}`;
  for (const historical of [false, true]) {
    test(`policy route ID ${routeId} preserves ${historical ? 'historical' : 'current'} identity`, async ({ page }) => {
      const record = (revision: string) => ({ idExact: id, revisionExact: revision,
        definition: { metadata: { name: 'padded-identity', description: 'valid snapshot' },
          spec: { enabled: true, target: { filesystem: 'lab-a' }, trigger: { type: 'manual' }, rules: { entries: [] } } } });
      await page.route('**/api/policies?*', route => route.fulfill({ json: [] }));
      await page.route('**/api/filesystems', route => route.fulfill({ json: [] }));
      await page.route('**/api/filesystems/management', route => route.fulfill({ json: { resources: [], availableMounts: [], canCreateMount: false } }));
      const policyEndpoint = new RegExp(`/api/policies/(?:%2B)?0*${id}(?:/revisions/0003)?(?:\\?|$)`, 'i');
      await page.route(policyEndpoint, route =>
        route.fulfill({ json: record(new URL(route.request().url()).pathname.endsWith('/revisions/0003') ? '3' : '7') }));
      await page.goto(`/console/#/policies/${routeId}${historical ? '/revisions/0003' : ''}`);
      const detail = drawerTitle(page, 'padded-identity');
      await expect(detail.getByText('valid snapshot', { exact: true })).toBeVisible();
      await expect(detail.getByText('策略响应 ID 不匹配')).toHaveCount(0);
      if (historical) {
        await expect(detail.getByRole('link', { name: '查看当前修订' })).toBeVisible();
        await detail.getByRole('button', { name: '切换修订', exact: true }).click();
        await expect(page.locator('.ant-select-dropdown:visible').getByText('修订 7', { exact: true })).toBeVisible();
      }
    });
  }
}

test('revision dropdown keeps the documented 50-entry allocation bound', async ({ page }) => {
  const record = (revision: string) => ({ idExact: '42', revisionExact: revision,
    definition: { metadata: { name: 'bounded-options', description: 'valid snapshot' },
      spec: { enabled: true, target: { filesystem: 'lab-a' }, trigger: { type: 'manual' }, rules: { entries: [] } } } });
  await page.route('**/api/policies?*', route => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems', route => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems/management', route => route.fulfill({ json: { resources: [], availableMounts: [], canCreateMount: false } }));
  await page.route(/\/api\/runs\/summary(?:\?|$)/, route => route.fulfill({ json: { total: 0, completedObjects: 0 } }));
  await page.route(/\/api\/policies\/42(?:\/revisions\/3)?(?:\?|$)/, route =>
    route.fulfill({ json: record(new URL(route.request().url()).pathname.endsWith('/revisions/3') ? '3' : '60') }));
  await page.goto('/console/#/policies/42/revisions/3');
  const detail = drawerTitle(page, 'bounded-options');
  await expect(detail.getByText('valid snapshot', { exact: true })).toBeVisible();
  // Wait for the supplementary revision 60; the degraded 3-entry list would
  // otherwise satisfy the bound even without the cap.
  await expect(detail.getByRole('link', { name: '查看当前修订' })).toBeVisible();
  await detail.getByRole('button', { name: '切换修订', exact: true }).click();
  // The list is virtualised, so count the scrollable height instead of DOM nodes.
  const total = await page.locator('.ant-select-dropdown:visible .rc-virtual-list-holder').evaluate(holder => {
    const option = holder.querySelector<HTMLElement>('.ant-select-item-option');
    return option?.offsetHeight ? Math.round(holder.scrollHeight / option.offsetHeight) : 0;
  });
  expect(total).toBe(50);
});

test('editable detail hides the migration direction when every rule skips it', async ({ page }) => {
  // Defaults still carry pools, but no rule executes them, so policyPoolPair()
  // is null and the detail must not advertise a migration that cannot happen.
  const definition = {
    apiVersion: 'hsm.storage.io/v1alpha3', kind: 'Policy', metadata: { name: '全部保留策略' },
    spec: {
      enabled: true,
      target: { filesystem: 'lab-a', objectType: 'file', where: true, directoryScope: { root: '/team', excludedSubtrees: [] } },
      trigger: { type: 'periodic', interval: '1h' },
      objective: { type: 'exhaust' },
      rules: {
        defaults: { action: { type: 'lustre.pool_migrate', params: { sourcePool: 'hot', targetPool: 'cold', maxFileBytes: '1MiB' } } },
        exclude: [],
        entries: [{ name: '保留', priority: 1, match: true, decision: 'skip' }],
      },
      execution: {
        activation: { mode: 'enforced' },
        budget: { run: { maxOperations: 10, maxSubmitAttempts: 10, maxObjectLogicalBytes: '1MiB', maxDuration: '1m' } },
      },
    },
  };
  await page.route('**/api/policies?*', route => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems', route => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems/management', route => route.fulfill({ json: { resources: [], availableMounts: [], canCreateMount: false } }));
  await page.route(/\/api\/runs\/summary(?:\?|$)/, route => route.fulfill({ json: { total: 0, completedObjects: 0 } }));
  await page.route(/\/api\/policies\/77(?:\?|$)/, route => route.fulfill({ json: { idExact: '77', revisionExact: '7', definition } }));
  await page.goto('/console/#/policies/77');
  const detail = drawerTitle(page, '全部保留策略');
  await expect(detail.locator('.rbh-policy-configuration-design')).toBeVisible();
  await expect(detail.getByText(/此策略超出向导的可编辑范围/)).toHaveCount(0);
  const basics = detail.locator('.rbh-policy-config-basics');
  await expect(basics.getByText('迁移方向', { exact: true })).toBeVisible();
  await expect(detail.locator('.rbh-policy-migration-direction')).toHaveCount(0);
  await expect(basics).not.toContainText('hot');
  await expect(basics).not.toContainText('cold');
});

test('revision search keeps an exact hit that the recent-50 window would otherwise drop', async ({ page }) => {
  const record = (revision: string) => ({ idExact: '42', revisionExact: revision,
    definition: { metadata: { name: 'search-hit', description: 'valid snapshot' },
      spec: { enabled: true, target: { filesystem: 'lab-a' }, trigger: { type: 'manual' }, rules: { entries: [] } } } });
  await page.route('**/api/policies?*', route => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems', route => route.fulfill({ json: [] }));
  await page.route('**/api/filesystems/management', route => route.fulfill({ json: { resources: [], availableMounts: [], canCreateMount: false } }));
  await page.route(/\/api\/runs\/summary(?:\?|$)/, route => route.fulfill({ json: { total: 0, completedObjects: 0 } }));
  await page.route(/\/api\/policies\/42(?:\/revisions\/3)?(?:\?|$)/, route =>
    route.fulfill({ json: record(new URL(route.request().url()).pathname.endsWith('/revisions/3') ? '3' : '60') }));
  await page.goto('/console/#/policies/42/revisions/3');
  const detail = drawerTitle(page, 'search-hit');
  await expect(detail.getByRole('link', { name: '查看当前修订' })).toBeVisible();
  await detail.getByRole('button', { name: '切换修订', exact: true }).click();
  const dropdown = page.locator('.ant-select-dropdown:visible');
  await expect(dropdown.getByText('修订 60', { exact: true })).toBeVisible();
  // 修订 11 sits at the tail of the recent-50 window; pinning 修订 3 must not evict it.
  await detail.locator('.rbh-policy-revision-select input').fill('11');
  await expect(dropdown.getByText('修订 11', { exact: true })).toBeVisible();
  await detail.locator('.rbh-policy-revision-select input').fill('');
  await expect(dropdown.getByText('修订 3', { exact: true })).toBeVisible();
});
