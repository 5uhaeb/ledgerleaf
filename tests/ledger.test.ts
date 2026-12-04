import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { approvedLines, flagLines, formatMoney, optionsSchema, parseMoney, parseStatement, reconcile, transition } from '../packages/core/src/ledger';
import { extractText } from '../packages/core/src/pdf';

const load = async (name: string) => new Uint8Array(await readFile(new URL('./fixtures/' + name, import.meta.url)));
const options = optionsSchema.parse({});
const parse = async (name: string) => parseStatement(name, await load(name), options);
describe('statement parsing and reconciliation', () => {
  it.each([['checking.csv', [85000, -1250, -4832]], ['checking.ofx', [-1840, 9450]], ['credit-card.qfx', [-3120]]])('parses %s with stable source keys', async (name, amounts) => {
    const statement = await parse(name);
    expect(statement.lines.map(({ amount }) => amount)).toEqual(amounts);
    expect(statement.lines.map(({ id }) => id)).toEqual((await parse(name)).lines.map(({ id }) => id));
    expect(statement.issues).toHaveLength(0);
  });
  it('extracts a text PDF and reconciles the ledger balance', async () => {
    const filename = 'statement.pdf';
    const statement = await parseStatement(filename, await load(filename), options, async (bytes) =>
      extractText(bytes, await import('pdfjs-dist/legacy/build/pdf.mjs')));
    expect(statement.lines.map(({ amount }) => amount)).toEqual([-1250, 85000, -4832]);
    expect(reconcile(statement)).toMatchObject({ status: 'matched', difference: 0n });
  });
  it('maps alternative columns and preserves legitimate identical purchases', async () => {
    const name = 'alternative.csv', bytes = await load(name);
    await expect(parseStatement(name, bytes, options)).rejects.toMatchObject({ headers: ['Booked', 'Details', 'Outgoing', 'Incoming'] });
    const statement = await parseStatement(name, bytes, { ...options, dateOrder: 'dmy',
      mapping: { date: 'Booked', description: 'Details', debit: 'Outgoing', credit: 'Incoming' } });
    expect(statement.lines.map(({ date, amount }) => [date, amount])).toEqual([['2026-03-09', -425], ['2026-03-09', -425], ['2026-03-10', 45000]]);
    expect(new Set(statement.lines.map((line) => line.id)).size).toBe(3);
    expect(flagLines(statement.lines, statement.lines).filter((line) => line.duplicate === 'exact')).toHaveLength(3);
  });
  it('flags exact and uncertain duplicates separately', async () => {
    const first = await parse('checking.csv');
    const next = await parse('duplicates.csv');
    next.lines = flagLines(next.lines, first.lines);
    expect(next.lines.map((line) => [line.duplicate, line.excluded])).toEqual([['exact', true], ['possible', false]]);
    expect(() => approvedLines(next)).toThrow('Confirm or exclude each possible duplicate');
    next.lines[1].duplicateConfirmed = true;
    expect(approvedLines(next)).toHaveLength(1);
  });
  it('reads UTF-16 with a BOM and a semicolon-delimited decimal-comma export', async () => {
    const source = '\ufeffDate;Description;Amount\r\n31/12/2026;Café;-1.234,56';
    const bytes = Uint8Array.from({ length: source.length * 2 }, (_, index) =>
      source.charCodeAt(Math.floor(index / 2)) >> (index % 2 ? 8 : 0));
    const result = await parseStatement('budget.csv', bytes, { ...options, dateOrder: 'dmy', decimal: 'comma', currency: 'EUR' });
    expect(result.lines[0]).toMatchObject({ date: '2026-12-31', amount: -123456, description: 'Café' });
    expect(parseMoney('₹1,23,456.78', 'INR')).toBe(12345678);
  });
  it('keeps reordered overlapping purchases as an explicit review decision', async () => {
    const statement = (lines: string) => parseStatement('checking.csv', new TextEncoder().encode('Date,Description,Amount\n' + lines), options);
    const one = '2026-01-02,Coffee,-3.00';
    const other = '2026-01-01,Lunch,-12.00';
    const first = await statement([one, other].join('\n'));
    const reordered = await statement([other, one, one].join('\n'));
    expect(flagLines(reordered.lines, first.lines).map((line) => [line.priorMatches, line.excluded, line.duplicate])).toEqual(
      [[1, false, 'possible'], [1, false, 'possible'], [1, false, 'possible']]);
  });
  it('requires both sides of a confirmed transfer', async () => {
    const statement = await parse('transfers.csv');
    statement.lines = flagLines(statement.lines, []);
    expect(statement.lines.map((line) => line.transfer?.account)).toEqual(['Savings', 'Checking']);
    statement.lines[0].transfer!.confirmed = true;
    expect(() => approvedLines(statement)).toThrow('both matching');
    statement.lines[1].transfer!.confirmed = true;
    expect(approvedLines(statement)).toHaveLength(2);
    statement.lines[0].transfer!.account = 'Unrelated account';
    expect(() => approvedLines(statement)).toThrow('both matching');
  });
  it('rejects broken rows and mismatched file signatures', async () => {
    await expect(parse('malformed.csv')).rejects.toThrow('Invalid date');
    await expect(parseStatement('not.pdf', await load('checking.csv'), options)).rejects.toThrow('signature');
    await expect(parseStatement('not.qfx', new TextEncoder().encode('<!DOCTYPE x><OFX></OFX>'), options)).rejects.toThrow('unsupported OFX');
  });
  it.each(['12.50', '-12.50 CR'])('rejects ambiguous PDF transaction direction %s', async (amount) => {
    await expect(parseStatement('statement.pdf', new TextEncoder().encode('%PDF-'), options,
      async () => `2026-01-02 Coffee ${amount}`)).rejects.toThrow('direction is missing or inconsistent');
  });
  it('reconciles in minor units and requires acknowledgment for a mismatch', async () => {
    const statement = await parse('balance-mismatch.csv');
    statement.opening = 10_000; statement.closing = 8300;
    expect(reconcile(statement)).toMatchObject({ status: 'mismatch', calculated: 8350n, difference: -50n });
    expect(() => approvedLines(statement)).toThrow('balance warning');
    statement.balanceConfirmed = true;
    expect(approvedLines(statement)).toHaveLength(2);
  });
  it.each([['(₹1,234.50)', 'INR', -123450], ['12.345', 'KWD', 12345], ['+1,100', 'JPY', 1100], ['-0.01', 'USD', -1]])('parses %s in %s without floating-point arithmetic', (amount, currency, expected) => {
    expect(parseMoney(amount, currency)).toBe(expected);
  });
  it('rejects excess precision and illegal state changes', () => {
    expect(() => parseMoney('1.00', 'JPY')).toThrow();
    expect(() => parseMoney('92233720368547758.07', 'USD')).toThrow();
    expect(formatMoney(Number.MAX_SAFE_INTEGER, 'USD')).toBe('$90,071,992,547,409.91');
    expect(() => transition('CREATED', 'IMPORTED')).toThrow();
    expect(transition('NEEDS_RECONCILIATION', 'IMPORTING')).toBe('IMPORTING');
  });
  it('parses 10,000 generated transactions while preserving their identities', async () => {
    const start = performance.now();
    const bytes = new TextEncoder().encode('Date,Description,Amount\n' + Array.from({ length: 10_000 }, (_, index) => `2026-02-01,Purchase ${index},-1.29`).join('\n'));
    const statement = await parseStatement('large.csv', bytes, options);
    expect(statement.lines).toHaveLength(10_000);
    expect(new Set(statement.lines.map(({ id }) => id)).size).toBe(10_000);
    console.info(`10,000 synthetic CSV rows parsed in ${Math.round(performance.now() - start)} ms.`);
  });
});
