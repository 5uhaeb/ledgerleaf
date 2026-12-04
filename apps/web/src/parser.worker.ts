import { parseStatement, StatementError, type ParseOptions } from '../../../packages/core/src/ledger';
import { extractText } from '../../../packages/core/src/pdf';

self.onmessage = async ({ data }: MessageEvent<{ file: File; options: ParseOptions }>) => {
  try {
    const statement = await parseStatement(data.file.name, new Uint8Array(await data.file.arrayBuffer()), data.options, async (bytes) => {
      const [library, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]);
      const port = new Worker(worker.default, { type: 'module' });
      library.GlobalWorkerOptions.workerPort = port;
      try { return await extractText(bytes, library); }
      finally { port.terminate(); }
    });
    self.postMessage({ type: 'ledgerleaf:result', statement });
  } catch (error) {
    self.postMessage({ type: 'ledgerleaf:result', error: (error as Error).message, headers: error instanceof StatementError ? error.headers : undefined });
  }
};
