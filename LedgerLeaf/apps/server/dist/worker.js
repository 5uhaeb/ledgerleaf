import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { S as StatementError, p as parseStatement, o as optionsSchema, f as flagLines } from "./assets/actual-CpStNieQ.js";
import { v as validateConfig, y as statementPath, z as actualUrl, A as unseal, B as actualProcess, C as move, a as audit, p as planFor, D as history } from "./assets/imports-DUbYycce.js";
import { p as pool, o as one, d as db, s as scope } from "./assets/db-BTP46P2I.js";
import "@actual-app/api";
import "node:crypto";
import "node:os";
import "node:path";
import "zod";
import "papaparse";
import "node:util";
import "jose";
import "node:child_process";
import "node:url";
import "drizzle-orm/node-postgres";
import "pg";
async function extractText(bytes, library) {
  const task = library.getDocument({ data: bytes, isEvalSupported: false, useSystemFonts: false, stopAtErrors: true });
  try {
    const document = await task.promise;
    if (document.numPages > 250) throw new StatementError("Use a PDF with no more than 250 pages.");
    const pages = [];
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number);
      const contents = await page.getTextContent();
      const rows = /* @__PURE__ */ new Map();
      for (const item of contents.items) {
        if (!("str" in item)) continue;
        const y = Math.round(item.transform[5]);
        const row = rows.get(y) ?? [];
        row.push({ x: item.transform[4], text: item.str });
        rows.set(y, row);
      }
      pages.push([...rows.entries()].sort(([a], [b]) => b - a).map(([, row]) => row.sort((a, b) => a.x - b.x).map((item) => item.text).join(" ").trim()).join("\n"));
      page.cleanup();
    }
    return pages.join("\n");
  } finally {
    await task.destroy();
  }
}
const duration = sql.raw("interval '120 seconds'");
const claim = () => one(db, sql`
  WITH available AS (
    SELECT org_id,import_id,kind FROM work_queue WHERE now()>=available_at AND (lease_until IS NULL OR now()>lease_until)
    ORDER BY available_at LIMIT 1 FOR UPDATE SKIP LOCKED
  )
  UPDATE work_queue q SET token=gen_random_uuid(),lease_until=now()+${duration},attempts=q.attempts+1
  FROM available a WHERE (q.org_id,q.import_id,q.kind)=(a.org_id,a.import_id,a.kind) RETURNING q.*`);
const matching = (work) => sql`org_id=${work.org_id} AND import_id=${work.import_id} AND kind=${work.kind} AND token=${work.token}`;
const remove = (tx, work) => tx.execute(sql`DELETE FROM work_queue WHERE ${matching(work)}`);
async function owned(work, execute) {
  return db.transaction(async (tx) => {
    const lease = await one(tx, sql`SELECT token FROM work_queue WHERE ${matching(work)} FOR UPDATE`);
    if (!lease) return void 0;
    await scope(tx, work.org_id);
    const job = await one(tx, sql`SELECT * FROM imports WHERE org_id=${work.org_id} AND id=${work.import_id} FOR UPDATE`);
    if (!job) throw new Error("Queue record did not resolve under its tenant context.");
    return execute(tx, job);
  });
}
async function parse(work) {
  const org = work.org_id, id = work.import_id;
  const job = await owned(work, async (tx, entry) => {
    if (entry.state === "CREATED") await move(tx, org, id, "CREATED", "VALIDATING");
    if (entry.state === "CREATED" || entry.state === "VALIDATING") await move(tx, org, id, "VALIDATING", "EXTRACTING");
    if (!["CREATED", "VALIDATING", "EXTRACTING"].includes(entry.state)) {
      await remove(tx, work);
      return void 0;
    }
    return entry;
  });
  if (!job) return;
  const bytes = new Uint8Array(await readFile(statementPath(org, id)));
  const statement = await parseStatement(job.filename, bytes, optionsSchema.parse(job.options), async (data) => {
    const library = await import("pdfjs-dist/legacy/build/pdf.mjs");
    return extractText(data, library);
  });
  await owned(work, async (tx, current) => {
    if (current.state !== "EXTRACTING") {
      await remove(tx, work);
      return;
    }
    await move(tx, org, id, "EXTRACTING", "NORMALIZING");
    statement.lines = flagLines(statement.lines, await history(tx, org));
    await tx.execute(sql`UPDATE imports SET statement=${JSON.stringify(statement)}::jsonb WHERE org_id=${org} AND id=${id}`);
    await move(tx, org, id, "NORMALIZING", "REVIEW_REQUIRED");
    await audit(tx, org, null, "statement.extracted", id);
    await remove(tx, work);
  });
}
async function commit(work) {
  const org = work.org_id, id = work.import_id;
  const input = await owned(work, async (tx, job) => {
    if (job.state !== "IMPORTING" || !job.statement || !job.connection_id) {
      await remove(tx, work);
      return void 0;
    }
    if (!(await planFor(tx, org)).limits.storage) throw new Error("Shared commits require Standard or Premium.");
    const item = await one(tx, sql`
      SELECT budget_id,secret,currency FROM connections WHERE org_id=${org} AND id=${job.connection_id}`);
    if (!item || !actualUrl) throw new Error("Actual Budget connection is unavailable.");
    return { ...item, statement: job.statement, mapping: job.config ?? {} };
  });
  if (!input || !actualUrl) return;
  const connection = await pool.connect();
  try {
    const lock = "actual:" + input.budget_id;
    const acquired = await connection.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked", [lock]);
    if (!acquired.rows[0].locked) throw new Error("Another import is working on this budget.");
    try {
      const credentials = unseal(input.secret);
      const receipt = await actualProcess({
        action: "import",
        options: { ...credentials, url: actualUrl, budgetId: input.budget_id },
        statement: input.statement,
        mapping: input.mapping,
        currency: input.currency
      });
      await owned(work, async (tx, job) => {
        if (job.state !== "IMPORTING") throw new Error("Import changed during Actual synchronization.");
        await tx.execute(sql`UPDATE imports SET receipt=${JSON.stringify(receipt)}::jsonb WHERE org_id=${org} AND id=${id}`);
        await move(tx, org, id, "IMPORTING", "IMPORTED");
        await audit(tx, org, null, "import.verified", id);
        await remove(tx, work);
      });
    } finally {
      await connection.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [lock]);
    }
  } finally {
    connection.release();
  }
}
async function run(work) {
  const timer = setInterval(() => {
    void db.execute(sql`UPDATE work_queue SET lease_until=now()+${duration} WHERE ${matching(work)}`).catch(() => void 0);
  }, 2e4);
  try {
    if (work.kind === "parse") await parse(work);
    else await commit(work);
  } catch (error) {
    const invalid = error instanceof StatementError;
    await owned(work, async (tx, job) => {
      if (!invalid && work.attempts < 4) {
        const delay = 2 ** work.attempts;
        await tx.execute(sql`UPDATE work_queue SET token=NULL,lease_until=NULL,available_at=now()+${delay}*interval '1 second' WHERE ${matching(work)}`);
        return;
      }
      const errorMessage = invalid ? error.message : work.kind === "commit" ? "Actual Budget could not verify this import. Check the budget and the account mapping, then retry." : "Statement processing failed. Retry or upload a corrected statement.";
      if (job.state === "IMPORTING") await move(tx, work.org_id, job.id, job.state, "NEEDS_RECONCILIATION", errorMessage);
      if (["VALIDATING", "EXTRACTING", "NORMALIZING"].includes(job.state)) await move(tx, work.org_id, job.id, job.state, invalid ? "REJECTED" : "FAILED", errorMessage);
      await audit(tx, work.org_id, null, "import.processing_failed", job.id);
      await remove(tx, work);
    });
  } finally {
    clearInterval(timer);
  }
}
validateConfig();
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {
  stopping = true;
});
console.info("LedgerLeaf import worker is running.");
while (!stopping) {
  try {
    const item = await claim();
    if (item) await run(item);
    else await setTimeout(500);
  } catch {
    console.error("The import worker lost its database operation. It will retry.");
    await setTimeout(2e3);
  }
}
await pool.end();
