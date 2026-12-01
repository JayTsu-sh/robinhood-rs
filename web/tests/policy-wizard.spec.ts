import { expect, test, type Page } from '@playwright/test';
import type { Capacity, FilesystemResource } from '../src/services/tiering';
import { drawerTitle, pageTitle } from './page-title';

async function select(page: Page, label: string, option: string) {
  const control = page.getByLabel(label, { exact: false }).and(page.getByRole('combobox'));
  await control.press('ArrowDown');
  const list = page.locator(`[id="${await control.getAttribute('aria-controls')}"]`);
  const escaped = option.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await list.getByRole('option', { name: new RegExp(`^${escaped}(?:$| (?:可用|容量))`) }).click();
}

async function mockWizardResources(page: Page) {
  const capacity: Capacity = { status: 'missing', attemptedAt: null, sample: null, reason: null };
  await page.route('**/api/filesystems', (route) => route.fulfill({
    json: ['lab-a', 'lab-b'].map((id): FilesystemResource => ({
      id, mountPath: `/mnt/${id}`, mountStatus: 'mounted', collectionStatus: 'collected',
      observedAt: null, mount: null, capacity, tieringAvailable: true, reason: null,
      pools: ['hot', 'cold'].map((name, index) => ({ name, eligible: true, ostIndices: [index], reason: null, capacity })),
    })),
  }));
  for (const resource of ['execution-profiles', 'authorization-policies', 'approval-policies']) {
    await page.route(`**/api/${resource}`, (route) => route.fulfill({
      json: [{ name: 'builtin-preview', revision: 1 }],
    }));
  }
}

test('a tiering draft can be resumed and revalidated after changing the filesystem', async ({ page }) => {
  await mockWizardResources(page);
  await page.goto('/console/#/policies');
  await page.getByRole('link', { name: '新建策略' }).click();
  await expect(drawerTitle(page, '新建策略')).toBeVisible();
  await expect(page.getByRole('radio', { name: '集群内分层' })).toBeChecked();
  await expect(page.getByRole('radio', { name: /跨存储分层.*暂未开放/ })).toBeDisabled();
  await page.getByRole('button', { name: '下一步' }).click();
  await expect(page.getByText('请输入策略名称')).toBeVisible();
  await page.getByLabel('策略名称').fill('daily-tiering');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByLabel('起始目录').fill('/team');
  await page.getByRole('button', { name: '添加排除目录' }).click();
  await page.getByLabel('排除子目录 1').fill('/team/archive');
  await page.getByRole('button', { name: '保存草稿' }).click();
  await expect(page.getByText('草稿已保存到当前浏览器')).toBeVisible();
  const nav = page.getByRole('navigation', { name: '控制台导航' });
  const lustreLink = () => nav.getByRole('link', { name: 'Lustre 文件系统' });
  // 分组在 SubMenu 里，先展开才能点到「Lustre 文件系统」。
  await nav.locator('.ant-menu-submenu-title').filter({ hasText: '存储资源' }).click();
  page.once('dialog', (dialog) => dialog.dismiss());
  await lustreLink().click();
  await expect(drawerTitle(page, '新建策略')).toBeVisible();
  page.once('dialog', (dialog) => dialog.accept());
  await lustreLink().click();
  await expect(pageTitle(page, 'Lustre 文件系统')).toBeVisible();
  await page.goto('/console/#/policies/new');
  await page.getByRole('button', { name: '恢复草稿' }).click();
  await expect(page.getByLabel('策略名称')).toHaveValue('daily-tiering');
  await page.getByRole('button', { name: '下一步' }).click();
  await expect(page.getByLabel('排除子目录 1')).toHaveValue('/team/archive');
  await page.getByRole('button', { name: '上一步' }).click();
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

test('the wizard hides approval policy UI but keeps governance.approvalPolicyRef on save and edit', async ({ page }) => {
  const capacity: Capacity = { status: 'missing', attemptedAt: null, sample: null, reason: null };
  await page.route('**/api/filesystems', (route) => route.fulfill({
    json: [{
      id: 'lab-a', mountPath: '/mnt/lab-a', mountStatus: 'mounted', collectionStatus: 'collected',
      observedAt: null, mount: null, capacity, tieringAvailable: true, reason: null,
      pools: ['hot', 'cold'].map((name, index) => ({ name, eligible: true, ostIndices: [index], reason: null, capacity })),
    } as FilesystemResource],
  }));
  for (const resource of ['execution-profiles', 'authorization-policies', 'approval-policies']) {
    await page.route(`**/api/${resource}`, (route) => route.fulfill({
      json: [{ name: 'builtin-preview', revision: 1 }],
    }));
  }
  await page.route('**/api/runs/summary*', (route) => route.fulfill({ json: {
    total: 0, queued: 0, running: 0, paused: 0, awaitingApproval: 0, ended: 0,
    exceptionRuns: 0, completedObjects: 0, failedObjects: 0, completedLastDay: 0,
    completedLogicalBytes: '0',
  } }));
  const saves: { spec: { governance: { authorizationRef: string; approvalPolicyRef: string } }; metadata: { name: string } }[] = [];
  await page.route(/\/api\/policies(?:\?|$)/, (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    saves.push(route.request().postDataJSON());
    return route.fulfill({ status: 201, json: { idExact: '7', revisionExact: '1' } });
  });
  let revision = 1;
  await page.route((url) => url.pathname === '/api/policies/7', (route) => {
    if (route.request().method() === 'PUT') {
      saves.push(route.request().postDataJSON());
      revision += 1;
      return route.fulfill({ json: { idExact: '7', revisionExact: String(revision) } });
    }
    return route.fulfill({ json: {
      id: 7, revision, idExact: '7', revisionExact: String(revision),
      definition: saves.at(-1), resourceBindings: null, modifiedBy: '测试',
    } });
  });

  const approvalField = page.getByLabel('审批策略');
  await page.goto('/console/#/policies/new');
  await page.getByLabel('策略名称').fill('approval-hidden');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  for (let i = 0; i < 4; i += 1) await page.getByRole('button', { name: '下一步' }).click();
  // 执行步骤仍展示执行配置与授权策略，但不再出现审批策略字段。
  await expect(approvalField).toHaveCount(0);
  await expect(page.getByLabel('授权策略')).toHaveCount(1);
  await expect(page.getByLabel('执行配置')).toHaveCount(1);
  await page.getByRole('button', { name: '下一步' }).click();
  // 第 5 步汇总与「已确认配置」侧栏同样不出现审批策略。
  await expect(page.getByText('审批策略', { exact: true })).toHaveCount(0);
  await expect(page.getByText('授权策略', { exact: true }).first()).toBeVisible();

  await page.getByRole('button', { name: '保存策略' }).click();
  await expect.poll(() => saves.length).toBe(1);
  // 仅隐藏 UI：新建默认 builtin-preview 仍写入治理载荷。
  expect(saves[0].spec.governance).toEqual({ authorizationRef: 'builtin-preview', approvalPolicyRef: 'builtin-preview' });
  const detail = drawerTitle(page, 'approval-hidden');
  await expect(detail).toBeVisible();

  // 编辑沿用原值：字段依旧隐藏，提交载荷继续保持 approvalPolicyRef。
  await page.getByRole('link', { name: '编辑策略' }).click();
  await expect(drawerTitle(page, '编辑策略')).toBeVisible();
  for (let i = 0; i < 4; i += 1) await page.getByRole('button', { name: '下一步' }).click();
  await expect(approvalField).toHaveCount(0);
  await page.getByRole('button', { name: '下一步' }).click();
  await expect(page.getByText('审批策略', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '保存策略' }).click();
  await expect.poll(() => saves.length).toBe(2);
  expect(saves[1].spec.governance).toEqual({ authorizationRef: 'builtin-preview', approvalPolicyRef: 'builtin-preview' });
  expect(saves[1].metadata.name).toBe('approval-hidden');
});

test('the policy form drawer keeps a sticky footer and preserves list filters when closed', async ({ page }) => {
  const capacity: Capacity = { status: 'missing', attemptedAt: null, sample: null, reason: null };
  await page.route('**/api/filesystems', (route) => route.fulfill({
    json: ['lab-a', 'lab-b'].map((id): FilesystemResource => ({
      id, mountPath: `/mnt/${id}`, mountStatus: 'mounted', collectionStatus: 'collected',
      observedAt: null, mount: null, capacity, tieringAvailable: true, reason: null,
      pools: ['hot', 'cold'].map((name, index) => ({ name, eligible: true, ostIndices: [index], reason: null, capacity })),
    })),
  }));
  for (const resource of ['execution-profiles', 'authorization-policies', 'approval-policies']) {
    await page.route(`**/api/${resource}`, (route) => route.fulfill({
      json: [{ name: 'builtin-preview', revision: 1 }],
    }));
  }
  await page.route('**/api/runs/summary', (route) => route.fulfill({ json: {
    total: 0, queued: 0, running: 0, paused: 0, awaitingApproval: 0, ended: 0,
    exceptionRuns: 0, completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
  } }));
  await page.route('**/api/policies?configuredOnly=*&includeLatestRun=true', (route) =>
    route.fulfill({ json: Array.from({ length: 12 }, (_, index) => ({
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
    })) }),
  );

  // 视口压矮，保证首屏表单就超过内容区高度，才能验证「内部滚动 + sticky footer」。
  await page.setViewportSize({ width: 1440, height: 420 });
  await page.goto('/console/#/policies?filesystem=lab-a');
  await expect(page.getByRole('row').filter({ hasText: '策略 01' })).toBeVisible();
  await page.locator('.ant-pagination-item-2').click();
  await expect(page.locator('.ant-pagination-item-active')).toHaveText('2');

  await page.getByRole('link', { name: '新建策略' }).click();
  const drawer = drawerTitle(page, '新建策略');
  await expect(drawer).toBeVisible();
  await expect(drawer.getByLabel('策略名称')).toBeVisible();
  // 表单抽屉宽度收在 680-760：比详情抽屉（1100）窄，比常规表单宽。
  const drawerBox = await drawer.boundingBox();
  expect(drawerBox).not.toBeNull();
  expect(drawerBox!.width).toBeGreaterThanOrEqual(680);
  expect(drawerBox!.width).toBeLessThanOrEqual(760);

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
      resourceBindings: [{ kind: 'ExecutionProfile', name: 'builtin-preview', revision: 3 }],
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
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  for (let step = 0; step < 5; step += 1) {
    await page.getByRole('button', { name: '下一步' }).click();
  }
  const calculate = page.getByRole('button', { name: '计算预览' });
  const result = page.getByRole('region', { name: '预览结果' });
  await calculate.click();
  await expect(page.getByText('目标池暂不可用', { exact: true })).toBeVisible();
  await expect(result).toHaveCount(0);

  await calculate.click();
  await expect(result).toContainText('9,007,199,254,740,993');
  await expect(page.getByText('预览失败', { exact: true })).toHaveCount(0);
  await expect(result).toContainText('链接位于范围外');
  await expect(result).toContainText('链接位于排除子树');
  await expect(result).toContainText('链接证据不完整');
  await expect(result).toContainText('builtin-preview');
});

test('the compiled wizard previews and saves a real disabled revision, with exact read-only export and edit conflicts', { tag: '@daemon' }, async ({ page, request, baseURL }) => {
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
    await page.getByRole('button', { name: '计算预览' }).click();
    await expect(result.locator('.ant-statistic-content').first()).toHaveText(String(expected));
  }

  await page.goto('/console/#/policies/new');
  await page.getByLabel('策略名称').fill(name);
  await select(page, 'Lustre 文件系统', filesystem!);
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  await next();
  await page.getByLabel('起始目录').fill('/team');
  await page.getByRole('button', { name: '添加排除目录' }).click();
  await page.getByLabel('排除子目录 1').fill('/team/archive');
  await page.getByRole('button', { name: '添加条件' }).last().click();
  await select(page, '比较', '=');
  await select(page, '单位', 'B');
  await page.getByLabel('数值').fill('200');
  await next();
  await page.getByLabel('规则名称 1').fill('保留优先');
  await select(page, '动作 1', '保留');
  await page.getByRole('button', { name: '添加规则' }).click();
  await page.getByLabel('规则名称 2').fill('迁移候选');
  await page.getByRole('button', { name: '添加条件' }).last().click();
  await select(page, '文件属性', '最后修改时间');
  await select(page, '单位', '秒');
  await page.getByLabel('数值').fill('1');
  await next();
  await page.getByLabel('限制每日准入窗口').check();
  await page.getByLabel('结束时刻').fill('22:00');
  await next();
  await expect(page.getByText('结束时刻须有效且不同于开始时刻')).toBeVisible();
  await page.getByLabel('结束时刻').fill('06:00');
  await next();
  await page.getByLabel('单轮最大操作数').fill('11');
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
  await expect(drawerTitle(page, name)).toBeVisible();
  await expect(page.getByText('已停用', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '启用策略' })).toBeVisible();
  await expect(page.getByRole('button', { name: '立即运行' })).toBeDisabled();
  const pathMatch = /\/policies\/(\d+)$/.exec(page.url());
  expect(pathMatch).not.toBeNull();
  const id = pathMatch![1];
  const path = `/api/policies/${id}`;
  const current = await (await request.get(path)).json();
  expect(current.definition.spec.enabled).toBe(false);
  expect(current.definition.spec.execution.budget.run.maxOperations).toBe(11);
  expect(current.definition.spec.rules.entries.map(({ name }: { name: string }) => name)).toEqual(['迁移候选', '保留优先']);
  expect(await (await request.get(`${path}/runs`)).json()).toEqual([]);
  const savedPreview = await (await request.post(`${path}/preview`)).json();
  expect(savedPreview).toMatchObject({ revision: 1, candidateCount: 1, estimatedBytes: 100 });
  await page.reload();
  await page.getByRole('tab', { name: '策略配置' }).click();
  await expect(page.locator('pre')).toContainText('迁移候选');
  // 任务 38：编辑入口在「策略概览」内容里（头部不放操作），先切回概览。
  await page.getByRole('tab', { name: '策略概览' }).click();
  await page.getByRole('link', { name: '编辑策略' }).click();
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
  await expect(page.getByText(/此策略超出向导的可编辑范围/)).toBeVisible();
  await page.getByRole('tab', { name: '策略配置' }).click();
  await expect(page.locator('pre')).toContainText('9007199254740993');
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出策略 JSON' }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe(`${name}-readonly-r1.json`);
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  expect(Buffer.concat(chunks).toString('utf-8')).toContain('9007199254740993');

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

test('the wizard falls back to the default authorization ref when the authorization list returns 405', async ({ page }) => {
  const capacity: Capacity = { status: 'missing', attemptedAt: null, sample: null, reason: null };
  await page.route('**/api/filesystems', (route) => route.fulfill({
    json: [{
      id: 'lab-a', mountPath: '/mnt/lab-a', mountStatus: 'mounted', collectionStatus: 'collected',
      observedAt: null, mount: null, capacity, tieringAvailable: true, reason: null,
      pools: ['hot', 'cold'].map((name, index) => ({ name, eligible: true, ostIndices: [index], reason: null, capacity })),
    } as FilesystemResource],
  }));
  await page.route('**/api/execution-profiles', (route) => route.fulfill({
    json: [{ name: 'builtin-preview', revision: 1 }],
  }));
  // 部署后端未开放该读取路由时的真实响应：405。
  await page.route('**/api/authorization-policies', (route) =>
    route.fulfill({ status: 405, body: 'Method Not Allowed' }));
  await page.route('**/api/runs/summary*', (route) => route.fulfill({ json: {
    total: 0, queued: 0, running: 0, paused: 0, awaitingApproval: 0, ended: 0,
    exceptionRuns: 0, completedObjects: 0, failedObjects: 0, completedLastDay: 0, completedLogicalBytes: '0',
  } }));
  const saves: { spec: { governance: { authorizationRef: string } } }[] = [];
  await page.route(/\/api\/policies(?:\?|$)/, (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    saves.push(route.request().postDataJSON());
    return route.fulfill({ status: 201, json: { idExact: '11', revisionExact: '1' } });
  });
  await page.route((url) => url.pathname === '/api/policies/11', (route) => route.fulfill({ json: {
    id: 11, revision: 1, idExact: '11', revisionExact: '1',
    definition: saves.at(-1), resourceBindings: null, modifiedBy: '测试',
  } }));

  await page.goto('/console/#/policies/new');
  await page.getByLabel('策略名称').fill('fallback-auth');
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  for (let i = 0; i < 4; i += 1) await page.getByRole('button', { name: '下一步' }).click();
  // 向导仍停在执行步骤：授权策略降级为默认引用，并给一条不打断的提示。
  const authorizationItem = page.locator('.ant-form-item')
    .filter({ has: page.getByLabel('授权策略', { exact: true }) });
  await expect(authorizationItem.locator('.ant-select-selection-item')).toHaveText('builtin-preview');
  await expect(authorizationItem.getByText('授权策略列表读取失败，已降级为默认引用')).toBeVisible();
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByRole('button', { name: '保存策略' }).click();
  await expect.poll(() => saves.length).toBe(1);
  expect(saves[0].spec.governance.authorizationRef).toBe('builtin-preview');
  await expect(drawerTitle(page, 'fallback-auth')).toBeVisible();
});
