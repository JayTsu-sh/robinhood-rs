import type { Page } from '@playwright/test';

export async function selectFilesystem(page: Page, id: string) {
  await page.getByRole('combobox', { name: 'Lustre 文件系统' }).click();
  await page.getByTestId(`filesystem-option-${id}`).click();
}
