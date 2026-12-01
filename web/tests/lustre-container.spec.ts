import { expect, test, type Locator, type Page } from '@playwright/test';
import { drawerTitle } from './page-title';

test.use({ actionTimeout: 8_000, navigationTimeout: 12_000 });
const token = process.env.RBH_CONSOLE_LUSTRE_TEST_TOKEN;
const mountSource = process.env.RBH_CONSOLE_LUSTRE_MOUNT_SOURCE;
const separator = mountSource?.lastIndexOf(':/') ?? -1;
const managementServers = mountSource?.slice(0, separator);
const filesystem = mountSource?.slice(separator + 2);
const label = '容器验收集群';
const api = '/api/filesystems/management';
const managedRow = (page: Page) => page.getByRole('row').filter({
  has: page.getByRole('cell', { name: label, exact: true }),
});
async function confirm(dialog: Locator, button: string, close = true) {
  await dialog.getByRole('button', { name: new RegExp(button + "$") }).click();
  await dialog.getByLabel('写入令牌').fill(token!);
  await dialog.getByRole('button', { name: '验证并继续' }).click();
  if (close) await expect(dialog).toBeHidden({ timeout: 40_000 });
}

test('creates and manages a real Lustre mount through the GUI', { tag: '@daemon' }, async ({ page, request }, testInfo) => {
  test.skip(!mountSource || !token, 'requires the container Lustre fixture');
  expect(separator).toBeGreaterThan(0);
  test.setTimeout(120_000);
  await page.goto('/console/#/resources');
  await page.getByRole('button', { name: '添加文件系统' }).click();
  const add = page.getByRole('dialog', { name: '添加文件系统' });
  await expect(add.getByLabel('接入方式')).toHaveCount(0);
  await expect(add.getByLabel('文件系统 ID')).toHaveCount(0);
  await expect(add.getByLabel('挂载路径')).toHaveCount(0);
  await add.getByLabel('集群名称').fill(label);
  await add.getByLabel('Lustre 文件系统名称').fill(filesystem!);
  await add.getByLabel('MGS NID').fill(managementServers!);
  await confirm(add, '测试连接', false);
  await expect(add.getByText('MGS NID 可达。', { exact: false })).toBeVisible();
  await confirm(add, '添加');
  const row = managedRow(page);
  await expect(row.getByRole('cell', { name: label, exact: true })).toBeVisible();
  const created = (await (await request.get(api)).json()).resources.find(
    (item: { cluster?: { name: string } }) => item.cluster?.name === label,
  );
  expect(created).toBeTruthy();
  expect(created.id).toMatch(/^\d+$/);
  expect(created.path).toMatch(/^\/mnt\/lustre-[0-9a-f-]{36}$/);
  await row.getByRole('link', { name: created.name, exact: true }).click();
  const detail = drawerTitle(page, created.name);
  await expect(detail).toBeVisible();
  await expect(detail.getByRole('button', { name: '卸载并移除', exact: true })).toHaveCount(0);
  await expect(row.getByRole('button', { name: '移除', exact: true })).toHaveCSS('color', 'rgb(206, 17, 38)');
  await expect.poll(async () => {
    const collections = await (await request.get('/api/filesystems')).json();
    return collections.find((item: { id: string }) => item.id === created.id)?.tieringAvailable;
  }).toBe(true);
  await expect.poll(async () => (await (await request.get(api)).json()).resources
    .find((item: { id: string }) => item.id === created.id)).toMatchObject({ autoMount: true, desiredMounted: true });
  await page.getByRole('tab', { name: '存储池', exact: true }).click();
  const poolTable = page.getByRole('region', { name: '存储池容量' });
  await expect(poolTable.getByRole('cell', { name: 'cold', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '挂载信息' }).click();
  await expect(detail.getByRole('tabpanel', { name: '挂载信息' }).getByText(mountSource!, { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('managed-mount.png'), fullPage: true });
});

test('restores after container restart and removes the last cluster mount', { tag: '@daemon' }, async ({ page, request }) => {
  test.skip(!mountSource || !token, 'requires the container Lustre fixture');
  test.setTimeout(120_000);
  await page.goto('/console/#/resources');
  const row = managedRow(page);
  await expect(row).toContainText('已挂载');
  await expect(row.getByRole('cell', { name: label, exact: true })).toBeVisible();
  const existing = (await (await request.get(api)).json()).resources.find(
    (item: { cluster?: { name: string } }) => item.cluster?.name === label,
  );
  expect(existing).toBeTruthy();
  await row.getByRole('button', { name: '移除', exact: true }).click();
  const removal = page.getByRole('dialog', { name: '卸载并移除' });
  await expect(removal).toContainText(existing.path);
  await expect(removal).toContainText(label);
  await confirm(removal, '卸载并移除');
  await expect.poll(async () => (await (await request.get(api)).json()).resources
    .some((item: { id: string }) => item.id === existing.id)).toBe(false);
  await expect(page).toHaveURL(/#\/resources$/);
  await expect(row).toHaveCount(0);
});

test('shows an actual external mount directly in the cluster list', { tag: '@daemon' }, async ({ page }) => {
  test.skip(!mountSource || !token, 'requires the container Lustre fixture');
  test.setTimeout(90_000);
  await page.goto('/console/#/resources');
  await page.getByRole('button', { name: /未归属文件系统/ }).click();
  const row = page.getByRole('row').filter({ hasText: '/mnt/qa-existing' });
  await expect(row).toContainText(mountSource!);
  await expect(row).toContainText('未归属');
  await expect(row).toContainText('已挂载');
  await expect(row.getByRole('link')).toHaveCount(0);
});

test('authenticates pause, resume, and cancel against MariaDB', { tag: '@daemon' }, async ({ page, request }) => {
  test.setTimeout(50_000);
  test.skip(!token, 'requires the container Lustre fixture');
  const open = async (id: string) => page.goto('/console/#/runs/' + id);
  const control = async (page: Page, label: string) => {
    await page.getByRole('button', { name: label, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: label, exact: true });
    const submit = dialog.getByRole('button', { name: new RegExp(label + '$') });
    await submit.click();
    await dialog.getByLabel('策略写入令牌').fill(token!);
    await submit.click();
    await expect(dialog).toBeHidden();
  };
  const findRun = async (state: string) => {
    const result = await request.get('/api/runs?policyName=qa-run-controls&state=' + state);
    expect(result.ok()).toBe(true);
    const { items } = await result.json();
    expect(items).toHaveLength(1);
    return items[0].idExact as string;
  };
  const assertState = async (id: string, state: string) => {
    await expect.poll(async () => (await (await request.get('/api/runs/' + id)).json()).state).toBe(state);
  };
  const queued = await findRun('queued');
  await open(queued);
  await control(page, '暂停');
  await assertState(queued, 'paused');
  await expect(page.getByText('操作员暂停', { exact: false })).toBeVisible();
  await expect(page.getByText('操作员暂停（', { exact: false })).toHaveCount(0);
  await control(page, '恢复');
  await assertState(queued, 'queued');
  await expect(page.getByText('操作员恢复', { exact: false })).toBeVisible();
  await expect(page.getByText('操作员恢复（', { exact: false })).toHaveCount(0);
  await control(page, '取消执行');
  await assertState(queued, 'cancelled');
  await expect(page.getByText('操作员取消', { exact: false })).toBeVisible();
  await expect(page.getByText('操作员取消（', { exact: false })).toHaveCount(0);
});
