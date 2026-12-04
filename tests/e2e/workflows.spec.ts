import { test, expect, type Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { inspectActual } from '../../packages/core/src/actual';

const fixtures = (name: string) => resolve('tests/fixtures', name);
const password = 'LedgerLeaf-demo-2026';
const actualPassword = 'LedgerLeaf-actual-demo';
const email = (prefix: string) => `${prefix}.${crypto.randomUUID()}@example.test`;
async function signup(page: Page, address: string, name: string) {
  await page.goto('/register');
  await page.getByLabel('Full name').fill(name);
  await page.getByLabel('Email address').fill(address);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
}
async function signin(page: Page, address: string) {
  await page.goto('/login');
  await page.getByLabel('Email address').fill(address);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
}
const link = (page: Page, name: string) => page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name, exact: true });

test('desktop landing, registration, private parsing and review, offline reload, and logout cleanup', async ({ page, context }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const address = email('private');
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'From bank statement to balanced books.' })).toBeVisible();
  await page.screenshot({ path: info.outputPath('landing.png'), fullPage: true });
  await signup(page, address, 'Fern Tester');
  await page.screenshot({ path: info.outputPath('overview.png'), fullPage: true });
  const transmissions: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/') && !['GET', 'HEAD'].includes(request.method())) transmissions.push(request.url());
  });
  await link(page, 'Statement imports').click();
  await page.getByLabel('Choose statement file').setInputFiles(fixtures('malformed.csv'));
  await page.getByRole('button', { name: 'Process statement' }).click();
  await expect(page.getByRole('alert')).toContainText('Invalid date');
  await page.getByLabel('Choose statement file').setInputFiles(fixtures('statement.pdf'));
  await page.getByRole('button', { name: 'Process statement' }).click();
  await expect(page.getByRole('heading', { name: 'Extracted transactions' })).toBeVisible();
  await expect(page.getByText('Balances match')).toBeVisible();
  await page.getByLabel('Category row 3').selectOption('Other');
  await page.getByRole('button', { name: 'Save review' }).click();
  await expect(page.getByText('Review saved.')).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: info.outputPath('review.png'), fullPage: true });
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByText('You’re offline.', { exact: false })).toBeVisible();
  await expect(page.getByLabel('Category row 3')).toHaveValue('Other');
  await page.getByLabel('Description row 3').fill('Offline coffee edit');
  await page.getByRole('button', { name: 'Save review' }).click();
  await expect(page.getByText('Review saved.')).toBeVisible();
  await context.setOffline(false);
  await expect(page.getByText('You’re offline.', { exact: false })).toBeHidden();
  await expect(page.getByLabel('Description row 3')).toHaveValue('Offline coffee edit');
  await page.getByRole('button', { name: 'Approve statement' }).click();
  await expect(page.getByRole('button', { name: 'Download approved package' })).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download approved package' }).click();
  const approved = await download;
  expect(approved.suggestedFilename()).toMatch(/^ledgerleaf-.*\.json$/);
  const packagePath = info.outputPath('approved.json'), receiptPath = info.outputPath('receipt.json');
  await approved.saveAs(packagePath);
  const url = process.env.LEDGER_TEST_ACTUAL ?? 'http://127.0.0.1:5006';
  const { budgets } = await inspectActual({ url, password: actualPassword });
  const budget = budgets.find((entry) => entry.name === 'LedgerLeaf Demo');
  expect(budget).toBeTruthy();
  const connector = (command: 'preview' | 'commit', ...args: string[]) => promisify(execFile)(process.execPath,
    ['apps/server/dist/cli.js', command, packagePath, ...args],
    { env: { ...process.env, ACTUAL_URL: url, ACTUAL_PASSWORD: actualPassword, ACTUAL_BUDGET_ID: budget!.id, ACTUAL_CURRENCY: 'USD' }, timeout: 30_000 });
  expect(JSON.parse((await connector('preview')).stdout)).toMatchObject({ mode: 'preview', verified: 0, planned: 3 });
  expect(JSON.parse((await connector('commit', '-', receiptPath)).stdout)).toMatchObject({ mode: 'commit', verified: 3 });
  await page.getByLabel('Add commit receipt').setInputFiles(receiptPath);
  await expect(page.getByText('Actual verified 3 entries', { exact: false })).toBeVisible();
  const historyQueries: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/transactions')) historyQueries.push(url.searchParams.get('search') ?? '');
  });
  await link(page, 'Transactions').click();
  await expect(page.getByText('Offline coffee edit', { exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: 'Filter transactions' }).fill('Offline coffee edit');
  await expect(page.getByRole('table').getByRole('row')).toHaveCount(2);
  expect(historyQueries).toEqual([]);
  await page.getByLabel('Transaction source').selectOption('shared');
  await expect(page.getByText('No imported transactions here')).toBeVisible();
  expect(historyQueries).toEqual(['']);
  expect(transmissions).toEqual([]);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page).toHaveURL('/login');
  await signin(page, address);
  await link(page, 'Statement imports').click();
  await expect(page.getByText('Your import history is empty')).toBeVisible();
  expect(errors).toEqual([]);
});

test('managed import connects to real Actual, commits, and flags the repeated upload', async ({ page }, info) => {
  const address = email('actual');
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await signup(page, address, 'Actual Tester');
  await link(page, 'Plans & billing').click();
  await page.getByRole('button', { name: 'Choose Standard' }).click();
  await page.getByRole('button', { name: 'Confirm simulated change' }).click();
  await expect(page.getByRole('heading', { name: 'Standard plan' })).toBeVisible();
  await link(page, 'Actual connections').click();
  await page.getByLabel('Actual server password').fill('invalid demo password');
  await page.getByRole('button', { name: 'Discover budgets' }).click();
  await expect(page.getByRole('alert')).toContainText('Could not connect to Actual Budget');
  await page.getByLabel('Actual server password').fill(actualPassword);
  await page.getByRole('button', { name: 'Discover budgets' }).click();
  await expect(page.getByLabel('Budget', { exact: true })).toContainText('LedgerLeaf Demo');
  await page.getByLabel('Budget', { exact: true }).selectOption({ label: 'LedgerLeaf Demo' });
  await page.getByRole('button', { name: 'Save connection' }).click();
  await expect(page.getByText('Actual Budget connected.', { exact: true })).toBeVisible();
  await expect(page.locator('.connection-row').first()).toContainText('Checking');
  await expect(page.locator('.connection-row').first()).toContainText('Savings');
  const unique = crypto.randomUUID();
  const statement = Buffer.from([`Date,Description,Amount,Account,Currency,ID`,
    `2026-10-19,Test sale ${unique},19.80,Checking,USD,${unique}-a`,
    `2026-10-19,Test sale ${unique},19.80,Checking,USD,${unique}-b`,
    ...Array.from({ length: 101 }, (_, i) => `2026-10-20,Recent item ${unique}-${i},0.01,Checking,USD,${unique}-${i}`),
  ].join('\n'));
  async function upload() {
    await link(page, 'Statement imports').click();
    await page.getByRole('radio', { name: /Shared workspace/ }).check();
    await page.getByLabel('Choose statement file').setInputFiles({ name: 'test-sales.csv', mimeType: 'text/csv', buffer: statement });
    await page.getByRole('button', { name: 'Process statement' }).click();
    await expect(page.getByRole('heading', { name: 'Extracted transactions' })).toBeVisible();
  }
  await upload();
  await page.getByRole('button', { name: 'Approve statement' }).click();
  await page.getByLabel('Actual Budget connection').selectOption({ label: 'Actual Budget' });
  await page.getByRole('button', { name: 'Dry run and import to Actual' }).click();
  await expect(page.getByText('Actual verified 103 entries', { exact: false })).toBeVisible({ timeout: 55_000 });
  await link(page, 'Transactions').click();
  await page.getByLabel('Transaction source').selectOption('shared');
  await expect(page.getByRole('button', { name: 'Next' })).toBeEnabled();
  await expect(page.getByText('Test sale ' + unique)).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Filter transactions' }).fill('Test sale ' + unique);
  await expect(page.getByText('Test sale ' + unique)).toHaveCount(2);
  await page.getByRole('button', { name: 'Leaf Assistant', exact: true }).click();
  await page.getByRole('button', { name: 'Summarize shared imports' }).click();
  await expect(page.getByText(/USD net movement \$40\.61 across 103 entries\. Inflows \$40\.61\. Outflows \$0\.00\./)).toBeVisible();
  await page.getByRole('button', { name: 'Close Leaf Assistant' }).click();
  await upload();
  await page.getByRole('textbox', { name: 'Search extracted transactions' }).fill('Test sale ' + unique);
  await expect(page.getByText('Already imported')).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Approve statement' })).toBeDisabled();
  await page.screenshot({ path: info.outputPath('duplicates.png'), fullPage: true });
  expect(errors).toEqual([]);
});

test('a shared CSV can be mapped in place and stale reviewer edits are rejected', async ({ page }, info) => {
  await signup(page, email('mapping'), 'Mapping Test');
  const me = await (await page.request.get('/api/v1/me')).json();
  const endpoint = '/api/v1/organizations/' + me.workspaces[0].id;
  const headers = { origin: info.project.use.baseURL!, 'x-csrf-token': me.csrf };
  expect((await page.request.post(endpoint + '/billing/checkout', { headers, data: { plan: 'standard' } })).ok()).toBe(true);
  await page.reload();
  await link(page, 'Statement imports').click();
  await page.getByRole('radio', { name: /Shared workspace/ }).check();
  await page.getByLabel('Choose statement file').setInputFiles(fixtures('alternative.csv'));
  await page.getByRole('button', { name: 'Process statement' }).click();
  await expect(page.getByRole('group', { name: 'Map CSV columns' })).toBeVisible();
  await page.getByLabel('Date column', { exact: true }).selectOption('Booked');
  await page.getByLabel('Description column', { exact: true }).selectOption('Details');
  await page.getByLabel('Debit column', { exact: true }).selectOption('Outgoing');
  await page.getByLabel('Credit column', { exact: true }).selectOption('Incoming');
  await page.getByRole('button', { name: 'Process with this mapping' }).click();
  await expect(page.getByRole('heading', { name: 'Extracted transactions' })).toBeVisible();
  const amount = page.getByRole('textbox', { name: 'Amount row 2' });
  await amount.fill('4.255');
  await amount.press('Tab');
  await expect(amount).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByRole('button', { name: 'Approve statement' })).toBeDisabled();
  await amount.fill('-4.25');
  await amount.press('Tab');
  await expect(amount).toHaveAttribute('aria-invalid', 'false');
  await expect(page.getByRole('button', { name: 'Approve statement' })).toBeEnabled();
  const route = endpoint + '/imports/' + page.url().split('/').at(-1);
  const separate = await page.request.post('/api/v1/organizations', { headers, data: { name: 'Separate review workspace' } });
  expect(separate.status()).toBe(201);
  const { id: separateId } = await separate.json();
  expect((await page.request.get(route.replace(me.workspaces[0].id, separateId))).status()).toBe(404);
  const job = await (await page.request.get(route)).json();
  expect(job.statement.lines).toHaveLength(3);
  const update = (description: string) => page.request.patch(route, { headers, data: {
    version: job.version, lines: [{ ...job.statement.lines[0], description }],
  } });
  const results = await Promise.all([update('Reviewer one'), update('Reviewer two')]);
  expect(results.map((result) => result.status()).sort()).toEqual([200, 409]);
  const billing = await (await page.request.get(endpoint + '/billing')).json();
  expect(billing.usage).toContainEqual({ meter: 'imports', count: 1 });
});

test('team membership, invitation, tenant boundaries, billing, assistant, and mobile navigation', async ({ page, browser }, info) => {
  const owner = email('owner'), joiner = email('joiner'), invited = email('invited');
  await signup(page, owner, 'Owner Test');
  await link(page, 'Workspaces').click();
  const team = 'Cedar Team ' + crypto.randomUUID().slice(0, 8);
  await page.getByLabel('Workspace name').fill(team);
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await page.getByLabel('Workspace', { exact: true }).selectOption({ label: team });
  await link(page, 'Plans & billing').click();
  await page.getByRole('button', { name: 'Choose Premium' }).click();
  await page.getByRole('button', { name: 'Confirm simulated change' }).click();
  await expect(page.getByRole('heading', { name: 'Premium plan' })).toBeVisible();
  await link(page, 'Workspaces').click();
  const code = await page.getByLabel('Share this workspace join code').inputValue();
  const orgId = await page.getByLabel('Workspace', { exact: true }).inputValue();
  const other = await browser.newPage({ baseURL: info.project.use.baseURL });
  try {
    await signup(other, joiner, 'Joining Member');
    for (const endpoint of ['imports', 'transactions', 'connections', 'audit', 'billing']) {
      expect((await other.request.get('/api/v1/organizations/' + orgId + '/' + endpoint)).status()).toBe(403);
    }
    await link(other, 'Workspaces').click();
    await other.getByLabel('Workspace join code').fill(code);
    await other.getByRole('button', { name: 'Request membership' }).click();
    await expect(other.getByText('Membership request sent for review.')).toBeVisible();
    await page.reload();
    await page.getByRole('row', { name: /Joining Member/ }).getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('row', { name: /Joining Member/ })).toContainText('active');
    await page.getByLabel('Invite email').fill(invited);
    await page.getByLabel('Invite role').selectOption('viewer');
    await page.getByRole('button', { name: 'Generate invitation' }).click();
    await expect(page.getByText('Invitation created.', { exact: false })).toBeVisible();
    const invitation = await page.locator('input[readonly]').last().inputValue();
    await other.getByRole('button', { name: 'Sign out' }).click();
    await signup(other, invited, 'Invited Viewer');
    await link(other, 'Workspaces').click();
    await other.getByPlaceholder('Invitation code').fill(invitation);
    await other.getByRole('button', { name: 'Accept invitation' }).click();
    await expect(other.getByText('Invitation accepted.', { exact: false })).toBeVisible();
    const identity = await (await other.request.get('/api/v1/me')).json();
    const denied = await other.request.post('/api/v1/organizations/' + orgId + '/billing/checkout', {
      headers: { origin: info.project.use.baseURL!, 'x-csrf-token': identity.csrf }, data: { plan: 'free' },
    });
    expect(denied.status()).toBe(403);
  } finally { await other.close(); }
  await page.getByRole('button', { name: 'Leaf Assistant', exact: true }).click();
  await page.getByRole('button', { name: 'How do duplicates work?' }).click();
  await expect(page.getByText('An exact match has a stable source ID', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Close Leaf Assistant' }).click();
  await link(page, 'Settings').click();
  await page.getByLabel('Dark appearance').check();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByLabel('Dark appearance').uncheck();
  await link(page, 'Audit activity').click();
  await expect(page.getByText('subscription activated', { exact: false })).toBeVisible();
  const auditDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export audit events' }).click();
  expect((await auditDownload).suggestedFilename()).toBe('ledgerleaf-audit.json');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await link(page, 'Overview').click();
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: info.outputPath('mobile.png'), fullPage: true });
});
