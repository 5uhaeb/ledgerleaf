import * as api from "@actual-app/api";
import { createHash } from "node:crypto";
import { mkdtemp, rm, open, readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import Papa from "papaparse";
const maxFileBytes = 12 * 1024 * 1024;
const maxRows = 5e4;
const currencies = new Set(Intl.supportedValuesOf("currency"));
const currencyCode = z.string().trim().toUpperCase().refine((value) => currencies.has(value), "Use an ISO currency code");
const currencyDigits = (currency) => new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
const minorUnits = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const dateISO = z.iso.date();
const lineSchema = z.object({
  id: z.string().max(160),
  sourceId: z.string().max(512).optional(),
  sourceRow: z.number().int().positive(),
  sourceAccount: z.string().min(1).max(240),
  originalDate: z.string().max(100),
  originalDescription: z.string().max(1e3),
  date: dateISO,
  description: z.string().trim().min(1).max(1e3),
  amount: minorUnits,
  currency: currencyCode,
  category: z.string().max(150),
  excluded: z.boolean().default(false),
  duplicate: z.enum(["exact", "possible"]).optional(),
  duplicateConfirmed: z.boolean().optional(),
  transfer: z.object({ id: z.string(), account: z.string(), confirmed: z.boolean() }).optional()
});
const categories = ["Income", "Groceries", "Dining", "Transport", "Shopping", "Utilities", "Housing", "Health", "Travel", "Other"];
const mappingSchema = z.object({
  date: z.string(),
  description: z.string(),
  amount: z.string().optional(),
  debit: z.string().optional(),
  credit: z.string().optional(),
  account: z.string().optional(),
  currency: z.string().optional(),
  id: z.string().optional()
});
const optionsSchema = z.object({
  account: z.string().trim().min(1).max(240).default("Checking"),
  currency: currencyCode.default("USD"),
  dateOrder: z.enum(["mdy", "dmy"]).default("mdy"),
  mapping: mappingSchema.optional()
});
const statementSchema = z.object({
  id: z.uuid(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  filename: z.string().max(255),
  created: z.iso.datetime(),
  source: z.string().max(6e4),
  lines: z.array(lineSchema).min(1).max(maxRows),
  headers: z.array(z.string()).max(200).optional(),
  opening: minorUnits.optional(),
  closing: minorUnits.optional(),
  balanceCurrency: currencyCode.optional(),
  issues: z.array(z.string().max(600)).max(200),
  balanceConfirmed: z.boolean().default(false)
});
const states = {
  CREATED: ["VALIDATING", "CANCELLED"],
  VALIDATING: ["EXTRACTING", "REJECTED", "FAILED"],
  EXTRACTING: ["NORMALIZING", "REJECTED", "FAILED"],
  NORMALIZING: ["REVIEW_REQUIRED", "REJECTED", "FAILED"],
  REVIEW_REQUIRED: ["APPROVED", "CANCELLED"],
  APPROVED: ["IMPORTING", "REVIEW_REQUIRED", "CANCELLED"],
  IMPORTING: ["IMPORTED", "PARTIALLY_IMPORTED", "FAILED", "NEEDS_RECONCILIATION"],
  IMPORTED: [],
  REJECTED: [],
  CANCELLED: [],
  FAILED: ["VALIDATING", "IMPORTING", "CANCELLED"],
  PARTIALLY_IMPORTED: ["IMPORTING", "NEEDS_RECONCILIATION"],
  NEEDS_RECONCILIATION: ["IMPORTING", "CANCELLED"]
};
function transition(current, next) {
  if (!states[current].includes(next)) throw new Error(`Cannot move from ${current} to ${next}`);
  return next;
}
class StatementError extends Error {
  constructor(message, headers) {
    super(message);
    this.headers = headers;
  }
}
function parseMoney(value, currency) {
  const digits = currencyDigits(currency);
  let input = value.trim().replace(/^(?:[₹$€£¥]\s*)/, "");
  if (/^\(.+\)$/.test(input)) input = "-" + input.slice(1, -1).replace(/^[₹$€£¥]\s*/, "");
  input = input.replace(/^([+-])[₹$€£¥]\s*/, "$1");
  const parts = /^([+-]?)((?:\d{1,3}(?:,\d{3})+)|\d+)(?:\.(\d+))?$/.exec(input);
  if (!parts || (parts[3]?.length ?? 0) > digits) throw new Error(`Invalid ${currency} amount "${value}"`);
  const units = BigInt(parts[2].replaceAll(",", "") + (parts[3] ?? "").padEnd(digits, "0"));
  if (units > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Amount exceeds the supported range");
  return Number(parts[1] === "-" ? -units : units);
}
function parseDate(value, order) {
  const raw = value.trim();
  if (dateISO.safeParse(raw).success) return raw;
  const compact = /^(\d{4})(\d{2})(\d{2})(?:\d{6}(?:\.\d+)?(?:\[[^\]]+\])?)?$/.exec(raw);
  const regional = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(raw);
  const yearFirst = /^(\d{4})[/](\d{1,2})[/](\d{1,2})$/.exec(raw);
  const pieces = compact ? compact.slice(1) : yearFirst ? yearFirst.slice(1) : regional ? [regional[3], regional[order === "mdy" ? 1 : 2], regional[order === "mdy" ? 2 : 1]] : [];
  const normalized = pieces.map((piece) => piece.padStart(2, "0")).join("-");
  if (!dateISO.safeParse(normalized).success) throw new Error(`Invalid date "${value}"`);
  return normalized;
}
function suggestCategory(description, amount) {
  if (/transfer|payment received/i.test(description)) return "";
  if (amount > 0) return "Income";
  if (/market|grocery|whole foods/i.test(description)) return "Groceries";
  if (/cafe|coffee|restaurant|pizza/i.test(description)) return "Dining";
  if (/uber|railway|fuel|transit/i.test(description)) return "Transport";
  if (/electric|water bill|internet/i.test(description)) return "Utilities";
  if (/rent|mortgage/i.test(description)) return "Housing";
  return "";
}
const aliases = {
  date: ["date", "transactiondate", "postingdate", "posteddate", "valuedate"],
  description: ["description", "payee", "memo", "name", "merchant", "narration", "details"],
  amount: ["amount", "transactionamount", "netamount", "signedamount"],
  debit: ["debit", "withdrawal", "withdrawals", "debitamount", "moneyout"],
  credit: ["credit", "deposit", "deposits", "creditamount", "moneyin"],
  account: ["account", "accountid", "accountname"],
  currency: ["currency", "currencycode"],
  id: ["id", "fitid", "transactionid", "reference", "referenceid"]
};
const word = (value) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
async function sha256(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (value) => value.toString(16).padStart(2, "0")).join("");
}
const digest = (value) => sha256(new TextEncoder().encode(value));
const signature = (line) => JSON.stringify([line.sourceAccount.toLowerCase(), line.date, line.description.toLowerCase().replace(/\s+/g, " "), line.amount, line.currency]);
function csv(text, options) {
  const parsed = Papa.parse(text, { skipEmptyLines: "greedy" });
  const [first, ...records] = parsed.data;
  if (!first || !records.length || first.length > 200) throw new StatementError("CSV must have a header and at least one data row.");
  const headers = first.map((item) => item.trim());
  if (new Set(headers).size !== headers.length) throw new StatementError("CSV headings must be unique.");
  const defaults = Object.fromEntries(Object.entries(aliases).map(([key, values]) => [key, headers.find((header) => values.includes(word(header)))]));
  const mapping = options.mapping ?? defaults;
  if (!mapping.date || !mapping.description || !(mapping.amount || mapping.debit || mapping.credit) || Object.values(mapping).some((field) => field && !headers.includes(field))) {
    throw new StatementError("Map the date, description, and amount or debit/credit columns to continue.", headers);
  }
  const issues = parsed.errors.filter((error) => error.code !== "UndetectableDelimiter").map((error) => error.message);
  const read = (record, field) => field ? record[headers.indexOf(field)]?.trim() ?? "" : "";
  const rows = [];
  records.forEach((record, index) => {
    const row = index + 2;
    try {
      if (record.length !== headers.length) throw new Error("column count does not match the header");
      let amount = read(record, mapping.amount);
      if (!mapping.amount) {
        const debit = read(record, mapping.debit).replace(/^-/, "");
        const credit = read(record, mapping.credit);
        const currency = read(record, mapping.currency) || options.currency;
        const outgoing = debit ? parseMoney(debit, currency) : 0;
        const incoming = credit ? parseMoney(credit, currency) : 0;
        if (outgoing < 0 || incoming < 0 || outgoing && incoming || !debit && !credit) throw new Error("expected one nonnegative debit or credit");
        amount = outgoing ? "-" + debit : credit || "0";
      }
      rows.push({
        row,
        amount,
        date: read(record, mapping.date),
        description: read(record, mapping.description),
        account: read(record, mapping.account),
        currency: read(record, mapping.currency),
        id: read(record, mapping.id)
      });
    } catch (error) {
      issues.push(`Row ${row}: ${error.message}`);
    }
  });
  return { rows, headers, issues };
}
const tag = (input, name) => new RegExp(`<${name}\\s*>([^<\\r\\n]*)`, "i").exec(input)?.[1]?.trim();
function ofx(text, options) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text) || !/<OFX(?:\s[^>]*)?>/i.test(text) || !/<\/OFX\s*>/i.test(text)) throw new StatementError("Invalid or unsupported OFX/QFX document.");
  const rows = [];
  const issues = [];
  let closing;
  let balanceCurrency;
  const statements = [...text.matchAll(/<(STMTRS|CCSTMTRS)\s*>([\s\S]*?)<\/\1\s*>/gi)];
  for (const [, , data] of statements) {
    const currency = tag(data, "CURDEF") || options.currency;
    const account = tag(data, "ACCTID") || options.account;
    const ledger = /<LEDGERBAL\s*>([\s\S]*?)<\/LEDGERBAL\s*>/i.exec(data)?.[1];
    const balance = ledger && tag(ledger, "BALAMT");
    if (statements.length === 1 && balance) {
      closing = parseMoney(balance, currency);
      balanceCurrency = currency;
    }
    const transactions = [...data.matchAll(/<STMTTRN\s*>([\s\S]*?)<\/STMTTRN\s*>/gi)];
    if (transactions.length !== (data.match(/<STMTTRN\s*>/gi)?.length ?? 0)) issues.push("One or more OFX/QFX transaction blocks are unclosed.");
    for (const [, transaction] of transactions) {
      const description = tag(transaction, "NAME") || tag(transaction, "MEMO") || "";
      rows.push({
        row: rows.length + 1,
        account,
        currency,
        date: tag(transaction, "DTPOSTED") || "",
        description: description.replace(/&(amp|lt|gt|apos|quot);/g, (_, entity) => ({ amp: "&", lt: "<", gt: ">", apos: "'", quot: '"' })[entity] ?? ""),
        amount: tag(transaction, "TRNAMT") || "",
        id: tag(transaction, "FITID")
      });
    }
  }
  if (rows.length !== (text.match(/<STMTTRN\s*>/gi)?.length ?? 0)) issues.push("One or more OFX/QFX records are outside a supported statement block.");
  return { rows, closing, balanceCurrency, issues };
}
function pdf(text, options) {
  const rows = [];
  const issues = [];
  let opening, closing;
  const date = /^(\d{4}-\d{2}-\d{2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{4})\s+(.+?)\s+([+($₹€£¥\d-][\d,.()$₹€£¥+-]*)(?:\s+(CR|DR))?\s*$/i;
  text.split(/\r?\n/).forEach((line, index) => {
    const balance = /^\s*(opening|closing) balance\s*:?\s+(.+)$/i.exec(line);
    if (balance) {
      try {
        const value = parseMoney(balance[2], options.currency);
        if (balance[1].toLowerCase() === "opening") opening = value;
        else closing = value;
      } catch (error) {
        issues.push(`Line ${index + 1}: ${error.message}`);
      }
      return;
    }
    const record = date.exec(line.trim());
    if (record) {
      const sign = record[4]?.toUpperCase() === "DR" ? "-" : "";
      rows.push({ row: index + 1, date: record[1], description: record[2], amount: sign + record[3].replace(/^-/, record[4] ? "" : "-") });
    } else if (/^\s*\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}\s+/.test(line)) issues.push(`Line ${index + 1}: transaction layout was not recognized.`);
  });
  return { rows, opening, closing, balanceCurrency: options.currency, issues };
}
async function parseStatement(filename, bytes, options, extractPdf) {
  if (!bytes.length || bytes.length > maxFileBytes) throw new StatementError("Use a nonempty file up to 12 MB.");
  const ext = filename.split(".").at(-1)?.toLowerCase();
  if (!ext || !["pdf", "csv", "ofx", "qfx"].includes(ext)) throw new StatementError("Choose a PDF, CSV, OFX or QFX statement.");
  const hash = await sha256(bytes);
  const isPdf = new TextDecoder().decode(bytes.subarray(0, 5)) === "%PDF-";
  if (isPdf !== (ext === "pdf")) throw new StatementError("The file signature does not match its extension.");
  if (isPdf && !extractPdf) throw new StatementError("PDF extraction is unavailable in this environment.");
  let source;
  try {
    source = isPdf ? await extractPdf(bytes) : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (error instanceof StatementError) throw error;
    throw new StatementError(isPdf ? "The PDF could not be read. Check its format and password protection." : "Save this text statement as UTF-8 before importing.");
  }
  if (source.includes("\0")) throw new StatementError("The file contains unsupported binary data.");
  const result = isPdf ? pdf(source, options) : ext === "csv" ? csv(source, options) : ofx(source, options);
  if (result.rows.length > maxRows) throw new StatementError(`Import up to ${maxRows.toLocaleString()} transactions per statement.`);
  const counts = /* @__PURE__ */ new Map();
  const external = /* @__PURE__ */ new Set();
  const pending = [];
  for (const raw of result.rows) {
    try {
      const currency = currencyCode.parse(raw.currency || options.currency);
      const amount = parseMoney(raw.amount, currency);
      const description = raw.description.trim();
      if (!description) throw new Error("description is missing");
      const data = { date: parseDate(raw.date, options.dateOrder), description, amount, currency, sourceAccount: raw.account || options.account };
      const key = raw.id ? JSON.stringify([data.sourceAccount.toLowerCase(), currency, raw.id]) : signature(data);
      if (raw.id && external.has(key)) throw new Error("repeated external identifier in the same statement");
      if (raw.id) external.add(key);
      const occurrence = (counts.get(key) ?? 0) + 1;
      counts.set(key, occurrence);
      const fields = {
        ...data,
        sourceRow: raw.row,
        sourceId: raw.id || void 0,
        originalDate: raw.date,
        originalDescription: raw.description,
        category: suggestCategory(description, amount),
        excluded: false
      };
      const validated = lineSchema.parse({ ...fields, id: "pending" });
      pending.push(digest(JSON.stringify([raw.id ? "external" : hash, key, raw.id ? 1 : occurrence])).then((id) => ({ ...validated, id })));
    } catch (error) {
      result.issues.push(`Row ${raw.row}: ${error.message.slice(0, 480)}`);
    }
  }
  const lines = await Promise.all(pending);
  if (!lines.length) throw new StatementError(result.issues[0] || (isPdf && !source.trim() ? "This PDF has no text layer. Scanned statements require cloud OCR." : "No supported transaction rows were found."), result.headers);
  const issues = result.issues.length > 199 ? [...result.issues.slice(0, 199), `${result.issues.length - 199} additional source errors`] : result.issues;
  return statementSchema.parse({
    id: crypto.randomUUID(),
    hash,
    filename,
    created: (/* @__PURE__ */ new Date()).toISOString(),
    source: source.slice(0, 6e4),
    lines,
    headers: result.headers,
    opening: result.opening,
    closing: result.closing,
    balanceCurrency: result.balanceCurrency,
    issues
  });
}
function flagLines(lines, history) {
  const ids = new Set(history.filter((line) => !line.excluded).map((line) => line.id));
  const signatures = new Set(history.filter((line) => !line.excluded).map(signature));
  const candidates = /* @__PURE__ */ new Map();
  for (const line of lines) {
    if (line.excluded || !line.amount) continue;
    const key = JSON.stringify([line.currency, line.date, line.amount]);
    const group = candidates.get(key) ?? [];
    group.push(line);
    candidates.set(key, group);
  }
  const opposite = (line) => (candidates.get(JSON.stringify([line.currency, line.date, -line.amount])) ?? []).filter((other) => other.sourceAccount !== line.sourceAccount && /transfer|payment/i.test(line.description + " " + other.description));
  return lines.map((line) => {
    const matches = line.excluded || !line.amount ? [] : opposite(line);
    const other = matches.length === 1 && opposite(matches[0]).length === 1 ? matches[0] : void 0;
    const duplicate = ids.has(line.id) ? "exact" : signatures.has(signature(line)) ? "possible" : void 0;
    return {
      ...line,
      duplicate,
      duplicateConfirmed: duplicate === "possible" && line.duplicateConfirmed === true,
      excluded: line.excluded || duplicate === "exact",
      transfer: other ? { id: other.id, account: other.sourceAccount, confirmed: line.transfer?.id === other.id && line.transfer.confirmed } : void 0
    };
  });
}
function reconcile(statement) {
  if (statement.opening === void 0 || statement.closing === void 0) return void 0;
  const currency = statement.balanceCurrency ?? statement.lines[0]?.currency;
  if (!currency || new Set(statement.lines.map((line) => line.sourceAccount)).size !== 1 || statement.lines.some((line) => line.currency !== currency)) {
    return { status: "mixed" };
  }
  const calculated = statement.lines.reduce((sum, line) => sum + BigInt(line.amount), BigInt(statement.opening));
  const difference = BigInt(statement.closing) - calculated;
  return { status: difference === 0n ? "matched" : "mismatch", calculated, difference, currency };
}
function approvedLines(statement) {
  statement = statementSchema.parse(statement);
  if (statement.issues.length) throw new Error("Resolve all source errors before approval.");
  const balance = reconcile(statement);
  if (balance && balance.status !== "matched" && !statement.balanceConfirmed) throw new Error("Acknowledge the balance warning before approval.");
  const lines = statement.lines.filter((line) => !line.excluded);
  if (!lines.length) throw new Error("Include at least one transaction before approval.");
  const byId = new Map(lines.map((line) => [line.id, line]));
  for (const line of lines) {
    if (line.duplicate === "possible" && !line.duplicateConfirmed) throw new Error("Confirm or exclude each possible duplicate before approval.");
    if (!line.transfer?.confirmed) continue;
    const other = byId.get(line.transfer.id);
    if (!other?.transfer?.confirmed || other.transfer.id !== line.id || other.amount !== -line.amount || other.currency !== line.currency || other.date !== line.date || other.sourceAccount === line.sourceAccount) {
      throw new Error("A confirmed transfer requires both matching transactions.");
    }
  }
  return lines;
}
const actualMapping = z.record(z.string().min(1).max(240), z.string().min(1).max(120));
const connectorPackage = z.object({ statement: statementSchema, version: z.literal(1) });
let previous = Promise.resolve();
async function budgetLock(budget) {
  const fingerprint = createHash("sha256").update(budget).digest("hex").slice(0, 32);
  const filename = join(tmpdir(), `ledgerleaf-budget-${fingerprint}.lock`);
  for (let round = 0; round < 2; round++) {
    let handle;
    try {
      handle = await open(filename, "wx");
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const pid = Number(await readFile(filename, "utf8"));
      if (pid > 0) {
        try {
          process.kill(pid, 0);
        } catch (check) {
          if (check.code === "ESRCH") {
            await unlink(filename);
            continue;
          }
        }
      }
      throw new Error("An Actual Budget session already holds this budget lock. Retry after it finishes.");
    }
    await handle.writeFile(String(process.pid));
    await handle.close();
    return () => unlink(filename);
  }
  throw new Error("Actual Budget lock could not be acquired.");
}
function withActual(options, execute) {
  const result = previous.then(async () => {
    const directory = await mkdtemp(join(tmpdir(), "ledgerleaf-actual-"));
    const originalDataDirectory = process.env.ACTUAL_DATA_DIR;
    let unlock;
    try {
      if (options.budgetId) unlock = await budgetLock(options.budgetId);
      process.env.ACTUAL_DATA_DIR = directory;
      await api.init({ dataDir: directory, serverURL: options.url, verbose: false });
      const auth = await api.internal.send("subscribe-sign-in", { loginMethod: "password", password: options.password });
      if (auth.error || auth.redirectUrl) throw new Error("Actual Budget rejected the password or requires a different login method.");
      if (options.budgetId) await api.downloadBudget(options.budgetId, { password: options.budgetPassword });
      return await execute();
    } finally {
      try {
        await api.shutdown();
      } finally {
        if (originalDataDirectory === void 0) delete process.env.ACTUAL_DATA_DIR;
        else process.env.ACTUAL_DATA_DIR = originalDataDirectory;
        try {
          await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 125 });
        } finally {
          await unlock?.();
        }
      }
    }
  });
  previous = result.then(() => void 0, () => void 0);
  return result;
}
async function metadata() {
  const accounts = (await api.getAccounts()).filter((account) => !account.closed).map(({ id, name }) => ({ id, name }));
  const categories2 = (await api.getCategories()).filter((category) => "group_id" in category && !category.hidden).map(({ id, name }) => ({ id, name }));
  return { accounts, categories: categories2 };
}
async function inspectActual(options) {
  return withActual(options, async () => {
    const budgets = [...new Map((await api.getBudgets()).filter((budget) => budget.groupId).map(({ name, groupId }) => [groupId, { name, id: groupId }])).values()];
    return options.budgetId ? { budgets, ...await metadata() } : { budgets, accounts: [], categories: [] };
  });
}
async function seedActual(url, password) {
  const ready = await fetch(new URL("/account/needs-bootstrap", url), { redirect: "error", signal: AbortSignal.timeout(5e3) });
  if (!ready.ok) throw new Error("The Actual server is not ready.");
  const result = await ready.json();
  if (result.data?.bootstrapped === false) {
    const response = await fetch(new URL("/account/bootstrap", url), {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password }),
      signal: AbortSignal.timeout(5e3)
    });
    if (!response.ok) throw new Error("Actual Budget setup failed.");
  }
  return withActual({ url, password }, async () => {
    const existing = (await api.getBudgets()).find((budget2) => budget2.name === "LedgerLeaf Demo" && budget2.groupId);
    if (existing) return { id: existing.groupId, name: existing.name };
    await api.runImport("LedgerLeaf Demo", async () => {
      const checking = await api.createAccount({ name: "Checking" }, 1e5);
      const savings = await api.createAccount({ name: "Savings" }, 25e3);
      await api.createAccount({ name: "Credit Card" }, 0);
      const group = await api.createCategoryGroup({ name: "LedgerLeaf expenses" });
      const existingCategories = await api.getCategories();
      const income = existingCategories.find((category) => category.is_income && "group_id" in category);
      const names = new Set(existingCategories.map(({ name }) => name));
      if (income && "group_id" in income && !names.has("Income")) {
        await api.createCategory({ name: "Income", group_id: income.group_id, is_income: true });
      }
      for (const name of categories.filter((name2) => name2 !== "Income")) {
        if (!names.has(name)) await api.createCategory({ name, group_id: group });
      }
      const transfer = (await api.getPayees()).find((payee) => payee.transfer_acct === savings);
      await api.importTransactions(checking, [
        { account: checking, date: "2026-01-03", amount: -1099, payee_name: "Fern Coffee", imported_id: "ledgerleaf-seed-coffee" },
        { account: checking, date: "2026-01-04", amount: -5e3, payee: transfer?.id, imported_id: "ledgerleaf-seed-transfer" }
      ]);
    });
    const budget = (await api.getBudgets()).find((item) => item.name === "LedgerLeaf Demo" && item.groupId);
    if (!budget) throw new Error("Actual did not publish the demo budget.");
    return { id: budget.groupId, name: budget.name };
  });
}
async function importActual(options, statement, mapping, currency, commit) {
  const selected = approvedLines(statement);
  currencyCode.parse(currency);
  if (selected.some((line) => line.currency !== currency)) throw new Error("The statement currency must match the configured budget currency.");
  return withActual(options, async () => {
    const { accounts, categories: available } = await metadata();
    const payees = await api.getPayees();
    const accountIds = new Set(accounts.map(({ id }) => id));
    const mapped = (source) => {
      const account = Object.hasOwn(mapping, source) ? mapping[source] : accounts.find(({ name }) => name.toLowerCase() === source.toLowerCase())?.id;
      if (!account || !accountIds.has(account)) throw new Error("Map every statement account to an open Actual account.");
      return account;
    };
    const categoryIds = new Map(available.map(({ name, id }) => [name.toLowerCase(), id]));
    const minorDigits = currencyDigits(currency);
    const toActual = (amount) => {
      const scaled = BigInt(amount) * 100n, denominator = 10n ** BigInt(minorDigits);
      if (scaled % denominator || scaled / denominator > 2147483647n || scaled / denominator < -2147483647n) {
        throw new Error("Actual cannot represent this amount exactly in its two-decimal format.");
      }
      return Number(scaled / denominator);
    };
    const apiItems = (items) => items.map((item) => {
      const fields = { ...item };
      delete fields.counterpart;
      return fields;
    });
    const groups = /* @__PURE__ */ new Map();
    for (const line of selected) {
      const account = mapped(line.sourceAccount);
      if (line.transfer?.confirmed && line.amount > 0) continue;
      const counterpart = line.transfer?.confirmed ? mapped(line.transfer.account) : void 0;
      const payee = payees.find((item) => item.transfer_acct === counterpart && counterpart);
      if (counterpart && (counterpart === account || !payee)) throw new Error("Map both sides of a transfer to different Actual accounts.");
      const category = line.category ? categoryIds.get(line.category.toLowerCase()) : void 0;
      const group = groups.get(account) ?? [];
      group.push({
        account,
        date: line.date,
        amount: toActual(line.amount),
        imported_id: "ledgerleaf:" + line.id,
        imported_payee: line.originalDescription,
        payee: payee?.id,
        payee_name: payee ? void 0 : line.description,
        category: counterpart ? void 0 : category,
        counterpart
      });
      groups.set(account, group);
    }
    const dates = selected.map(({ date }) => date).sort();
    const range = /* @__PURE__ */ new Date(dates.at(-1) + "T00:00:00Z");
    range.setUTCDate(range.getUTCDate() + 1);
    const read = (account) => api.getTransactions(account, dates[0], range.toISOString().slice(0, 10));
    let skipped = 0;
    const pending = /* @__PURE__ */ new Map();
    for (const [account, group] of groups) {
      const byImport = new Map((await read(account)).map((row) => [row.imported_id, row]));
      const items = group.filter((item) => {
        const current = byImport.get(item.imported_id);
        if (!current) return true;
        if (current.date !== item.date || current.amount !== item.amount) throw new Error("A previously imported item has changed in Actual. Reconcile it before retrying.");
        skipped++;
        return false;
      });
      if (!items.length) continue;
      const preview = await api.importTransactions(account, apiItems(items), { dryRun: true, reimportDeleted: false });
      if (preview.errors.length || preview.added.length !== items.length || preview.updated.length) {
        throw new Error("Actual’s dry run matched an existing or deleted transaction. Review and exclude it before committing.");
      }
      pending.set(account, items);
    }
    if (commit) {
      for (const [account, items] of pending) {
        const result = await api.importTransactions(
          account,
          apiItems(items),
          { reimportDeleted: false }
        );
        if (result.errors.length || result.added.length !== items.length || result.updated.length) throw new Error("Actual reported an unexpected transaction change. Check the budget before retrying.");
        await api.sync();
      }
      await api.sync();
    }
    let verified = 0;
    if (commit) {
      for (const [account, items] of groups) {
        const byImport = new Map((await read(account)).map((row) => [row.imported_id, row]));
        for (const item of items) {
          const current = byImport.get(item.imported_id);
          if (!current || current.date !== item.date || current.amount !== item.amount) throw new Error("Actual did not confirm every imported transaction.");
          if (item.counterpart) {
            const matching = (await read(item.counterpart)).find((row) => row.id === current.transfer_id);
            if (!matching || matching.transfer_id !== current.id || matching.amount !== -current.amount || matching.date !== current.date) {
              throw new Error("Actual did not confirm both sides of a transfer.");
            }
          }
          verified++;
        }
      }
    }
    return {
      mode: commit ? "commit" : "preview",
      statementId: statement.id,
      budgetId: options.budgetId,
      planned: [...groups.values()].reduce((sum, batch) => sum + batch.length, 0),
      skipped,
      verified,
      at: (/* @__PURE__ */ new Date()).toISOString()
    };
  });
}
export {
  StatementError as S,
  importActual as a,
  actualMapping as b,
  connectorPackage as c,
  dateISO as d,
  maxRows as e,
  flagLines as f,
  maxFileBytes as g,
  approvedLines as h,
  inspectActual as i,
  currencyCode as j,
  minorUnits as m,
  optionsSchema as o,
  parseStatement as p,
  seedActual as s,
  transition as t
};
