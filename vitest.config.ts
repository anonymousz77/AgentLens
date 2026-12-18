import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "dashboard/src/**/*.test.ts"],
    environment: "node",
    // Commands that enrol a repository or read the OTLP store use per-user directories;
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
      // Measured on the CI leg (ubuntu, Node 24) 2026-12-18: statements 70.96, branches 65.72, functions 76.52, lines 70.77 (Windows measures about 0.5 points higher: platform-specific code). Set just below; raise them when coverage rises, never lower them to land a change.
      thresholds: { statements: 70, branches: 65, functions: 76, lines: 70 },
    },
  },
});
