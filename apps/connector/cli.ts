import { readFile, writeFile } from 'node:fs/promises';
import { actualMapping, connectorPackage, importActual, inspectActual, seedActual, type ActualRequest } from '../../packages/core/src/actual';

const [command, filename, mappingFile, receiptFile] = process.argv.slice(2);
const url = process.env.ACTUAL_URL ?? process.env.LOCAL_ACTUAL_URL ?? 'http://127.0.0.1:5006';
const password = process.env.ACTUAL_PASSWORD ?? (command === 'seed' ? 'LedgerLeaf-actual-demo' : '');
const budgetId = process.env.ACTUAL_BUDGET_ID;
try {
  if (command === 'ipc' && process.send) {
    let finished = false;
    process.once('disconnect', () => {
      if (!finished) process.exit(1);
    });
    const send = (message: object) => {
      finished = true;
      process.send?.(message, () => process.disconnect?.());
    };
    process.once('message', (message: ActualRequest) => {
      const result = message.action === 'inspect' ? inspectActual(message.options)
        : importActual(message.options, message.statement, message.mapping, message.currency, true);
      void result.then((value) => send({ value }), () => send({ error: 'Actual Budget could not complete the operation.' }));
    });
  } else {
    if (!password) throw new Error('Set ACTUAL_PASSWORD before using the connector.');
    const options = { url, password, budgetId, budgetPassword: process.env.ACTUAL_BUDGET_PASSWORD };
    if (command === 'seed') {
      console.log(JSON.stringify(await seedActual(url, password), null, 2));
    } else if (command === 'inspect') {
      console.log(JSON.stringify(await inspectActual(options), null, 2));
    } else if (['preview', 'commit'].includes(command) && filename && budgetId) {
      const { statement } = connectorPackage.parse(JSON.parse(await readFile(filename, 'utf8')));
      const mapping = mappingFile && mappingFile !== '-' ? actualMapping.parse(JSON.parse(await readFile(mappingFile, 'utf8'))) : {};
      const receipt = await importActual({ ...options, budgetId }, statement, mapping, process.env.ACTUAL_CURRENCY ?? 'USD', command === 'commit');
      if (receiptFile) await writeFile(receiptFile, JSON.stringify(receipt, null, 2), { mode: 0o600 });
      console.log(JSON.stringify(receipt, null, 2));
    } else {
      throw new Error('Use inspect, preview <package.json> [mapping.json|-], or commit <package.json> [mapping.json|-] [receipt.json].');
    }
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
