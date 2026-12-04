import { mkdir, writeFile, unlink } from "node:fs/promises";
import { resolve, join } from "node:path";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { m as minorUnits, d as dateISO, e as maxRows, g as maxFileBytes, o as optionsSchema, b as actualMapping, t as transition, f as flagLines, h as approvedLines, j as currencyCode } from "./actual-CpStNieQ.js";
import { createDecipheriv, createHash, randomBytes, createCipheriv, scrypt, randomUUID, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { SignJWT, jwtVerify } from "jose";
import { d as db, o as one, s as scope, r as rows } from "./db-BTP46P2I.js";
import { fork } from "node:child_process";
import { pathToFileURL } from "node:url";
const plans = {
  free: { label: "Free", price: 0, imports: 5, ocr: 0, connections: 1, members: 1, ai: 10, storage: 0 },
  standard: { label: "Standard", price: 299, imports: 50, ocr: 100, connections: 3, members: 5, ai: 200, storage: 2 },
  premium: { label: "Premium", price: 999, imports: 250, ocr: 500, connections: 10, members: 25, ai: 1e3, storage: 20 }
};
const roles = {
  owner: ["manage", "billing", "members", "connections", "write", "approve", "read", "audit"],
  admin: ["manage", "members", "connections", "write", "approve", "read", "audit"],
  reviewer: ["write", "approve", "read"],
  member: ["write", "read"],
  viewer: ["read"]
};
const can = (role, permission) => roles[role].includes(permission);
const local = (process.env.LEDGER_MODE ?? "local") === "local";
const port = Number(process.env.PORT ?? 4310);
const origin = new URL(process.env.APP_ORIGIN ?? "http://localhost:4173").origin;
const storage = resolve(process.env.LEDGER_STORAGE ?? ".runtime/statements");
const sessionKey = process.env.SESSION_KEY;
const actualUrl = process.env.LOCAL_ACTUAL_URL;
const cookieName = local ? "ledgerleaf_session" : "__Host-ledgerleaf_session";
function validateConfig() {
  if (!["local", "production", "staging"].includes(process.env.LEDGER_MODE ?? "local")) throw new Error("Unknown LEDGER_MODE.");
  if (!sessionKey || sessionKey.length < 32 || !process.env.DATABASE_URL) throw new Error("Set DATABASE_URL and a SESSION_KEY of at least 32 characters.");
  if (local && ["production", "staging"].includes(process.env.NODE_ENV ?? "")) throw new Error("Local identity and adapters are disabled outside development.");
  if (!local && (actualUrl || process.env.SEED_DEMO === "1" || !origin.startsWith("https://"))) throw new Error("Staging and production require HTTPS and production providers.");
  if (!local) throw new Error("This build has local adapters only. Production mode requires live provider configuration and verification.");
}
const key = () => createHash("sha256").update("ledgerleaf:connections:" + sessionKey).digest();
function seal(value) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), nonce);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return [nonce, cipher.getAuthTag(), data].map((item) => item.toString("base64url")).join(".");
}
function unseal(value) {
  const [nonce, tag, data] = value.split(".").map((item) => Buffer.from(item, "base64url"));
  const decipher = createDecipheriv("aes-256-gcm", key(), nonce);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8"));
}
class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}
const identifier = (value) => z.uuid().parse(value);
const emailSchema = z.email().trim().toLowerCase().max(254);
const authInput = z.object({ email: emailSchema, password: z.string().min(10).max(128) });
const scryptAsync = promisify(scrypt);
const jwtKey = () => new TextEncoder().encode(sessionKey);
const hashToken = (token2) => createHash("sha256").update(token2).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const lifetime = 12 * 60 * 60;
async function passwordHash(password, salt = token()) {
  const derived = await scryptAsync(password, salt, 48);
  return salt + ":" + derived.toString("hex");
}
async function createWorkspace(tx, user, name, personal, plan = "free") {
  const id = randomUUID();
  await scope(tx, id, user);
  const workspace = await one(tx, sql`
    INSERT INTO organizations(id,name,personal) VALUES (${id},${name},${personal}) RETURNING id,join_code`);
  if (!personal) await tx.execute(sql`INSERT INTO workspace_directory(code,org_id) VALUES (${workspace.join_code},${id})`);
  await tx.execute(sql`INSERT INTO memberships(org_id,user_id,role,status) VALUES (${id},${user},'owner','active')`);
  await tx.execute(sql`INSERT INTO subscriptions(org_id,plan) VALUES (${id},${plan})`);
  await audit(tx, id, user, "workspace.created", id);
  return id;
}
async function register(name, email, password) {
  const hashed = await passwordHash(password);
  return db.transaction(async (tx) => {
    const user = await one(tx, sql`
      INSERT INTO users(email,name,password) VALUES (${email},${name},${hashed})
      ON CONFLICT(email) DO NOTHING RETURNING id,email,name`);
    if (!user) throw new HttpError(409, "This email already has an account.");
    await createWorkspace(tx, user.id, name + "’s workspace", true);
    return user;
  });
}
async function login(email, password) {
  const user = await one(db, sql`SELECT id,email,name,password,suspended FROM users WHERE email=${email}`);
  const expected = user?.password ?? "ledgerleaf-development:" + "0".repeat(96);
  const actual = await passwordHash(password, expected.split(":")[0]);
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(actual)) || !user || user.suspended || !user.password) {
    throw new HttpError(401, "Email or password is incorrect.");
  }
  return { id: user.id, name: user.name, email: user.email };
}
async function issueSession(reply, user, provider = "local") {
  const sid = randomUUID(), csrf = token();
  const expires = Math.floor(Date.now() / 1e3) + lifetime;
  await db.execute(sql`INSERT INTO sessions(id,user_id,csrf,provider,expires_at) VALUES (${sid},${user.id},${csrf},${provider},to_timestamp(${expires}))`);
  const signed = await new SignJWT({ sid }).setProtectedHeader({ alg: "HS256" }).setSubject(user.id).setIssuer("ledgerleaf").setAudience("ledgerleaf-web").setIssuedAt().setExpirationTime(expires).sign(jwtKey());
  reply.setCookie(cookieName, signed, { httpOnly: true, sameSite: "lax", secure: !local, path: "/", maxAge: lifetime });
}
function verifyOrigin(request) {
  if (request.headers.origin !== origin) throw new HttpError(403, "This request must originate from LedgerLeaf.");
}
async function identity(request, mutate = false) {
  const signed = request.cookies[cookieName];
  if (!signed) throw new HttpError(401, "Sign in to continue.");
  let sid, user;
  try {
    const { payload } = await jwtVerify(signed, jwtKey(), { algorithms: ["HS256"], issuer: "ledgerleaf", audience: "ledgerleaf-web" });
    sid = identifier(payload.sid);
    user = identifier(payload.sub);
  } catch {
    throw new HttpError(401, "Your session expired. Sign in again.");
  }
  const account = await one(db, sql`
    SELECT u.id,u.name,u.email,s.id AS sid,s.csrf,s.provider,s.expires_at
    FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.id=${sid} AND u.id=${user} AND s.expires_at>now() AND NOT u.suspended`);
  if (!account) throw new HttpError(401, "Your session expired or was revoked.");
  if (mutate) {
    verifyOrigin(request);
    if (request.headers["x-csrf-token"] !== account.csrf) throw new HttpError(403, "Refresh the page to renew the request token.");
  }
  return account;
}
async function myWorkspaces(user) {
  return db.transaction(async (tx) => {
    await scope(tx, void 0, user);
    return rows(tx, sql`
      SELECT o.id,o.name,o.personal,o.offline_allowed,m.role,CASE WHEN m.role IN ('owner','admin') THEN o.join_code END AS join_code
      FROM memberships m JOIN organizations o ON o.id=m.org_id
      WHERE m.user_id=${user} AND m.status='active' ORDER BY o.personal DESC,o.created_at,o.id`);
  });
}
async function inWorkspace(request, permission, execute) {
  const user = await identity(request, !["GET", "HEAD"].includes(request.method));
  const org = identifier(request.params.org);
  return db.transaction(async (tx) => {
    await scope(tx, void 0, user.id);
    const membership = sql`SELECT role FROM memberships WHERE org_id=${org} AND user_id=${user.id} AND status='active'`;
    const found = await one(tx, membership);
    if (!found || !can(found.role, permission)) throw new HttpError(403, "Your workspace role does not permit this action.");
    await scope(tx, org, user.id);
    const member = await one(tx, sql`${membership} FOR SHARE`);
    if (!member || !can(member.role, permission)) throw new HttpError(403, "Your workspace role does not permit this action.");
    return execute(tx, org, user, member.role);
  });
}
async function planFor(tx, org) {
  const subscription = await one(tx, sql`
    SELECT plan,status,grace_until,(status='active' OR (status='grace' AND grace_until>now())) AS entitled
    FROM subscriptions WHERE org_id=${org}`);
  const effective = subscription?.entitled ? subscription.plan : "free";
  return { plan: subscription?.plan, status: subscription?.status, grace_until: subscription?.grace_until, effective, limits: plans[effective] };
}
async function addUsage(tx, org, meter, quantity = 1) {
  const { limits } = await planFor(tx, org);
  if (quantity > limits[meter]) throw new HttpError(402, "Your workspace plan does not include this operation.");
  const usage = await one(tx, sql`
    INSERT INTO usage(org_id,period,meter,count) VALUES (${org},date_trunc('month',now() AT TIME ZONE 'UTC')::date,${meter},${quantity})
    ON CONFLICT(org_id,period,meter) DO UPDATE SET count=usage.count+excluded.count
    WHERE usage.count+excluded.count <= ${limits[meter]} RETURNING count`);
  if (!usage) throw new HttpError(402, "Your workspace has reached this month’s usage limit.");
  return usage.count;
}
async function limitMembers(tx, org) {
  const { limits } = await planFor(tx, org);
  const result = await one(tx, sql`SELECT count(*)::integer AS count FROM memberships WHERE org_id=${org} AND status='active'`);
  if (result.count >= limits.members) throw new HttpError(402, "Upgrade your plan to add more members.");
}
async function audit(tx, org, actor, action, resource) {
  await tx.execute(sql`
    INSERT INTO audit_events(org_id,actor_id,action,resource) VALUES (${org},${actor},${action},${resource ?? null})`);
}
async function seedDemo() {
  if (!local || process.env.SEED_DEMO !== "1") return;
  const seed = [
    ["free", "Alex Morgan"],
    ["standard", "Sam Rivera"],
    ["premium", "Priya Shah"],
    ["admin", "Jordan Lee"],
    ["reviewer", "Riley Chen"],
    ["member", "Casey Park"],
    ["viewer", "Taylor Ellis"],
    ["isolated", "Morgan Ross"]
  ];
  const hashed = await passwordHash(process.env.DEMO_PASSWORD ?? "LedgerLeaf-demo-2026");
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('ledgerleaf:demo'))`);
    const users = /* @__PURE__ */ new Map();
    for (const [handle, name] of seed) {
      const email = handle + "@ledgerleaf.test";
      const existing = await one(tx, sql`SELECT id,name,email FROM users WHERE email=${email}`);
      const user = existing ?? await one(tx, sql`
        INSERT INTO users(name,email,password) VALUES (${name},${email},${hashed}) RETURNING id,name,email`);
      if (!existing) await createWorkspace(tx, user.id, name + "’s workspace", true);
      users.set(handle, user);
    }
    for (const [handle, name, plan] of [["standard", "Studio North", "standard"], ["premium", "Fern & Co.", "premium"], ["isolated", "Juniper Studio", "standard"]]) {
      const user = users.get(handle);
      await scope(tx, void 0, user.id);
      const workspace = await one(tx, sql`SELECT id FROM organizations WHERE name=${name} AND NOT personal`);
      if (workspace) continue;
      const org = await createWorkspace(tx, user.id, name, false, plan);
      if (handle === "premium") {
        for (const role of ["admin", "reviewer", "member", "viewer"]) {
          await tx.execute(sql`INSERT INTO memberships(org_id,user_id,role,status) VALUES (${org},${users.get(role).id},${role},'active')`);
        }
      }
    }
  });
}
function actualProcess(input) {
  const source = import.meta.url.endsWith(".ts");
  const file = source ? new URL("../../connector/cli.ts", import.meta.url) : new URL("./cli.js", pathToFileURL(process.argv[1]));
  return new Promise((resolve2, reject) => {
    const child = fork(file, ["ipc"], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      execArgv: source ? ["--import", "tsx"] : [],
      signal: AbortSignal.timeout(input.action === "inspect" ? 18e3 : 105e3)
    });
    child.once("error", () => reject(new Error("The Actual connector stopped or timed out.")));
    child.once("exit", () => reject(new Error("The Actual connector ended before it verified the operation.")));
    child.once("message", (message) => {
      if (message.error) reject(new Error(message.error));
      else resolve2(message.value);
    });
    child.send(input);
  });
}
const statementPath = (org, id) => join(storage, org, id);
async function move(tx, org, id, from, to, error) {
  transition(from, to);
  const changed = await one(tx, sql`UPDATE imports SET state=${to},error=${error ?? null},
    version=version+1,updated_at=now() WHERE org_id=${org} AND id=${id} AND state=${from} RETURNING id`);
  if (!changed) throw new HttpError(409, "Import state has changed. Reload and try again.");
}
async function history(tx, org) {
  const imported = await rows(tx, sql`
    SELECT statement->'lines' AS lines FROM imports WHERE org_id=${org} AND state='IMPORTED'
    ORDER BY updated_at DESC LIMIT 100`);
  return imported.flatMap(({ lines }) => lines).slice(0, 1e5);
}
const editSchema = z.object({
  version: z.number().int().positive(),
  opening: minorUnits.nullable().optional(),
  closing: minorUnits.nullable().optional(),
  balanceConfirmed: z.boolean().optional(),
  lines: z.array(z.object({
    id: z.string().max(160),
    date: dateISO,
    description: z.string().trim().min(1).max(1e3),
    category: z.string().max(150),
    amount: minorUnits,
    excluded: z.boolean(),
    duplicateConfirmed: z.boolean().optional(),
    transferConfirmed: z.boolean().optional()
  })).max(maxRows)
});
const accountInput = z.object({ password: z.string().min(1).max(300), budgetPassword: z.string().max(300).optional(), budgetId: z.string().min(1).max(120).optional() });
async function importRoutes(app) {
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: maxFileBytes }, (_request, body, done) => done(null, body));
  app.get("/organizations/:org/imports", (request) => inWorkspace(request, "read", (tx, org) => rows(tx, sql`
    SELECT id,filename,state,version,error,created_at,jsonb_array_length(statement->'lines') AS count
    FROM imports WHERE org_id=${org} ORDER BY created_at DESC LIMIT 100`)));
  app.get("/organizations/:org/imports/:id", (request) => inWorkspace(request, "read", async (tx, org) => {
    const id = identifier(request.params.id);
    const item = await one(tx, sql`SELECT * FROM imports WHERE org_id=${org} AND id=${id}`);
    if (!item) throw new HttpError(404, "Import was not found.");
    return item;
  }));
  app.post("/organizations/:org/imports", { bodyLimit: maxFileBytes }, async (request, reply) => {
    const input = z.object({
      filename: z.string().trim().min(1).max(255).regex(/\.(pdf|csv|ofx|qfx)$/i),
      currency: z.string().optional(),
      account: z.string().optional(),
      dateOrder: z.enum(["mdy", "dmy"]).optional()
    }).parse(request.query);
    const options = optionsSchema.parse(input);
    if (!Buffer.isBuffer(request.body) || !request.body.length) throw new HttpError(400, "Choose a supported statement file.");
    const bytes = request.body;
    const id = crypto.randomUUID();
    let saved;
    try {
      const result = await inWorkspace(request, "write", async (tx, org, user) => {
        if (!(await planFor(tx, org)).limits.storage) throw new HttpError(402, "Shared uploads require Standard or Premium.");
        await addUsage(tx, org, "imports");
        const destination = statementPath(org, id);
        await mkdir(join(storage, org), { recursive: true, mode: 448 });
        await writeFile(destination, bytes, { flag: "wx", mode: 384 });
        saved = destination;
        await tx.execute(sql`INSERT INTO imports(org_id,id,owner_id,filename,options)
          VALUES (${org},${id},${user.id},${input.filename},${JSON.stringify(options)}::jsonb)`);
        await tx.execute(sql`INSERT INTO work_queue(org_id,import_id,kind) VALUES (${org},${id},'parse')`);
        await audit(tx, org, user.id, "statement.uploaded", id);
        return { id };
      });
      return reply.code(202).send(result);
    } catch (error) {
      if (saved) await unlink(saved).catch(() => void 0);
      throw error;
    }
  });
  app.patch("/organizations/:org/imports/:id", { bodyLimit: 16 * 1024 * 1024 }, (request) => inWorkspace(request, "write", async (tx, org, user) => {
    const id = identifier(request.params.id);
    const body = editSchema.parse(request.body);
    const job = await one(tx, sql`SELECT * FROM imports WHERE org_id=${org} AND id=${id} FOR UPDATE`);
    if (!job) throw new HttpError(404, "Import was not found.");
    if (!job.statement || job.state !== "REVIEW_REQUIRED" || job.version !== body.version) throw new HttpError(409, "Review has changed. Reload before applying your edits.");
    const changes = new Map(body.lines.map((line) => [line.id, line]));
    const updated = job.statement.lines.map((line) => {
      const change = changes.get(line.id);
      return change ? {
        ...line,
        date: change.date,
        description: change.description,
        amount: change.amount,
        category: change.category,
        excluded: line.duplicate === "exact" || change.excluded,
        duplicateConfirmed: change.duplicateConfirmed
      } : line;
    });
    const lines = flagLines(updated, await history(tx, org)).map((line) => line.transfer ? { ...line, transfer: { ...line.transfer, confirmed: changes.get(line.id)?.transferConfirmed ?? line.transfer.confirmed } } : line);
    const statement = {
      ...job.statement,
      lines,
      balanceConfirmed: body.balanceConfirmed ?? job.statement.balanceConfirmed,
      opening: body.opening === void 0 ? job.statement.opening : body.opening ?? void 0,
      closing: body.closing === void 0 ? job.statement.closing : body.closing ?? void 0
    };
    await tx.execute(sql`UPDATE imports SET statement=${JSON.stringify(statement)}::jsonb,version=version+1,updated_at=now() WHERE org_id=${org} AND id=${id}`);
    await audit(tx, org, user.id, "statement.edited", id);
    return { ...job, statement, version: job.version + 1 };
  }));
  app.post("/organizations/:org/imports/:id/action", (request) => {
    const body = z.object({
      action: z.enum(["approve", "reopen", "commit", "retry", "cancel"]),
      version: z.number().int().positive(),
      connection: z.uuid().optional(),
      mapping: actualMapping.optional()
    }).parse(request.body);
    return inWorkspace(request, body.action === "cancel" ? "write" : "approve", async (tx, org, user) => {
      const id = identifier(request.params.id);
      const job = await one(tx, sql`SELECT * FROM imports WHERE org_id=${org} AND id=${id} FOR UPDATE`);
      if (!job) throw new HttpError(404, "Import was not found.");
      if (job.version !== body.version) throw new HttpError(409, "Review has changed. Reload before applying this action.");
      const next = {
        approve: "APPROVED",
        reopen: "REVIEW_REQUIRED",
        commit: "IMPORTING",
        cancel: "CANCELLED",
        retry: job.connection_id ? "IMPORTING" : "VALIDATING"
      }[body.action];
      if (body.action === "approve") {
        if (!job.statement) throw new HttpError(409, "Statement has not been prepared.");
        try {
          approvedLines(job.statement);
        } catch (error) {
          throw new HttpError(422, error.message);
        }
      }
      if (body.action === "commit") {
        if (!body.connection || !job.statement || !job.statement.lines.some((line) => !line.excluded)) throw new HttpError(422, "Select an Actual Budget connection and review the statement.");
        if (!(await planFor(tx, org)).limits.storage) throw new HttpError(402, "Shared commits require Standard or Premium.");
        const connection = await one(tx, sql`SELECT id FROM connections WHERE org_id=${org} AND id=${body.connection}`);
        if (!connection) throw new HttpError(404, "Actual Budget connection was not found.");
        await tx.execute(sql`UPDATE imports SET connection_id=${body.connection},config=${JSON.stringify(body.mapping ?? {})}::jsonb
          WHERE org_id=${org} AND id=${id}`);
      }
      try {
        transition(job.state, next);
      } catch (error) {
        throw new HttpError(409, error.message);
      }
      await move(tx, org, id, job.state, next);
      if (next === "IMPORTING" || next === "VALIDATING") {
        if (!(await planFor(tx, org)).limits.storage) throw new HttpError(402, "Shared imports require Standard or Premium.");
        const kind = next === "IMPORTING" ? "commit" : "parse";
        await tx.execute(sql`INSERT INTO work_queue(org_id,import_id,kind) VALUES (${org},${id},${kind}) ON CONFLICT DO NOTHING`);
      }
      await audit(tx, org, user.id, "import." + body.action, id);
      return { state: next };
    });
  });
  app.get("/organizations/:org/transactions", (request) => inWorkspace(request, "read", (tx, org) => {
    const { offset } = z.object({ offset: z.coerce.number().int().nonnegative().max(1e6).default(0) }).parse(request.query);
    return rows(tx, sql`SELECT line FROM imports CROSS JOIN LATERAL jsonb_array_elements(statement->'lines') line
      WHERE org_id=${org} AND state='IMPORTED' AND line->>'excluded'='false'
      ORDER BY line->>'date' DESC, line->>'id' LIMIT 100 OFFSET ${offset}`);
  }));
  app.get("/organizations/:org/connections", (request) => inWorkspace(request, "read", (tx, org) => rows(tx, sql`SELECT id,label,budget_id,currency,accounts,categories FROM connections WHERE org_id=${org} ORDER BY label`)));
  app.post("/organizations/:org/connections/discover", (request) => inWorkspace(request, "connections", async () => {
    const options = accountInput.parse(request.body);
    if (!actualUrl) throw new HttpError(503, "This instance has no configured local Actual Budget server.");
    try {
      return await actualProcess({ action: "inspect", options: { ...options, url: actualUrl } });
    } catch {
      throw new HttpError(422, "Could not connect to Actual Budget. Check the server password and budget details.");
    }
  }));
  app.post("/organizations/:org/connections", (request) => inWorkspace(request, "connections", async (tx, org, user) => {
    const input = accountInput.extend({ budgetId: z.string().min(1).max(120), label: z.string().trim().min(1).max(100), currency: currencyCode }).parse(request.body);
    if (!actualUrl) throw new HttpError(503, "This instance has no configured local Actual Budget server.");
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"connections:" + org}))`);
    const { limits } = await planFor(tx, org);
    const count = await one(tx, sql`SELECT count(*)::integer AS total FROM connections WHERE org_id=${org}`);
    if (count.total >= limits.connections) throw new HttpError(402, "This workspace has reached its connection limit.");
    let info;
    try {
      info = await actualProcess({ action: "inspect", options: { ...input, url: actualUrl } });
    } catch {
      throw new HttpError(422, "Could not open this budget. Check the server and encryption passwords.");
    }
    const secret = seal({ password: input.password, budgetPassword: input.budgetPassword });
    const item = await one(tx, sql`
      INSERT INTO connections(org_id,label,budget_id,accounts,categories,currency,secret)
      VALUES (${org},${input.label},${input.budgetId},${JSON.stringify(info.accounts)}::jsonb,${JSON.stringify(info.categories)}::jsonb,${input.currency},${secret}) RETURNING id`);
    await audit(tx, org, user.id, "actual.connected", item.id);
    return item;
  }));
  app.delete("/organizations/:org/connections/:id", (request) => inWorkspace(request, "connections", async (tx, org, user) => {
    const id = identifier(request.params.id);
    const referenced = await one(tx, sql`SELECT id FROM imports WHERE org_id=${org} AND connection_id=${id} LIMIT 1`);
    if (referenced) throw new HttpError(409, "This connection is part of your import history.");
    await tx.execute(sql`DELETE FROM connections WHERE org_id=${org} AND id=${id}`);
    await audit(tx, org, user.id, "actual.disconnected", id);
    return { removed: true };
  }));
}
export {
  unseal as A,
  actualProcess as B,
  move as C,
  history as D,
  HttpError as H,
  audit as a,
  inWorkspace as b,
  createWorkspace as c,
  local as d,
  identifier as e,
  emailSchema as f,
  addUsage as g,
  hashToken as h,
  identity as i,
  verifyOrigin as j,
  authInput as k,
  limitMembers as l,
  issueSession as m,
  login as n,
  cookieName as o,
  planFor as p,
  myWorkspaces as q,
  register as r,
  sessionKey as s,
  token as t,
  importRoutes as u,
  validateConfig as v,
  seedDemo as w,
  port as x,
  statementPath as y,
  actualUrl as z
};
