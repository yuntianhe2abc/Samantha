import { expect, test, type Page } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PDFDocument } from 'pdf-lib';

const liveApi = new URL(process.env.SAMANTHA_API_URL || 'http://127.0.0.1:4000');
const testApi = 'http://127.0.0.1:4216';
const attachments = process.env.SAMANTHA_E2E_LOCAL_DOCS;
let server: ChildProcess;
let dataDir: string;

test.beforeAll(async ({ request }) => {
  dataDir = await mkdtemp(join(tmpdir(), 'samantha-browser-test-'));
  const apiMain = resolve(__dirname, '../../api/dist/main.js');
  const env = {
    ...process.env, PORT: '4216', SAMANTHA_BIND_HOST: '127.0.0.1', SAMANTHA_DATA_DIR: dataDir,
    OPENAI_API_KEY: '', SUPABASE_URL: '', SUPABASE_SECRET_KEY: '', SUPABASE_SERVICE_ROLE_KEY: '', S3_DOCUMENTS_BUCKET: '',
    AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT: '', AZURE_DOCUMENT_INTELLIGENCE_KEY: '',
    UI_ORIGINS: new URL(process.env.SAMANTHA_UI_URL || 'http://127.0.0.1:3000').origin,
    SAMANTHA_AUTH_REQUIRED: 'false', SAMANTHA_DEMO: 'true',
  };
  execFileSync(process.execPath, ['-e', `
    require('reflect-metadata');
    const { Documents } = require('./documents.js');
    const documents = new Documents();
    (async () => {
      await documents.onModuleInit();
      await documents.seed('test receptionist');
      await documents.onApplicationShutdown();
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `], { cwd: dirname(apiMain), env });
  server = spawn(process.execPath, [apiMain], { env, stdio: 'ignore' });
  await expect.poll(async () => {
    try { return (await request.get(testApi + '/health')).ok(); } catch { return false; }
  }, { timeout: 15_000 }).toBe(true);
});

test.afterAll(async () => {
  if (server?.pid && server.exitCode === null) {
    const stopped = new Promise(resolve => server.once('exit', resolve));
    server.kill();
    await stopped;
  }
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

const quote = (text: string) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

async function openWorkspace(page: Page) {
  // Use the built UI unchanged, with an isolated API that cannot call OpenAI.
  await page.route(url => url.pathname.startsWith('/api/') && url.port === liveApi.port, route => {
    const target = new URL(route.request().url());
    return route.continue({ url: testApi + target.pathname + target.search });
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Document queue' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Upload documents' }).first()).toBeEnabled();
}

type BrowserFile = string | { name: string; mimeType: string; buffer: Buffer };
async function upload(page: Page, files: BrowserFile[], folder?: string) {
  await page.getByRole('button', { name: 'Upload documents' }).first().click();
  const dialog = page.getByRole('dialog');
  const input = dialog.locator('input[type=file]');
  if (files.every((file): file is string => typeof file === 'string')) await input.setInputFiles(files);
  else if (files.every((file): file is Exclude<BrowserFile, string> => typeof file !== 'string')) await input.setInputFiles(files);
  else throw new Error('Provide either file paths or file payloads.');
  if (folder) await dialog.getByLabel('Store in').selectOption(folder);
  await dialog.getByRole('button', { name: 'Add to queue' }).click();
  await expect(dialog).not.toBeVisible();
}

async function findDocument(page: Page, name: string) {
  const search = page.getByRole('textbox', { name: 'Search documents' });
  await search.fill(name);
  await page.getByRole('button', { name: quote(name) }).first().click();
}

async function fillReview(page: Page, subject: string, category: string, verifyDob = '1978-04-22') {
  const review = page.getByRole('region', { name: 'Filing fields' });
  await expect(review.getByRole('combobox', { name: /^Patient name/ })).toBeEnabled();
  await review.getByRole('button', { name: 'Search patient directory' }).click();
  await review.getByLabel('Filter patient directory').fill('Harper');
  await review.getByRole('combobox', { name: /^Patient name/ }).selectOption('p-101');
  await expect(review.getByLabel('Verified date of birth')).toHaveAttribute('placeholder', 'DD MMM YYYY');
  await review.getByLabel('Verified date of birth').fill(verifyDob);
  await review.getByLabel('Manual match reason').fill('Verified against the sandbox practice directory for this test.');
  await review.getByLabel('Report date').fill('2026-12-04');
  await review.getByLabel('Subject', { exact: true }).fill(subject);
  await review.getByLabel('Contact of source').fill('Assessment sender');
  await review.getByLabel('Category').selectOption(category);
  if (category === 'Medical imaging report') await review.getByLabel('GP doctor (User)').selectOption('gp-201');
  return review;
}

test('English desktop and mobile UI support all filing and document tools with an isolated API', async ({ page, request }) => {
  test.setTimeout(180_000);
  const clientErrors: string[] = [];
  page.on('pageerror', error => clientErrors.push(error.message));
  await openWorkspace(page);
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-AU');
  await expect(page.getByRole('button', { name: 'Load synthetic demo' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Ready to file' })).toHaveCount(0);
  await expect(page.getByText('PMS sandbox', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Workspace help' }).click();
  await expect(page.getByRole('heading', { name: 'Filing workspace help' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).not.toBeVisible();

  await page.getByRole('button', { name: 'Upload documents' }).first().click();
  await page.getByRole('dialog').locator('input[type=file]').setInputFiles({
    name: 'unsupported.txt', mimeType: 'text/plain', buffer: Buffer.from('test'),
  });
  await page.getByRole('button', { name: 'Add to queue' }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Upload a PDF, DOCX, JPEG, or PNG document.');
  await page.getByRole('button', { name: 'Cancel' }).click();

  const files: string[] = attachments
    ? (await readdir(resolve(attachments))).filter(file => /\.(pdf|docx)$/i.test(file))
    : [];
  if (files.length) {
    for (let index = 0; index < files.length; index += 8) {
      await upload(page, files.slice(index, index + 8).map(file => resolve(attachments!, file)),
        index === 0 ? 'Investigations' : undefined);
    }
    const word = files.find(file => /\.docx$/i.test(file));
    if (word) {
      await findDocument(page, word);
      await expect(page.getByRole('region', { name: 'Document preview' }).locator('.text-sheet')).toBeVisible();
      expect((await page.locator('.text-sheet').textContent())?.trim().length).toBeGreaterThan(40);
    }
  } else {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    pdf.addPage();
    await upload(page, [{ name: 'Workflow PDF.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) }], 'Investigations');
    files.push('Workflow PDF.pdf');
  }

  let initial: Array<{ id: string; name: string; status: string }> = [];
  await expect.poll(async () => {
    const documents: typeof initial = await (await request.get(testApi + '/api/documents')).json();
    initial = documents.filter(item => files.includes(item.name));
    return initial.filter(item => item.status === 'failed').length;
  }).toBe(files.length);
  expect(initial).toHaveLength(files.length);

  await page.getByRole('button', { name: 'Upload documents' }).first().click();
  const uploadDialog = page.getByRole('dialog');
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/2ao4n8AAAAASUVORK5CYII=', 'base64');
  const transfer = await page.evaluateHandle(bytes => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], 'Image upload.png', { type: 'image/png' }));
    return data;
  }, Array.from(image));
  await uploadDialog.locator('.drop-zone').dispatchEvent('drop', { dataTransfer: transfer });
  await transfer.dispose();
  await uploadDialog.getByRole('button', { name: 'Add to queue' }).click();
  await expect(uploadDialog).not.toBeVisible();
  await findDocument(page, 'Image upload.png');
  await expect.poll(async () => page.getByRole('img', { name: 'Uploaded source: Image upload.png' })
    .evaluate((element: HTMLImageElement) => element.naturalWidth).catch(() => 0)).toBe(1);

  const multi = await Promise.all(files.filter(file => /\.pdf$/i.test(file)).map(async name => {
    const item = initial.find(entry => entry.name === name)!;
    const response = await request.get(testApi + '/api/documents/' + item.id + '/content');
    return { name, id: item.id, pages: (await PDFDocument.load(await response.body())).getPageCount() };
  }));
  const source = multi.find(file => file.pages > 1)!;
  expect(source).toBeDefined();
  await findDocument(page, source.name);
  const preview = page.getByRole('region', { name: 'Document preview' });
  for (const file of multi) {
    await findDocument(page, file.name);
    await expect(preview.getByText('Page 1 of ' + file.pages, { exact: true })).toBeVisible();
    await expect(preview.locator('canvas')).toBeVisible();
  }
  await findDocument(page, source.name);
  await expect(preview.locator('canvas')).toBeVisible();
  await expect(preview.getByText('Page 1 of ' + source.pages, { exact: true })).toBeVisible();
  await preview.getByRole('button', { name: 'Next page' }).click();
  await expect(preview.getByText('Page 2 of ' + source.pages, { exact: true })).toBeVisible();
  await preview.getByRole('button', { name: 'Zoom in' }).click();
  await expect(preview.getByText('125%')).toBeVisible();
  const downloading = page.waitForEvent('download');
  await preview.getByRole('button', { name: 'Download original' }).click();
  const downloaded = await downloading;
  expect(downloaded.suggestedFilename()).toBe(source.name);
  expect((await readFile((await downloaded.path())!)).subarray(0, 5).toString()).toBe('%PDF-');

  await preview.getByRole('button', { name: 'Split PDF' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Page groups').fill('1,1');
  await dialog.getByRole('button', { name: 'Split PDF' }).click();
  await expect(dialog.getByRole('alert')).toContainText('Each source page must appear exactly once.');
  await dialog.getByLabel('Page groups').fill(source.pages === 2 ? '1,2' : '1,2-' + source.pages);
  await dialog.getByRole('button', { name: 'Split PDF' }).click();
  await expect(page.getByRole('status')).toContainText('Split documents queued');
  await page.getByRole('textbox', { name: 'Search documents' }).fill('— Part');
  await expect(page.getByRole('checkbox', { name: 'Select all' })).toBeVisible();
  await page.getByRole('checkbox', { name: 'Select all' }).check();
  await page.getByRole('button', { name: 'Set folder' }).click();
  await dialog.getByLabel('Store in').selectOption('Correspondence');
  await dialog.getByRole('button', { name: 'Apply folder' }).click();
  await expect(page.getByRole('status')).toContainText('Storage folder applied to 2 documents');
  await page.getByRole('checkbox', { name: 'Select all' }).check();
  await page.getByRole('button', { name: 'Merge' }).click();
  await dialog.getByRole('button', { name: 'Merge PDFs' }).click();
  await expect(page.getByRole('status')).toContainText('Merged PDF queued');
  await page.getByRole('textbox', { name: 'Search documents' }).fill('— Merged');
  await expect(preview.locator('canvas')).toBeVisible();
  await expect(preview.getByText('Page 1 of ' + source.pages, { exact: true })).toBeVisible();
  await preview.getByRole('button', { name: 'Move to recycle bin' }).click();
  await dialog.getByRole('button', { name: 'Move to recycle bin' }).click();
  await expect(page.getByRole('status')).toContainText('moved to the recycle bin');
  await page.getByRole('button', { name: 'Recycle bin' }).click();
  await page.getByRole('textbox', { name: 'Search documents' }).fill('— Merged');
  await preview.getByRole('button', { name: 'Restore' }).click();
  await expect(page.getByRole('status')).toContainText('Document restored');
  await page.getByRole('button', { name: 'Document queue' }).click();
  await page.getByRole('textbox', { name: 'Search documents' }).fill('— Merged');

  const review = await fillReview(page, 'Verified assessment imaging', 'Medical imaging report', '1993-11-07');
  await expect(review.getByLabel('Inbox type')).toHaveValue('Doctor’s Inbox');
  await review.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'verify their date of birth' })).toBeVisible();
  await review.getByLabel('Verified date of birth').fill('22 Apr 1978');
  await review.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Document imported');
  await page.getByRole('textbox', { name: 'Search documents' }).fill('full blood count');
  await expect(review.getByRole('combobox', { name: /^Patient name/ })).toHaveValue('p-103');
  await expect(review.locator('form .field-control > span')).toHaveText([
    'Patient name', 'Report date', 'Subject', 'Contact of source', 'Category', 'Inbox type', 'Store in', 'GP doctor (User)',
  ]);
  await expect(review.getByLabel('Filter patient directory')).toHaveCount(0);
  for (const label of ['Patient name', 'Patient dob', 'GP name']) {
    await expect(preview.getByLabel(label, { exact: true }).locator('.identity-box').first()).toBeVisible();
  }
  await expect(review.getByRole('button', { name: /Show source/ })).toHaveCount(0);
  const table = page.getByRole('table', { name: 'Document queue table' });
  await expect(table.getByRole('columnheader', { name: 'GP user' })).toBeVisible();
  await expect(table.getByRole('cell', { name: 'Maya Chen' })).toBeVisible();
  await expect(table.getByRole('cell', { name: 'Dr Oliver Tan' })).toBeVisible();
  await expect(table.getByRole('cell', { name: 'Doctor’s Inbox' })).toBeVisible();
  await table.getByRole('button', { name: 'Patient', exact: true }).click();
  await expect(table.getByRole('columnheader', { name: 'Patient' })).toHaveAttribute('aria-sort', 'ascending');
  await table.getByRole('checkbox', { name: 'Select all' }).check();
  await page.getByRole('button', { name: 'Go to selected' }).click();
  await expect(table.getByRole('button', { name: /Full blood count/ })).toBeFocused();
  await table.getByRole('checkbox', { name: 'Select all' }).uncheck();
  await page.setViewportSize({ width: 744, height: 690 });
  await page.evaluate(() => window.scrollTo(0, 0));
  const reviewStatus = review.getByText('Verified', { exact: true });
  await expect(reviewStatus).toBeInViewport();
  expect((await reviewStatus.boundingBox())!.height).toBeLessThan(30);
  await expect(review.getByRole('combobox', { name: /^Patient name/ })).toBeInViewport();
  await expect(review.getByLabel('Subject', { exact: true })).toBeInViewport();
  await expect(page.getByRole('region', { name: 'Documents', exact: true }).getByText('Verified', { exact: true })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(744);
  await page.setViewportSize({ width: 1440, height: 960 });
  await review.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Document imported');
  await page.getByRole('textbox', { name: 'Search documents' }).fill('discharge summary');
  await review.getByLabel('Subject', { exact: true }).fill('Reviewed discharge summary');
  await review.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Document imported');
  await page.getByRole('button', { name: 'Filed documents' }).click();
  await expect(page.getByRole('button', { name: /Reviewed discharge summary/ })).toBeVisible();

  await page.getByRole('button', { name: 'Document queue' }).click();
  await page.getByRole('textbox', { name: 'Search documents' }).fill('new patient registration');
  await expect(review.getByLabel('Inbox type')).toHaveValue('Patient’s File');
  await expect(review.locator('.status-pill--verified')).toHaveText('Verified');
  await expect(review.getByLabel('Report date')).toHaveAttribute('placeholder', 'Not applicable');
  await expect(review.getByLabel('Contact of source')).toHaveAttribute('placeholder', 'Not applicable');
  await review.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Document imported');
  await page.getByRole('button', { name: 'Filed documents' }).click();
  await page.getByRole('textbox', { name: 'Search documents' }).fill('new patient registration');
  await expect(review.getByText(/SAM-/)).toBeVisible();
  await expect(review.getByRole('textbox')).toHaveCount(0);
  await expect(review.locator('.filing-summary dt')).toHaveText([
    'Patient name', 'Report date', 'Subject', 'Contact of source', 'Inbox type', 'Store in', 'GP doctor (User)', 'Category',
  ]);
  await expect(review.getByText('Not applicable', { exact: true })).toHaveCount(2);
  await review.getByText('Activity', { exact: true }).click();
  await expect(review.getByText('Document imported', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Document queue' }).click();
  await page.getByRole('textbox', { name: 'Search documents' }).fill('ultrasound of the left foot');
  await expect(review.locator('.status-pill--verified')).toHaveText('Verified');
  await page.getByRole('textbox', { name: 'Search documents' }).fill('Image upload');
  await expect(review.locator('.status-pill--failed')).toHaveText('Extraction failed');
  await page.getByRole('button', { name: 'Auto Bulk Import (1)', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('1 verified document imported');
  await expect(page.getByRole('button', { name: 'Auto Bulk Import (0)', exact: true })).toBeDisabled();
  await expect(review.locator('.status-pill--failed')).toHaveText('Extraction failed');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Toggle workspace menu' }).click();
  await page.getByRole('button', { name: 'Document queue' }).click();
  await expect(page.getByRole('heading', { name: 'Document queue' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'View source' })).toBeVisible();
  await page.getByRole('link', { name: 'Filing details', exact: true }).click();
  await expect(review.getByRole('heading', { name: 'Filing details' })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect(clientErrors).toEqual([]);
});
