import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import pg from 'pg';

const project = process.cwd();
const runtime = resolve(project, '.runtime');
const children: ChildProcess[] = [];
const windows = process.platform === 'win32';
const port = process.env.LOCAL_PG_PORT ?? '55432';
const actual = process.env.LOCAL_ACTUAL_URL ?? 'http://127.0.0.1:5006';
const origin = process.env.APP_ORIGIN ?? 'http://localhost:4173';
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
  SESSION_KEY: process.env.SESSION_KEY ?? secrets.session, PORT: new URL(origin).port || '4173',
  DATABASE_URL: process.env.DATABASE_URL ?? `postgresql://ledgerleaf_runtime:${secrets.runtime}@127.0.0.1:${port}/postgres`,
  MIGRATION_DATABASE_URL: process.env.MIGRATION_DATABASE_URL ?? `postgresql://ledgerleaf_admin:${secrets.admin}@127.0.0.1:${port}/postgres`,
};
const launch = (executable: string, args: string[], env: NodeJS.ProcessEnv = environment) => {
  const child = spawn(executable, args, { stdio: 'inherit', env, windowsHide: true });
  child.on('error', (error) => console.error(error.message));
  children.push(child);
  return child;
};
const finished = (child: ChildProcess) => new Promise<void>((resolve, reject) => {
  child.once('error', reject); child.once('exit', (status) => status === 0 ? resolve() : reject(new Error(`Child process stopped with code ${status}.`)));
});
const node = (...args: string[]) => launch(process.execPath, args);
const stop = () => { for (const child of children.toReversed()) if (child.exitCode === null) child.kill(); };
const exists = (path: string) => access(path).then(() => true, () => false);
const check = async (probe: () => Promise<boolean>, label: string) => {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (await probe().catch(() => false)) return;
    await setTimeout(500);
  }
  throw new Error(label + ' did not become ready.');
};
const checkHttp = (url: string) => fetch(url, { signal: AbortSignal.timeout(1200) }).then((response) => response.ok, () => false);
const checkPg = async () => {
  const connection = new pg.Client({ connectionString: environment.MIGRATION_DATABASE_URL, connectionTimeoutMillis: 700 });
  try { await connection.connect(); return true; } catch { return false; } finally { await connection.end().catch(() => undefined); }
};
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, stop);
try {
  if (!await checkPg()) {
    const binaryPath = process.env.LEDGER_PG_BIN ?? (windows ? '.cache/postgres/node_modules/@embedded-postgres/windows-x64/native/bin' : '');
    if (!binaryPath) throw new Error('Set LEDGER_PG_BIN to PostgreSQL’s bin directory or use Docker Compose.');
    const binary = (name: string) => resolve(binaryPath, name + (windows ? '.exe' : ''));
    const data = resolve(runtime, 'postgres');
    if (!await exists(resolve(data, 'PG_VERSION'))) {
      const file = resolve(runtime, 'pg-bootstrap-password');
      await writeFile(file, secrets.admin, { mode: 0o600 });
      try {
        await finished(launch(binary('initdb'), ['-D', data, '-U', 'ledgerleaf_admin', '-A', 'scram-sha-256', '--pwfile', file, '--encoding=UTF8', '--locale=C']));
      } finally {
        const { unlink } = await import('node:fs/promises');
        await unlink(file);
      }
    }
    launch(binary('postgres'), ['-D', data, '-h', '127.0.0.1', '-p', port]);
    await check(checkPg, 'PostgreSQL');
  }
  if (!await checkHttp(actual + '/account/needs-bootstrap')) {
    const settings = new URL(actual);
    const data = resolve(runtime, 'actual');
    await mkdir(data, { recursive: true });
    launch(process.execPath, ['node_modules/@actual-app/sync-server/build/bin/actual-server.js'],
      { ...environment, ACTUAL_DATA_DIR: data, ACTUAL_PORT: settings.port, ACTUAL_HOSTNAME: settings.hostname });
    await check(() => checkHttp(actual + '/account/needs-bootstrap'), 'Actual Budget');
  }
  await finished(node('--import', 'tsx', 'apps/server/src/migrate.ts'));
  await finished(node('--import', 'tsx', 'apps/connector/cli.ts', 'seed'));
  if (!await exists(resolve(project, 'apps/web/dist/index.html'))) await finished(node('node_modules/vite/bin/vite.js', 'build', '--config', 'apps/web/vite.config.mjs', '--configLoader', 'native'));
  const built = await exists(resolve(project, 'apps/server/dist/main.js'));
  const app = built ? node('apps/server/dist/main.js') : node('--import', 'tsx', 'apps/server/src/main.ts');
  const worker = built ? node('apps/server/dist/worker.js') : node('--import', 'tsx', 'apps/server/src/worker.ts');
  await check(() => checkHttp(origin + '/readyz'), 'LedgerLeaf');
  console.log(`LedgerLeaf is ready at ${origin}. Actual Budget is at ${actual}.`);
  await Promise.race([finished(app), finished(worker)]);
} catch (error) {
  console.error((error as Error).message); process.exitCode = 1;
} finally { stop(); }
