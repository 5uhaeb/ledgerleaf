import { readFile } from 'node:fs/promises';
import { optionsSchema, parseStatement, StatementError } from '../../../packages/core/src/ledger';
import { extractText } from '../../../packages/core/src/pdf';

if (!process.send) throw new Error('The extraction process requires an IPC channel.');
let finished = false;
process.once('disconnect', () => {
  if (!finished) process.exit(1);
});

process.once('message', (message: { filename: string; path: string; options: unknown }) => {
  const send = (result: object) => {
    finished = true;
    process.send?.(result, () => process.disconnect?.());
  };
  void (async () => {
    const bytes = new Uint8Array(await readFile(message.path));
    return parseStatement(message.filename, bytes, optionsSchema.parse(message.options),
      async (data) => extractText(data, await import('pdfjs-dist/legacy/build/pdf.mjs')));
  })().then((value) => send({ value }), (error: unknown) => {
    if (error instanceof StatementError) send({ statementError: { message: error.message, headers: error.headers } });
    else send({ error: 'Statement extraction did not complete.' });
  });
});
