import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actualMapping } from '../../../packages/core/src/actual';
import { approvedLines, currencyCode, dateISO, flagLines, mappingSchema, maxFileBytes, maxRows, minorUnits, optionsSchema, reconcile, transition, type Line, type State, type Statement } from '../../../packages/core/src/ledger';
import { addUsage, audit, HttpError, identifier, inWorkspace, planFor } from './accounts';
import { actualProcess } from './actual-process';
import { actualUrl, seal, storage } from './config';
import { one, rows, type Tx } from './db';

export type Job = { id: string; filename: string; state: State; version: number; owner_id: string; created_at: Date;
  statement: Statement | null; options: unknown; error: string | null; receipt: unknown;
  config: Record<string, string> | null; connection_id: string | null };
export type Credentials = { password: string; budgetPassword?: string };
export const statementPath = (org: string, id: string) => join(storage, org, id);
export async function move(tx: Tx, org: string, id: string, from: State, to: State, error?: string) {
  transition(from, to);
  const changed = await one<{ id: string }>(tx, sql`UPDATE imports SET state=${to},error=${error ?? null},
    version=version+1,updated_at=now() WHERE org_id=${org} AND id=${id} AND state=${from} RETURNING id`);
  if (!changed) throw new HttpError(409, 'Import state has changed. Reload and try again.');
}
export async function history(tx: Tx, org: string) {
  const imported = await rows<{ line: Line }>(tx, sql`
    SELECT line FROM (SELECT statement FROM imports WHERE org_id=${org} AND state='IMPORTED'
    ORDER BY updated_at DESC LIMIT 100) recent CROSS JOIN LATERAL jsonb_array_elements(statement->'lines') line
    WHERE line->>'excluded'='false' LIMIT 100000`);
  return imported.map(({ line }) => line);
}
const editSchema = z.object({
  version: z.number().int().positive(), opening: minorUnits.nullable().optional(), closing: minorUnits.nullable().optional(),
  balanceConfirmed: z.boolean().optional(),
  lines: z.array(z.object({ id: z.string().max(160), date: dateISO, description: z.string().trim().min(1).max(1000),
    category: z.string().max(150), amount: minorUnits, excluded: z.boolean(), duplicateConfirmed: z.boolean().optional(), transferConfirmed: z.boolean().optional() })).max(maxRows),
});
const accountInput = z.strictObject({ password: z.string().min(1).max(300), budgetPassword: z.string().max(300).optional(), budgetId: z.string().min(1).max(120).optional() });

export async function importRoutes(app: FastifyInstance) {
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: maxFileBytes }, (_request, body, done) => done(null, body));
  app.get('/organizations/:org/imports', (request) => inWorkspace(request, 'read', (tx, org) => rows(tx, sql`
    SELECT id,filename,state,version,error,created_at,jsonb_array_length(statement->'lines') AS count
    FROM imports WHERE org_id=${org} ORDER BY created_at DESC LIMIT 100`)));
  app.get('/organizations/:org/imports/:id', (request) => inWorkspace(request, 'read', async (tx, org) => {
    const id = identifier((request.params as { id: string }).id);
    const item = await one<Job>(tx, sql`SELECT * FROM imports WHERE org_id=${org} AND id=${id}`);
    if (!item) throw new HttpError(404, 'Import was not found.');
    return item;
  }));
  app.post('/organizations/:org/imports', { bodyLimit: maxFileBytes }, async (request, reply) => {
    const input = optionsSchema.omit({ mapping: true }).extend({
      filename: z.string().trim().min(1).max(255).regex(/\.(pdf|csv|ofx|qfx)$/i),
    }).parse(request.query);
    const options = optionsSchema.parse(input);
    if (!Buffer.isBuffer(request.body) || !request.body.length) throw new HttpError(400, 'Choose a supported statement file.');
    const bytes = request.body;
    const id = crypto.randomUUID();
    let saved: string | undefined;
    try {
      const result = await inWorkspace(request, 'write', async (tx, org, user) => {
        const capacity = (await planFor(tx, org)).limits.storage;
        if (!capacity) throw new HttpError(402, 'Shared uploads require Standard or Premium.');
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'storage:' + org},0))`);
        const legacy = await rows<{ id: string }>(tx, sql`SELECT id FROM imports WHERE org_id=${org} AND source_bytes IS NULL`);
        for (const item of legacy) {
          // Older installations did not record the size of retained uploads.
          const size = await stat(statementPath(org, item.id)).then((entry) => entry.size, (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return 0;
            throw error;
          });
          await tx.execute(sql`UPDATE imports SET source_bytes=${size} WHERE org_id=${org} AND id=${item.id}`);
        }
        const used = await one<{ total: string }>(tx, sql`SELECT coalesce(sum(source_bytes),0)::text AS total FROM imports WHERE org_id=${org}`);
        if (BigInt(used.total) + BigInt(bytes.length) > BigInt(capacity) * 1024n ** 3n) {
          throw new HttpError(402, 'This upload exceeds the workspace’s shared storage allowance.');
        }
        await addUsage(tx, org, 'imports');
        const destination = statementPath(org, id);
        await mkdir(join(storage, org), { recursive: true, mode: 0o700 });
        await writeFile(destination, bytes, { flag: 'wx', mode: 0o600 });
        saved = destination;
        await tx.execute(sql`INSERT INTO imports(org_id,id,owner_id,filename,options,source_bytes)
          VALUES (${org},${id},${user.id},${input.filename},${JSON.stringify(options)}::jsonb,${bytes.length})`);
        await tx.execute(sql`INSERT INTO work_queue(org_id,import_id,kind) VALUES (${org},${id},'parse')`);
        await audit(tx, org, user.id, 'statement.uploaded', id);
        return { id };
      });
      return reply.code(202).send(result);
    } catch (error) {
      if (saved) await unlink(saved).catch(() => undefined);
      throw error;
    }
  });
  app.post('/organizations/:org/imports/:id/remap', (request) =>
    inWorkspace(request, 'write', async (tx, org, user) => {
      const id = identifier((request.params as { id: string }).id);
      const { mapping, version } = z.object({ version: z.number().int().positive(), mapping: mappingSchema }).parse(request.body);
      const job = await one<Job>(tx, sql`SELECT * FROM imports WHERE org_id=${org} AND id=${id} FOR UPDATE`);
      if (!job) throw new HttpError(404, 'Import was not found.');
      const headings = z.object({ mappingHeaders: z.array(z.string()).optional() }).parse(job.options).mappingHeaders;
      if (job.state !== 'REJECTED' || job.version !== version || !headings) throw new HttpError(409, 'This statement is no longer awaiting column mapping.');
      if (!(await planFor(tx, org)).limits.storage) throw new HttpError(402, 'Shared imports require Standard or Premium.');
      if (!mapping.date || !mapping.description || !(mapping.amount || mapping.debit || mapping.credit)
        || Object.values(mapping).some((column) => column && !headings.includes(column))) {
        throw new HttpError(422, 'Choose the date, description, and amount or debit/credit columns from this statement.');
      }
      await tx.execute(sql`UPDATE imports SET options=${JSON.stringify(optionsSchema.parse({ ...optionsSchema.parse(job.options), mapping }))}::jsonb
        WHERE org_id=${org} AND id=${id}`);
      await move(tx, org, id, 'REJECTED', 'VALIDATING');
      await tx.execute(sql`INSERT INTO work_queue(org_id,import_id,kind) VALUES (${org},${id},'parse')`);
      await audit(tx, org, user.id, 'statement.columns_mapped', id);
      return { state: 'VALIDATING' };
    }));
  app.patch('/organizations/:org/imports/:id', { bodyLimit: 16 * 1024 * 1024 }, (request) =>
    inWorkspace(request, 'write', async (tx, org, user) => {
      const id = identifier((request.params as { id: string }).id);
      const body = editSchema.parse(request.body);
      const job = await one<Job>(tx, sql`SELECT * FROM imports WHERE org_id=${org} AND id=${id} FOR UPDATE`);
      if (!job) throw new HttpError(404, 'Import was not found.');
      if (!job.statement || job.state !== 'REVIEW_REQUIRED' || job.version !== body.version) throw new HttpError(409, 'Review has changed. Reload before applying your edits.');
      const changes = new Map(body.lines.map((line) => [line.id, line]));
      const updated = job.statement.lines.map((line) => {
        const change = changes.get(line.id);
        return change ? { ...line, date: change.date, description: change.description, amount: change.amount, category: change.category,
          excluded: line.duplicate === 'exact' || change.excluded, duplicateConfirmed: change.duplicateConfirmed } : line;
      });
      const lines = flagLines(updated, await history(tx, org)).map((line) => line.transfer
        ? { ...line, transfer: { ...line.transfer, confirmed: changes.get(line.id)?.transferConfirmed ?? line.transfer.confirmed } } : line);
      const statement = { ...job.statement, lines, balanceConfirmed: body.balanceConfirmed ?? job.statement.balanceConfirmed,
        opening: body.opening === undefined ? job.statement.opening : body.opening ?? undefined,
        closing: body.closing === undefined ? job.statement.closing : body.closing ?? undefined };
      await tx.execute(sql`UPDATE imports SET statement=${JSON.stringify(statement)}::jsonb,version=version+1,updated_at=now() WHERE org_id=${org} AND id=${id}`);
      await audit(tx, org, user.id, 'statement.edited', id);
      return { ...job, statement, version: job.version + 1 };
    }));
  app.post('/organizations/:org/imports/:id/action', (request) => {
    const body = z.object({ action: z.enum(['approve', 'reopen', 'commit', 'retry', 'cancel']),
      version: z.number().int().positive(), connection: z.uuid().optional(), mapping: actualMapping.optional() }).parse(request.body);
    return inWorkspace(request, body.action === 'cancel' ? 'write' : 'approve', async (tx, org, user) => {
      const id = identifier((request.params as { id: string }).id);
      const job = await one<Job>(tx, sql`SELECT * FROM imports WHERE org_id=${org} AND id=${id} FOR UPDATE`);
      if (!job) throw new HttpError(404, 'Import was not found.');
      if (job.version !== body.version) throw new HttpError(409, 'Review has changed. Reload before applying this action.');
      if (job.state === 'REJECTED') throw new HttpError(409, 'Correct the rejected statement or provide its requested column mapping.');
      const next = { approve: 'APPROVED', reopen: 'REVIEW_REQUIRED', commit: 'IMPORTING', cancel: 'CANCELLED',
        retry: job.connection_id ? 'IMPORTING' : 'VALIDATING' }[body.action] as State;
      if (body.action === 'approve') {
        if (!job.statement) throw new HttpError(409, 'Statement has not been prepared.');
        try { approvedLines(job.statement); } catch (error) { throw new HttpError(422, (error as Error).message); }
        const balance = reconcile(job.statement);
        if (balance && balance.status !== 'matched') await audit(tx, org, user.id, 'statement.balance_override', id);
      }
      if (body.action === 'commit') {
        if (!body.connection || !job.statement || !job.statement.lines.some((line) => !line.excluded)) throw new HttpError(422, 'Select an Actual Budget connection and review the statement.');
        if (!(await planFor(tx, org)).limits.storage) throw new HttpError(402, 'Shared commits require Standard or Premium.');
        const connection = await one(tx, sql`SELECT id FROM connections WHERE org_id=${org} AND id=${body.connection}`);
        if (!connection) throw new HttpError(404, 'Actual Budget connection was not found.');
        await tx.execute(sql`UPDATE imports SET connection_id=${body.connection},config=${JSON.stringify(body.mapping ?? {})}::jsonb
          WHERE org_id=${org} AND id=${id}`);
      }
      try { transition(job.state, next); } catch (error) { throw new HttpError(409, (error as Error).message); }
      await move(tx, org, id, job.state, next);
      if (next === 'IMPORTING' || next === 'VALIDATING') {
        if (!(await planFor(tx, org)).limits.storage) throw new HttpError(402, 'Shared imports require Standard or Premium.');
        const kind = next === 'IMPORTING' ? 'commit' : 'parse';
        await tx.execute(sql`INSERT INTO work_queue(org_id,import_id,kind) VALUES (${org},${id},${kind}) ON CONFLICT DO NOTHING`);
      }
      await audit(tx, org, user.id, 'import.' + body.action, id);
      return { state: next };
    });
  });
  app.get('/organizations/:org/transactions', (request) => inWorkspace(request, 'read', (tx, org) => {
    const { offset, search } = z.object({
      offset: z.coerce.number().int().nonnegative().max(1_000_000).default(0),
      search: z.string().trim().max(120).default(''),
    }).parse(request.query);
    return rows(tx, sql`SELECT line FROM imports CROSS JOIN LATERAL jsonb_array_elements(statement->'lines') line
      WHERE org_id=${org} AND state='IMPORTED' AND line->>'excluded'='false'
      AND (${search}='' OR EXISTS (SELECT 1 FROM unnest(ARRAY[line->>'description',line->>'category',line->>'sourceAccount']) AS field
        WHERE strpos(lower(field),lower(${search}))>0))
      ORDER BY line->>'date' DESC, line->>'id', imports.id LIMIT 100 OFFSET ${offset}`);
  }));
  app.get('/organizations/:org/connections', (request) => inWorkspace(request, 'read', (tx, org) =>
    rows(tx, sql`SELECT id,label,budget_id,currency,accounts,categories FROM connections WHERE org_id=${org} ORDER BY label`)));
  app.post('/organizations/:org/connections/discover', (request) => inWorkspace(request, 'connections', async () => {
    const options = accountInput.parse(request.body);
    if (!actualUrl) throw new HttpError(503, 'This instance has no configured local Actual Budget server.');
    try { return await actualProcess({ action: 'inspect', options: { ...options, url: actualUrl } }); }
    catch { throw new HttpError(422, 'Could not connect to Actual Budget. Check the server password and budget details.'); }
  }));
  app.post('/organizations/:org/connections', (request) => inWorkspace(request, 'connections', async (tx, org, user) => {
    const input = accountInput.extend({ budgetId: z.string().min(1).max(120), label: z.string().trim().min(1).max(100), currency: currencyCode }).parse(request.body);
    if (!actualUrl) throw new HttpError(503, 'This instance has no configured local Actual Budget server.');
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'connections:' + org}))`);
    const { limits } = await planFor(tx, org);
    const count = await one<{ total: number }>(tx, sql`SELECT count(*)::integer AS total FROM connections WHERE org_id=${org}`);
    if (count.total >= limits.connections) throw new HttpError(402, 'This workspace has reached its connection limit.');
    let info;
    try { info = await actualProcess({ action: 'inspect', options: { ...input, url: actualUrl } }); }
    catch { throw new HttpError(422, 'Could not open this budget. Check the server and encryption passwords.'); }
    const secret = seal({ password: input.password, budgetPassword: input.budgetPassword } satisfies Credentials);
    const item = await one<{ id: string }>(tx, sql`
      INSERT INTO connections(org_id,label,budget_id,accounts,categories,currency,secret)
      VALUES (${org},${input.label},${input.budgetId},${JSON.stringify(info.accounts)}::jsonb,${JSON.stringify(info.categories)}::jsonb,${input.currency},${secret}) RETURNING id`);
    await audit(tx, org, user.id, 'actual.connected', item.id);
    return item;
  }));
  app.delete('/organizations/:org/connections/:id', (request) => inWorkspace(request, 'connections', async (tx, org, user) => {
    const id = identifier((request.params as { id: string }).id);
    const referenced = await one(tx, sql`SELECT id FROM imports WHERE org_id=${org} AND connection_id=${id} LIMIT 1`);
    if (referenced) throw new HttpError(409, 'This connection is part of your import history.');
    await tx.execute(sql`DELETE FROM connections WHERE org_id=${org} AND id=${id}`);
    await audit(tx, org, user.id, 'actual.disconnected', id);
    return { removed: true };
  }));
}
