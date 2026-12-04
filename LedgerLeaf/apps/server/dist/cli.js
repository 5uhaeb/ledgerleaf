import { readFile, writeFile } from "node:fs/promises";
import { i as inspectActual, a as importActual, s as seedActual, c as connectorPackage, b as actualMapping } from "./assets/actual-CpStNieQ.js";
import "@actual-app/api";
import "node:crypto";
import "node:os";
import "node:path";
import "zod";
import "papaparse";
const [command, filename, mappingFile, receiptFile] = process.argv.slice(2);
const url = process.env.ACTUAL_URL ?? process.env.LOCAL_ACTUAL_URL ?? "http://127.0.0.1:5006";
const password = process.env.ACTUAL_PASSWORD ?? (command === "seed" ? "LedgerLeaf-actual-demo" : "");
const budgetId = process.env.ACTUAL_BUDGET_ID;
try {
  if (command === "ipc" && process.send) {
    process.once("message", (message) => {
      const result = message.action === "inspect" ? inspectActual(message.options) : importActual(message.options, message.statement, message.mapping, message.currency, true);
      void result.then(
        (value) => process.send?.({ value }, () => process.disconnect?.()),
        () => process.send?.({ error: "Actual Budget could not complete the operation." }, () => process.disconnect?.())
      );
    });
  } else {
    if (!password) throw new Error("Set ACTUAL_PASSWORD before using the connector.");
    const options = { url, password, budgetId, budgetPassword: process.env.ACTUAL_BUDGET_PASSWORD };
    if (command === "seed") {
      console.log(JSON.stringify(await seedActual(url, password), null, 2));
    } else if (command === "inspect") {
      console.log(JSON.stringify(await inspectActual(options), null, 2));
    } else if (["preview", "commit"].includes(command) && filename && budgetId) {
      const { statement } = connectorPackage.parse(JSON.parse(await readFile(filename, "utf8")));
      const mapping = mappingFile && mappingFile !== "-" ? actualMapping.parse(JSON.parse(await readFile(mappingFile, "utf8"))) : {};
      const receipt = await importActual({ ...options, budgetId }, statement, mapping, process.env.ACTUAL_CURRENCY ?? "USD", command === "commit");
      if (receiptFile) await writeFile(receiptFile, JSON.stringify(receipt, null, 2), { mode: 384 });
      console.log(JSON.stringify(receipt, null, 2));
    } else {
      throw new Error("Use inspect, preview <package.json> [mapping.json|-], or commit <package.json> [mapping.json|-] [receipt.json].");
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
