import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import pg from 'pg';

const project = process.cwd();
const runtime = resolve(project, '.runtime');
const children: ChildProcess[] = [];
const windows = process.platform === 'win32';
const port = process.env.LOCAL_PG_PORT ?? '55432';
const actual = new URL(process.env.LOCAL_ACTUAL_URL ?? 'http://127.0.0.1:5006').origin;
const origin = new URL(process.env.APP_ORIGIN ?? 'http://localhost:4173').origin;
const appPort = Number(new URL(origin).port || 80);
const password = () => randomBytes(24).toString('base64url');
await mkdir(runtime, { recursive: true });
const secretsFile = resolve(runtime, 'local-secrets.json');
let secrets: { admin: string; runtime: string; session: string };
try { secrets = JSON.parse(await readFile(secretsFile, 'utf8')); }
catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  secrets = { admin: password(), runtime: password(), session: password() + password() };
  await writeFile(secretsFile, JSON.stringify(secrets), { flag: 'wx', mode: 0o600 });
}
const environment = {
  ...process.env, LEDGER_MODE: 'local', APP_ORIGIN: origin, LOCAL_ACTUAL_URL: actual, SEED_DEMO: '1',
  SESSION_KEY: process.env.SESSION_KEY ?? secrets.session, PORT: String(appPort), LISTEN_HOST: '127.0.0.1',
  DATABASE_URL: process.env.DATABASE_URL ?? `postgresql://ledgerleaf_runtime:${secrets.runtime}@127.0.0.1:${port}/postgres`,
  MIGRATION_DATABASE_URL: process.env.MIGRATION_DATABASE_URL ?? `postgresql://ledgerleaf_admin:${secrets.admin}@127.0.0.1:${port}/postgres`,
};
const launch = (executable: string, args: string[], env: NodeJS.ProcessEnv = environment, shutdown = false) => {
  if (stopping && !shutdown) throw new Error('Native LedgerLeaf is shutting down.');
  const child = spawn(executable, args, { stdio: 'inherit', env, windowsHide: true });
  child.on('error', (error) => console.error(error.message));
  children.push(child);
  return child;
};
const finished = (child: ChildProcess, label: string) => new Promise<void>((resolve, reject) => {
  child.once('error', reject);
  child.once('exit', (status, signal) => status === 0 ? resolve() : reject(new Error(`${label} exited (${signal ?? status}).`)));
});
const node = (...args: string[]) => launch(process.execPath, args);
let postgres: ChildProcess | undefined;
let stopPg: (() => Promise<void>) | undefined;
let stopping: Promise<void> | undefined;
const stop = () => stopping ??= (async () => {
  for (const child of children.toReversed()) {
    if (child !== postgres && child.exitCode === null && child.signalCode === null) child.kill();
  }
  try { await stopPg?.(); }
  finally { if (postgres?.exitCode === null && postgres.signalCode === null) postgres.kill(); }
})();
const exists = (path: string) => access(path).then(() => true, () => false);
const requireFreePort = (number: number, service: string, setting: string) => new Promise<void>((resolve, reject) => {
  const probe = createServer();
  probe.once('error', (error: NodeJS.ErrnoException) => reject(new Error(
    error.code === 'EADDRINUSE' ? `${service} port ${number} is occupied. Set ${setting} or stop the stack using it.` : error.message)));
  probe.listen(number, '127.0.0.1', () => probe.close(() => resolve()));
});
const check = async (probe: () => Promise<boolean>, label: string) => {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (stopping) throw new Error('Native LedgerLeaf is shutting down.');
    if (await probe().catch(() => false)) return;
    await setTimeout(500);
  }
  throw new Error(label + ' did not become ready.');
};
const checkActual = async () => {
  const response = await fetch(actual + '/account/needs-bootstrap', { signal: AbortSignal.timeout(1200) });
  const body = await response.json();
  return response.ok && body.status === 'ok' && typeof body.data?.bootstrapped === 'boolean';
};
const checkPg = async () => {
  const connection = new pg.Client({ connectionString: environment.MIGRATION_DATABASE_URL, connectionTimeoutMillis: 700 });
  try { await connection.connect(); return true; } catch { return false; } finally { await connection.end().catch(() => undefined); }
};
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
  void stop().catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
});
try {
  console.log(`Starting native LedgerLeaf at ${origin} with Actual Budget at ${actual}.`);
  await requireFreePort(appPort, 'LedgerLeaf', 'APP_ORIGIN');
  if (!process.env.LOCAL_ACTUAL_URL) await requireFreePort(5006, 'Actual Budget', 'LOCAL_ACTUAL_URL');
  if (!await checkPg()) {
    if (process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL) throw new Error('Could not connect to the configured PostgreSQL database.');
    await requireFreePort(Number(port), 'PostgreSQL', 'LOCAL_PG_PORT');
    const binaryPath = process.env.LEDGER_PG_BIN ?? (windows ? '.cache/postgres/node_modules/@embedded-postgres/windows-x64/native/bin' : '');
    if (!binaryPath) throw new Error('Set LEDGER_PG_BIN to PostgreSQL’s bin directory or use Docker Compose.');
    const binary = (name: string) => resolve(binaryPath, name + (windows ? '.exe' : ''));
    const data = resolve(runtime, 'postgres');
    if (!await exists(resolve(data, 'PG_VERSION'))) {
      const file = resolve(runtime, 'pg-bootstrap-password');
      await writeFile(file, secrets.admin, { mode: 0o600 });
      try {
        await finished(launch(binary('initdb'), ['-D', data, '-U', 'ledgerleaf_admin', '-A', 'scram-sha-256', '--pwfile', file, '--encoding=UTF8', '--locale=C']), 'PostgreSQL initialization');
      } finally {
        const { unlink } = await import('node:fs/promises');
        await unlink(file);
      }
    }
    postgres = launch(binary('postgres'), ['-D', data, '-h', '127.0.0.1', '-p', port]);
    stopPg = async () => {
      if (postgres?.pid && postgres.exitCode === null && await exists(resolve(data, 'postmaster.pid'))) {
        await finished(launch(binary('pg_ctl'), ['-D', data, 'stop', '-m', 'fast', '-w', '-t', '15'], environment, true), 'PostgreSQL shutdown');
      }
    };
    await Promise.race([finished(postgres, 'PostgreSQL'), check(checkPg, 'PostgreSQL')]);
  }
  if (process.env.LOCAL_ACTUAL_URL) {
    if (!await checkActual().catch(() => false)) throw new Error(`Configured Actual Budget at ${actual} is unavailable.`);
  } else {
    const settings = new URL(actual);
    const data = resolve(runtime, 'actual');
    await mkdir(data, { recursive: true });
    const server = launch(process.execPath, ['node_modules/@actual-app/sync-server/build/bin/actual-server.js'],
      { ...environment, ACTUAL_DATA_DIR: data, ACTUAL_PORT: settings.port, ACTUAL_HOSTNAME: settings.hostname });
    await Promise.race([finished(server, 'Actual Budget'), check(checkActual, 'Actual Budget')]);
  }
  await finished(node('--import', 'tsx', 'apps/server/src/migrate.ts'), 'Database migration');
  await finished(node('--import', 'tsx', 'apps/connector/cli.ts', 'seed'), 'Actual Budget setup');
  await finished(node('node_modules/vite/bin/vite.js', 'build', '--config', 'apps/web/vite.config.mjs', '--configLoader', 'native'), 'Web build');
  const app = node('--import', 'tsx', 'apps/server/src/main.ts');
  const worker = node('--import', 'tsx', 'apps/server/src/worker.ts');
  const exited = Promise.race([finished(app, 'LedgerLeaf app'), finished(worker, 'LedgerLeaf worker')]);
  await Promise.race([exited, check(async () => {
    const response = await fetch(origin + '/readyz', { signal: AbortSignal.timeout(1200) });
    return response.ok && (await response.json()).service === 'ledgerleaf';
  }, 'LedgerLeaf').then(() => console.log(`LedgerLeaf is ready at ${origin}. Actual Budget is at ${actual}.`))]);
  await exited;
} catch (error) {
  if (!stopping) { console.error((error as Error).message); process.exitCode = 1; }
} finally { await stop(); }
