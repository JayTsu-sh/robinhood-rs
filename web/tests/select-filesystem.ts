import type { Page } from '@playwright/test';

export async function selectFilesystem(page: Page, id: string) {
  const response = await page.request.get('/api/filesystems/management');
  if (!response.ok()) throw new Error(`读取集群归属失败 (HTTP ${response.status()})`);
  const { resources } = await response.json() as { resources: { id: string; cluster?: { id: string } }[] };
  const cluster = resources.find((resource) => resource.id === id)?.cluster;
  if (!cluster) throw new Error(`测试文件系统 ${id} 未归属 Lustre 集群`);
  await page.getByRole('combobox', { name: 'Lustre 集群' }).click();
  await page.getByTestId(`cluster-option-${cluster.id}`).click();
  await page.getByRole('combobox', { name: 'Lustre 文件系统' }).click();
  await page.getByTestId(`filesystem-option-${id}`).click();
}
