import { describe, expect, it } from "vitest";
import * as lib from "./lib";
import pkg from "../package.json" with { type: "json" };

describe("public library API", () => {
  it("exports exactly the documented runtime surface", () => {
    expect(Object.keys(lib).sort()).toEqual(
      ["DEFAULT_CONFIG", "VERSION", "bisectFirstBad", "computeScore", "detectRegressions", "selectParsers"].sort()
    );
  });

  it("scores through the public entry point", () => {
    const result = lib.computeScore({ baseline: [], final: [] }, lib.DEFAULT_CONFIG.scoring);
    expect(result).toEqual({ score: 100, breakdown: [] });
  });

  it("exposes the package version", () => {
    expect(lib.VERSION).toBe(pkg.version);
  });

  it("package.json points the entry points at the library bundle and keeps the CLI bin", () => {
    expect(pkg.exports["."]).toEqual({
      types: "./dist/lib/index.d.ts",
      import: "./dist/lib/index.js",
      default: "./dist/lib/index.js",
    });
    expect(pkg.bin.skry).toBe("./dist/cli/index.js");
  });
});
