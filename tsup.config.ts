import { defineConfig } from "tsup";

export default defineConfig({
  entry: { cli: "src/index.ts" },
  format: ["esm"],
  target: "node22",
  platform: "node",
  outDir: "dist",
  splitting: true,
  sourcemap: true,
  clean: ["cli.js", "cli.js.map", "chunk-*.js", "chunk-*.js.map"],
  shims: false,
});
