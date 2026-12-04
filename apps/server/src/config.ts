import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';

export const local = (process.env.LEDGER_MODE ?? 'local') === 'local';
export const port = Number(process.env.PORT ?? 4310);
export const origin = new URL(process.env.APP_ORIGIN ?? 'http://localhost:4173').origin;
export const storage = resolve(process.env.LEDGER_STORAGE ?? '.runtime/statements');
export const sessionKey = process.env.SESSION_KEY;
const connectionKey = process.env.CONNECTION_KEY || undefined;
export const actualUrl = process.env.LOCAL_ACTUAL_URL;
const originPort = new URL(origin).port || '80';
export const cookieName = local
  ? originPort === '4173' ? 'ledgerleaf_session' : 'ledgerleaf_session_' + originPort
  : '__Host-ledgerleaf_session';

export function validateConfig() {
  if (!['local', 'production', 'staging'].includes(process.env.LEDGER_MODE ?? 'local')) throw new Error('Unknown LEDGER_MODE.');
  if (!sessionKey || sessionKey.length < 32 || !process.env.DATABASE_URL) throw new Error('Set DATABASE_URL and a SESSION_KEY of at least 32 characters.');
  if (connectionKey && (!/^[A-Za-z0-9_-]{43}$/.test(connectionKey) || Buffer.from(connectionKey, 'base64url').toString('base64url') !== connectionKey)) {
    throw new Error('CONNECTION_KEY must be 32 random bytes encoded as unpadded base64url.');
  }
  if (local && ['production', 'staging'].includes(process.env.NODE_ENV ?? '')) throw new Error('Local identity and adapters are disabled outside development.');
  if (!local && (actualUrl || process.env.SEED_DEMO === '1' || !origin.startsWith('https://'))) throw new Error('Staging and production require HTTPS and production providers.');
  if (!local) throw new Error('This build has local adapters only. Production mode requires live provider configuration and verification.');
}

const legacyKey = () => createHash('sha256').update('ledgerleaf:connections:' + sessionKey).digest();
const credentialKey = () => Buffer.from(connectionKey!, 'base64url');
export function seal(value: object) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', connectionKey ? credentialKey() : legacyKey(), nonce);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  const encrypted = [nonce, cipher.getAuthTag(), data].map((item) => item.toString('base64url')).join('.');
  return connectionKey ? 'v2.' + encrypted : encrypted;
}
export function unseal<T>(value: string): T {
  const versioned = value.startsWith('v2.');
  if (versioned && !connectionKey) throw new Error('The configured connection encryption key is required.');
  const [nonce, tag, data] = (versioned ? value.slice(3) : value).split('.').map((item) => Buffer.from(item, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', versioned ? credentialKey() : legacyKey(), nonce);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')) as T;
}
