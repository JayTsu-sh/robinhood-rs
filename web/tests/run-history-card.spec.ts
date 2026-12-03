import { resolve } from 'node:path';
import { build } from '@umijs/bundler-utils/compiled/esbuild';
import { expect, test } from '@playwright/test';

// Exercise the production card variant, which is reusable but has no dedicated app route.
let bundle: string;
test.beforeAll(async () => {
  const web = resolve(__dirname, '..');
  const result = await build({
    absWorkingDir: web, entryPoints: ['tests/fixtures/run-history-card.tsx'],
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
    alias: { '@': resolve(web, 'src'), '@umijs/max': resolve(web, 'tests/fixtures/umi-browser-shim.ts') },
    loader: { '.css': 'empty', '.less': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  bundle = result.outputFiles![0].text;
});

test('policy-specific card refresh returns to page one and reloads page one', async ({ page }) => {
  await page.route('**/card-fixture.js', route => route.fulfill({ contentType: 'text/javascript', body: bundle }));
  await page.route('**/card-fixture', route => route.fulfill({ contentType: 'text/html',
    body: '<div id="root"></div><script src="/card-fixture.js"></script>' }));
  const reads: URLSearchParams[] = [];
  await page.route(/\/api\/runs(?:\?|$)/, route => {
    const params = new URL(route.request().url()).searchParams;
    reads.push(params);
    return route.fulfill({ json: { total: '11', nextCursor: null, items: [{
      idExact: params.get('page') === '2' ? '201' : '301', policyIdExact: '42', revisionExact: '1',
      policyName: 'card-history', state: 'finished', triggerSource: 'manual', activationMode: 'preview',
      createdAt: '2026-12-01T08:00:00Z', startedAt: null, candidateCount: 0, estimatedBytesExact: '0',
    }] } });
  });
  await page.goto('/card-fixture');
  await expect(page.getByRole('cell', { name: '301', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.getByRole('cell', { name: '201', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '刷新列表', exact: true }).click();
  await expect(page.getByRole('cell', { name: '301', exact: true })).toBeVisible();
  await expect(page.locator('.ant-pagination-item-active')).toHaveText('1');
  expect(reads.at(-1)?.get('page')).toBe('1');
  const before = reads.length;
  await page.getByRole('button', { name: '刷新列表', exact: true }).click();
  await expect.poll(() => reads.length).toBe(before + 1);
  expect(reads.at(-1)?.get('page')).toBe('1');
  expect(reads.every(params => params.get('policyId') === '42')).toBe(true);
});


test('failed refresh warns while retaining rows and totals, then retry replaces stale data', async ({ page }) => {
  await page.route('**/card-fixture.js', route => route.fulfill({ contentType: 'text/javascript', body: bundle }));
  await page.route('**/card-fixture', route => route.fulfill({ contentType: 'text/html',
    body: '<div id="root"></div><script src="/card-fixture.js"></script>' }));
  let reads = 0;
  await page.route(/\/api\/runs(?:\?|$)/, route => {
    reads++;
    if (reads === 2) return route.fulfill({ status: 503, json: { error: 'history temporarily unavailable' } });
    const recovered = reads > 2;
    return route.fulfill({ json: { total: recovered ? '31' : '21', nextCursor: null, items: [{
      idExact: '301', policyIdExact: '42', revisionExact: '1', policyName: 'card-history',
      state: recovered ? 'finished' : 'running', triggerSource: 'manual', activationMode: 'enforced',
      createdAt: '2026-12-01T08:00:00Z', startedAt: null, candidateCount: recovered ? 9 : 5, estimatedBytesExact: '0',
    }] } });
  });
  await page.goto('/card-fixture');
  const row = page.getByRole('row').filter({ has: page.getByRole('cell', { name: '301', exact: true }) });
  await expect(row).toContainText('处理中');
  await expect(row).toContainText('规则 5 个');
  await expect(page.getByText('第 1-10 条/总共 21 条', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '刷新列表', exact: true }).click();
  const warning = page.getByRole('alert').filter({ hasText: '刷新执行记录失败' });
  await expect(warning).toContainText('history temporarily unavailable');
  await expect(warning).toContainText('当前显示上次成功读取的数据');
  await expect(row).toContainText('处理中');
  await expect(row).toContainText('规则 5 个');
  await expect(page.getByText('第 1-10 条/总共 21 条', { exact: true })).toBeVisible();
  await warning.getByRole('button', { name: /^重\s*试$/ }).click();
  await expect(warning).toHaveCount(0);
  await expect(row).toContainText('已结束');
  await expect(row).toContainText('规则 9 个');
  await expect(page.getByText('第 1-10 条/总共 31 条', { exact: true })).toBeVisible();
  expect(reads).toBe(3);
});
