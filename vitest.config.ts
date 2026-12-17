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
  },
});
