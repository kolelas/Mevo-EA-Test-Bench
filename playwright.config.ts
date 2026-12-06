import fs from 'node:fs';
import { defineConfig } from '@playwright/test';

const CONTAINER_HEADLESS_CHROMIUM =
  '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell';

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:3100',
    headless: true,
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
    launchOptions: fs.existsSync(CONTAINER_HEADLESS_CHROMIUM)
      ? { executablePath: CONTAINER_HEADLESS_CHROMIUM }
      : undefined,
  },
  webServer: {
    command: 'DISABLE_HMR=true PORT=3100 VITE_E2E_AUTH_FIXTURE=1 npx tsx server.ts',
    url: 'http://127.0.0.1:3100/api/health',
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
