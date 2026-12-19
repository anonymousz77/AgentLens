import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { browserCommand, resolveDashboardRoot } from "./dashboard";

const root = path.resolve("/pkg");

describe("resolveDashboardRoot", () => {
  it("prefers dashboard/ next to the bundled CLI", () => {
    const moduleUrl = pathToFileURL(path.join(root, "dist", "cli", "index.js")).href;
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

  it("never looks outside the package from an installed bundle", () => {
    const moduleUrl = pathToFileURL(path.join(root, "node_modules", "skry", "dist", "cli", "index.js")).href;
    const outside = path.join(root, "node_modules", "dist", "dashboard");
    const exists = (p: string) => p === path.join(outside, "index.html");
    expect(path.resolve(resolveDashboardRoot(moduleUrl, exists))).toBe(
      path.join(root, "node_modules", "skry", "dist", "dashboard")
    );
  });

  it("returns the bundled location when nothing is built yet", () => {
    const moduleUrl = pathToFileURL(path.join(root, "dist", "cli", "index.js")).href;
    expect(path.resolve(resolveDashboardRoot(moduleUrl, () => false))).toBe(
      path.join(root, "dist", "dashboard")
    );
  });
});

describe("browserCommand", () => {
  it("opens the URL as one argument, never through a shell", () => {
    const url = "http://localhost:7432/?a=1&b=2";
    expect(browserCommand(url, "win32")).toEqual(["rundll32.exe", ["url.dll,FileProtocolHandler", url]]);
    expect(browserCommand(url, "darwin")).toEqual(["open", [url]]);
    expect(browserCommand(url, "linux")).toEqual(["xdg-open", [url]]);
  });
});
