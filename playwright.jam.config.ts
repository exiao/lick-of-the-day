import { defineConfig, devices } from '@playwright/test';

// Multiplayer QA: several browser contexts in one jam room, against the built
// app with the local room server (dev/jam-server.ts) and the loopback lick API.
export default defineConfig({
  testDir: './qa',
  testMatch: 'jam.spec.ts',
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  outputDir: 'qa/artifacts/jam/results',
  reporter: [['list'], ['json', { outputFile: 'qa/artifacts/jam/report.json' }]],
  use: { ...devices['Desktop Chrome'], baseURL: 'http://127.0.0.1:4184', actionTimeout: 15_000 },
  webServer: [
    {
      command: 'node --import tsx qa/service.ts',
      url: 'http://127.0.0.1:4319/__qa/health',
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: 'npm run build && npm run preview -- --host 127.0.0.1 --port 4184 --strictPort',
      url: 'http://127.0.0.1:4184',
      reuseExistingServer: false,
      timeout: 240_000,
      env: { LICK_API_ORIGIN: 'http://127.0.0.1:4319' },
    },
  ],
});
