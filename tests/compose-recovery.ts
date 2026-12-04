import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const project = process.env.LEDGER_TEST_DOCKER_PROJECT;
const origin = process.env.LEDGER_TEST_URL ?? '';
if (!project || !/^ledgerleaf-verify(?:-[a-z0-9-]+)?$/.test(project) || !/^http:\/\/localhost:\d+$/.test(origin)) {
  throw new Error('Use a dedicated ledgerleaf-verify Compose project and its localhost app URL.');
}
const compose = ['compose', '-p', project];
const docker = async (...args: string[]) => (await exec('docker', [...compose, ...args], { timeout: 45_000 })).stdout.trim();
assert.equal(await docker('port', 'app', '4173'), `127.0.0.1:${new URL(origin).port}`, 'The test URL must point to the isolated Compose app.');
const client = ['exec', '-T', 'database', 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'ledgerleaf_admin', '-d', 'postgres'];
const sql = (query: string) => docker(...client, '-c', query);
const uuid = (value: string) => {
  assert.match(value, /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i);
  return value;
};
async function until<T>(label: string, check: () => Promise<T | undefined>, seconds = 35): Promise<T> {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result !== undefined) return result;
    await setTimeout(300);
  }
  throw new Error('Timed out waiting for ' + label);
}

async function hold(query: string) {
  const lock = spawn('docker', [...compose, ...client], { stdio: ['pipe', 'pipe', 'inherit'] });
  const release = () => lock.stdin.end('ROLLBACK;\n\\q\n');
  try {
    await Promise.race([new Promise<void>((resolve, reject) => {
      lock.on('error', reject);
      lock.once('exit', () => reject(new Error('The test lock session exited.')));
      let output = '';
      lock.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); if (output.includes('READY')) resolve(); });
      lock.stdin.on('error', reject);
      lock.stdin.write(`BEGIN;\n${query};\n\\echo READY\n`);
    }), setTimeout(10_000, undefined, { ref: false }).then(() => { throw new Error('Timed out acquiring the test lock.'); })]);
    return release;
  } catch (error) { release(); throw error; }
}

let cookie = '', csrf = '';
async function request(path: string, body?: object | string, expected = 200) {
  const binary = typeof body === 'string';
  const response = await fetch(origin + '/api/v1' + path, { method: body === undefined ? 'GET' : 'POST', headers: {
    origin, cookie, 'x-csrf-token': csrf, 'content-type': binary ? 'application/octet-stream' : 'application/json',
  }, body: binary ? body : body && JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  const data = await response.json();
  assert.equal(response.status, expected, data.error);
  cookie = response.headers.getSetCookie()[0]?.split(';')[0] ?? cookie;
  return data;
}
await request('/auth/register', { name: 'Recovery drill', email: `recovery.${crypto.randomUUID()}@example.test`, password: 'LedgerLeaf-drill-2026' }, 201);
const me = await request('/me');
csrf = me.csrf;
const org = uuid(me.workspaces[0].id);
const workspace = '/organizations/' + org;
const submit = async () => {
  const nonce = crypto.randomUUID();
  const cents = Number.parseInt(nonce.slice(0, 8), 16) % 100_000 + 100;
  const amount = (cents / 100).toFixed(2);
  return uuid((await request(workspace + '/imports?filename=recovery.csv',
    `Date,Description,Amount,Account,ID\n2026-11-22,Recovery test ${nonce},-${amount},Checking,${nonce}`, 202)).id);
};
const route = (id: string) => workspace + '/imports/' + id;
const jobState = async (id: string, state: string) => {
  const job = await request(route(id));
  return job.state === state ? job : undefined;
};
const check = async () => fetch(origin + '/readyz', { signal: AbortSignal.timeout(6_000) }).then((response) => response.ok, () => false);

await request(workspace + '/billing/checkout', { plan: 'standard' });
const actualPassword = 'LedgerLeaf-actual-demo';
const { budgets } = await request(workspace + '/connections/discover', { password: actualPassword });
const { id: connection } = await request(workspace + '/connections', {
  budgetId: budgets.find((budget: { name: string }) => budget.name === 'LedgerLeaf Demo').id,
  password: actualPassword, label: 'Recovery test budget', currency: 'USD',
});

try {
  await docker('stop', 'worker');
  const id = await submit(), exhausted = await submit();
  const visibleUnder = (tenant: string) => sql(`BEGIN; SET LOCAL ROLE ledgerleaf_runtime; SET LOCAL ledger.org='${uuid(tenant)}';
    SELECT count(*) FROM imports WHERE id='${id}'; ROLLBACK;`);
  assert.equal(await sql("SELECT NOT (rolbypassrls OR rolsuper) AND NOT has_table_privilege(rolname,'audit_events','UPDATE') FROM pg_roles WHERE rolname='ledgerleaf_runtime'"), 't');
  assert.equal(await visibleUnder(org), '1');
  assert.equal(await visibleUnder(crypto.randomUUID()), '0');
  console.info('Restricted runtime role and tenant-scoped import visibility passed.');
  const release = await hold(`SELECT id FROM imports WHERE org_id='${org}' AND id='${id}' FOR UPDATE`);
  try {
    await docker('start', 'worker');
    await until('the worker claim', async () => await sql(`SELECT attempts FROM work_queue WHERE import_id='${id}'`) === '1' ? true : undefined);
    await docker('kill', '-s', 'SIGKILL', 'worker');
  } finally { release(); }
  // Advance only the synthetic jobs' leases to avoid spending two minutes on the production timeout.
  await sql(`UPDATE work_queue SET lease_until=now()-interval '1 second' WHERE import_id IN ('${id}','${exhausted}');
    UPDATE work_queue SET attempts=4 WHERE import_id='${exhausted}';
    UPDATE imports SET state='EXTRACTING' WHERE id='${exhausted}';`);
  await docker('up', '-d', '--no-deps', '--scale', 'worker=2', 'worker');
  const reviewed = await until('recovered extraction', () => jobState(id, 'REVIEW_REQUIRED'));
  await until('the exhausted job to fail', () => jobState(exhausted, 'FAILED'));
  assert.equal(await sql(`SELECT count(*) FROM audit_events WHERE resource='${id}' AND action='statement.extracted'`), '1');
  console.info('Worker process kill, expired lease recovery, exhausted attempts, and two-worker ownership passed.');

  await docker('stop', 'database');
  assert.equal(await check(), false);
  await docker('start', 'database');
  await until('API database recovery', async () => await check() ? true : undefined);
  console.info('Readiness failed during the database outage and recovered without an API restart.');

  await request(route(id) + '/action', { action: 'approve', version: reviewed.version });
  const approved = await request(route(id));
  await docker('stop', 'actual');
  await request(route(id) + '/action', { action: 'commit', version: approved.version, connection });
  await until('a durable retry after Actual was unavailable', async () => {
    const retries = await sql(`SELECT attempts FROM work_queue WHERE import_id='${id}' AND attempts>0 AND token IS NULL`);
    return retries ? true : undefined;
  });
  await docker('start', 'actual');
  const imported = await until('verified Actual receipt', () => jobState(id, 'IMPORTED'), 45);
  assert.equal(imported.receipt.verified, 1);
  console.info('Actual server outage retried and synchronized a verified import.');

  const competing = await Promise.all([submit(), submit()]);
  await Promise.all(competing.map(async (entry) => {
    const draft = await until('the competing draft', () => jobState(entry, 'REVIEW_REQUIRED'));
    await request(route(entry) + '/action', { action: 'approve', version: draft.version });
    const ready = await request(route(entry));
    await request(route(entry) + '/action', { action: 'commit', version: ready.version, connection });
    return entry;
  }));
  const receipts = await Promise.all(competing.map((entry) => until('competing Actual commit', () => jobState(entry, 'IMPORTED'), 45)));
  assert(receipts.every((record) => record.receipt.verified === 1));
  console.info('Two workers committed simultaneous imports into the same Actual budget.');

  await docker('up', '-d', '--no-deps', '--scale', 'worker=1', 'worker');
  const afterWrite = await submit();
  const prepared = await until('review after recovery', () => jobState(afterWrite, 'REVIEW_REQUIRED'));
  await request(route(afterWrite) + '/action', { action: 'approve', version: prepared.version });
  const next = await request(route(afterWrite));
  await docker('stop', 'worker');
  await request(route(afterWrite) + '/action', { action: 'commit', version: next.version, connection });
  // Hold only the receipt transaction's audit insert. The Actual write and verification finish first.
  const releaseAudit = await hold('LOCK TABLE audit_events IN SHARE MODE');
  try {
    await docker('start', 'worker');
    await until('the receipt transaction waiting after Actual synchronization', async () => {
      const waiting = await sql("SELECT count(*) FROM pg_stat_activity WHERE usename='ledgerleaf_runtime' AND wait_event_type='Lock' AND query LIKE '%INSERT INTO audit_events%'");
      return waiting === '1' ? true : undefined;
    });
    await docker('kill', '-s', 'SIGKILL', 'worker');
  } finally { releaseAudit(); }
  const incomplete = await jobState(afterWrite, 'IMPORTING');
  assert(incomplete);
  assert.equal(incomplete.receipt, null);
  await sql(`UPDATE work_queue SET lease_until=now()-interval '1 second' WHERE import_id='${afterWrite}';`);
  await docker('start', 'worker');
  const recovered = await until('the recovered external write receipt', () => jobState(afterWrite, 'IMPORTED'), 45);
  assert.equal(recovered.receipt.verified, 1);
  assert.equal(recovered.receipt.skipped, 1);
  console.info('A worker killed after the Actual write recovered the receipt without importing the entry twice.');

  await docker('restart', 'app');
  await until('API readiness after restart', async () => await check() ? true : undefined);
  const persisted = await request(route(afterWrite));
  assert.equal(persisted.state, 'IMPORTED');
  assert.deepEqual(persisted.receipt, recovered.receipt);
  console.info('The authenticated session and verified receipt persisted after app restart.');
} finally {
  await docker('start', 'database', 'actual');
  await docker('up', '-d', '--no-deps', '--scale', 'worker=1', 'worker');
}
