import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import staticFiles from '@fastify/static';
import { sql } from 'drizzle-orm';
import Fastify, { type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authInput, emailSchema, HttpError, identity, issueSession, login, myWorkspaces, rateKey, register, seedDemo, sendAccountLink, useAccountLink, verifyOrigin } from './accounts';
import { cookieName, local, port, validateConfig } from './config';
import { db, pool } from './db';
import { importRoutes } from './imports';
import { workspaceRoutes } from './workspaces';

validateConfig();
const app = Fastify({ logger: false, requestTimeout: 30_000, bodyLimit: 1024 * 1024 });
await app.register(cookie);
await app.register(helmet, { contentSecurityPolicy: { directives: {
  defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"],
  connectSrc: ["'self'"], imgSrc: ["'self'", 'data:'], workerSrc: ["'self'", 'blob:'],
  upgradeInsecureRequests: local ? null : [],
} }, hsts: !local });
app.setErrorHandler((error, request, reply) => {
  const code = error instanceof z.ZodError ? 400 : (error as { statusCode?: number }).statusCode ?? 500;
  const message = error instanceof z.ZodError ? error.issues[0]?.message : code >= 500 && !(error instanceof HttpError)
    ? 'LedgerLeaf could not complete the request.' : (error as Error).message;
  if (code >= 500 && !(error instanceof HttpError)) {
    const cause = (error as { cause?: { code?: string }; code?: string }).cause;
    console.error('Request failed', { request: request.id, path: request.routeOptions.url, code: cause?.code ?? (error as { code?: string }).code });
  }
  return reply.code(code).send({ error: message, requestId: request.id });
});
app.addHook('onSend', async (request, reply, payload) => {
  if (request.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
  return payload;
});
app.get('/healthz', () => ({ ok: true }));
app.get('/readyz', async () => { await db.execute(sql`SELECT 1 FROM users LIMIT 1`); return { ok: true }; });
await app.register(async (api) => {
  await api.register(rateLimit, { max: 180, timeWindow: '1 minute', keyGenerator: rateKey });
  const authRate = { config: { rateLimit: { max: 12, timeWindow: '1 minute', keyGenerator: (request: FastifyRequest) => {
    const email = typeof (request.body as { email?: unknown } | undefined)?.email === 'string'
      ? (request.body as { email: string }).email.trim().toLowerCase() : '';
    return email ? `${request.ip}:${email}` : request.ip;
  } } } };
  api.post('/auth/register', authRate, async (request, reply) => {
    verifyOrigin(request);
    const input = authInput.extend({ name: z.string().trim().min(2).max(80) }).parse(request.body);
    const user = await register(input.name, input.email, input.password);
    await issueSession(reply, user);
    return reply.code(201).send({ ok: true });
  });
  api.post('/auth/login', authRate, async (request, reply) => {
    verifyOrigin(request);
    const { email, password } = authInput.parse(request.body);
    await issueSession(reply, await login(email, password));
    return { ok: true };
  });
  api.post('/auth/forgot-password', authRate, async (request, reply) => {
    verifyOrigin(request);
    const { email } = z.object({ email: emailSchema }).parse(request.body);
    await sendAccountLink(email, 'reset');
    return reply.code(202).send({ ok: true });
  });
  const linkBody = z.object({ code: z.string().regex(/^[\w-]{43}$/) });
  api.post('/auth/reset-password', authRate, async (request) => {
    verifyOrigin(request);
    const { code, password } = linkBody.extend({ password: authInput.shape.password }).parse(request.body);
    await useAccountLink(code, password);
    return { ok: true };
  });
  api.post('/auth/send-verification', authRate, async (request, reply) => {
    const user = await identity(request, true);
    await sendAccountLink(user.email, 'verify');
    return reply.code(202).send({ ok: true });
  });
  api.post('/auth/verify-email', authRate, async (request) => {
    verifyOrigin(request);
    await useAccountLink(linkBody.parse(request.body).code);
    return { ok: true };
  });
  api.post('/auth/logout', async (request, reply) => {
    const user = await identity(request, true);
    await db.execute(sql`DELETE FROM sessions WHERE id=${user.sid} AND user_id=${user.id}`);
    reply.clearCookie(cookieName, { path: '/', secure: !local, sameSite: 'lax', httpOnly: true });
    return { ok: true };
  });
  api.post('/auth/revoke', async (request) => {
    const user = await identity(request, true);
    await db.execute(sql`DELETE FROM sessions WHERE user_id=${user.id} AND id<>${user.sid}`);
    return { ok: true };
  });
  api.get('/me', async (request) => {
    const user = await identity(request);
    return { id: user.id, name: user.name, email: user.email, emailVerified: user.email_verified, csrf: user.csrf, expires: user.expires_at,
      workspaces: await myWorkspaces(user.id), local };
  });
  await workspaceRoutes(api);
  await importRoutes(api);
}, { prefix: '/api/v1' });

const web = resolve(process.env.WEB_DIST ?? 'apps/web/dist');
if (existsSync(web)) {
  await app.register(staticFiles, { root: web, wildcard: false, setHeaders: (response, path) => {
    response.header('cache-control', path.includes('assets') ? 'public, max-age=31536000, immutable' : 'no-cache');
  } });
  app.setNotFoundHandler((request, reply) => {
    const pathname = request.url.split('?')[0];
    if (request.method === 'GET' && !pathname.startsWith('/api/') && !pathname.includes('.')) return reply.sendFile('index.html');
    return reply.code(404).send({ error: 'Page was not found.' });
  });
}
await seedDemo();
await app.listen({ port, host: process.env.LISTEN_HOST ?? '127.0.0.1' });
console.info(`LedgerLeaf API is listening on port ${port}.`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, async () => { await app.close(); await pool.end(); });
