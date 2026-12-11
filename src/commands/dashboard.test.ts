import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveDashboardRoot } from "./dashboard";

const root = path.resolve("/pkg");

describe("resolveDashboardRoot", () => {
  it("prefers dashboard/ next to the bundled CLI", () => {
    const moduleUrl = pathToFileURL(path.join(root, "dist", "cli.js")).href;
    const bundled = path.join(root, "dist", "dashboard");
    const exists = (p: string) => p === path.join(bundled, "index.html");
    expect(path.resolve(resolveDashboardRoot(moduleUrl, exists))).toBe(bundled);
  });

  it("falls back to dist/dashboard when running from source", () => {
    const moduleUrl = pathToFileURL(path.join(root, "src", "commands", "dashboard.ts")).href;
    const built = path.join(root, "dist", "dashboard");
    const exists = (p: string) => p === path.join(built, "index.html");
    expect(path.resolve(resolveDashboardRoot(moduleUrl, exists))).toBe(built);
  });

  it("returns the bundled location when nothing is built yet", () => {
    const moduleUrl = pathToFileURL(path.join(root, "dist", "cli.js")).href;
    expect(path.resolve(resolveDashboardRoot(moduleUrl, () => false))).toBe(
      path.join(root, "dist", "dashboard")
    );
  });
});
