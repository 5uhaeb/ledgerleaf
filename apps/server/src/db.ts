import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql, type SQL } from 'drizzle-orm';
import pg from 'pg';

const { Pool } = pg;
export const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 12, connectionTimeoutMillis: 5_000, idleTimeoutMillis: 15_000 });
pool.on('error', () => console.error('An idle database connection was interrupted.'));
export const db = drizzle(pool);
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export const rows = async <T extends Record<string, unknown>>(session: Tx | typeof db, query: SQL) => (await session.execute<T>(query)).rows;
export const one = async <T extends Record<string, unknown>>(session: Tx | typeof db, query: SQL) => (await rows<T>(session, query))[0];
export async function scope(tx: Tx, org?: string, user?: string) {
  await tx.execute(sql`SELECT set_config('ledger.org', ${org ?? ''}, true), set_config('ledger.user', ${user ?? ''}, true)`);
}

export async function migrate() {
  const admin = new Pool({ connectionString: process.env.MIGRATION_DATABASE_URL, connectionTimeoutMillis: 5_000 });
  if (!process.env.MIGRATION_DATABASE_URL || !process.env.DATABASE_URL) throw new Error('Configure DATABASE_URL and MIGRATION_DATABASE_URL.');
  const url = new URL(process.env.DATABASE_URL);
  if (decodeURIComponent(url.username) !== 'ledgerleaf_runtime' || !url.password) throw new Error('Configure the ledgerleaf_runtime role with a password.');
  const connection = await admin.connect();
  try {
    await connection.query('BEGIN');
    await connection.query("SELECT pg_advisory_xact_lock(hashtext('ledgerleaf:migrations'))");
    await connection.query('CREATE TABLE IF NOT EXISTS ledger_migrations (version integer PRIMARY KEY)');
    const directory = resolve(process.env.MIGRATIONS_DIR ?? 'apps/server/migrations');
    const applied = new Set((await connection.query<{ version: number }>('SELECT version FROM ledger_migrations')).rows.map(({ version }) => version));
    for (const filename of (await readdir(directory)).filter((file) => /^\d{3}_.+\.sql$/.test(file)).sort()) {
      const version = Number(filename.slice(0, 3));
      if (applied.has(version)) continue;
      await connection.query(await readFile(resolve(directory, filename), 'utf8'));
      await connection.query('INSERT INTO ledger_migrations VALUES ($1)', [version]);
    }
    const role = await connection.query("SELECT 1 FROM pg_roles WHERE rolname='ledgerleaf_runtime'");
    const literal = "'" + decodeURIComponent(url.password).replaceAll("'", "''") + "'";
    await connection.query(role.rowCount ? 'ALTER ROLE ledgerleaf_runtime WITH PASSWORD ' + literal
      : 'CREATE ROLE ledgerleaf_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD ' + literal);
    await connection.query(`
      GRANT USAGE ON SCHEMA public TO ledgerleaf_runtime;
      GRANT SELECT, INSERT, UPDATE, DELETE ON users,sessions,account_tokens,organizations,workspace_directory,memberships,invitations,invitation_directory,subscriptions,billing_events,usage,connections,imports,work_queue TO ledgerleaf_runtime;
      GRANT SELECT, INSERT ON audit_events TO ledgerleaf_runtime;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ledgerleaf_runtime;
    `);
    await connection.query('COMMIT');
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  } finally {
    connection.release();
    await admin.end();
  }
}

