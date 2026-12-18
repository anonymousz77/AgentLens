import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "dashboard/src/**/*.test.ts"],
    environment: "node",
    // Commands that enrol a repository write to the per-user config directory;
    // tests get a throwaway one so they never touch the developer's own.
    setupFiles: ["src/test/isolateConfig.ts"],
    // Keep the suite light on shared machines; CI runners override with VITEST_MAX_WORKERS.
    maxWorkers: Number(process.env["VITEST_MAX_WORKERS"] ?? 2),
    coverage: {
      provider: "v8",
      // Library and CLI code only: tests, type-only modules and the dashboard (covered by Playwright) are excluded.
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/test/**", "src/types.ts", "src/api/types.ts"],
      reporter: ["text-summary", "json-summary", "lcov", "html"],
      reportsDirectory: "coverage",
      // Measured 2026-12-18 on main with the capture hooks: statements 71.45, branches 65.84, functions 77.65, lines 71.19. Set just below; raise them when coverage rises, never lower them to land a change.
      thresholds: { statements: 71, branches: 65, functions: 77, lines: 71 },
    },
  },
});
