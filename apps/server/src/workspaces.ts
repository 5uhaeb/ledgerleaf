import { createHmac, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Plan } from '../../../packages/core/src/plans';
import { formatMoney, suggestCategory } from '../../../packages/core/src/ledger';
import { addUsage, audit, captureMail, createWorkspace, emailSchema, hashToken, HttpError, identifier, identity, inWorkspace, limitMembers, planFor, token } from './accounts';
import { local, sessionKey } from './config';
import { db, one, rows, scope, type Tx } from './db';

const invitedRole = z.enum(['admin', 'reviewer', 'member', 'viewer']);
const planSchema = z.enum(['free', 'standard', 'premium']);
const billingScenarios = {
  activate: 'subscription.activated', renew: 'subscription.charged', decline: 'subscription.pending',
  halt: 'subscription.halted', cancel: 'subscription.cancelled', expire: 'subscription.completed',
} as const;
const subscriptionEvent = z.object({
  id: z.string().min(1).max(150), org: z.uuid(), plan: planSchema, version: z.number().int().positive(),
  event: z.enum(['subscription.activated', 'subscription.charged', 'subscription.pending', 'subscription.halted', 'subscription.cancelled', 'subscription.completed']),
});
const signature = (raw: string) => createHmac('sha256', process.env.SIMULATED_WEBHOOK_KEY ?? sessionKey!).update(raw).digest('hex');
function verifiedEvent(raw: string, signed: string | undefined) {
  if (!signed || !/^[a-f\d]{64}$/i.test(signed) || !timingSafeEqual(Buffer.from(signed, 'hex'), Buffer.from(signature(raw), 'hex'))) {
    throw new HttpError(401, 'Webhook signature is invalid.');
  }
  return subscriptionEvent.parse(JSON.parse(raw));
}
async function applyEvent(tx: Tx, event: z.infer<typeof subscriptionEvent>) {
  const subscription = await one<{ plan: Plan; last_event: string }>(tx, sql`SELECT plan,last_event FROM subscriptions WHERE org_id=${event.org} FOR UPDATE`);
  if (!subscription) throw new HttpError(404, 'Workspace subscription is unavailable.');
  const inserted = await one<{ id: string }>(tx, sql`
    INSERT INTO billing_events(org_id,id,event) VALUES (${event.org},${event.id},${JSON.stringify(event)}::jsonb)
    ON CONFLICT DO NOTHING RETURNING id`);
  if (!inserted || BigInt(subscription.last_event) >= BigInt(event.version)) return { applied: false };
  const status = event.event === 'subscription.pending' ? 'grace' : event.event === 'subscription.halted' ? 'halted'
    : ['subscription.cancelled', 'subscription.completed'].includes(event.event) ? 'cancelled' : 'active';
  const plan = status === 'active' ? event.plan : subscription.plan;
  await tx.execute(sql`UPDATE subscriptions SET plan=${plan},status=${status},
    grace_until=CASE WHEN ${status}='grace' THEN now()+interval '7 days' ELSE NULL END,last_event=${event.version} WHERE org_id=${event.org}`);
  await audit(tx, event.org, null, event.event, event.id);
  return { applied: true };
}

async function applyBilling(raw: string, signed?: string) {
  const event = verifiedEvent(raw, signed);
  return db.transaction(async (tx) => {
    await scope(tx, event.org);
    return applyEvent(tx, event);
  });
}

export async function workspaceRoutes(app: FastifyInstance) {
  app.post('/organizations', async (request, reply) => {
    const user = await identity(request, true);
    const { name } = z.object({ name: z.string().trim().min(2).max(100) }).parse(request.body);
    const id = await db.transaction((tx) => createWorkspace(tx, user.id, name, false));
    return reply.code(201).send({ id });
  });
  app.post('/organizations/join', async (request) => {
    const user = await identity(request, true);
    const { code } = z.object({ code: z.uuid() }).parse(request.body);
    return db.transaction(async (tx) => {
      const workspace = await one<{ org_id: string }>(tx, sql`SELECT org_id FROM workspace_directory WHERE code=${code}`);
      if (!workspace) throw new HttpError(404, 'Workspace join code was not found.');
      await scope(tx, workspace.org_id, user.id);
      await tx.execute(sql`
        INSERT INTO memberships(org_id,user_id,role,status) VALUES (${workspace.org_id},${user.id},'member','pending')
        ON CONFLICT DO NOTHING`);
      await audit(tx, workspace.org_id, user.id, 'membership.requested', user.id);
      return { requested: true };
    });
  });
  app.post('/organizations/invitations/accept', async (request) => {
    const user = await identity(request, true);
    const { code } = z.object({ code: z.string().min(24).max(128) }).parse(request.body);
    const hash = hashToken(code);
    return db.transaction(async (tx) => {
      const directory = await one<{ org_id: string }>(tx, sql`SELECT org_id FROM invitation_directory WHERE token_hash=${hash}`);
      if (!directory) throw new HttpError(404, 'Invitation is invalid or expired.');
      const org = directory.org_id;
      await scope(tx, org, user.id);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'members:' + org}))`);
      const invite = await one<{ role: string }>(tx, sql`SELECT role FROM invitations WHERE org_id=${org}
        AND token_hash=${hash} AND email=${user.email} AND expires_at>now() FOR UPDATE`);
      if (!invite) throw new HttpError(404, 'Invitation is invalid or expired for this email address.');
      const membership = await one<{ status: string }>(tx, sql`SELECT status FROM memberships WHERE org_id=${org} AND user_id=${user.id}`);
      if (membership?.status === 'suspended') throw new HttpError(403, 'An administrator must reinstate this membership.');
      if (membership?.status !== 'active') {
        await limitMembers(tx, org);
        await tx.execute(sql`INSERT INTO memberships(org_id,user_id,role,status) VALUES (${org},${user.id},${invite.role},'active')
          ON CONFLICT(org_id,user_id) DO UPDATE SET role=excluded.role,status='active'`);
      }
      await tx.execute(sql`DELETE FROM invitations WHERE org_id=${org} AND token_hash=${hash}`);
      await tx.execute(sql`DELETE FROM invitation_directory WHERE token_hash=${hash}`);
      await audit(tx, org, user.id, 'invitation.accepted', user.id);
      return { id: org };
    });
  });
  app.get('/organizations/:org/members', (request) => inWorkspace(request, 'members', (tx, org) => rows(tx, sql`
    SELECT u.id,u.name,u.email,m.role,m.status FROM memberships m JOIN users u ON u.id=m.user_id
    WHERE m.org_id=${org} ORDER BY u.name LIMIT 100`)));
  app.patch('/organizations/:org/members/:member', (request) => inWorkspace(request, 'members', async (tx, org, user, role) => {
    const member = identifier((request.params as { member: string }).member);
    const body = z.object({ action: z.enum(['approve', 'reject', 'suspend', 'remove', 'role', 'transfer']), role: invitedRole.optional() }).parse(request.body);
    // The advisory lock serializes seat changes without upgrading locks on the caller's membership.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'members:' + org}))`);
    const target = await one<{ role: string; status: string }>(tx, sql`SELECT role,status FROM memberships WHERE org_id=${org} AND user_id=${member}`);
    if (!target) throw new HttpError(404, 'Membership was not found.');
    if (member === user.id || target.role === 'owner' || (target.role === 'admin' && role !== 'owner')) throw new HttpError(403, 'This membership cannot be changed by your role.');
    if (body.action === 'transfer') {
      if (role !== 'owner' || target.status !== 'active') throw new HttpError(403, 'Ownership can only be transferred by the owner to an active member.');
      await tx.execute(sql`UPDATE memberships SET role=CASE WHEN user_id=${member} THEN 'owner' ELSE 'admin' END
        WHERE org_id=${org} AND user_id IN (${member},${user.id})`);
    } else if (body.action === 'remove') {
      await tx.execute(sql`DELETE FROM memberships WHERE org_id=${org} AND user_id=${member}`);
    } else if (body.action === 'role') {
      if (!body.role || (body.role === 'admin' && role !== 'owner')) throw new HttpError(403, 'Your role cannot make this change.');
      await tx.execute(sql`UPDATE memberships SET role=${body.role} WHERE org_id=${org} AND user_id=${member}`);
    } else {
      const status = { approve: 'active', reject: 'rejected', suspend: 'suspended' }[body.action];
      if (status === 'active' && target.status !== 'active') await limitMembers(tx, org);
      await tx.execute(sql`UPDATE memberships SET status=${status} WHERE org_id=${org} AND user_id=${member}`);
    }
    await audit(tx, org, user.id, 'membership.' + body.action, member);
    return { updated: true };
  }));
  app.post('/organizations/:org/invitations', (request) => inWorkspace(request, 'members', async (tx, org, user, role) => {
    const body = z.object({ email: emailSchema, role: invitedRole }).parse(request.body);
    if (body.role === 'admin' && role !== 'owner') throw new HttpError(403, 'Only an owner can invite an administrator.');
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'invitation:' + org + ':' + body.email},0))`);
    const code = token(), hash = hashToken(code);
    const old = await one<{ token_hash: string }>(tx, sql`SELECT token_hash FROM invitations WHERE org_id=${org} AND email=${body.email}`);
    if (old) await tx.execute(sql`DELETE FROM invitation_directory WHERE token_hash=${old.token_hash}`);
    await tx.execute(sql`
      INSERT INTO invitations(org_id,email,role,token_hash,expires_at) VALUES (${org},${body.email},${body.role},${hash},now()+interval '7 days')
      ON CONFLICT(org_id,email) DO UPDATE SET role=excluded.role,token_hash=excluded.token_hash,expires_at=excluded.expires_at`);
    await tx.execute(sql`INSERT INTO invitation_directory(token_hash,org_id) VALUES (${hash},${org})`);
    await captureMail(body.email, 'invite', '/app/workspaces', code);
    await audit(tx, org, user.id, 'invitation.created');
    return { code };
  }));
  app.patch('/organizations/:org/settings', (request) => inWorkspace(request, 'manage', async (tx, org, user) => {
    const body = z.object({ offlineAllowed: z.boolean() }).parse(request.body);
    await tx.execute(sql`UPDATE organizations SET offline_allowed=${body.offlineAllowed} WHERE id=${org}`);
    await audit(tx, org, user.id, 'workspace.policy.updated');
    return body;
  }));
  app.get('/organizations/:org/audit', (request) => inWorkspace(request, 'audit', (tx, org) =>
    rows(tx, sql`SELECT id,action,resource,created_at FROM audit_events WHERE org_id=${org} ORDER BY id DESC LIMIT 100`)));
  app.get('/organizations/:org/audit/export', (request) => inWorkspace(request, 'audit', async (tx, org) => {
    if ((await planFor(tx, org)).effective !== 'premium') throw new HttpError(402, 'Audit exports require Premium.');
    const records = await rows(tx, sql`SELECT id,action,resource,created_at FROM audit_events WHERE org_id=${org} ORDER BY id DESC LIMIT 10001`);
    return { events: records.slice(0, 10000), truncated: records.length > 10000 };
  }));
  app.get('/organizations/:org/billing', (request) => inWorkspace(request, 'read', async (tx, org) => ({
    subscription: await planFor(tx, org),
    usage: await rows(tx, sql`SELECT meter,count FROM usage WHERE org_id=${org} AND period=date_trunc('month',now() AT TIME ZONE 'UTC')::date`),
    provider: 'Simulated checkout',
  })));
  app.post('/organizations/:org/billing/checkout', (request) =>
    inWorkspace(request, 'billing', async (tx, org) => {
      if (!local) throw new HttpError(503, 'Simulated checkout is disabled.');
      const input = z.object({ plan: planSchema.optional(), scenario: z.enum(['activate', 'renew', 'decline', 'halt', 'cancel', 'expire']).default('activate') }).parse(request.body);
      const latest = await one<{ plan: Plan; last_event: string }>(tx, sql`SELECT plan,last_event FROM subscriptions WHERE org_id=${org} FOR UPDATE`);
      if (!latest || (input.scenario === 'activate' && !input.plan)) throw new HttpError(422, 'Choose a workspace plan.');
      const raw = JSON.stringify({ org, plan: input.scenario === 'activate' ? input.plan : latest.plan, id: crypto.randomUUID(),
        event: billingScenarios[input.scenario], version: Math.max(Date.now() * 1000, Number(latest.last_event) + 1) });
      return applyEvent(tx, verifiedEvent(raw, signature(raw)));
    }));
  await app.register(async (webhooks) => {
    webhooks.removeContentTypeParser('application/json');
    webhooks.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 64 * 1024 }, (_request, raw, done) => done(null, raw));
    webhooks.post('/webhooks/razorpay', async (request) => {
      if (!local || typeof request.body !== 'string') throw new HttpError(404, 'Webhook is unavailable.');
      return applyBilling(request.body, request.headers['x-razorpay-signature'] as string | undefined);
    });
  });
  app.post('/organizations/:org/ai', (request) => inWorkspace(request, 'read', async (tx, org) => {
    const { message } = z.object({ message: z.string().trim().min(1).max(1000) }).parse(request.body);
    await addUsage(tx, org, 'ai');
    const prompt = message.toLowerCase();
    if (/\b(summarize|summary|spending totals)\b/.test(prompt)) {
      const totals = await rows<{ currency: string; count: string; net: string; income: string; expense: string }>(tx, sql`
        SELECT line->>'currency' AS currency,count(*)::text AS count,sum(amount)::text AS net,
          sum(greatest(amount,0))::text AS income, sum(greatest(-amount,0))::text AS expense
        FROM (SELECT statement FROM imports WHERE org_id=${org} AND state='IMPORTED' ORDER BY updated_at DESC LIMIT 100) recent
        CROSS JOIN LATERAL jsonb_array_elements(statement->'lines') line
        CROSS JOIN LATERAL (SELECT (line->>'amount')::numeric AS amount) units
        WHERE line->>'excluded'='false' AND NOT coalesce(line->'transfer'->>'confirmed'='true',false) GROUP BY 1 ORDER BY 1`);
      const answer = totals.length ? totals.map(({ currency, count, net, income, expense }) =>
        `${currency} net movement ${formatMoney(BigInt(net), currency)} across ${count} entries. Inflows ${formatMoney(BigInt(income), currency)}. Outflows ${formatMoney(BigInt(expense), currency)}.`).join(' ') +
        ' Based on up to 100 recent shared imports. Confirmed transfers are excluded.'
        : 'This workspace has no completed shared imports to summarize.';
      return { answer, provider: 'Deterministic local assistant' };
    }
    const category = /categor/.test(prompt) ? suggestCategory(message, -1) : '';
    const answer = /duplicate/.test(prompt) ? 'An exact match has a stable source ID or comes from the same statement. Possible matches use the account, date, amount, and description. Check each possible match before excluding it.'
      : /reconcil|balance.*(match|differ)/.test(prompt) ? 'Compare the opening balance plus the statement’s transaction movement with the closing balance. Check the currency, debit and credit signs, and missing rows. A shared approval records an audit event when an acknowledged discrepancy remains.'
      : /transfer/.test(prompt) ? 'If opposite amounts appear on the same date in two different accounts, LedgerLeaf can suggest a transfer. Confirm both sides before import.'
        : /actual|connect/.test(prompt) ? 'Open Actual Connections to configure the local demo server. For a private draft, download its approved connector package and run the connector on your device.'
          : /category|categories/.test(prompt) ? category ? `Consider ${category} based on the description. Confirm it in your statement review.`
            : 'Open a draft and use the Category column to update a suggestion. Managed Actual imports use a matching category name when one is available.'
            : 'Open Statement Imports to choose a PDF, CSV, OFX, or QFX file. Use private mode to process it on this device, then review the dates, balances, and duplicate warnings.';
    return { answer, provider: 'Deterministic local assistant' };
  }));
}
