import { expect, test, type Page } from '@playwright/test';
import type { Capacity, FilesystemResource } from '../src/services/tiering';

async function select(page: Page, label: string, option: string) {
  const control = page.getByLabel(label, { exact: false }).and(page.getByRole('combobox'));
  await control.scrollIntoViewIfNeeded();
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

async function mockWizardResources(page: Page) {
  const capacity: Capacity = { status: 'missing', attemptedAt: null, sample: null, reason: null };
  await page.route('**/api/filesystems', (route) => route.fulfill({
    json: ['lab-a', 'lab-b'].map((id): FilesystemResource => ({
      id, mountPath: `/mnt/${id}`, mountStatus: 'mounted', collectionStatus: 'collected',
      observedAt: null, mount: null, capacity, tieringAvailable: true, reason: null,
      pools: ['hot', 'cold'].map((name, index) => ({ name, eligible: true, ostIndices: [index], reason: null, capacity })),
    })),
  }));
}

test('the wizard validates filesystem changes and discards unsaved forms without draft actions', async ({ page }) => {
  await mockWizardResources(page);
  await page.goto('/console/#/policies');
  await page.getByRole('link', { name: '新建策略' }).click();
  await expect(page.getByRole('heading', { name: '新建策略' })).toBeVisible();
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
  await expect(page.getByRole('button', { name: /保存草稿|恢复草稿/ })).toHaveCount(0);
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.getByRole('link', { name: 'Lustre 集群' }).click();
  await expect(page.getByRole('heading', { name: '新建策略' })).toBeVisible();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('link', { name: 'Lustre 集群' }).click();
  await expect(page.getByRole('heading', { name: 'Lustre 集群' })).toBeVisible();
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

test('the wizard retries a failed preview and displays exact bytes and directory scope outcomes', async ({ page }) => {
  await mockWizardResources(page);
  await page.route('**/api/policies/preview', (route) => route.fulfill({
    json: {
      revision: null,
      candidateCount: 2,
      estimatedBytes: 9007199254740992,
      estimatedBytesExact: '9007199254740993',
      resourceBindings: [
        { kind: 'ActionContract', name: 'lustre.pool_migrate', revision: 1 },
        { kind: 'Selector', name: 'cold-files', revision: 2 },
      ],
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
  await expect(result).toContainText('资源修订');
  await expect(result).toContainText('ActionContract');
  await expect(result).toContainText('lustre.pool_migrate · 修订 1');
  await expect(result).toContainText('Selector');
  await expect(result).toContainText('cold-files · 修订 2');
});

test('step 5, preview, and policy details omit governance bindings while keeping remaining resource revisions', async ({ page }) => {
  await mockWizardResources(page);
  const governanceRequests: string[] = [];
  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname;
    if (/^\/api\/(?:execution-profiles|authorization-policies|approval-policies|system-safety-policies)(?:\/|$)/.test(pathname)) {
      governanceRequests.push(pathname);
    }
  });
  let previewPayload: Record<string, unknown> | undefined;
  let savedPayload: Record<string, unknown> | undefined;
  const bindings = [
    { kind: 'ActionContract', name: 'lustre.pool_migrate', revision: 1 },
    { kind: 'Selector', name: 'cold-files', revision: 2 },
  ];
  await page.route('**/api/policies/preview', (route) => {
    previewPayload = route.request().postDataJSON() as Record<string, unknown>;
    return route.fulfill({
      json: {
        revision: null,
        candidateCount: 0,
        estimatedBytes: 0,
        estimatedBytesExact: '0',
        resourceBindings: bindings,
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
      resourceBindings: bindings,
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
  await select(page, 'Lustre 文件系统', 'lab-a');
  await select(page, '源池', 'hot');
  await select(page, '目标池', 'cold');
  for (let step = 0; step < 4; step += 1) {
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
  await select(page, '执行模式', '实际执行');
  await assertStep5OnlyExecutionMode();
  expect(governanceRequests).toEqual([]);

  await page.getByRole('button', { name: '下一步' }).click();
  for (const removed of ['执行配置', '授权策略', '审批策略', '逐次运行审批']) {
    await expect(page.getByText(removed)).toHaveCount(0);
  }
  await page.getByRole('button', { name: '计算预览' }).click();
  const previewResult = page.getByRole('region', { name: '预览结果' });
  await expect(previewResult).toBeVisible();
  await expect(previewResult).toContainText('资源修订');
  await expect(previewResult).toContainText('ActionContract');
  await expect(previewResult).toContainText('Selector');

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

  await expect(page.getByRole('tab', { name: '策略配置' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '刷新', exact: true })).toHaveCount(0);
  await expect(page.getByText('基本与目标')).toHaveCount(0);
  for (const label of ['起始目录', '排除子目录', '启动方式']) {
    await expect(page.getByText(label, { exact: true })).toHaveCount(1);
  }
  for (const removed of ['执行配置', '授权策略', '审批策略', '逐次运行审批']) {
    await expect(page.getByText(removed)).toHaveCount(0);
  }
  await expect(page.getByText('资源修订')).toBeVisible();
  await expect(page.getByText('lustre.pool_migrate · 修订 1')).toBeVisible();
  await expect(page.getByText('cold-files · 修订 2')).toBeVisible();

  await page.getByRole('link', { name: '编辑策略' }).click();
  for (let step = 0; step < 4; step += 1) {
    await page.getByRole('button', { name: '下一步' }).click();
  }
  await assertStep5OnlyExecutionMode();
  expect(governanceRequests).toEqual([]);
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
        directoryScope: { root: '/projects/archive', excludedSubtrees: ['/projects/archive/tmp'] },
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
      resourceBindings: [],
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
  await expect(page.getByText(/此策略超出向导的可编辑范围/)).toBeVisible();
  await expect(page.getByText('起始目录', { exact: true })).toBeVisible();
  await expect(page.getByText('/projects/archive', { exact: true })).toBeVisible();
  await expect(page.getByText('排除子目录', { exact: true })).toBeVisible();
  await expect(page.getByText('/projects/archive/tmp', { exact: true })).toBeVisible();
  await expect(page.getByText('启动方式', { exact: true })).toBeVisible();
  await expect(page.getByText('2h', { exact: true })).toBeVisible();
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
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  await expect(page.getByText('已停用', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '启用' })).toBeVisible();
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
  await expect(page.locator('pre')).toContainText('迁移候选');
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
  await expect(page.getByText('起始目录', { exact: true })).toBeVisible();
  await expect(page.getByText('排除子目录', { exact: true })).toBeVisible();
  await expect(page.getByText('启动方式', { exact: true })).toBeVisible();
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
  await expect(page.getByRole('heading', { name: active.metadata.name, exact: true })).toBeVisible();
  const edited = await (await request.get(`/api/policies/${activeId}`)).json();
  expect(edited).toMatchObject({ revision: 2, definition: { spec: { enabled: true } } });
});
