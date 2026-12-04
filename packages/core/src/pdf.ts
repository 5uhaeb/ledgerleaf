import { maxFileBytes, StatementError } from './ledger';

export async function extractText(bytes: Uint8Array<ArrayBuffer>, library: typeof import('pdfjs-dist')) {
  const task = library.getDocument({ data: bytes, isEvalSupported: false, useSystemFonts: false, stopAtErrors: true });
  try {
    const document = await task.promise;
    if (document.numPages > 250) throw new StatementError('Use a PDF with no more than 250 pages.');
    const pages: string[] = [];
    let total = 0;
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number);
      const contents = await page.getTextContent();
      const rows = new Map<number, Array<{ x: number; text: string }>>();
      for (const item of contents.items) {
        if (!('str' in item)) continue;
        total += item.str.length + 1;
        if (total > maxFileBytes) throw new StatementError('The PDF’s text layer is too large to review safely.');
        const y = Math.round(item.transform[5]);
        const row = rows.get(y) ?? [];
        row.push({ x: item.transform[4], text: item.str });
        rows.set(y, row);
      }
      pages.push([...rows.entries()].sort(([a], [b]) => b - a)
        .map(([, row]) => row.sort((a, b) => a.x - b.x).map((item) => item.text).join(' ').trim()).join('\n'));
      page.cleanup();
    }
    return pages.join('\n');
  } finally {
    await task.destroy();
  }
}
