import { defineConfig } from '@playwright/test';

const address = 'http://localhost:5200';
const signalingDouble = process.env.SCREENINVITE_TEST_SIGNALING_DOUBLE === '1';
const externalOrigin = process.env.SCREENINVITE_TEST_ORIGIN;

export default defineConfig({
  testDir: './online-e2e',
  timeout: 60_000,
  expect: { timeout: 12_000 },
  workers: 1,
  use: {
    baseURL: externalOrigin || address,
    launchOptions: {
      ...(process.env.SCREENINVITE_CHROMIUM
        ? { executablePath: process.env.SCREENINVITE_CHROMIUM }
        : {}),
    },
    trace: 'retain-on-failure',
  },
  ...(externalOrigin
    ? {}
    : {
        webServer: {
          command: signalingDouble
            ? 'npm run dev -- --host localhost --port 5200 --strictPort'
            : 'npm exec -- wrangler dev --local --ip localhost --port 5200 --persist-to .wrangler/test',
          url: address,
          env: { WRANGLER_SEND_METRICS: 'false' },
          reuseExistingServer: false,
        },
      }),
});
