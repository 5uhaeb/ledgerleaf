import * as api from '@actual-app/api';
import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { approvedLines, categories, currencyCode, currencyDigits, statementSchema } from './ledger';
import type { Receipt } from './receipt';
import type { Statement } from './ledger';

export type ActualOptions = { url: string; password: string; budgetId?: string; budgetPassword?: string };
export type ActualRequest =
  | { action: 'inspect'; options: ActualOptions }
  | { action: 'import'; options: ActualOptions & { budgetId: string }; statement: Statement; mapping: Record<string, string>; currency: string };
export const actualMapping = z.record(z.string().min(1).max(240), z.string().min(1).max(120));
export const connectorPackage = z.object({ statement: statementSchema, version: z.literal(1) });
let previous = Promise.resolve();

async function budgetLock(budget: string) {
  const fingerprint = createHash('sha256').update(budget).digest('hex').slice(0, 32);
  const filename = join(tmpdir(), `ledgerleaf-budget-${fingerprint}.lock`);
  for (let round = 0; round < 2; round++) {
    let handle;
    try { handle = await open(filename, 'wx'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const pid = Number(await readFile(filename, 'utf8'));
      if (pid > 0) {
        try { process.kill(pid, 0); }
        catch (check) {
          if ((check as NodeJS.ErrnoException).code === 'ESRCH') { await unlink(filename); continue; }
        }
      }
      throw new Error('An Actual Budget session already holds this budget lock. Retry after it finishes.');
    }
    await handle.writeFile(String(process.pid));
    await handle.close();
    return () => unlink(filename);
  }
  throw new Error('Actual Budget lock could not be acquired.');
}

export function withActual<T>(options: ActualOptions, execute: () => Promise<T>): Promise<T> {
  const result = previous.then(async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ledgerleaf-actual-'));
    const originalDataDirectory = process.env.ACTUAL_DATA_DIR;
    let unlock: (() => Promise<void>) | undefined;
    try {
      if (options.budgetId) unlock = await budgetLock(options.budgetId);
      process.env.ACTUAL_DATA_DIR = directory;
      await api.init({ dataDir: directory, serverURL: options.url, verbose: false });
      const auth = await api.internal.send('subscribe-sign-in', { loginMethod: 'password', password: options.password }) as { error?: string; redirectUrl?: string };
      if (auth.error || auth.redirectUrl) throw new Error('Actual Budget rejected the password or requires a different login method.');
      if (options.budgetId) await api.downloadBudget(options.budgetId, { password: options.budgetPassword });
      return await execute();
    } finally {
      try { await api.shutdown(); }
      finally {
        if (originalDataDirectory === undefined) delete process.env.ACTUAL_DATA_DIR;
        else process.env.ACTUAL_DATA_DIR = originalDataDirectory;
        try { await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 125 }); }
        finally { await unlock?.(); }
      }
    }
  });
  previous = result.then(() => undefined, () => undefined);
  return result;
}

async function metadata() {
  const accounts = (await api.getAccounts()).filter((account) => !account.closed).map(({ id, name }) => ({ id, name }));
  const categories = (await api.getCategories()).filter((category) => 'group_id' in category && !category.hidden)
    .map(({ id, name }) => ({ id, name }));
  return { accounts, categories };
}
export async function inspectActual(options: ActualOptions) {
  return withActual(options, async () => {
    const budgets = [...new Map((await api.getBudgets()).filter((budget) => budget.groupId).map(({ name, groupId }) => [groupId, { name, id: groupId! }])).values()];
    return options.budgetId ? { budgets, ...await metadata() } : { budgets, accounts: [], categories: [] };
  });
}

export async function seedActual(url: string, password: string) {
  const ready = await fetch(new URL('/account/needs-bootstrap', url), { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!ready.ok) throw new Error('The Actual server is not ready.');
  const result = await ready.json() as { data?: { bootstrapped?: boolean } };
  if (result.data?.bootstrapped === false) {
    const response = await fetch(new URL('/account/bootstrap', url), { method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }), signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error('Actual Budget setup failed.');
  }
  return withActual({ url, password }, async () => {
    const existing = (await api.getBudgets()).find((budget) => budget.name === 'LedgerLeaf Demo' && budget.groupId);
    if (existing) return { id: existing.groupId!, name: existing.name };
    await api.runImport('LedgerLeaf Demo', async () => {
      const checking = await api.createAccount({ name: 'Checking' }, 100_000);
      const savings = await api.createAccount({ name: 'Savings' }, 25_000);
      await api.createAccount({ name: 'Credit Card' }, 0);
      const group = await api.createCategoryGroup({ name: 'LedgerLeaf expenses' });
      const existingCategories = await api.getCategories();
      const income = existingCategories.find((category) => category.is_income && 'group_id' in category);
      const names = new Set(existingCategories.map(({ name }) => name));
      if (income && 'group_id' in income && !names.has('Income')) {
        await api.createCategory({ name: 'Income', group_id: income.group_id, is_income: true });
      }
      for (const name of categories.filter((name) => name !== 'Income')) {
        if (!names.has(name)) await api.createCategory({ name, group_id: group });
      }
      const transfer = (await api.getPayees()).find((payee) => payee.transfer_acct === savings);
      await api.importTransactions(checking, [
        { account: checking, date: '2026-01-03', amount: -1099, payee_name: 'Fern Coffee', imported_id: 'ledgerleaf-seed-coffee' },
        { account: checking, date: '2026-01-04', amount: -5000, payee: transfer?.id, imported_id: 'ledgerleaf-seed-transfer' },
      ]);
    });
    const budget = (await api.getBudgets()).find((item) => item.name === 'LedgerLeaf Demo' && item.groupId);
    if (!budget) throw new Error('Actual did not publish the demo budget.');
    return { id: budget.groupId!, name: budget.name };
  });
}

export async function importActual(options: ActualOptions & { budgetId: string }, statement: z.infer<typeof statementSchema>,
  mapping: Record<string, string>, currency: string, commit: boolean): Promise<Receipt> {
  const selected = approvedLines(statement);
  currencyCode.parse(currency);
  if (selected.some((line) => line.currency !== currency)) throw new Error('The statement currency must match the configured budget currency.');
  return withActual(options, async () => {
    const { accounts, categories: available } = await metadata();
    const payees = await api.getPayees();
    const accountIds = new Set(accounts.map(({ id }) => id));
    const mapped = (source: string) => {
      const account = Object.hasOwn(mapping, source) ? mapping[source] : accounts.find(({ name }) => name.toLowerCase() === source.toLowerCase())?.id;
      if (!account || !accountIds.has(account)) throw new Error('Map every statement account to an open Actual account.');
      return account;
    };
    const categoryIds = new Map(available.map(({ name, id }) => [name.toLowerCase(), id]));
    const minorDigits = currencyDigits(currency);
    const toActual = (amount: number) => {
      const scaled = BigInt(amount) * 100n, denominator = 10n ** BigInt(minorDigits);
      if (scaled % denominator || scaled / denominator > 2_147_483_647n || scaled / denominator < -2_147_483_647n) {
        throw new Error('Actual cannot represent this amount exactly in its two-decimal format.');
      }
      return Number(scaled / denominator);
    };
    type Item = Parameters<typeof api.importTransactions>[1][number] & { imported_id: string; counterpart?: string };
    const apiItems = (items: Item[]) => items.map((item) => {
      const fields = { ...item };
      delete fields.counterpart;
      return fields;
    });
    const groups = new Map<string, Item[]>();
    for (const line of selected) {
      const account = mapped(line.sourceAccount);
      if (line.transfer?.confirmed && line.amount > 0) continue;
      const counterpart = line.transfer?.confirmed ? mapped(line.transfer.account) : undefined;
      const payee = payees.find((item) => item.transfer_acct === counterpart && counterpart);
      if (counterpart && (counterpart === account || !payee)) throw new Error('Map both sides of a transfer to different Actual accounts.');
      const category = line.category ? categoryIds.get(line.category.toLowerCase()) : undefined;
      const group = groups.get(account) ?? [];
      group.push({ account, date: line.date, amount: toActual(line.amount), imported_id: 'ledgerleaf:' + line.id,
        imported_payee: line.originalDescription, payee: payee?.id, payee_name: payee ? undefined : line.description,
        category: counterpart ? undefined : category, counterpart });
      groups.set(account, group);
    }
    const dates = selected.map(({ date }) => date).sort();
    const range = new Date(dates.at(-1)! + 'T00:00:00Z');
    range.setUTCDate(range.getUTCDate() + 1);
    const read = (account: string) => api.getTransactions(account, dates[0], range.toISOString().slice(0, 10));
    let skipped = 0;
    const pending = new Map<string, Item[]>();
    for (const [account, group] of groups) {
      const byImport = new Map((await read(account)).map((row) => [row.imported_id, row]));
      const items = group.filter((item) => {
        const current = byImport.get(item.imported_id);
        if (!current) return true;
        if (current.date !== item.date || current.amount !== item.amount) throw new Error('A previously imported item has changed in Actual. Reconcile it before retrying.');
        skipped++;
        return false;
      });
      if (!items.length) continue;
      const preview = await api.importTransactions(account, apiItems(items), { dryRun: true, reimportDeleted: false } as Parameters<typeof api.importTransactions>[2]);
      if (preview.errors.length || preview.added.length !== items.length || preview.updated.length) {
        throw new Error('Actual’s dry run matched an existing or deleted transaction. Review and exclude it before committing.');
      }
      pending.set(account, items);
    }
    if (commit) {
      for (const [account, items] of pending) {
        const result = await api.importTransactions(account, apiItems(items),
          { reimportDeleted: false } as Parameters<typeof api.importTransactions>[2]);
        if (result.errors.length || result.added.length !== items.length || result.updated.length) throw new Error('Actual reported an unexpected transaction change. Check the budget before retrying.');
        await api.sync();
      }
      await api.sync();
    }
    let verified = 0;
    if (commit) {
      const verifiedAccounts = new Map<string, Awaited<ReturnType<typeof read>>>();
      const readVerified = async (account: string) => {
        const cached = verifiedAccounts.get(account);
        if (cached) return cached;
        const items = await read(account);
        verifiedAccounts.set(account, items);
        return items;
      };
      const counterparts = new Map<string, Map<string, Awaited<ReturnType<typeof read>>[number]>>();
      for (const [account, items] of groups) {
        const byImport = new Map((await readVerified(account)).map((row) => [row.imported_id, row]));
        for (const item of items) {
          const current = byImport.get(item.imported_id);
          if (!current || current.date !== item.date || current.amount !== item.amount) throw new Error('Actual did not confirm every imported transaction.');
          if (item.counterpart) {
            let byId = counterparts.get(item.counterpart);
            if (!byId) {
              byId = new Map((await readVerified(item.counterpart)).map((row) => [row.id, row]));
              counterparts.set(item.counterpart, byId);
            }
            const matching = current.transfer_id && byId.get(current.transfer_id);
            if (!matching || matching.transfer_id !== current.id || matching.amount !== -current.amount || matching.date !== current.date) {
              throw new Error('Actual did not confirm both sides of a transfer.');
            }
          }
          verified++;
        }
      }
    }
    return { mode: commit ? 'commit' : 'preview', statementId: statement.id, budgetId: options.budgetId,
      planned: [...groups.values()].reduce((sum, batch) => sum + batch.length, 0), skipped, verified, at: new Date().toISOString() };
  });
}
