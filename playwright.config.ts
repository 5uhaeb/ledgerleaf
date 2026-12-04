import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e', workers: 1, timeout: 75_000, reporter: 'list',
  use: {
    ...devices['Desktop Chrome'],
    baseURL: process.env.LEDGER_TEST_URL ?? 'http://localhost:4173',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    launchOptions: process.env.LEDGER_TEST_CHROME ? { executablePath: process.env.LEDGER_TEST_CHROME } : undefined,
  },
});
