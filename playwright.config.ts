import { defineConfig, devices } from "@playwright/test";

/**
 * Local E2E against the local Supabase stack. Run via `npm run test:e2e`, which wraps
 * scripts/local-env.mjs so DATABASE_URL etc. point at the loopback stack.
 * Runs a production build (deterministic, no cold-compile timeouts). Hydration mismatches still
 * surface as console errors (React #418/#423), which the console guard fails on.
 */
const PORT = 3100;

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  globalSetup: "./tests/e2e/global-setup.mjs",
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
  },
  projects: [
    { name: "desktop-1440", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    {
      name: "mobile-390",
      use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 },
    },
  ],
  webServer: {
    // Requires a prior `next build` with the local values (npm run test:e2e does it): the CSP keeps the SUPABASE_URL of the build.
    command: `npx next start -p ${PORT}`,
    url: `http://127.0.0.1:${PORT}/sign-in`,
    timeout: 120_000,
    reuseExistingServer: false,
    // Emailed links must lead to this server, and nothing may be sent for real, whatever .env.local says.
    env: { NEXT_PUBLIC_APP_URL: `http://127.0.0.1:${PORT}`, APP_PUBLIC_URL: `http://127.0.0.1:${PORT}`, EMAIL_LIVE_ENABLED: "false" },
    stdout: process.env.E2E_SERVER_LOG ? "pipe" : "ignore",
    stderr: process.env.E2E_SERVER_LOG ? "pipe" : "ignore",
  },
});
