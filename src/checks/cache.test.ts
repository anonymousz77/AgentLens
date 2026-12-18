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
const base = { tree: "t1", dir: "", context: "checkout" as const, kind: "test", argv: ["npm", "test"], toolchain: "tc", env: { PATH: "/bin" } };

describe("cacheKey", () => {
  it("changes with every input the check can observe", () => {
    const k = cacheKey(base);
    expect(cacheKey({ ...base })).toBe(k);
    expect(cacheKey({ ...base, tree: "t2" })).not.toBe(k);
    expect(cacheKey({ ...base, dir: "packages/b/" })).not.toBe(k);
    expect(cacheKey({ ...base, context: "worktree" })).not.toBe(k);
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

  it("never resolves to a relative directory (which would land in the checkout)", () => {
    const home = path.resolve(os.homedir());
    expect(skryCacheRoot({ XDG_CACHE_HOME: "", HOME: home }, "linux")).toBe(path.join(home, ".cache", "skry"));
    expect(skryCacheRoot({ XDG_CACHE_HOME: "rel/cache", HOME: home }, "linux")).toBe(path.join(home, ".cache", "skry"));
    expect(skryCacheRoot({ LOCALAPPDATA: "", USERPROFILE: home }, "win32")).toBe(path.join(home, "AppData", "Local", "skry", "cache"));
    expect(skryCacheRoot({ SKRY_CACHE_DIR: "cache", HOME: home }, "linux")).toBe(path.join(home, ".cache", "skry"));
    expect(path.isAbsolute(skryCacheRoot({ HOME: "", USERPROFILE: "" }, "linux"))).toBe(true);
  });

  it("is outside the repository and shared by its worktrees", () => {
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo);
    const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "pipe", windowsHide: true });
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

  it("sees a reinstall by a package manager that writes no marker file (Bun)", () => {
    fs.mkdirSync(path.join(tmp, "node_modules", "dep"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "node_modules", "@s", "x"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "node_modules", "dep", "package.json"), "{\"version\":\"1.0.0\"}");
    fs.writeFileSync(path.join(tmp, "node_modules", "@s", "x", "package.json"), "{}");
    const fp = () => toolchainFingerprint(tmp, { executables: [] });
    const a = fp();
    expect(fp()).toBe(a);
    // A reinstall happens later than the first install. Writes a few
    // microseconds apart can share one timestamp tick on NTFS, so date them
    // as a real reinstall would be.
    const reinstall = (file: string, body: string, secondsLater: number) => {
      fs.writeFileSync(file, body);
      const t = new Date(Date.now() + secondsLater * 1000);
      fs.utimesSync(file, t, t);
    };
    reinstall(path.join(tmp, "node_modules", "dep", "package.json"), "{\"version\":\"1.0.1\"}", 2);
    const b = fp();
    expect(b).not.toBe(a);
    reinstall(path.join(tmp, "node_modules", "@s", "x", "package.json"), "{\"v\":2}", 4);
    expect(fp()).not.toBe(b);
  });

  it("sees edits to a linked package that lives outside the repository", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "skry-linked-"));
    try {
      fs.writeFileSync(path.join(outside, "index.js"), "module.exports = 1;\n");
      fs.mkdirSync(path.join(tmp, "node_modules", "@scope"), { recursive: true });
      fs.symlinkSync(outside, path.join(tmp, "node_modules", "@scope", "shared"), "junction");
      const a = toolchainFingerprint(tmp, { executables: [] });
      expect(toolchainFingerprint(tmp, { executables: [] })).toBe(a);
      fs.writeFileSync(path.join(outside, "index.js"), "module.exports = 22;\n");
      expect(toolchainFingerprint(tmp, { executables: [] })).not.toBe(a);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("in a monorepo package, sees hoisted dependencies and links at the top level", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "skry-hoisted-"));
    try {
      const pkg = path.join(tmp, "packages", "a");
      fs.mkdirSync(pkg, { recursive: true });
      fs.mkdirSync(path.join(tmp, "node_modules"), { recursive: true });
      fs.writeFileSync(path.join(outside, "index.js"), "module.exports = 1;\n");
      fs.symlinkSync(outside, path.join(tmp, "node_modules", "shared"), "junction");
      const fp = () => toolchainFingerprint(pkg, { executables: [], upTo: tmp });
      const a = fp();
      fs.writeFileSync(path.join(outside, "index.js"), "module.exports = 22;\n");
      const b = fp();
      expect(b).not.toBe(a);
      fs.writeFileSync(path.join(tmp, "node_modules", ".package-lock.json"), "{}");
      expect(fp()).not.toBe(b);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("climbs to the top level even when the paths differ in letter case (Windows)", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "skry-case-"));
    try {
      const pkg = path.join(tmp, "packages", "a");
      fs.mkdirSync(pkg, { recursive: true });
      fs.mkdirSync(path.join(tmp, "node_modules"), { recursive: true });
      fs.writeFileSync(path.join(outside, "index.js"), "1\n");
      fs.symlinkSync(outside, path.join(tmp, "node_modules", "linked"), "junction");
      const fp = () => toolchainFingerprint(pkg.toUpperCase(), { executables: [], upTo: tmp.toLowerCase() });
      const a = fp();
      fs.writeFileSync(path.join(outside, "index.js"), "22\n");
      expect(fp()).not.toBe(a);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("is null when a linked source tree is too large to scan, so nothing is cached", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "skry-large-"));
    try {
      for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(outside, `f${i}.js`), "");
      fs.mkdirSync(path.join(tmp, "node_modules"), { recursive: true });
      fs.symlinkSync(outside, path.join(tmp, "node_modules", "big"), "junction");
      expect(toolchainFingerprint(tmp, { executables: [], externalScanLimit: 10 })).not.toBeNull();
      expect(toolchainFingerprint(tmp, { executables: [], externalScanLimit: 4 })).toBeNull();
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("sees edits to an editable Python install outside the repository", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "skry-editable-"));
    try {
      fs.writeFileSync(path.join(outside, "lib.py"), "X = 1\n");
      const site = path.join(tmp, ".venv", "lib", "python3.12", "site-packages");
      fs.mkdirSync(site, { recursive: true });
      fs.writeFileSync(path.join(site, "__editable__.lib-0.1.pth"), `${outside}\n`);
      const a = toolchainFingerprint(tmp, { executables: [] });
      fs.writeFileSync(path.join(outside, "lib.py"), "X = 22\n");
      expect(toolchainFingerprint(tmp, { executables: [] })).not.toBe(a);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("hashes a worktree's linked .venv like the checkout's own, and treats the checkout's sources as in-repo", () => {
    const main = path.join(tmp, "main");
    const wt = path.join(tmp, "wt");
    const site = path.join(main, ".venv", "lib", "python3.12", "site-packages");
    fs.mkdirSync(site, { recursive: true });
    fs.mkdirSync(path.join(main, "src"), { recursive: true });
    fs.writeFileSync(path.join(main, "src", "app.py"), "X = 1\n");
    fs.writeFileSync(path.join(site, "__editable__.app-0.1.pth"), `${path.join(main, "src")}\n`);
    fs.mkdirSync(wt);
    fs.symlinkSync(path.join(main, ".venv"), path.join(wt, ".venv"), "junction");
    const inMain = toolchainFingerprint(main, { executables: [] });
    const inWorktree = toolchainFingerprint(wt, { executables: [], repoRoots: [main] });
    expect(inWorktree).toBe(inMain);
    // Editing the main checkout does not change what a worktree run is keyed on.
    fs.writeFileSync(path.join(main, "src", "app.py"), "X = 2\n");
    expect(toolchainFingerprint(wt, { executables: [], repoRoots: [main] })).toBe(inWorktree);
  });

  it("sees installed Python distributions", () => {
    const site = path.join(tmp, ".venv", "lib", "python3.12", "site-packages");
    fs.mkdirSync(site, { recursive: true });
    const a = toolchainFingerprint(tmp, { executables: [] });
    fs.mkdirSync(path.join(site, "requests-2.32.0.dist-info"));
    expect(toolchainFingerprint(tmp, { executables: [] })).not.toBe(a);
  });
});
