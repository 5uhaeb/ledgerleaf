import { fork } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import type { ActualRequest, inspectActual } from '../../../packages/core/src/actual';
import type { Receipt } from '../../../packages/core/src/receipt';

export function actualProcess(input: Extract<ActualRequest, { action: 'inspect' }>): ReturnType<typeof inspectActual>;
export function actualProcess(input: Extract<ActualRequest, { action: 'import' }>): Promise<Receipt>;
export function actualProcess(input: ActualRequest) {
  const source = import.meta.url.endsWith('.ts');
  const file = source ? new URL('../../connector/cli.ts', import.meta.url) : new URL('./cli.js', pathToFileURL(process.argv[1]));
  return new Promise<unknown>((resolve, reject) => {
    const child = fork(file, ['ipc'], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: source ? ['--import', 'tsx'] : [],
      signal: AbortSignal.timeout(input.action === 'inspect' ? 18_000 : 105_000) });
    child.once('error', () => reject(new Error('The Actual connector stopped or timed out.')));
    child.once('exit', () => reject(new Error('The Actual connector ended before it verified the operation.')));
    child.once('message', (message: { value?: unknown; error?: string }) => {
      if (message.error) reject(new Error(message.error));
      else resolve(message.value);
    });
    child.send(input);
  });
}
