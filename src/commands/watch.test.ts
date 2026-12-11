import { describe, expect, it } from "vitest";
import path from "node:path";
import { WATCH_IGNORED, watchIgnoreMatcher } from "./watch";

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

describe("watchIgnoreMatcher", () => {
  const root = path.resolve("/home/u/dist/myapp");
  const ignore = watchIgnoreMatcher(root);

  it("still watches a repo that lives under a directory named dist", () => {
    expect(ignore(path.join(root, "src", "a.ts"))).toBe(false);
  });

  it("ignores build and VCS directories inside the repo", () => {
    expect(ignore(path.join(root, "dist", "cli.js"))).toBe(true);
    expect(ignore(path.join(root, "node_modules", "x", "i.js"))).toBe(true);
    expect(ignore(path.join(root, ".git", "HEAD"))).toBe(true);
  });

  it("never ignores the root itself", () => {
    expect(ignore(root)).toBe(false);
  });
});
