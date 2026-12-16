import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CheckCache, cacheDisabled, cacheKey, repoCacheDir, skryCacheRoot, toolchainFingerprint } from "./cache";

vi.setConfig({ testTimeout: 60_000 });

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skry-cache-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const run = (exitCode: number) => ({ exitCode, output: `out ${exitCode}`, runtime_ms: 5 });
const base = { tree: "t1", kind: "test", argv: ["npm", "test"], toolchain: "tc", env: { PATH: "/bin" } };

describe("cacheKey", () => {
  it("changes with every input the check can observe", () => {
    const k = cacheKey(base);
    expect(cacheKey({ ...base })).toBe(k);
    expect(cacheKey({ ...base, tree: "t2" })).not.toBe(k);
    expect(cacheKey({ ...base, kind: "lint" })).not.toBe(k);
    expect(cacheKey({ ...base, argv: ["npm", "test", "--", "-x"] })).not.toBe(k);
    expect(cacheKey({ ...base, toolchain: "tc2" })).not.toBe(k);
    expect(cacheKey({ ...base, env: { PATH: "/usr/bin" } })).not.toBe(k);
  });

  it("does not depend on environment order", () => {
    expect(cacheKey({ ...base, env: { A: "1", B: "2" } })).toBe(cacheKey({ ...base, env: { B: "2", A: "1" } }));
  });
});

describe("CheckCache", () => {
  it("stores and returns runs", () => {
    const c = CheckCache.open(path.join(tmp, "c.db"));
    try {
      expect(c.get("k")).toBeNull();
      c.put("k", "test", run(1));
      expect(c.get("k")).toEqual(run(1));
    } finally {
      c.close();
    }
  });

  it("prunes the least recently used entries", () => {
    const c = CheckCache.open(path.join(tmp, "c.db"));
    try {
      const now = vi.spyOn(Date, "now");
      now.mockReturnValue(1);
      c.put("a", "test", run(0), 2);
      now.mockReturnValue(2);
      c.put("b", "test", run(0), 2);
      now.mockReturnValue(3);
      expect(c.get("a")).not.toBeNull(); // a is now more recent than b
      now.mockReturnValue(4);
      c.put("c", "test", run(0), 2);
      now.mockRestore();
      expect(c.size()).toBe(2);
      expect(c.get("b")).toBeNull();
      expect(c.get("a")).not.toBeNull();
    } finally {
      c.close();
    }
  });
});

describe("where the cache lives", () => {
  it("is off in CI and when the user opts out", () => {
    expect(cacheDisabled({})).toBe(false);
    expect(cacheDisabled({ CI: "true" })).toBe(true);
    expect(cacheDisabled({ GITHUB_ACTIONS: "true" })).toBe(true);
    expect(cacheDisabled({ SKRY_NO_CACHE: "1" })).toBe(true);
    expect(cacheDisabled({ CI: "false", SKRY_NO_CACHE: "0" })).toBe(false);
  });

  it("uses the platform's user cache directory", () => {
    expect(skryCacheRoot({ SKRY_CACHE_DIR: tmp })).toBe(path.resolve(tmp));
    expect(skryCacheRoot({ XDG_CACHE_HOME: "/x", HOME: "/h" }, "linux")).toBe(path.join("/x", "skry"));
    expect(skryCacheRoot({ HOME: "/h" }, "darwin")).toBe(path.join("/h", "Library", "Caches", "skry"));
    expect(skryCacheRoot({ LOCALAPPDATA: "C:\\L", USERPROFILE: "C:\\U" }, "win32")).toBe(path.join("C:\\L", "skry", "cache"));
  });

  it("is outside the repository and shared by its worktrees", () => {
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo);
    const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "pipe" });
    git("init", "-q");
    git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "i");
    const wt = path.join(tmp, "wt");
    git("worktree", "add", "-q", "--detach", wt);
    const env = { SKRY_CACHE_DIR: path.join(tmp, "cache") };
    const dir = repoCacheDir(repo, env);
    expect(path.relative(repo, dir).startsWith("..")).toBe(true);
    expect(repoCacheDir(wt, env)).toBe(dir);
  });
});

describe("toolchainFingerprint", () => {
  it("changes when dependencies are installed or an .env file changes", () => {
    const fp = () => toolchainFingerprint(tmp, { executables: [] });
    const a = fp();
    fs.mkdirSync(path.join(tmp, "node_modules"));
    fs.writeFileSync(path.join(tmp, "node_modules", ".package-lock.json"), "{\"v\":1}");
    const b = fp();
    expect(b).not.toBe(a);
    fs.writeFileSync(path.join(tmp, "node_modules", ".package-lock.json"), "{\"v\":2}");
    const c = fp();
    expect(c).not.toBe(b);
    fs.writeFileSync(path.join(tmp, ".env"), "A=1");
    expect(fp()).not.toBe(c);
  });

  it("sees installed Python distributions", () => {
    const site = path.join(tmp, ".venv", "lib", "python3.12", "site-packages");
    fs.mkdirSync(site, { recursive: true });
    const a = toolchainFingerprint(tmp, { executables: [] });
    fs.mkdirSync(path.join(site, "requests-2.32.0.dist-info"));
    expect(toolchainFingerprint(tmp, { executables: [] })).not.toBe(a);
  });
});
