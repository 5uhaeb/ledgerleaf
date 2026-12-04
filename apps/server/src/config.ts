import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';

export const local = (process.env.LEDGER_MODE ?? 'local') === 'local';
export const port = Number(process.env.PORT ?? 4310);
export const origin = new URL(process.env.APP_ORIGIN ?? 'http://localhost:4173').origin;
export const storage = resolve(process.env.LEDGER_STORAGE ?? '.runtime/statements');
export const sessionKey = process.env.SESSION_KEY;
export const actualUrl = process.env.LOCAL_ACTUAL_URL;
const originPort = new URL(origin).port || '80';
export const cookieName = local
  ? originPort === '4173' ? 'ledgerleaf_session' : 'ledgerleaf_session_' + originPort
  : '__Host-ledgerleaf_session';

export function validateConfig() {
  if (!['local', 'production', 'staging'].includes(process.env.LEDGER_MODE ?? 'local')) throw new Error('Unknown LEDGER_MODE.');
  if (!sessionKey || sessionKey.length < 32 || !process.env.DATABASE_URL) throw new Error('Set DATABASE_URL and a SESSION_KEY of at least 32 characters.');
  if (local && ['production', 'staging'].includes(process.env.NODE_ENV ?? '')) throw new Error('Local identity and adapters are disabled outside development.');
  if (!local && (actualUrl || process.env.SEED_DEMO === '1' || !origin.startsWith('https://'))) throw new Error('Staging and production require HTTPS and production providers.');
  if (!local) throw new Error('This build has local adapters only. Production mode requires live provider configuration and verification.');
}

const key = () => createHash('sha256').update('ledgerleaf:connections:' + sessionKey).digest();
export function seal(value: object) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), nonce);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return [nonce, cipher.getAuthTag(), data].map((item) => item.toString('base64url')).join('.');
}
export function unseal<T>(value: string): T {
  const [nonce, tag, data] = value.split('.').map((item) => Buffer.from(item, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', key(), nonce);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')) as T;
}
