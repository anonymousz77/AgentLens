import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Each file starts its own Postgres; keep shared machines responsive.
    maxWorkers: Number(process.env["VITEST_MAX_WORKERS"] ?? 2),
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
