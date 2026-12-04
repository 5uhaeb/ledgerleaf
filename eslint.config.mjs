import js from '@eslint/js';
import ts from 'typescript-eslint';
import globals from 'globals';

export default ts.config(
  { ignores: ['**/dist/**', '.cache/**', '.runtime/**', 'test-results/**', 'playwright-report/**', 'cdk.out/**'] },
  js.configs.recommended,
  ...ts.configs.recommended,
  { files: ['**/*.{ts,tsx,js,mjs}'], languageOptions: { globals: { ...globals.node, ...globals.browser, ...globals.worker } } },
  { files: ['**/*.test.ts'], rules: { 'no-empty-pattern': 'off' } },
);
