import { readFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';
import { createAccount, getTransactions, internal, runImport, sync } from '@actual-app/api';
import { importActual, inspectActual, withActual } from '../../packages/core/src/actual';
import { flagLines, optionsSchema, parseStatement } from '../../packages/core/src/ledger';

test('real Actual dry run, linked transfer, repeated commit, and partial recovery', async () => {
  const credentials = { url: process.env.LEDGER_TEST_ACTUAL ?? 'http://127.0.0.1:5006', password: 'LedgerLeaf-actual-demo' };
  const { budgets } = await inspectActual(credentials);
  const budgetId = budgets.find((budget) => budget.name === 'LedgerLeaf Demo')?.id;
  expect(budgetId).toBeTruthy();
  const options = { ...credentials, budgetId: budgetId! };
  const metadata = await inspectActual(options);
  const checking = metadata.accounts.find((account) => account.name === 'Checking')!;
  const savings = metadata.accounts.find((account) => account.name === 'Savings')!;
  expect(metadata.accounts.map((account) => account.name)).toEqual(expect.arrayContaining(['Checking', 'Savings', 'Credit Card']));
  expect(metadata.categories.map((category) => category.name)).toEqual(expect.arrayContaining(['Groceries', 'Dining']));
  const id = crypto.randomUUID();
  const amount = parseInt(id.slice(0, 7), 16) % 80_000 + 10_000;
  const input = (await readFile('tests/fixtures/transfers.csv', 'utf8')).replaceAll('fixture-transfer', id + '-transfer').replaceAll('2026-02-10', '2026-11-27')
    .replaceAll('75.00', (amount / 100).toFixed(2));
  const parsed = await parseStatement('transfers.csv', new TextEncoder().encode(input), optionsSchema.parse({}));
  parsed.lines = flagLines(parsed.lines, []).map((line) => ({ ...line, transfer: { ...line.transfer!, confirmed: true } }));
  expect(await importActual(options, parsed, {}, 'USD', false)).toMatchObject({ mode: 'preview', planned: 1, verified: 0 });
  await withActual(options, async () => {
    const records = await getTransactions(checking.id, '2026-11-27', '2026-11-28');
    expect(records.some((row) => row.imported_id === 'ledgerleaf:' + parsed.lines[0].id)).toBe(false);
  });
  expect(await importActual(options, parsed, {}, 'USD', true)).toMatchObject({ verified: 1, skipped: 0 });
  expect(await importActual(options, parsed, {}, 'USD', true)).toMatchObject({ verified: 1, skipped: 1 });
  await withActual(options, async () => {
    const [outgoing, incoming] = await Promise.all([getTransactions(checking.id, '2026-11-27', '2026-11-28'), getTransactions(savings.id, '2026-11-27', '2026-11-28')]);
    const debit = outgoing.find((row) => row.imported_id === 'ledgerleaf:' + parsed.lines[0].id)!;
    expect(debit.amount).toBe(-amount);
    expect(incoming.find((row) => row.id === debit.transfer_id)).toMatchObject({ amount, transfer_id: debit.id });
  });
  const twoAccounts = await parseStatement('partial.csv', new TextEncoder().encode(
    `Date,Description,Amount,Account,ID\n2026-04-29,Credit ${id},37.51,Checking,${id}-a\n2026-04-29,Expense ${id},-19.40,Credit Card,${id}-b`), optionsSchema.parse({}));
  const firstAccount = { ...twoAccounts, lines: twoAccounts.lines.slice(0, 1) };
  expect(await importActual(options, firstAccount, {}, 'USD', true)).toMatchObject({ verified: 1 });
  expect(await importActual(options, twoAccounts, {}, 'USD', true)).toMatchObject({ verified: 2, skipped: 1 });
  const concurrent = await Promise.all([importActual(options, twoAccounts, {}, 'USD', true), importActual(options, twoAccounts, {}, 'USD', true)]);
  expect(concurrent).toEqual([expect.objectContaining({ verified: 2, skipped: 2 }), expect.objectContaining({ verified: 2, skipped: 2 })]);
});

test('a real encrypted Actual budget accepts OFX and QFX and verifies both accounts after reconnecting', async () => {
  const credentials = { url: process.env.LEDGER_TEST_ACTUAL ?? 'http://127.0.0.1:5006', password: 'LedgerLeaf-actual-demo' };
  const name = 'Encrypted import test ' + crypto.randomUUID();
  const password = 'synthetic-budget-' + crypto.randomUUID();
  await withActual(credentials, () => runImport(name, async () => {
    await createAccount({ name: 'Checking' });
    await createAccount({ name: 'Credit Card' });
  }));
  const findBudget = async () => (await inspectActual(credentials)).budgets.find((budget) => budget.name === name)!.id;
  const initialId = await findBudget();
  await withActual({ ...credentials, budgetId: initialId }, async () => {
    const result = await internal.send('key-make', { password });
    expect(result.error).toBeFalsy();
    await sync();
  });
  const budgetId = await findBudget();
  const target = { ...credentials, budgetId, budgetPassword: password };
  for (const [file, count] of [['checking.ofx', 2], ['credit-card.qfx', 1]] as const) {
    const source = await readFile('tests/fixtures/' + file);
    const statement = await parseStatement(file, new Uint8Array(source), optionsSchema.parse({}));
    expect(await importActual(target, statement, {}, 'USD', true)).toMatchObject({ verified: count });
    const { accounts } = await inspectActual(target);
    const account = accounts.find((entry) => entry.name === statement.lines[0].sourceAccount)!;
    await withActual(target, async () => {
      const actual = await getTransactions(account.id, '2026-02-01', '2026-04-01');
      for (const line of statement.lines) expect(actual.find((row) => row.imported_id === 'ledgerleaf:' + line.id))
        .toMatchObject({ date: line.date, amount: line.amount });
    });
  }
});
