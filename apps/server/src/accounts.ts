import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import { can, plans, type Meter, type Permission, type Plan, type Role } from '../../../packages/core/src/plans';
import { cookieName, local, origin, sessionKey } from './config';
import { db, one, rows, scope, type Tx } from './db';

export class HttpError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}
export const identifier = (value: unknown) => z.uuid().parse(value);
export const emailSchema = z.email().trim().toLowerCase().max(254);
export const authInput = z.object({ email: emailSchema, password: z.string().min(10).max(128) });
const scryptAsync = promisify(scrypt);
const jwtKey = () => new TextEncoder().encode(sessionKey);
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export const token = () => randomBytes(32).toString('base64url');
const lifetime = 12 * 60 * 60;
type User = { id: string; email: string; name: string };
export type Identity = User & { sid: string; csrf: string; provider: string; expires_at: Date; email_verified: boolean };
export type Workspace = { id: string; name: string; role: Role; personal: boolean; offline_allowed: boolean; join_code: string };

async function passwordHash(password: string, salt = token()) {
  const derived = await scryptAsync(password, salt, 48) as Buffer;
  return salt + ':' + derived.toString('hex');
}

export async function createWorkspace(tx: Tx, user: string, name: string, personal: boolean, plan: Plan = 'free') {
  const id = randomUUID();
  await scope(tx, id, user);
  const workspace = await one<{ id: string; join_code: string }>(tx, sql`
    INSERT INTO organizations(id,name,personal) VALUES (${id},${name},${personal}) RETURNING id,join_code`);
  if (!personal) await tx.execute(sql`INSERT INTO workspace_directory(code,org_id) VALUES (${workspace.join_code},${id})`);
  await tx.execute(sql`INSERT INTO memberships(org_id,user_id,role,status) VALUES (${id},${user},'owner','active')`);
  await tx.execute(sql`INSERT INTO subscriptions(org_id,plan) VALUES (${id},${plan})`);
  await audit(tx, id, user, 'workspace.created', id);
  return id;
}

export async function register(name: string, email: string, password: string) {
  const hashed = await passwordHash(password);
  return db.transaction(async (tx) => {
    const user = await one<User>(tx, sql`
      INSERT INTO users(email,name,password) VALUES (${email},${name},${hashed})
      ON CONFLICT(email) DO NOTHING RETURNING id,email,name`);
    if (!user) throw new HttpError(409, 'This email already has an account.');
    await createWorkspace(tx, user.id, name + '’s workspace', true);
    return { ...user, credential: hashed };
  });
}

export async function login(email: string, password: string) {
  const user = await one<User & { password: string | null; suspended: boolean }>(db, sql`SELECT id,email,name,password,suspended FROM users WHERE email=${email}`);
  const expected = user?.password ?? 'ledgerleaf-development:' + '0'.repeat(96);
  const actual = await passwordHash(password, expected.split(':')[0]);
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(actual)) || !user || user.suspended || !user.password) {
    throw new HttpError(401, 'Email or password is incorrect.');
  }
  return { id: user.id, name: user.name, email: user.email, credential: user.password };
}

export async function captureMail(email: string, purpose: 'verify' | 'reset' | 'invite', path: string, code: string) {
  if (!local) throw new Error('The development mailbox is unavailable.');
  const directory = resolve(process.env.LEDGER_MAIL_DIR ?? '.runtime/mail');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const link = new URL(path, origin);
  link.hash = new URLSearchParams({ code }).toString();
  await writeFile(resolve(directory, randomUUID() + '.json'), JSON.stringify({ email, purpose, link: link.href, createdAt: new Date().toISOString() }),
    { flag: 'wx', mode: 0o600 });
}

export async function sendAccountLink(email: string, purpose: 'verify' | 'reset') {
  await db.transaction(async (tx) => {
    const user = await one<{ id: string }>(tx, sql`
      SELECT id FROM users WHERE email=${email} AND NOT suspended AND password IS NOT NULL
      AND (${purpose}='reset' OR email_verified_at IS NULL) FOR UPDATE`);
    if (!user) return;
    const code = token();
    const saved = await one(tx, sql`
      INSERT INTO account_tokens(user_id,purpose,token_hash,expires_at)
      VALUES (${user.id},${purpose},${hashToken(code)},now()+interval '30 minutes')
      ON CONFLICT (user_id,purpose) DO UPDATE SET token_hash=excluded.token_hash,expires_at=excluded.expires_at,created_at=now()
      WHERE account_tokens.created_at<=now()-interval '1 minute' RETURNING user_id`);
    if (saved) await captureMail(email, purpose, purpose === 'verify' ? '/verify-email' : '/reset-password', code);
  });
}

export async function useAccountLink(code: string, password?: string) {
  const purpose = password === undefined ? 'verify' : 'reset';
  const credential = password === undefined ? undefined : await passwordHash(password);
  const hash = hashToken(code);
  await db.transaction(async (tx) => {
    const user = await one<{ id: string }>(tx, sql`
      SELECT u.id FROM users u JOIN account_tokens t ON t.user_id=u.id
      WHERE t.token_hash=${hash} AND t.purpose=${purpose} AND NOT u.suspended FOR UPDATE OF u`);
    const used = user && await one(tx, sql`
      DELETE FROM account_tokens WHERE user_id=${user.id} AND token_hash=${hash} AND purpose=${purpose}
      AND expires_at>clock_timestamp() RETURNING user_id`);
    if (!user || !used) throw new HttpError(400, 'This link is invalid, expired, or already used.');
    if (credential) {
      await tx.execute(sql`UPDATE users SET password=${credential} WHERE id=${user.id}`);
      await tx.execute(sql`DELETE FROM sessions WHERE user_id=${user.id}`);
    } else {
      await tx.execute(sql`UPDATE users SET email_verified_at=now() WHERE id=${user.id}`);
    }
  });
}

export async function issueSession(reply: FastifyReply, user: User & { credential: string }, provider = 'local') {
  const sid = randomUUID(), csrf = token();
  const expires = Math.floor(Date.now() / 1000) + lifetime;
  const saved = await one(db, sql`INSERT INTO sessions(id,user_id,csrf,provider,expires_at)
    SELECT ${sid},id,${csrf},${provider},to_timestamp(${expires}) FROM users
    WHERE id=${user.id} AND password=${user.credential} AND NOT suspended FOR SHARE RETURNING id`);
  if (!saved) throw new HttpError(401, 'Your credentials changed. Sign in again.');
  const signed = await new SignJWT({ sid }).setProtectedHeader({ alg: 'HS256' }).setSubject(user.id)
    .setIssuer('ledgerleaf').setAudience('ledgerleaf-web').setIssuedAt().setExpirationTime(expires).sign(jwtKey());
  reply.setCookie(cookieName, signed, { httpOnly: true, sameSite: 'lax', secure: !local, path: '/', maxAge: lifetime });
}

export function verifyOrigin(request: FastifyRequest) {
  if (request.headers.origin !== origin) throw new HttpError(403, 'This request must originate from LedgerLeaf.');
}

const signedSessions = new WeakMap<FastifyRequest, Promise<{ sid: string; user: string } | undefined>>();
function signedSession(request: FastifyRequest) {
  const cached = signedSessions.get(request);
  if (cached) return cached;
  const signed = request.cookies[cookieName];
  const verification = signed ? jwtVerify(signed, jwtKey(), { algorithms: ['HS256'], issuer: 'ledgerleaf', audience: 'ledgerleaf-web' })
    .then(({ payload }) => ({ sid: identifier(payload.sid), user: identifier(payload.sub) })).catch(() => undefined) : Promise.resolve(undefined);
  signedSessions.set(request, verification);
  return verification;
}

export async function rateKey(request: FastifyRequest) {
  const session = await signedSession(request);
  if (session) return 'user:' + session.user;
  const email = typeof (request.body as { email?: unknown } | undefined)?.email === 'string'
    ? (request.body as { email: string }).email.trim().toLowerCase() : '';
  return email ? `ip:${request.ip}:${email}` : 'ip:' + request.ip;
}

export async function identity(request: FastifyRequest, mutate = false) {
  if (!request.cookies[cookieName]) throw new HttpError(401, 'Sign in to continue.');
  const session = await signedSession(request);
  if (!session) throw new HttpError(401, 'Your session expired. Sign in again.');
  const { sid, user } = session;
  const account = await one<Identity>(db, sql`
    SELECT u.id,u.name,u.email,(u.email_verified_at IS NOT NULL) AS email_verified,s.id AS sid,s.csrf,s.provider,s.expires_at
    FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.id=${sid} AND u.id=${user} AND s.expires_at>now() AND NOT u.suspended`);
  if (!account) throw new HttpError(401, 'Your session expired or was revoked.');
  if (mutate) {
    verifyOrigin(request);
    if (request.headers['x-csrf-token'] !== account.csrf) throw new HttpError(403, 'Refresh the page to renew the request token.');
  }
  return account;
}

export async function myWorkspaces(user: string) {
  return db.transaction(async (tx) => {
    await scope(tx, undefined, user);
    return rows<Workspace>(tx, sql`
      SELECT o.id,o.name,o.personal,o.offline_allowed,m.role,CASE WHEN m.role IN ('owner','admin') THEN o.join_code END AS join_code
      FROM memberships m JOIN organizations o ON o.id=m.org_id
      WHERE m.user_id=${user} AND m.status='active' ORDER BY o.personal DESC,o.created_at,o.id`);
  });
}

export async function inWorkspace<T>(request: FastifyRequest, permission: Permission,
  execute: (tx: Tx, org: string, user: Identity, role: Role) => Promise<T>): Promise<T> {
  const user = await identity(request, !['GET', 'HEAD'].includes(request.method));
  const org = identifier((request.params as { org: string }).org);
  return db.transaction(async (tx) => {
    await scope(tx, undefined, user.id);
    const membership = sql`SELECT role FROM memberships WHERE org_id=${org} AND user_id=${user.id} AND status='active'`;
    const found = await one<{ role: Role }>(tx, membership);
    if (!found || !can(found.role, permission)) throw new HttpError(403, 'Your workspace role does not permit this action.');
    await scope(tx, org, user.id);
    const member = await one<{ role: Role }>(tx, sql`${membership} FOR SHARE`);
    if (!member || !can(member.role, permission)) throw new HttpError(403, 'Your workspace role does not permit this action.');
    return execute(tx, org, user, member.role);
  });
}

export async function planFor(tx: Tx, org: string) {
  const subscription = await one<{ plan: Plan; status: string; grace_until: string | null; entitled: boolean }>(tx, sql`
    SELECT plan,status,grace_until,(status='active' OR (status='grace' AND grace_until>now())) AS entitled
    FROM subscriptions WHERE org_id=${org}`);
  const effective = subscription?.entitled ? subscription.plan : 'free';
  return { plan: subscription?.plan, status: subscription?.status, grace_until: subscription?.grace_until, effective, limits: plans[effective] };
}

export async function addUsage(tx: Tx, org: string, meter: Meter, quantity = 1) {
  const { limits } = await planFor(tx, org);
  if (quantity > limits[meter]) throw new HttpError(402, 'Your workspace plan does not include this operation.');
  const usage = await one<{ count: number }>(tx, sql`
    INSERT INTO usage(org_id,period,meter,count) VALUES (${org},date_trunc('month',now() AT TIME ZONE 'UTC')::date,${meter},${quantity})
    ON CONFLICT(org_id,period,meter) DO UPDATE SET count=usage.count+excluded.count
    WHERE usage.count+excluded.count <= ${limits[meter]} RETURNING count`);
  if (!usage) throw new HttpError(402, 'Your workspace has reached this month’s usage limit.');
  return usage.count;
}

export async function limitMembers(tx: Tx, org: string) {
  const { limits } = await planFor(tx, org);
  const result = await one<{ count: number }>(tx, sql`SELECT count(*)::integer AS count FROM memberships WHERE org_id=${org} AND status='active'`);
  if (result.count >= limits.members) throw new HttpError(402, 'Upgrade your plan to add more members.');
}

export async function audit(tx: Tx, org: string, actor: string | null, action: string, resource?: string) {
  await tx.execute(sql`
    INSERT INTO audit_events(org_id,actor_id,action,resource) VALUES (${org},${actor},${action},${resource ?? null})`);
}

export async function seedDemo() {
  if (!local || process.env.SEED_DEMO !== '1') return;
  const seed = [
    ['free', 'Alex Morgan'], ['standard', 'Sam Rivera'], ['premium', 'Priya Shah'], ['admin', 'Jordan Lee'],
    ['reviewer', 'Riley Chen'], ['member', 'Casey Park'], ['viewer', 'Taylor Ellis'], ['isolated', 'Morgan Ross'],
  ];
  const hashed = await passwordHash(process.env.DEMO_PASSWORD ?? 'LedgerLeaf-demo-2026');
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('ledgerleaf:demo'))`);
    const users = new Map<string, User>();
    for (const [handle, name] of seed) {
      const email = handle + '@ledgerleaf.test';
      const existing = await one<User>(tx, sql`SELECT id,name,email FROM users WHERE email=${email}`);
      const user = existing ?? await one<User>(tx, sql`
        INSERT INTO users(name,email,password) VALUES (${name},${email},${hashed}) RETURNING id,name,email`);
      if (!existing) await createWorkspace(tx, user.id, name + '’s workspace', true);
      users.set(handle, user);
    }
    for (const [handle, name, plan] of [['standard', 'Studio North', 'standard'], ['premium', 'Fern & Co.', 'premium'], ['isolated', 'Juniper Studio', 'standard']] as const) {
      const user = users.get(handle)!;
      await scope(tx, undefined, user.id);
      const workspace = await one<{ id: string }>(tx, sql`SELECT id FROM organizations WHERE name=${name} AND NOT personal`);
      if (workspace) continue;
      const org = await createWorkspace(tx, user.id, name, false, plan);
      if (handle === 'premium') {
        for (const role of ['admin', 'reviewer', 'member', 'viewer']) {
          await tx.execute(sql`INSERT INTO memberships(org_id,user_id,role,status) VALUES (${org},${users.get(role)!.id},${role},'active')`);
        }
      }
    }
  });
}
