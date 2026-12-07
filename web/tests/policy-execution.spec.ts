import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { expect, test, type APIRequestContext } from '@playwright/test';
import type { FileOperation } from '../src/services/executions';
import { selectFilesystem } from './select-filesystem';

const action = 'lustre.pool_migrate';

test('an operator creates a scoped policy in the console and downloads real Lustre results', { tag: '@daemon' }, async ({ page, request }) => {
  const fixture = {
    RBH_CONSOLE_EXECUTION_TEST_ROOT: process.env.RBH_CONSOLE_EXECUTION_TEST_ROOT,
    RBH_CONSOLE_EXECUTION_TEST_MOUNT: process.env.RBH_CONSOLE_EXECUTION_TEST_MOUNT,
    RBH_CONSOLE_EXECUTION_TEST_FS: process.env.RBH_CONSOLE_EXECUTION_TEST_FS,
    RBH_CONSOLE_EXECUTION_TEST_TOKEN: process.env.RBH_CONSOLE_EXECUTION_TEST_TOKEN,
  };
  test.skip(Object.values(fixture).every((value) => value === undefined), 'requires a disposable Lustre directory, daemon and writer');
  const missing = Object.entries(fixture).filter(([, value]) => !value?.trim()).map(([name]) => name);
  if (missing.length > 0) throw new Error(`Missing Lustre console test settings: ${missing.join(', ')}`);
  const {
    RBH_CONSOLE_EXECUTION_TEST_ROOT: root, RBH_CONSOLE_EXECUTION_TEST_MOUNT: mount,
    RBH_CONSOLE_EXECUTION_TEST_FS: filesystem, RBH_CONSOLE_EXECUTION_TEST_TOKEN: token,
  } = fixture;
  test.setTimeout(120_000);
  const writer = { Authorization: `Bearer ${token}` };
  const lfs = (...args: string[]) => execFileSync('lfs', args, { encoding: 'utf8' }).trim();
  const fid = (file: string) => lfs('path2fid', file);
  const pool = (file: string) => lfs('getstripe', '-p', file);
  const ost = (file: string) => Number(lfs('getstripe', '-i', file));
  const files = ['team/allowed', 'team/outside', 'team/excluded', 'team/archived', 'team/periodic', 'team-other/unscoped']
    .map((name) => join(root!, name));
  const allowed = files[0];
  const alias = join(root!, 'team', 'allowed-link');
  mkdirSync(join(root!, 'team', 'archive'), { recursive: true });
  mkdirSync(join(root!, 'team-other'));
  files.forEach((file, index) => {
    lfs('setstripe', '-p', 'hot', '-c', '1', file);
    writeFileSync(file, Buffer.alloc((index + 1) * 100, index + 1));
  });
  linkSync(allowed, alias);
  linkSync(files[1], join(root!, 'team-other', 'outside-link'));
  linkSync(files[2], join(root!, 'team', 'archive', 'excluded-link'));
  const periodicAlias = join(root!, 'team', 'periodic-link');
  linkSync(files[4], periodicAlias);
  lfs('hsm_set', '--exists', '--archived', '--archive-id', '17', files[3]);

  const ids = files.map(fid);
  const originalOsts = files.map(ost);
  const label = `execution-${Date.now()}`;

  const scanFixture = async () => {
    const scan = await request.post('/api/scans', { data: { filesystem, root } });
    expect(scan.status()).toBe(202);
    const scanId = (await scan.json()).id;
    await expect.poll(async () => (await (await request.get(`/api/scans/${scanId}`)).json()).state).toBe('completed');
    expect((await (await request.get(`/api/scans/${scanId}`)).json()).errors).toBe(0);
  };
  await scanFixture();

  const team = '/' + relative(mount!, join(root!, 'team'));
  const document = {
    apiVersion: 'hsm.storage.io/v1alpha3', kind: 'Policy', metadata: { name: label },
    spec: {
      enabled: false,
      target: {
        filesystem, objectType: 'file',
        where: { all: [{ field: 'object.size', op: 'lte', value: '400B' }] },
        directoryScope: { root: team, excludedSubtrees: [`${team}/archive`] },
      },
      trigger: { type: 'periodic', interval: '1h' }, objective: { type: 'exhaust' },
      rules: {
        defaults: { action: { type: action, params: { sourcePool: 'hot', targetPool: 'cold', maxFileBytes: '1MiB' } } },
        exclude: [], entries: [{ name: '迁移', priority: 1, match: true, decision: 'execute' }],
      },
      execution: {
        activation: { mode: 'enforced' },
        budget: { run: { maxOperations: 10, maxSubmitAttempts: 10, maxObjectLogicalBytes: '1MiB', maxDuration: '1m' } },
      },
    },
  };
  const create = async (data: object) => {
    const response = await request.post('/api/policies', { headers: writer, data });
    expect(response.status(), await response.text()).toBe(201);
    return (await response.json()).idExact as string;
  };
  const queueRun = async (policyId: string): Promise<string> => {
    const response = await request.post(`/api/policies/${policyId}/run`, { headers: writer });
    expect(response.status(), await response.text()).toBe(202);
    return (await response.json()).runIdExact;
  };
  async function confirm(actionName: string) {
    const dialog = page.getByRole('dialog', { name: actionName });
    const submit = dialog.getByRole('button', { name: actionName });
    await submit.click();
    await dialog.getByLabel('策略写入令牌').fill(token!);
    await submit.click();
  }

  await page.goto('/console/#/policies/new');
  const select = async (label: string, option: string | RegExp) => {
    const control = page.getByLabel(label, { exact: true }).and(page.getByRole('combobox'));
    await control.press('ArrowDown');
    const list = page.locator(`[id="${await control.getAttribute('aria-controls')}"]`);
    await list.getByRole('option', { name: option, exact: true }).click();
  };
  const next = () => page.getByRole('button', { name: '下一步' }).click();
  await page.getByLabel('策略名称').fill(label);
  await selectFilesystem(page, filesystem!);
  await select('源池', /^hot (?:可用|容量)/);
  await select('目标池', /^cold (?:可用|容量)/);
  await next();
  await page.getByLabel('起始目录').fill(team);
  await page.getByRole('button', { name: '添加排除目录' }).click();
  await page.getByLabel('排除子目录 1').fill(`${team}/archive`);
  await page.getByRole('button', { name: '添加条件' }).first().click();
  await select('文件属性', '文件大小');
  await select('比较', '≤');
  await select('单位', 'B');
  await page.getByLabel('数值').fill('300');
  await next();
  await page.getByLabel('规则名称 1').fill('迁移');
  await select('匹配方式 1', '匹配前面规则尚未命中的候选文件');
  await next();
  await select('单位', '分钟');
  await next();
  await select('执行模式', '实际迁移');
  await next();
  await page.getByRole('button', { name: '预览匹配结果' }).click();
  const preview = page.getByRole('region', { name: '预览结果' });
  await expect(preview.locator('.ant-statistic-content').first()).toHaveText('1');
  for (let step = 0; step < 4; step += 1) {
    await page.getByRole('button', { name: '上一步' }).click();
  }
  await page.getByLabel('数值').fill('400');
  for (let step = 0; step < 4; step += 1) await next();
  await expect(preview).toHaveCount(0);
  await page.getByRole('button', { name: '预览匹配结果' }).click();
  await expect(preview).toContainText('链接位于范围外');
  await expect(preview).toContainText('链接位于排除子树');
  await expect(preview.locator('.ant-statistic-content').first()).toHaveText('2');
  expect((await (await request.get('/api/runs')).json()).items).toEqual([]);
  await page.getByRole('button', { name: '保存策略' }).click();
  const save = page.getByRole('dialog', { name: '策略写入凭据' });
  await save.getByLabel('策略写入令牌').fill(token!);
  await save.getByRole('button', { name: '提交保存' }).click();
  await expect(page).toHaveURL(/#\/policies\/\d+$/);
  const policy = page.url().split('/').at(-1)!;
  const saved = await (await request.get(`/api/policies/${policy}`)).json();
  expect(saved.definition.spec).toMatchObject({ enabled: true, trigger: { type: 'periodic', interval: '1m' } });
  const detail = page.getByRole('dialog', { name: label, exact: true });
  await expect(detail.getByRole('button', { name: '启用', exact: true })).toHaveCount(0);
  await expect(detail.getByRole('button', { name: '停用', exact: true })).toHaveCount(0);
  await expect(detail.getByRole('button', { name: '立即运行' })).toHaveCount(0);
  await expect(page.locator('.rbh-drawer-detail-subtitle')).toHaveText(/· 修订 1$/);

  await page.getByRole('button', { name: '关闭抽屉' }).click();
  await expect(page).toHaveURL(/#\/policies$/);
  const policyRow = page.getByRole('row').filter({ hasText: label });
  await policyRow.getByRole('button', { name: '立即运行' }).click();
  await confirm('立即运行');
  await expect(page).toHaveURL(/#\/runs\/\d+$/);
  const manualRun = page.url().split('/').at(-1)!;
  await expect.poll(async () => (await readRun(request, manualRun)).state).toBe('finished');
  await page.getByRole('tab', { name: '逐文件明细' }).click();
  // 运行详情现在开在列表之上的抽屉：页头「刷新」在抽屉外，会先关抽屉，
  // 运行自身的刷新由抽屉标题行的「刷新运行」承担。
  await page.getByRole('button', { name: '刷新运行' }).click();
  await expect(page.getByRole('row').filter({ hasText: ids[0] })).toContainText('已迁移');
  await expect(page.getByRole('row').filter({ hasText: ids[1] })).toContainText('link_outside_scope');

  const run = await readRun(request, manualRun);
  expect(run).toMatchObject({ revisionExact: '1', policyIdExact: policy, policyName: label, triggerSource: 'manual' });
  expect(run).not.toHaveProperty('requestedBy');
  expect(run.directoryScope).toMatchObject({
    excludedByReason: { link_outside_scope: 1, link_in_excluded_subtree: 1 },
  });
  await page.getByRole('tab', { name: '报告', exact: true }).click();
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('link', { name: '导出运行报告' }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe(`run-${manualRun}.json`);
  const report = JSON.parse(await readFile(await download.path(), 'utf8'));
  expect(report.run.directoryScope).toEqual(run.directoryScope);
  expect(report.operationResults).toMatchObject({ matchedCount: 4, completedLogicalBytes: '100' });
  expect(report.policyRevision.definition.metadata.name).toBe(label);
  const operations = await (await request.get(`/api/runs/${manualRun}/operations`)).json();
  expect(operations.items).toHaveLength(4);
  const byFid = Object.fromEntries(operations.items.map((operation: { fid: string }) => [operation.fid, operation]));
  expect(byFid[ids[0]]).toMatchObject({
    state: 'completed', completionEvidence: { pool: 'cold', ostIndices: [ost(allowed)] },
  });
  expect(byFid[ids[1]]).toMatchObject({ state: 'deferred', reason: 'link_outside_scope', attempted: false });
  expect(byFid[ids[2]]).toMatchObject({ state: 'deferred', reason: 'link_in_excluded_subtree', attempted: false });
  expect(byFid[ids[3]]).toMatchObject({ state: 'deferred', reason: 'hsm_state_ineligible', attempted: false });

  const fsName = lfs('getname', '-n', mount!);
  const members = lfs('pool_list', `${fsName}.cold`).split('\n').flatMap((line) => {
    const index = /-OST([0-9a-f]+)_UUID/i.exec(line);
    return index ? [Number.parseInt(index[1], 16)] : [];
  });
  expect(members).toContain(ost(allowed));
  expect(pool(allowed)).toBe('cold');
  expect(fid(alias)).toBe(ids[0]);
  expect(statSync(alias, { bigint: true }).nlink).toBe(2n);
  expect(readFileSync(alias)).toEqual(Buffer.alloc(100, 1));
  for (const index of [1, 2, 3]) {
    expect(fid(files[index])).toBe(ids[index]);
    expect(pool(files[index])).toBe('hot');
    expect(ost(files[index])).toBe(originalOsts[index]);
  }

  // Make a second file eligible after the manual run so the periodic trigger
  // can migrate it using the same policy revision.
  writeFileSync(files[4], Buffer.alloc(125, 5));
  await scanFixture();
  const periodicRun = async () => {
    const response = await request.get(`/api/runs?policyId=${policy}&state=finished`);
    expect(response.ok()).toBe(true);
    return (await response.json()).items.find(({ triggerSource }: { triggerSource: string }) => triggerSource === 'scheduled');
  };
  await expect.poll(periodicRun, { timeout: 75_000, intervals: [1_000] }).toBeTruthy();
  const periodic = await periodicRun();
  expect(periodic).toMatchObject({ policyIdExact: policy, revisionExact: '1', triggerSource: 'scheduled' });
  const periodicOperations = await request.get(`/api/runs/${periodic.idExact}/operations?fid=${encodeURIComponent(ids[4])}`);
  expect((await periodicOperations.json()).items).toMatchObject([{
    fid: ids[4], state: 'completed', completionEvidence: { pool: 'cold', ostIndices: [ost(files[4])] },
  }]);
  expect(pool(files[4])).toBe('cold');
  expect(members).toContain(ost(files[4]));
  expect(fid(files[4])).toBe(ids[4]);
  expect(fid(periodicAlias)).toBe(ids[4]);
  expect(statSync(periodicAlias, { bigint: true }).nlink).toBe(2n);
  expect(readFileSync(periodicAlias)).toEqual(Buffer.alloc(125, 5));

  await page.goto('/console/#/policies');
  const stopRow = page.getByRole('row').filter({ hasText: label });
  await stopRow.getByRole('button', { name: '停用', exact: true }).click();
  await confirm('停用');
  await expect(stopRow.getByRole('button', { name: '启用', exact: true })).toBeVisible();
  await expect(stopRow.getByRole('button', { name: '立即运行' })).toBeDisabled();
  expect((await (await request.get(`/api/policies/${policy}`)).json()).revisionExact).toBe('2');
  expect((await readRun(request, manualRun)).revisionExact).toBe('1');

  const unscoped = structuredClone(document);
  unscoped.metadata.name += '-unscoped';
  unscoped.spec.enabled = true;
  unscoped.spec.target.where.all[0] = { field: 'object.size', op: 'eq', value: '600B' };
  const { directoryScope, ...target } = unscoped.spec.target;
  const unscopedId = await create({ ...unscoped, spec: { ...unscoped.spec, target } });
  const unscopedRun = await queueRun(unscopedId);
  await expect.poll(async () => (await readRun(request, unscopedRun)).state).toBe('finished');
  expect(pool(files[5])).toBe('cold');
  expect(members).toContain(ost(files[5]));
  expect(fid(files[5])).toBe(ids[5]);

  const warming = structuredClone(document);
  warming.metadata.name += '-warming';
  warming.spec.enabled = true;
  warming.spec.target.where.all[0].value = '600B';
  const warmingParams = warming.spec.rules.defaults.action.params;
  warmingParams.sourcePool = 'cold';
  warmingParams.targetPool = 'hot';
  const warmingPolicy = await create({ ...warming, spec: { ...warming.spec, trigger: { type: 'manual' } } });
  const warmingPreview = await request.post(`/api/policies/${warmingPolicy}/preview`);
  expect(warmingPreview.ok()).toBe(true);
  expect((await warmingPreview.json()).candidateCount).toBe(2);

  const warmingRun = await queueRun(warmingPolicy);
  await expect.poll(async () => (await readRun(request, warmingRun)).state).toBe('finished');
  const warmingOperations = await request.get(`/api/runs/${warmingRun}/operations?state=completed`);
  expect(warmingOperations.ok()).toBe(true);
  const warmed: FileOperation[] = (await warmingOperations.json()).items;
  const expectedFiles = [
    { path: allowed, link: alias, fid: ids[0], contents: Buffer.alloc(100, 1) },
    { path: files[4], link: periodicAlias, fid: ids[4], contents: Buffer.alloc(125, 5) },
  ];
  expect(warmed).toHaveLength(expectedFiles.length);
  for (const file of expectedFiles) {
    expect(warmed.find(({ fid }) => fid === file.fid)).toMatchObject({
      completionEvidence: { pool: 'hot', ostIndices: [ost(file.path)] },
    });
    expect(pool(file.path)).toBe('hot');
    expect(fid(file.path)).toBe(file.fid);
    expect(fid(file.link)).toBe(file.fid);
    expect(readFileSync(file.link)).toEqual(file.contents);
  }
  expect(pool(files[5])).toBe('cold');

  // Limit copy bandwidth so both operations remain observable through the run API.
  const parallelFiles = ['parallel-a', 'parallel-b'].map((name) => join(root!, 'team', name));
  const parallelContent = parallelFiles.map((_, index) => Buffer.alloc(4 * 1024 * 1024, index + 1));
  parallelFiles.forEach((file, index) => {
    lfs('setstripe', '-p', 'hot', '-c', '1', file);
    writeFileSync(file, parallelContent[index]);
  });
  const parallelFids = parallelFiles.map(fid);
  await scanFixture();
  const parallel = structuredClone(document);
  parallel.metadata.name += '-parallel';
  parallel.spec.enabled = true;
  parallel.spec.target.where.all[0] = { field: 'object.size', op: 'eq', value: '4MiB' };
  parallel.spec.execution.budget.run.maxObjectLogicalBytes = '8MiB';
  const params = {
    ...parallel.spec.rules.defaults.action.params, maxFileBytes: '4MiB', maxConcurrency: 2, maxMibPerSecond: 2,
  };
  const parallelId = await create({
    ...parallel,
    spec: {
      ...parallel.spec,
      rules: { ...parallel.spec.rules, defaults: { action: { type: action, params } } },
    },
  });
  const parallelRun = await queueRun(parallelId);
  const parallelOperations = async (): Promise<FileOperation[]> => {
    const response = await request.get(`/api/runs/${parallelRun}/operations`);
    expect(response.ok()).toBe(true);
    return (await response.json()).items;
  };
  await expect.poll(async () => (await parallelOperations())
    .filter(({ state }) => state === 'submitting').map(({ fid }) => fid).sort(),
  { intervals: [100], timeout: 10_000 }).toEqual([...parallelFids].sort());
  await expect.poll(async () => (await readRun(request, parallelRun)).state, { timeout: 20_000 }).toBe('finished');
  expect(await parallelOperations()).toEqual(expect.arrayContaining(parallelFids.map((fid) => expect.objectContaining({
    fid, state: 'completed', completionEvidence: expect.objectContaining({ pool: 'cold' }),
  }))));
  parallelFiles.forEach((file, index) => {
    expect(fid(file)).toBe(parallelFids[index]);
    expect(pool(file)).toBe('cold');
    expect(readFileSync(file).equals(parallelContent[index])).toBe(true);
  });
});

async function readRun(request: APIRequestContext, id: string) {
  const response = await request.get(`/api/runs/${id}`);
  expect(response.ok()).toBe(true);
  return response.json();
}
