import Dexie, { type EntityTable } from 'dexie';
import { actualReceipt, type Receipt } from '../../../packages/core/src/receipt';
import type { Line, ParseOptions, State, Statement } from '../../../packages/core/src/ledger';
import type { Plan, Role } from '../../../packages/core/src/plans';

export type Workspace = { id: string; name: string; role: Role; personal: boolean; offline_allowed: boolean; join_code?: string };
export type Me = { id: string; name: string; email: string; emailVerified?: boolean; csrf?: string; expires: string; local: boolean; workspaces: Workspace[] };
export type Draft = { key: string; scope: string; created: string; statement: Statement; state: 'REVIEW_REQUIRED' | 'APPROVED' | 'IMPORTED'; receipt?: Receipt };
export type Summary = { id: string; filename: string; state: State; version: number; created_at: string; error?: string; count?: number };
export type Job = Summary & { statement: Statement | null; receipt: Receipt | null; options?: { mappingHeaders?: string[] } };
export type Connection = { id: string; label: string; budget_id: string; currency: string; accounts: Array<{ id: string; name: string }>; categories: Array<{ id: string; name: string }> };
export type Billing = { subscription: { effective: Plan; plan: Plan; status: string }; usage: Array<{ meter: string; count: number }>; provider: string };
const db = new Dexie('ledgerleaf-private') as Dexie & { drafts: EntityTable<Draft, 'key'> };
db.version(1).stores({ drafts: 'key, scope, created' });
export const scopeKey = (user: string, org: string) => user + '/' + org;
export const draftList = (scope: string) => db.drafts.where('scope').equals(scope).reverse().sortBy('created');
export const putDraft = (draft: Draft) => db.drafts.put(draft);
export const deleteDraft = (key: string) => db.drafts.delete(key);
export const clearPrivate = (user: string) => db.drafts.where('scope').startsWith(user + '/').delete();
export const clearScope = (scope: string) => db.drafts.where('scope').equals(scope).delete();
export const importHistory = (drafts: Draft[]): Line[] => drafts.filter((draft) => draft.state === 'IMPORTED').flatMap((draft) => draft.statement.lines);

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export async function api<T>(path: string, options: { method?: string; csrf?: string; body?: unknown } = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const binary = options.body instanceof Blob;
  const response = await fetch('/api/v1' + path, { method, credentials: 'same-origin',
    headers: { ...(options.body !== undefined ? { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' } : {}),
      ...(options.csrf ? { 'X-CSRF-Token': options.csrf } : {}) },
    body: binary ? options.body as Blob : options.body !== undefined ? JSON.stringify(options.body) : undefined });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, data.error ?? 'LedgerLeaf could not complete the request.');
  return data as T;
}

export function browserParse(file: File, options: ParseOptions) {
  return new Promise<{ statement?: Statement; error?: string; headers?: string[] }>((resolve, reject) => {
    const worker = new Worker(new URL('./parser.worker.ts', import.meta.url), { type: 'module' });
    const timeout = window.setTimeout(() => { worker.terminate(); reject(new Error('Processing took too long. Try a smaller statement.')); }, 60_000);
    worker.onmessage = ({ data }) => {
      if (data.type !== 'ledgerleaf:result') return;
      window.clearTimeout(timeout); worker.terminate(); resolve(data);
    };
    worker.onerror = () => { window.clearTimeout(timeout); worker.terminate(); reject(new Error('The statement worker could not read this file.')); };
    worker.postMessage({ file, options });
  });
}

export function download(filename: string, content: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(content, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url; link.download = filename; link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export async function readReceipt(file: File) {
  if (file.size > 10_000) throw new Error('Choose a LedgerLeaf connector receipt.');
  return actualReceipt.parse(JSON.parse(await file.text()));
}
