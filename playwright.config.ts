import { defineConfig, devices } from "@playwright/test";

// Browser tests of the real local dashboard (built into dist/dashboard) served over its
// HTTP API from a seeded database. The public demo is covered in site/e2e.
// Build first: `npm run build`, then `npm run test:e2e`.
const PORT = 4330;

export default defineConfig({
  testDir: "e2e",
  testMatch: "*.spec.ts",
  fullyParallel: true,
  workers: process.env["CI"] ? 2 : 3,
  forbidOnly: !!process.env["CI"],
  retries: process.env["CI"] ? 1 : 0,
  reporter: process.env["CI"] ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: `http://127.0.0.1:${PORT}`, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `node node_modules/tsx/dist/cli.mjs e2e/live-server.ts ${PORT} 130`,
    url: `http://127.0.0.1:${PORT}/api/meta`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
