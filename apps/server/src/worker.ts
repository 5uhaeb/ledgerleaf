import { writeFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { flagLines, StatementError } from '../../../packages/core/src/ledger';
import { audit, planFor } from './accounts';
import { actualProcess, extractProcess } from './actual-process';
import { actualUrl, unseal, validateConfig } from './config';
import { db, one, pool, scope, type Tx } from './db';
import { history, move, statementPath, type Credentials, type Job } from './imports';

type Work = { org_id: string; import_id: string; kind: 'parse' | 'commit'; token: string; attempts: number };
const duration = sql.raw("interval '120 seconds'");
const maximumAttempts = 4;
const heartbeatFile = process.env.WORKER_HEARTBEAT;
let lastHeartbeat = 0;
async function heartbeat() {
  if (heartbeatFile && Date.now() - lastHeartbeat >= 5_000) {
    lastHeartbeat = Date.now();
    await writeFile(heartbeatFile, '', { mode: 0o600 }).catch(() => console.error('The worker could not refresh its health probe.'));
  }
}
const claim = () => one<Work>(db, sql`
  WITH available AS (
    SELECT org_id,import_id,kind FROM work_queue WHERE now()>=available_at AND (lease_until IS NULL OR now()>=lease_until)
    ORDER BY available_at LIMIT 1 FOR UPDATE SKIP LOCKED
  )
  UPDATE work_queue q SET token=gen_random_uuid(),lease_until=now()+${duration},attempts=q.attempts+1
  FROM available a WHERE (q.org_id,q.import_id,q.kind)=(a.org_id,a.import_id,a.kind) RETURNING q.*`);
const matching = (work: Work) => sql`org_id=${work.org_id} AND import_id=${work.import_id} AND kind=${work.kind} AND token=${work.token}`;
const active = (work: Work) => sql`${matching(work)} AND lease_until>clock_timestamp()`;
const remove = (tx: Tx, work: Work) => tx.execute(sql`DELETE FROM work_queue WHERE ${matching(work)}`);

async function owned<T>(work: Work, execute: (tx: Tx, job: Job) => Promise<T>) {
  return db.transaction(async (tx) => {
    const lease = await one(tx, sql`SELECT token FROM work_queue WHERE ${active(work)} FOR UPDATE`);
    if (!lease) return undefined;
    await scope(tx, work.org_id);
    const job = await one<Job>(tx, sql`SELECT * FROM imports WHERE org_id=${work.org_id} AND id=${work.import_id} FOR UPDATE`);
    if (!job) throw new Error('Queue record did not resolve under its tenant context.');
    return execute(tx, job);
  });
}

async function parse(work: Work) {
  const org = work.org_id, id = work.import_id;
  const job = await owned(work, async (tx, entry) => {
    if (entry.state === 'CREATED') await move(tx, org, id, 'CREATED', 'VALIDATING');
    if (entry.state === 'CREATED' || entry.state === 'VALIDATING') await move(tx, org, id, 'VALIDATING', 'EXTRACTING');
    if (!['CREATED', 'VALIDATING', 'EXTRACTING'].includes(entry.state)) { await remove(tx, work); return undefined; }
    return entry;
  });
  if (!job) return;
  const statement = await extractProcess(job.filename, statementPath(org, id), job.options);
  await owned(work, async (tx, current) => {
    if (current.state !== 'EXTRACTING') { await remove(tx, work); return; }
    await move(tx, org, id, 'EXTRACTING', 'NORMALIZING');
    statement.lines = flagLines(statement.lines, await history(tx, org));
    await tx.execute(sql`UPDATE imports SET statement=${JSON.stringify(statement)}::jsonb WHERE org_id=${org} AND id=${id}`);
    await move(tx, org, id, 'NORMALIZING', 'REVIEW_REQUIRED');
    await audit(tx, org, null, 'statement.extracted', id);
    await remove(tx, work);
  });
}

async function commit(work: Work) {
  const org = work.org_id, id = work.import_id;
  const input = await owned(work, async (tx, job) => {
    if (job.state !== 'IMPORTING' || !job.statement || !job.connection_id) { await remove(tx, work); return undefined; }
    if (!(await planFor(tx, org)).limits.storage) throw new Error('Shared commits require Standard or Premium.');
    const item = await one<{ budget_id: string; secret: string; currency: string }>(tx, sql`
      SELECT budget_id,secret,currency FROM connections WHERE org_id=${org} AND id=${job.connection_id}`);
    if (!item || !actualUrl) throw new Error('Actual Budget connection is unavailable.');
    return { ...item, statement: job.statement, mapping: job.config ?? {} };
  });
  if (!input || !actualUrl) return;
  const connection = await pool.connect();
  const unavailable = new AbortController();
  const interrupt = () => unavailable.abort();
  connection.on('error', interrupt);
  let discardConnection = false;
  try {
    const lock = 'actual:' + input.budget_id;
    const acquired = await connection.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked', [lock]);
    if (!acquired.rows[0].locked) throw new Error('Another import is working on this budget.');
    try {
      if (!await owned(work, async () => true)) return;
      const credentials = unseal<Credentials>(input.secret);
      const receipt = await actualProcess({ action: 'import', options: { ...credentials, url: actualUrl, budgetId: input.budget_id },
        statement: input.statement, mapping: input.mapping, currency: input.currency }, unavailable.signal);
      await owned(work, async (tx, job) => {
        if (job.state !== 'IMPORTING') throw new Error('Import changed during Actual synchronization.');
        await tx.execute(sql`UPDATE imports SET receipt=${JSON.stringify(receipt)}::jsonb WHERE org_id=${org} AND id=${id}`);
        await move(tx, org, id, 'IMPORTING', 'IMPORTED');
        await audit(tx, org, null, 'import.verified', id);
        await remove(tx, work);
      });
    } finally {
      if (!unavailable.signal.aborted) {
        try { await connection.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [lock]); }
        catch { discardConnection = true; }
      }
    }
  } finally {
    connection.off('error', interrupt);
    connection.release(discardConnection || unavailable.signal.aborted);
  }
}

async function run(work: Work) {
  const timer = setInterval(() => {
    void db.execute(sql`UPDATE work_queue SET lease_until=clock_timestamp()+${duration} WHERE ${active(work)}`)
      .then((result) => result.rowCount ? heartbeat() : undefined).catch(() => undefined);
  }, 20_000);
  try {
    if (work.attempts > maximumAttempts) throw new Error('The job exhausted its attempts.');
    if (work.kind === 'parse') await parse(work);
    else await commit(work);
  } catch (error) {
    const invalid = error instanceof StatementError;
    await owned(work, async (tx, job) => {
      if (!invalid && work.attempts < maximumAttempts) {
        const delay = 2 ** work.attempts;
        await tx.execute(sql`UPDATE work_queue SET token=NULL,lease_until=NULL,available_at=now()+${delay}*interval '1 second' WHERE ${matching(work)}`);
        return;
      }
      const errorMessage = invalid ? error.message : work.kind === 'commit'
        ? 'Actual Budget could not verify this import. Check the budget and the account mapping, then retry.'
        : 'Statement processing failed. Retry or upload a corrected statement.';
      if (invalid && error.headers) await tx.execute(sql`
        UPDATE imports SET options=options||${JSON.stringify({ mappingHeaders: error.headers })}::jsonb WHERE org_id=${work.org_id} AND id=${job.id}`);
      if (job.state === 'IMPORTING') await move(tx, work.org_id, job.id, job.state, 'NEEDS_RECONCILIATION', errorMessage);
      if (job.state === 'CREATED') {
        await move(tx, work.org_id, job.id, 'CREATED', 'VALIDATING');
        await move(tx, work.org_id, job.id, 'VALIDATING', 'FAILED', errorMessage);
      }
      if (['VALIDATING', 'EXTRACTING', 'NORMALIZING'].includes(job.state)) await move(tx, work.org_id, job.id, job.state, invalid ? 'REJECTED' : 'FAILED', errorMessage);
      await audit(tx, work.org_id, null, 'import.processing_failed', job.id);
      await remove(tx, work);
    });
  } finally { clearInterval(timer); }
}

validateConfig();
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { stopping = true; });
console.info('LedgerLeaf import worker is running.');
while (!stopping) {
  try {
    const item = await claim();
    await heartbeat();
    if (item) await run(item);
    else await setTimeout(500);
  } catch {
    console.error('The import worker lost its database operation. It will retry.');
    await setTimeout(2000);
  }
}
await pool.end();
