import { expect, test } from '@playwright/test';
import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const assessment = process.env.SAMANTHA_E2E_ASSESSMENT_DIR;
const api = process.env.SAMANTHA_API_URL || 'http://127.0.0.1:4000';

test('assessment attachments upload and reach review through the browser', async ({ page, request }) => {
  test.skip(!assessment, 'Set SAMANTHA_E2E_ASSESSMENT_DIR to use the authorised assessment attachments.');
  test.setTimeout(8 * 60_000);
  const files = (await readdir(resolve(assessment!))).filter(file => /\.(pdf|docx)$/i.test(file));
  expect(files.length).toBeGreaterThan(0);
  const config = await (await request.get(api + '/api/workspace')).json();
  expect(config.extractionAvailable).toBe(true);
  const issues: string[] = [];
  page.on('pageerror', error => issues.push(error.name));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Document queue' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Upload documents' }).first()).toBeEnabled();

  const originalIds: string[] = [];
  for (let index = 0; index < files.length; index += 8) {
    const group = files.slice(index, index + 8);
    await page.getByRole('button', { name: 'Upload documents' }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.locator('input[type=file]').setInputFiles(group.map(file => resolve(assessment!, file)));
    await expect(dialog.getByRole('button', { name: 'Add to queue' })).toBeEnabled();
    const upload = page.waitForResponse(response => response.url().endsWith('/api/documents/upload'));
    await dialog.getByRole('button', { name: 'Add to queue' }).click();
    const result = await upload;
    expect(result.ok()).toBe(true);
    const payload = await result.json();
    expect(payload.accepted.length + payload.duplicates.length).toBe(group.length);
    originalIds.push(...payload.accepted);
    await expect(dialog).not.toBeVisible();
  }

  let assessmentDocuments: Array<{ id: string; name: string; status: string; extractionMethod?: string; error?: string }> = [];
  await expect.poll(async () => {
    const response = await request.get(api + '/api/documents');
    assessmentDocuments = (await response.json()).filter((file: { name: string; status: string }) =>
      files.includes(file.name) && file.status !== 'trash');
    return assessmentDocuments.filter(document => ['review', 'approved', 'filed', 'failed'].includes(document.status)).length;
  }, { timeout: 7 * 60_000, intervals: [2000, 4000, 6000] }).toBe(files.length);

  const failed = assessmentDocuments.filter(document => document.status === 'failed');
  console.log('Assessment attachments:', assessmentDocuments.length, 'new uploads:', originalIds.length,
    'accepted for review:', assessmentDocuments.length - failed.length, 'extraction failures:', failed.length);
  if (failed.length) console.log('Extraction errors:', [...new Set(failed.map(document => document.error))]);
  expect(failed).toHaveLength(0);
  expect(issues).toEqual([]);
});
