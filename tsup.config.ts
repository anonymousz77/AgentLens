import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: { index: "src/index.ts" },
    format: ["esm"],
    target: "node22",
    platform: "node",
    // The CLI bundle lives in its own folder so `clean` can wipe it without
    // touching dist/dashboard, which the dashboard build writes separately.
    outDir: "dist/cli",
    splitting: true,
    sourcemap: true,
    clean: true,
    shims: false,
  },
  {
    // Public library API (src/lib.ts): ESM plus bundled declarations.
    entry: { index: "src/lib.ts" },
    format: ["esm"],
    target: "node22",
    platform: "node",
    outDir: "dist/lib",
    dts: true,
    sourcemap: true,
    clean: true,
    shims: false,
  },
]);
