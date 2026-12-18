import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "dashboard/src/**/*.test.ts"],
    environment: "node",
    // Keep the suite light on shared machines; CI runners override with VITEST_MAX_WORKERS.
    maxWorkers: Number(process.env["VITEST_MAX_WORKERS"] ?? 2),
    coverage: {
      provider: "v8",
      // Library and CLI code only: tests, type-only modules and the dashboard (covered by Playwright) are excluded.
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/*.property.test.ts", "src/types.ts", "src/api/types.ts"],
      reporter: ["text-summary", "json-summary", "lcov", "html"],
      reportsDirectory: "coverage",
      // Measured 2026-12-18: statements 69.46, branches 64.21, functions 76.13, lines 68.67. Set just below; raise them when coverage rises, never lower them to land a change.
      thresholds: { statements: 69, branches: 64, functions: 76, lines: 68 },
    },
  },
});
