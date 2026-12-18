import { defineConfig } from "vitest/config";

// Test selection for Stryker (`npm run mutation`): only the suites that
// exercise the mutated modules, so each mutant runs against a small, fast set.
export default defineConfig({
  test: {
    include: ["src/scoring/**/*.test.ts", "src/checks/parsers/**/*.test.ts", "src/bisect/bisect*.test.ts"],
    environment: "node",
    setupFiles: ["src/test/isolateConfig.ts"],
    maxWorkers: 2,
  },
});
