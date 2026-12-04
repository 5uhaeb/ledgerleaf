import { fork } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import type { ActualRequest, inspectActual } from '../../../packages/core/src/actual';
import { StatementError, type Statement } from '../../../packages/core/src/ledger';
import type { Receipt } from '../../../packages/core/src/receipt';

function runChild<T>(module: URL, args: string[], input: object, timeout: number, interruption?: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const timer = AbortSignal.timeout(timeout);
    const signal = interruption ? AbortSignal.any([timer, interruption]) : timer;
    signal.throwIfAborted();
    const execArgv = module.pathname.endsWith('.ts') ? ['--max-old-space-size=384', '--import', 'tsx'] : ['--max-old-space-size=384'];
    const child = fork(module, args, { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv, signal });
    child.once('error', (error) => { if (error.name !== 'AbortError') reject(new Error('The child process could not be started.')); });
    child.once('exit', () => reject(new Error('The child process stopped before it verified the operation.')));
    child.once('message', (message: { value?: T; error?: string; statementError?: { message: string; headers?: string[] } }) => {
      if (message.statementError) reject(new StatementError(message.statementError.message, message.statementError.headers));
      else if (message.error || message.value === undefined) reject(new Error(message.error ?? 'The child process returned no result.'));
      else resolve(message.value);
    });
    child.send(input, (error) => { if (error && !signal.aborted) child.kill(); });
  });
}

export function actualProcess(input: Extract<ActualRequest, { action: 'inspect' }>): ReturnType<typeof inspectActual>;
export function actualProcess(input: Extract<ActualRequest, { action: 'import' }>, interruption?: AbortSignal): Promise<Receipt>;
export function actualProcess(input: ActualRequest, interruption?: AbortSignal) {
  const source = import.meta.url.endsWith('.ts');
  const file = source ? new URL('../../connector/cli.ts', import.meta.url) : new URL('./cli.js', pathToFileURL(process.argv[1]));
  return runChild(file, ['ipc'], input, input.action === 'inspect' ? 18_000 : 105_000, interruption);
}

export function extractProcess(filename: string, path: string, options: unknown) {
  const file = import.meta.url.endsWith('.ts') ? new URL('./extract.ts', import.meta.url) : new URL('./extract.js', pathToFileURL(process.argv[1]));
  return runChild<Statement>(file, [], { filename, path, options }, 45_000);
}
