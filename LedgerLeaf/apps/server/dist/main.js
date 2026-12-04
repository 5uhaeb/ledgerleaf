import { existsSync } from "node:fs";
import { resolve } from "node:path";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import staticFiles from "@fastify/static";
import { sql } from "drizzle-orm";
import Fastify from "fastify";
import { z } from "zod";
import { i as identity, c as createWorkspace, H as HttpError, a as audit, h as hashToken, l as limitMembers, b as inWorkspace, d as local, s as sessionKey, e as identifier, f as emailSchema, t as token, p as planFor, g as addUsage, v as validateConfig, j as verifyOrigin, k as authInput, r as register, m as issueSession, n as login, o as cookieName, q as myWorkspaces, u as importRoutes, w as seedDemo, x as port } from "./assets/imports-DUbYycce.js";
import { d as db, o as one, s as scope, r as rows, p as pool } from "./assets/db-BTP46P2I.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import "node:fs/promises";
import "./assets/actual-CpStNieQ.js";
import "@actual-app/api";
import "node:os";
import "papaparse";
import "node:util";
import "jose";
import "node:child_process";
import "node:url";
import "drizzle-orm/node-postgres";
import "pg";
const invitedRole = z.enum(["admin", "reviewer", "member", "viewer"]);
const planSchema = z.enum(["free", "standard", "premium"]);
const subscriptionEvent = z.object({
  id: z.string().min(1).max(150),
  org: z.uuid(),
  plan: planSchema,
  version: z.number().int().positive(),
  event: z.enum(["subscription.activated", "subscription.charged", "subscription.pending", "subscription.halted", "subscription.cancelled", "subscription.completed"])
});
const signature = (raw) => createHmac("sha256", process.env.SIMULATED_WEBHOOK_KEY ?? sessionKey).update(raw).digest("hex");
function verifiedEvent(raw, signed) {
  if (!signed || !/^[a-f\d]{64}$/i.test(signed) || !timingSafeEqual(Buffer.from(signed, "hex"), Buffer.from(signature(raw), "hex"))) {
    throw new HttpError(401, "Webhook signature is invalid.");
  }
  return subscriptionEvent.parse(JSON.parse(raw));
}
async function applyBilling(raw, signed) {
  const event = verifiedEvent(raw, signed);
  return db.transaction(async (tx) => {
    await scope(tx, event.org);
    const subscription = await one(tx, sql`SELECT plan,last_event FROM subscriptions WHERE org_id=${event.org} FOR UPDATE`);
    if (!subscription) throw new HttpError(404, "Workspace subscription is unavailable.");
    const inserted = await one(tx, sql`
      INSERT INTO billing_events(org_id,id,event) VALUES (${event.org},${event.id},${JSON.stringify(event)}::jsonb)
      ON CONFLICT DO NOTHING RETURNING id`);
    if (!inserted || BigInt(subscription.last_event) >= BigInt(event.version)) return { applied: false };
    const status = event.event === "subscription.pending" ? "grace" : event.event === "subscription.halted" ? "halted" : ["subscription.cancelled", "subscription.completed"].includes(event.event) ? "cancelled" : "active";
    const plan = status === "active" ? event.plan : subscription.plan;
    await tx.execute(sql`UPDATE subscriptions SET plan=${plan},status=${status},
      grace_until=CASE WHEN ${status}='grace' THEN now()+interval '7 days' ELSE NULL END,last_event=${event.version} WHERE org_id=${event.org}`);
    await audit(tx, event.org, null, event.event, event.id);
    return { applied: true };
  });
}
async function workspaceRoutes(app2) {
  app2.post("/organizations", async (request, reply) => {
    const user = await identity(request, true);
    const { name } = z.object({ name: z.string().trim().min(2).max(100) }).parse(request.body);
    const id = await db.transaction((tx) => createWorkspace(tx, user.id, name, false));
    return reply.code(201).send({ id });
  });
  app2.post("/organizations/join", async (request) => {
    const user = await identity(request, true);
    const { code } = z.object({ code: z.uuid() }).parse(request.body);
    return db.transaction(async (tx) => {
      const workspace = await one(tx, sql`SELECT org_id FROM workspace_directory WHERE code=${code}`);
      if (!workspace) throw new HttpError(404, "Workspace join code was not found.");
      await scope(tx, workspace.org_id, user.id);
      await tx.execute(sql`
        INSERT INTO memberships(org_id,user_id,role,status) VALUES (${workspace.org_id},${user.id},'member','pending')
        ON CONFLICT DO NOTHING`);
      await audit(tx, workspace.org_id, user.id, "membership.requested", user.id);
      return { requested: true };
    });
  });
  app2.post("/organizations/invitations/accept", async (request) => {
    const user = await identity(request, true);
    const { code } = z.object({ code: z.string().min(24).max(128) }).parse(request.body);
    const hash = hashToken(code);
    return db.transaction(async (tx) => {
      const directory = await one(tx, sql`SELECT org_id FROM invitation_directory WHERE token_hash=${hash}`);
      if (!directory) throw new HttpError(404, "Invitation is invalid or expired.");
      const org = directory.org_id;
      await scope(tx, org, user.id);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"members:" + org}))`);
      const invite = await one(tx, sql`SELECT role FROM invitations WHERE org_id=${org}
        AND token_hash=${hash} AND email=${user.email} AND expires_at>now() FOR UPDATE`);
      if (!invite) throw new HttpError(404, "Invitation is invalid or expired for this email address.");
      const membership = await one(tx, sql`SELECT status FROM memberships WHERE org_id=${org} AND user_id=${user.id}`);
      if (membership?.status === "suspended") throw new HttpError(403, "An administrator must reinstate this membership.");
      if (membership?.status !== "active") {
        await limitMembers(tx, org);
        await tx.execute(sql`INSERT INTO memberships(org_id,user_id,role,status) VALUES (${org},${user.id},${invite.role},'active')
          ON CONFLICT(org_id,user_id) DO UPDATE SET role=excluded.role,status='active'`);
      }
      await tx.execute(sql`DELETE FROM invitations WHERE org_id=${org} AND token_hash=${hash}`);
      await tx.execute(sql`DELETE FROM invitation_directory WHERE token_hash=${hash}`);
      await audit(tx, org, user.id, "invitation.accepted", user.id);
      return { id: org };
    });
  });
  app2.get("/organizations/:org/members", (request) => inWorkspace(request, "members", (tx, org) => rows(tx, sql`
    SELECT u.id,u.name,u.email,m.role,m.status FROM memberships m JOIN users u ON u.id=m.user_id
    WHERE m.org_id=${org} ORDER BY u.name LIMIT 100`)));
  app2.patch("/organizations/:org/members/:member", (request) => inWorkspace(request, "members", async (tx, org, user, role) => {
    const member = identifier(request.params.member);
    const body = z.object({ action: z.enum(["approve", "reject", "suspend", "remove", "role", "transfer"]), role: invitedRole.optional() }).parse(request.body);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"members:" + org}))`);
    const target = await one(tx, sql`SELECT role,status FROM memberships WHERE org_id=${org} AND user_id=${member}`);
    if (!target) throw new HttpError(404, "Membership was not found.");
    if (member === user.id || target.role === "owner" || target.role === "admin" && role !== "owner") throw new HttpError(403, "This membership cannot be changed by your role.");
    if (body.action === "transfer") {
      if (role !== "owner" || target.status !== "active") throw new HttpError(403, "Ownership can only be transferred by the owner to an active member.");
      await tx.execute(sql`UPDATE memberships SET role=CASE WHEN user_id=${member} THEN 'owner' ELSE 'admin' END
        WHERE org_id=${org} AND user_id IN (${member},${user.id})`);
    } else if (body.action === "remove") {
      await tx.execute(sql`DELETE FROM memberships WHERE org_id=${org} AND user_id=${member}`);
    } else if (body.action === "role") {
      if (!body.role || body.role === "admin" && role !== "owner") throw new HttpError(403, "Your role cannot make this change.");
      await tx.execute(sql`UPDATE memberships SET role=${body.role} WHERE org_id=${org} AND user_id=${member}`);
    } else {
      const status = { approve: "active", reject: "rejected", suspend: "suspended" }[body.action];
      if (status === "active" && target.status !== "active") await limitMembers(tx, org);
      await tx.execute(sql`UPDATE memberships SET status=${status} WHERE org_id=${org} AND user_id=${member}`);
    }
    await audit(tx, org, user.id, "membership." + body.action, member);
    return { updated: true };
  }));
  app2.post("/organizations/:org/invitations", (request) => inWorkspace(request, "members", async (tx, org, user, role) => {
    const body = z.object({ email: emailSchema, role: invitedRole }).parse(request.body);
    if (body.role === "admin" && role !== "owner") throw new HttpError(403, "Only an owner can invite an administrator.");
    const code = token(), hash = hashToken(code);
    const old = await one(tx, sql`SELECT token_hash FROM invitations WHERE org_id=${org} AND email=${body.email}`);
    if (old) await tx.execute(sql`DELETE FROM invitation_directory WHERE token_hash=${old.token_hash}`);
    await tx.execute(sql`
      INSERT INTO invitations(org_id,email,role,token_hash,expires_at) VALUES (${org},${body.email},${body.role},${hash},now()+interval '7 days')
      ON CONFLICT(org_id,email) DO UPDATE SET role=excluded.role,token_hash=excluded.token_hash,expires_at=excluded.expires_at`);
    await tx.execute(sql`INSERT INTO invitation_directory(token_hash,org_id) VALUES (${hash},${org})`);
    await audit(tx, org, user.id, "invitation.created");
    return { code };
  }));
  app2.patch("/organizations/:org/settings", (request) => inWorkspace(request, "manage", async (tx, org, user) => {
    const body = z.object({ offlineAllowed: z.boolean() }).parse(request.body);
    await tx.execute(sql`UPDATE organizations SET offline_allowed=${body.offlineAllowed} WHERE id=${org}`);
    await audit(tx, org, user.id, "workspace.policy.updated");
    return body;
  }));
  app2.get("/organizations/:org/audit", (request) => inWorkspace(request, "audit", (tx, org) => rows(tx, sql`SELECT id,action,resource,created_at FROM audit_events WHERE org_id=${org} ORDER BY id DESC LIMIT 100`)));
  app2.get("/organizations/:org/billing", (request) => inWorkspace(request, "read", async (tx, org) => ({
    subscription: await planFor(tx, org),
    usage: await rows(tx, sql`SELECT meter,count FROM usage WHERE org_id=${org} AND period=date_trunc('month',now() AT TIME ZONE 'UTC')::date`),
    provider: "Simulated checkout"
  })));
  app2.post("/organizations/:org/billing/checkout", async (request) => {
    const event = await inWorkspace(request, "billing", async (tx, org) => {
      if (!local) throw new HttpError(503, "Simulated checkout is disabled.");
      const plan = planSchema.parse(request.body?.plan);
      const latest = await one(tx, sql`SELECT last_event FROM subscriptions WHERE org_id=${org}`);
      return JSON.stringify({ org, plan, id: crypto.randomUUID(), event: "subscription.activated", version: Math.max(Date.now() * 1e3, Number(latest.last_event) + 1) });
    });
    return applyBilling(event, signature(event));
  });
  await app2.register(async (webhooks) => {
    webhooks.removeContentTypeParser("application/json");
    webhooks.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: 64 * 1024 }, (_request, raw, done) => done(null, raw));
    webhooks.post("/webhooks/razorpay", async (request) => {
      if (!local || typeof request.body !== "string") throw new HttpError(404, "Webhook is unavailable.");
      return applyBilling(request.body, request.headers["x-razorpay-signature"]);
    });
  });
  app2.post("/organizations/:org/ai", (request) => inWorkspace(request, "read", async (tx, org) => {
    const { message } = z.object({ message: z.string().trim().min(1).max(1e3) }).parse(request.body);
    await addUsage(tx, org, "ai");
    const prompt = message.toLowerCase();
    const answer = /duplicate/.test(prompt) ? "An exact match has a stable source ID or comes from the same statement. Possible matches use the account, date, amount, and description. Check each possible match before excluding it." : /transfer/.test(prompt) ? "If opposite amounts appear on the same date in two different accounts, LedgerLeaf can suggest a transfer. Confirm both sides before import." : /actual|connect/.test(prompt) ? "Open Actual Connections to configure the local demo server. For a private draft, download its approved connector package and run the connector on your device." : /category|categories/.test(prompt) ? "Open a draft and use the Category column to update a suggestion. Managed Actual imports use a matching category name when one is available." : "Open Statement Imports to choose a PDF, CSV, OFX, or QFX file. Use private mode to process it on this device, then review the dates, balances, and duplicate warnings.";
    return { answer, provider: "Deterministic local assistant" };
  }));
}
validateConfig();
const app = Fastify({ logger: false, requestTimeout: 3e4, bodyLimit: 1024 * 1024 });
await app.register(cookie);
await app.register(helmet, { contentSecurityPolicy: { directives: {
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'"],
  styleSrc: ["'self'", "'unsafe-inline'"],
  connectSrc: ["'self'"],
  imgSrc: ["'self'", "data:"],
  workerSrc: ["'self'", "blob:"],
  upgradeInsecureRequests: local ? null : []
} }, hsts: !local });
app.setErrorHandler((error, request, reply) => {
  const code = error instanceof z.ZodError ? 400 : error.statusCode ?? 500;
  const message = error instanceof z.ZodError ? error.issues[0]?.message : code >= 500 && !(error instanceof HttpError) ? "LedgerLeaf could not complete the request." : error.message;
  if (code >= 500 && !(error instanceof HttpError)) {
    const cause = error.cause;
    console.error("Request failed", { request: request.id, path: request.routeOptions.url, code: cause?.code ?? error.code });
  }
  return reply.code(code).send({ error: message, requestId: request.id });
});
app.addHook("onSend", async (request, reply, payload) => {
  if (request.url.startsWith("/api/")) reply.header("cache-control", "no-store");
  return payload;
});
app.get("/healthz", () => ({ ok: true }));
app.get("/readyz", async () => {
  await db.execute(sql`SELECT 1 FROM users LIMIT 1`);
  return { ok: true };
});
await app.register(async (api) => {
  await api.register(rateLimit, { max: 180, timeWindow: "1 minute" });
  const authRate = { config: { rateLimit: { max: 12, timeWindow: "1 minute" } } };
  api.post("/auth/register", authRate, async (request, reply) => {
    verifyOrigin(request);
    const input = authInput.extend({ name: z.string().trim().min(2).max(80) }).parse(request.body);
    const user = await register(input.name, input.email, input.password);
    await issueSession(reply, user);
    return reply.code(201).send({ ok: true });
  });
  api.post("/auth/login", authRate, async (request, reply) => {
    verifyOrigin(request);
    const { email, password } = authInput.parse(request.body);
    await issueSession(reply, await login(email, password));
    return { ok: true };
  });
  api.post("/auth/logout", async (request, reply) => {
    const user = await identity(request, true);
    await db.execute(sql`DELETE FROM sessions WHERE id=${user.sid} AND user_id=${user.id}`);
    reply.clearCookie(cookieName, { path: "/", secure: !local, sameSite: "lax", httpOnly: true });
    return { ok: true };
  });
  api.post("/auth/revoke", async (request) => {
    const user = await identity(request, true);
    await db.execute(sql`DELETE FROM sessions WHERE user_id=${user.id} AND id<>${user.sid}`);
    return { ok: true };
  });
  api.get("/me", async (request) => {
    const user = await identity(request);
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      csrf: user.csrf,
      expires: user.expires_at,
      workspaces: await myWorkspaces(user.id),
      local
    };
  });
  await workspaceRoutes(api);
  await importRoutes(api);
}, { prefix: "/api/v1" });
const web = resolve(process.env.WEB_DIST ?? "apps/web/dist");
if (existsSync(web)) {
  await app.register(staticFiles, { root: web, wildcard: false, setHeaders: (response, path) => {
    response.header("cache-control", path.includes("assets") ? "public, max-age=31536000, immutable" : "no-cache");
  } });
  app.setNotFoundHandler((request, reply) => {
    const pathname = request.url.split("?")[0];
    if (request.method === "GET" && !pathname.startsWith("/api/") && !pathname.includes(".")) return reply.sendFile("index.html");
    return reply.code(404).send({ error: "Page was not found." });
  });
}
await seedDemo();
await app.listen({ port, host: process.env.LISTEN_HOST ?? "127.0.0.1" });
console.info(`LedgerLeaf API is listening on port ${port}.`);
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, async () => {
  await app.close();
  await pool.end();
});
