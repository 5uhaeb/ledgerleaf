import Papa from 'papaparse';
import { z } from 'zod';

export const maxFileBytes = 12 * 1024 * 1024;
export const maxRows = 50_000;
const currencies = new Set(Intl.supportedValuesOf('currency'));
export const currencyCode = z.string().trim().toUpperCase().refine((value) => currencies.has(value), 'Use an ISO currency code');
const moneyFormats = new Map<string, { digits: number; symbol?: string }>();
function moneyFormat(currency: string) {
  let format = moneyFormats.get(currency);
  if (!format) {
    const formatter = new Intl.NumberFormat('en-US', { style: 'currency', currency, currencyDisplay: 'narrowSymbol' });
    format = { digits: formatter.resolvedOptions().maximumFractionDigits ?? 2,
      symbol: formatter.formatToParts(0).find((part) => part.type === 'currency')?.value };
    moneyFormats.set(currency, format);
  }
  return format;
}
export const currencyDigits = (currency: string) => moneyFormat(currency).digits;
export const minorUnits = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
export const dateISO = z.iso.date();
export const lineSchema = z.object({
  id: z.string().max(160), sourceId: z.string().max(512).optional(), sourceRow: z.number().int().positive(),
  sourceAccount: z.string().min(1).max(240), originalDate: z.string().max(100), originalDescription: z.string().max(1000),
  date: dateISO, description: z.string().trim().min(1).max(1000), amount: minorUnits, currency: currencyCode,
  category: z.string().max(150), excluded: z.boolean().default(false),
  duplicate: z.enum(['exact', 'possible']).optional(),
  priorMatches: z.number().int().positive().optional(),
  duplicateConfirmed: z.boolean().optional(),
  transfer: z.object({ id: z.string(), account: z.string(), confirmed: z.boolean() }).optional(),
});
export type Line = z.infer<typeof lineSchema>;
export const categories = ['Income', 'Groceries', 'Dining', 'Transport', 'Shopping', 'Utilities', 'Housing', 'Health', 'Travel', 'Other'];
export const mappingSchema = z.object({
  date: z.string(), description: z.string(), amount: z.string().optional(), debit: z.string().optional(),
  credit: z.string().optional(), account: z.string().optional(), currency: z.string().optional(), id: z.string().optional(),
});
export type Mapping = z.infer<typeof mappingSchema>;
export const optionsSchema = z.object({
  account: z.string().trim().min(1).max(240).default('Checking'), currency: currencyCode.default('USD'),
  dateOrder: z.enum(['mdy', 'dmy']).default('mdy'), mapping: mappingSchema.optional(),
  encoding: z.enum(['auto', 'utf-8', 'windows-1252', 'utf-16le', 'utf-16be']).default('auto'),
  decimal: z.enum(['point', 'comma']).default('point'),
});
export type ParseOptions = z.infer<typeof optionsSchema>;
export const statementSchema = z.object({
  id: z.uuid(), hash: z.string().regex(/^[a-f0-9]{64}$/), filename: z.string().max(255),
  created: z.iso.datetime(), source: z.string().max(60_000),
  lines: z.array(lineSchema).min(1).max(maxRows), headers: z.array(z.string()).max(200).optional(),
  opening: minorUnits.optional(), closing: minorUnits.optional(), balanceCurrency: currencyCode.optional(),
  issues: z.array(z.string().max(600)).max(200), balanceConfirmed: z.boolean().default(false),
});
export type Statement = z.infer<typeof statementSchema>;
export const states = {
  CREATED: ['VALIDATING', 'CANCELLED'], VALIDATING: ['EXTRACTING', 'REJECTED', 'FAILED'],
  EXTRACTING: ['NORMALIZING', 'REJECTED', 'FAILED'], NORMALIZING: ['REVIEW_REQUIRED', 'REJECTED', 'FAILED'],
  REVIEW_REQUIRED: ['APPROVED', 'CANCELLED'], APPROVED: ['IMPORTING', 'REVIEW_REQUIRED', 'CANCELLED'],
  IMPORTING: ['IMPORTED', 'PARTIALLY_IMPORTED', 'FAILED', 'NEEDS_RECONCILIATION'],
  IMPORTED: [], REJECTED: ['VALIDATING'], CANCELLED: [],
  FAILED: ['VALIDATING', 'IMPORTING', 'CANCELLED'], PARTIALLY_IMPORTED: ['IMPORTING', 'NEEDS_RECONCILIATION'],
  NEEDS_RECONCILIATION: ['IMPORTING', 'CANCELLED'],
} as const;
export type State = keyof typeof states;
export function transition(current: State, next: State): State {
  if (!(states[current] as readonly State[]).includes(next)) throw new Error(`Cannot move from ${current} to ${next}`);
  return next;
}

export class StatementError extends Error {
  constructor(message: string, readonly headers?: string[]) { super(message); }
}

export function parseMoney(value: string, currency: string, decimal: ParseOptions['decimal'] = 'point'): number {
  const { digits, symbol: expected } = moneyFormat(currency);
  const stripSymbol = (_match: string, sign: string, symbol: string) => {
    if (symbol.replace('￥', '¥') !== expected?.replace('￥', '¥')) throw new Error(`Currency symbol "${symbol}" does not match ${currency}`);
    return sign;
  };
  let input = value.trim().replace(/^()([₹$€£¥￥])\s*/, stripSymbol);
  if (/^\(.+\)$/.test(input)) input = '-' + input.slice(1, -1).trim();
  input = input.replace(/^([+-])([₹$€£¥￥])\s*/, stripSymbol);
  const parts = (decimal === 'comma'
    ? /^([+-]?)(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d+))?$/
    : /^([+-]?)(\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3}|\d+)(?:\.(\d+))?$/).exec(input);
  if (!parts || (parts[3]?.length ?? 0) > digits) throw new Error(`Invalid ${currency} amount "${value}"`);
  const units = BigInt(parts[2].replace(/[,.]/g, '') + (parts[3] ?? '').padEnd(digits, '0'));
  if (units > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Amount exceeds the supported range');
  return Number(parts[1] === '-' ? -units : units);
}

export function formatMoney(amount: number | bigint, currency: string): string {
  const digits = currencyDigits(currency);
  const units = BigInt(amount);
  const scale = 10n ** BigInt(digits);
  const positive = units < 0n ? -units : units;
  const placeholder = units < 0n ? -1 : 1;
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).formatToParts(placeholder)
    .map(({ type, value }) => type === 'integer' ? (positive / scale).toLocaleString('en-US')
      : type === 'fraction' ? (positive % scale).toString().padStart(digits, '0') : value).join('');
}

function parseDate(value: string, order: ParseOptions['dateOrder']) {
  const raw = value.trim();
  if (dateISO.safeParse(raw).success) return raw;
  const compact = /^(\d{4})(\d{2})(\d{2})(?:\d{6}(?:\.\d+)?(?:\[[^\]]+\])?)?$/.exec(raw);
  const regional = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(raw);
  const yearFirst = /^(\d{4})[/](\d{1,2})[/](\d{1,2})$/.exec(raw);
  const pieces = compact ? compact.slice(1) : yearFirst ? yearFirst.slice(1) : regional
    ? [regional[3], regional[order === 'mdy' ? 1 : 2], regional[order === 'mdy' ? 2 : 1]] : [];
  const normalized = pieces.map((piece) => piece.padStart(2, '0')).join('-');
  if (!dateISO.safeParse(normalized).success) throw new Error(`Invalid date "${value}"`);
  return normalized;
}

export function suggestCategory(description: string, amount: number) {
  if (/transfer|payment received/i.test(description)) return '';
  if (amount > 0) return 'Income';
  if (/market|grocery|whole foods/i.test(description)) return 'Groceries';
  if (/cafe|coffee|restaurant|pizza/i.test(description)) return 'Dining';
  if (/uber|railway|fuel|transit/i.test(description)) return 'Transport';
  if (/electric|water bill|internet/i.test(description)) return 'Utilities';
  if (/rent|mortgage/i.test(description)) return 'Housing';
  return '';
}

const aliases: Record<keyof Mapping, string[]> = {
  date: ['date', 'transactiondate', 'postingdate', 'posteddate', 'valuedate'],
  description: ['description', 'payee', 'memo', 'name', 'merchant', 'narration', 'details'],
  amount: ['amount', 'transactionamount', 'netamount', 'signedamount'],
  debit: ['debit', 'withdrawal', 'withdrawals', 'debitamount', 'moneyout'],
  credit: ['credit', 'deposit', 'deposits', 'creditamount', 'moneyin'],
  account: ['account', 'accountid', 'accountname'], currency: ['currency', 'currencycode'],
  id: ['id', 'fitid', 'transactionid', 'reference', 'referenceid'],
};
const word = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (value) => value.toString(16).padStart(2, '0')).join('');
}
const digest = (value: string) => sha256(new TextEncoder().encode(value));
const signature = (line: Pick<Line, 'sourceAccount' | 'date' | 'description' | 'amount' | 'currency'>) =>
  JSON.stringify([line.sourceAccount.toLowerCase(), line.date, line.description.toLowerCase().replace(/\s+/g, ' '), line.amount, line.currency]);
type Raw = { date: string; description: string; amount: string | number; account?: string; currency?: string; id?: string; row: number };

function csv(text: string, options: ParseOptions) {
  const parsed = Papa.parse<string[]>(text, { skipEmptyLines: 'greedy' });
  const [first, ...records] = parsed.data;
  if (!first || !records.length || first.length > 200) throw new StatementError('CSV must have a header and at least one data row.');
  const headers = first.map((item) => item.trim());
  if (new Set(headers).size !== headers.length) throw new StatementError('CSV headings must be unique.');
  const defaults = Object.fromEntries(Object.entries(aliases).map(([key, values]) => [key, headers.find((header) => values.includes(word(header)))])) as Partial<Mapping>;
  const mapping = options.mapping ?? defaults;
  if (!mapping.date || !mapping.description || !(mapping.amount || mapping.debit || mapping.credit)
      || Object.values(mapping).some((field) => field && !headers.includes(field))) {
    throw new StatementError('Map the date, description, and amount or debit/credit columns to continue.', headers);
  }
  const issues = parsed.errors.filter((error) => error.code !== 'UndetectableDelimiter').map((error) => error.message);
  const read = (record: string[], field?: string) => field ? record[headers.indexOf(field)]?.trim() ?? '' : '';
  const rows: Raw[] = [];
  records.forEach((record, index) => {
    const row = index + 2;
    try {
      if (record.length !== headers.length) throw new Error('column count does not match the header');
      let amount: Raw['amount'] = read(record, mapping.amount);
      if (!mapping.amount) {
        const debit = read(record, mapping.debit);
        const credit = read(record, mapping.credit);
        const currency = currencyCode.parse(read(record, mapping.currency) || options.currency);
        const outgoing = debit ? Math.abs(parseMoney(debit, currency, options.decimal)) : 0;
        const incoming = credit ? parseMoney(credit, currency, options.decimal) : 0;
        if (incoming < 0 || (outgoing && incoming) || (!debit && !credit)) throw new Error('expected one debit or credit');
        amount = incoming - outgoing;
      }
      rows.push({ row, amount, date: read(record, mapping.date), description: read(record, mapping.description),
        account: read(record, mapping.account), currency: read(record, mapping.currency), id: read(record, mapping.id) });
    } catch (error) { issues.push(`Row ${row}: ${(error as Error).message}`); }
  });
  return { rows, headers, issues };
}

const tag = (input: string, name: string) => new RegExp(`<${name}\\s*>([^<\\r\\n]*)`, 'i').exec(input)?.[1]?.trim();
function ofx(text: string, options: ParseOptions) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text) || !/<OFX(?:\s[^>]*)?>/i.test(text) || !/<\/OFX\s*>/i.test(text)) throw new StatementError('Invalid or unsupported OFX/QFX document.');
  const rows: Raw[] = [];
  const issues: string[] = [];
  let closing: number | undefined;
  let balanceCurrency: string | undefined;
  const statements = [...text.matchAll(/<(STMTRS|CCSTMTRS)\s*>([\s\S]*?)<\/\1\s*>/gi)];
  for (const [, , data] of statements) {
    const currency = tag(data, 'CURDEF') || options.currency;
    const account = tag(data, 'ACCTID') || options.account;
    const ledger = /<LEDGERBAL\s*>([\s\S]*?)<\/LEDGERBAL\s*>/i.exec(data)?.[1];
    const balance = ledger && tag(ledger, 'BALAMT');
    if (statements.length === 1 && balance) { closing = parseMoney(balance, currency); balanceCurrency = currency; }
    const transactions = [...data.matchAll(/<STMTTRN\s*>([\s\S]*?)<\/STMTTRN\s*>/gi)];
    if (transactions.length !== (data.match(/<STMTTRN\s*>/gi)?.length ?? 0)) issues.push('One or more OFX/QFX transaction blocks are unclosed.');
    for (const [, transaction] of transactions) {
      const description = tag(transaction, 'NAME') || tag(transaction, 'MEMO') || '';
      rows.push({ row: rows.length + 1, account, currency, date: tag(transaction, 'DTPOSTED') || '',
        description: description.replace(/&(amp|lt|gt|apos|quot);/g, (_, entity: string) =>
          ({ amp: '&', lt: '<', gt: '>', apos: "'", quot: '"' })[entity] ?? ''),
        amount: tag(transaction, 'TRNAMT') || '', id: tag(transaction, 'FITID') });
    }
  }
  if (rows.length !== (text.match(/<STMTTRN\s*>/gi)?.length ?? 0)) issues.push('One or more OFX/QFX records are outside a supported statement block.');
  return { rows, closing, balanceCurrency, issues };
}

function pdf(text: string, options: ParseOptions) {
  const rows: Raw[] = [];
  const issues: string[] = [];
  let opening: number | undefined, closing: number | undefined;
  const date = /^(\d{4}-\d{2}-\d{2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{4})\s+(.+?)\s+([+($₹€£¥\d-][\d,.()$₹€£¥+-]*)(?:\s+(CR|DR))?\s*$/i;
  text.split(/\r?\n/).forEach((line, index) => {
    const balance = /^\s*(opening|closing) balance\s*:?\s+(.+)$/i.exec(line);
    if (balance) {
      try {
        const value = parseMoney(balance[2], options.currency, options.decimal);
        if (balance[1].toLowerCase() === 'opening') opening = value;
        else closing = value;
      } catch (error) { issues.push(`Line ${index + 1}: ${(error as Error).message}`); }
      return;
    }
    const record = date.exec(line.trim());
    if (record) {
      const explicit = /^[+(-]/.test(record[3]);
      const direction = record[4]?.toUpperCase();
      const negative = /^[-(]/.test(record[3]);
      if ((!direction && !explicit) || (direction && explicit && negative !== (direction === 'DR'))) {
        issues.push(`Line ${index + 1}: transaction direction is missing or inconsistent.`);
        return;
      }
      const sign = !explicit && direction === 'DR' ? '-' : '';
      rows.push({ row: index + 1, date: record[1], description: record[2], amount: sign + record[3] });
    } else if (/^\s*\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}\s+/.test(line)) issues.push(`Line ${index + 1}: transaction layout was not recognized.`);
  });
  return { rows, opening, closing, balanceCurrency: options.currency, issues };
}

export async function parseStatement(filename: string, bytes: Uint8Array<ArrayBuffer>, options: ParseOptions,
  extractPdf?: (bytes: Uint8Array<ArrayBuffer>) => Promise<string>): Promise<Statement> {
  if (!bytes.length || bytes.length > maxFileBytes) throw new StatementError('Use a nonempty file up to 12 MB.');
  const ext = filename.split('.').at(-1)?.toLowerCase();
  if (!ext || !['pdf', 'csv', 'ofx', 'qfx'].includes(ext)) throw new StatementError('Choose a PDF, CSV, OFX or QFX statement.');
  const hash = await sha256(bytes);
  const isPdf = new TextDecoder().decode(bytes.subarray(0, 5)) === '%PDF-';
  if (isPdf !== (ext === 'pdf')) throw new StatementError('The file signature does not match its extension.');
  if (isPdf && !extractPdf) throw new StatementError('PDF extraction is unavailable in this environment.');
  let source: string;
  try {
    const encoding = options.encoding !== 'auto' ? options.encoding
      : bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    source = isPdf ? await extractPdf!(bytes) : new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch (error) {
    if (error instanceof StatementError) throw error;
    throw new StatementError(isPdf ? 'The PDF could not be read. Check its format and password protection.' : 'Choose the statement’s encoding in Import options or save it as UTF-8.');
  }
  if (source.includes('\0')) throw new StatementError('The file contains unsupported binary data.');
  const result: { rows: Raw[]; issues: string[]; headers?: string[]; opening?: number; closing?: number; balanceCurrency?: string } =
    isPdf ? pdf(source, options) : ext === 'csv' ? csv(source, options) : ofx(source, options);
  if (result.rows.length > maxRows) throw new StatementError(`Import up to ${maxRows.toLocaleString()} transactions per statement.`);
  const counts = new Map<string, number>();
  const external = new Set<string>();
  const pending: Array<Promise<Line>> = [];
  for (const raw of result.rows) {
    try {
      const currency = currencyCode.parse(raw.currency || options.currency);
      const amount = typeof raw.amount === 'number' ? raw.amount
        : parseMoney(raw.amount, currency, ext === 'ofx' || ext === 'qfx' ? 'point' : options.decimal);
      const description = raw.description.trim();
      if (!description) throw new Error('description is missing');
      const data = { date: parseDate(raw.date, options.dateOrder), description, amount, currency, sourceAccount: raw.account || options.account };
      const key = raw.id ? JSON.stringify([data.sourceAccount.toLowerCase(), currency, raw.id]) : signature(data);
      if (raw.id && external.has(key)) throw new Error('repeated external identifier in the same statement');
      if (raw.id) external.add(key);
      const occurrence = (counts.get(key) ?? 0) + 1;
      counts.set(key, occurrence);
      const fields = { ...data, sourceRow: raw.row, sourceId: raw.id || undefined, originalDate: raw.date,
        originalDescription: raw.description, category: suggestCategory(description, amount), excluded: false };
      const validated = lineSchema.parse({ ...fields, id: 'pending' });
      pending.push(digest(JSON.stringify([raw.id ? 'external' : hash, key, raw.id ? 1 : occurrence]))
        .then((id) => ({ ...validated, id })));
    } catch (error) { result.issues.push(`Row ${raw.row}: ${(error as Error).message.slice(0, 480)}`); }
  }
  const lines = await Promise.all(pending);
  if (!lines.length) throw new StatementError(result.issues[0] || (isPdf && !source.trim()
    ? 'This PDF has no text layer. Use a text export or enter its transactions as CSV.' : 'No supported transaction rows were found.'), result.headers);
  const issues = result.issues.length > 199 ? [...result.issues.slice(0, 199), `${result.issues.length - 199} additional source errors`] : result.issues;
  return statementSchema.parse({ id: crypto.randomUUID(), hash, filename, created: new Date().toISOString(),
    source: source.slice(0, 60_000), lines, headers: result.headers, opening: result.opening, closing: result.closing,
    balanceCurrency: result.balanceCurrency, issues });
}

export function flagLines(lines: Line[], history: Line[]): Line[] {
  const ids = new Set<string>();
  const signatures = new Map<string, number>();
  for (const line of history) {
    if (line.excluded || ids.has(line.id)) continue;
    ids.add(line.id);
    const key = signature(line);
    signatures.set(key, (signatures.get(key) ?? 0) + 1);
  }
  const reviewed = lines.map((line): Line => {
    const priorMatches = signatures.get(signature(line));
    const duplicate = ids.has(line.id) ? 'exact' : priorMatches ? 'possible' : undefined;
    return { ...line, duplicate, priorMatches, duplicateConfirmed: duplicate === 'possible' && line.duplicateConfirmed === true,
      excluded: line.excluded || duplicate === 'exact' };
  });
  const hint = (line: Line) => /transfer|payment/i.test(line.description);
  const groupKey = (line: Line, amount: number) => JSON.stringify([line.currency, line.date, amount]);
  type Group = { count: number; accounts: Map<string, { count: number; line: Line }> };
  const candidates = new Map<string, Group>(), hinted = new Map<string, Group>();
  for (const line of reviewed) {
    if (line.excluded || !line.amount) continue;
    const key = groupKey(line, line.amount);
    for (const groups of hint(line) ? [candidates, hinted] : [candidates]) {
      const group = groups.get(key) ?? { count: 0, accounts: new Map() };
      const account = group.accounts.get(line.sourceAccount);
      group.count++;
      group.accounts.set(line.sourceAccount, { count: (account?.count ?? 0) + 1, line });
      groups.set(key, group);
    }
  }
  const opposite = (line: Line) => {
    const group = (hint(line) ? candidates : hinted).get(groupKey(line, -line.amount));
    if (!group || group.count - (group.accounts.get(line.sourceAccount)?.count ?? 0) !== 1) return undefined;
    for (const [account, value] of group.accounts) if (account !== line.sourceAccount) return value.line;
  };
  return reviewed.map((line) => {
    const candidate = line.excluded ? undefined : opposite(line);
    const other = candidate && opposite(candidate)?.id === line.id ? candidate : undefined;
    return { ...line,
      transfer: other ? { id: other.id, account: other.sourceAccount, confirmed: line.transfer?.id === other.id && line.transfer.confirmed } : undefined };
  });
}

export function reconcile(statement: Pick<Statement, 'lines' | 'opening' | 'closing' | 'balanceCurrency'>) {
  if (statement.opening === undefined || statement.closing === undefined) return undefined;
  const currency = statement.balanceCurrency ?? statement.lines[0]?.currency;
  if (!currency || new Set(statement.lines.map((line) => line.sourceAccount)).size !== 1 || statement.lines.some((line) => line.currency !== currency)) {
    return { status: 'mixed' as const };
  }
  const calculated = statement.lines.reduce((sum, line) => sum + BigInt(line.amount), BigInt(statement.opening));
  const difference = BigInt(statement.closing) - calculated;
  return { status: difference === 0n ? 'matched' as const : 'mismatch' as const, calculated, difference, currency };
}

export function approvedLines(statement: Statement): Line[] {
  statement = statementSchema.parse(statement);
  if (statement.issues.length) throw new Error('Resolve all source errors before approval.');
  const balance = reconcile(statement);
  if (balance && balance.status !== 'matched' && !statement.balanceConfirmed) throw new Error('Acknowledge the balance warning before approval.');
  const lines = statement.lines.filter((line) => !line.excluded);
  if (!lines.length) throw new Error('Include at least one transaction before approval.');
  const byId = new Map(lines.map((line) => [line.id, line]));
  if (byId.size !== lines.length) throw new Error('Approved transaction identifiers must be unique.');
  for (const line of lines) {
    if (line.duplicate === 'possible' && !line.duplicateConfirmed) throw new Error('Confirm or exclude each possible duplicate before approval.');
    if (!line.transfer?.confirmed) continue;
    const other = byId.get(line.transfer.id);
    if (!line.amount || !other?.transfer?.confirmed || other.transfer.id !== line.id || other.amount !== -line.amount
      || other.currency !== line.currency || other.date !== line.date || other.sourceAccount === line.sourceAccount
      || line.transfer.account !== other.sourceAccount || other.transfer.account !== line.sourceAccount) {
      throw new Error('A confirmed transfer requires both matching transactions.');
    }
  }
  return lines;
}
