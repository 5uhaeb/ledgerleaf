import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
export default defineConfig({
  build: {
    ssr: true, target: 'node22', emptyOutDir: true, outDir: path('./dist'),
    rollupOptions: {
      input: { main: path('./src/main.ts'), worker: path('./src/worker.ts'), extract: path('./src/extract.ts'), db: path('./src/migrate.ts'), cli: path('../connector/cli.ts') },
      output: { format: 'es', entryFileNames: '[name].js' },
    },
  },
});
