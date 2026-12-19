import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnSync = vi.fn();
vi.mock("cross-spawn", async (orig) => ({
  ...(await orig<typeof import("cross-spawn")>()),
  spawnSync: (...args: unknown[]) => spawnSync(...args, { windowsHide: true }),
}));

const { runCIInit } = await import("./ci");

let repo: string;
beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "skry-ci-init-"));
  spawnSync.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  process.exitCode = undefined;
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe("runCIInit", () => {
  it("writes nothing and fails when the pinned version cannot be locked", () => {
    spawnSync.mockReturnValue({ status: 1, stderr: "npm error 404 Not Found - skry@0.0.0" });
    runCIInit(repo);
    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(path.join(repo, ".github"))).toBe(false);
  });

  it("says the package is not published yet and points to the CI docs when the registry has no such version", () => {
    spawnSync.mockReturnValue({ status: 1, stderr: "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/skry - Not found" });
    runCIInit(repo);
    const msg = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(msg).toMatch(/not published on npm yet/);
    expect(msg).toMatch(/\/docs\/ci\//);
    expect(msg).not.toMatch(/npx skry@latest/);
  });

  it("does not blame publishing when the lock fails for another reason", () => {
    spawnSync.mockReturnValue({ status: 1, stderr: "npm error code ENOTFOUND\nnpm error network request failed" });
    runCIInit(repo);
    const msg = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(msg).not.toMatch(/not published/);
    expect(msg).toMatch(/ENOTFOUND/);
    expect(msg).toMatch(/\/docs\/ci\//);
  });

  it("locks the version with npm, argv only and never through a shell", () => {
    spawnSync.mockReturnValue({ status: 1, stderr: "" });
    runCIInit(repo);
    const [cmd, args, opts] = spawnSync.mock.calls[0] as [string, string[], { shell?: unknown; windowsHide?: boolean }];
    expect(cmd).toBe("npm");
    expect(args).toContain("--package-lock-only");
    expect(opts.shell).toBeFalsy();
    expect(opts.windowsHide).toBe(true);
  });

  it("writes the workflow, manifest and lockfile once the lock succeeds", () => {
    spawnSync.mockImplementation((_cmd: string, _args: string[], opts: { cwd: string }) => {
      fs.writeFileSync(path.join(opts.cwd, "package-lock.json"), '{"lockfileVersion":3}');
      return { status: 0, stderr: "" };
    });
    runCIInit(repo);
    expect(process.exitCode).toBeUndefined();
    const yml = fs.readFileSync(path.join(repo, ".github", "workflows", "skry.yml"), "utf8");
    expect(yml).not.toMatch(/npx\s+(--yes|-y)/);
    expect(fs.existsSync(path.join(repo, ".github", "skry", "package-lock.json"))).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(path.join(repo, ".github", "skry", "package.json"), "utf8"));
    expect(Object.keys(manifest.devDependencies)).toEqual(["skry"]);
  });
});
