import { describe, expect, it } from "vitest";
import { WATCH_IGNORED } from "./watch";

describe("WATCH_IGNORED", () => {
  it.each([
    "/repo/.git/index",
    "/repo/.skry/skry.db",
    "/repo/.agentlens/agentlens.db",
    "/repo/node_modules/x/index.js",
    "/repo/packages/a/node_modules/y.js",
    "/repo/dist/cli.js",
    "C:/repo/.git/HEAD",
  ])("ignores %s", (p) => {
    expect(WATCH_IGNORED.test(p)).toBe(true);
  });

  it.each([
    "/repo/src/index.ts",
    "/repo/.github/workflows/ci.yml",
    "/repo/distribution/notes.md",
    "/repo/my_node_modules_notes.md",
  ])("watches %s", (p) => {
    expect(WATCH_IGNORED.test(p)).toBe(false);
  });
});
