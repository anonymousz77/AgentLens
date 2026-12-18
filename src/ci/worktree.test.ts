import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorktree, editableImportRoots, removeLink, removeWorktree, worktreeEnv } from "./worktree";

// git worktree add/remove is slow on shared Windows CI runners.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe", windowsHide: true }).toString().trim();

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "skry-wt-repo-"));
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "a.txt"), "1\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n.venv/\n");
  git("add", ".");
  git("commit", "-qm", "init");
  // The user's real, installed dependencies.
  fs.mkdirSync(path.join(repo, "node_modules", "dep"), { recursive: true });
  fs.writeFileSync(path.join(repo, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  fs.mkdirSync(path.join(repo, ".venv", "lib"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".venv", "lib", "site.py"), "# venv\n");
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

describe("worktrees with linked dependencies", () => {
  it("links node_modules and .venv into the worktree", () => {
    const wt = createWorktree(repo, git("rev-parse", "HEAD"));
    try {
      expect(fs.readFileSync(path.join(wt, "node_modules", "dep", "index.js"), "utf8")).toContain("module.exports");
      expect(fs.lstatSync(path.join(wt, "node_modules")).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(path.join(wt, ".venv", "lib", "site.py"))).toBe(true);
    } finally {
      removeWorktree(repo, wt);
    }
  });

  it("removing the worktree never deletes the user's real dependency directories", () => {
    const wt = createWorktree(repo, git("rev-parse", "HEAD"));
    removeWorktree(repo, wt);
    expect(fs.existsSync(wt)).toBe(false);
    expect(fs.readFileSync(path.join(repo, "node_modules", "dep", "index.js"), "utf8")).toContain("module.exports");
    expect(fs.existsSync(path.join(repo, ".venv", "lib", "site.py"))).toBe(true);
    expect(git("worktree", "list")).not.toContain(path.basename(wt));
  });

  it("removeLink refuses to delete a real directory", () => {
    const real = path.join(repo, "node_modules");
    removeLink(real);
    expect(fs.existsSync(path.join(real, "dep", "index.js"))).toBe(true);
  });
});

describe("worktrees never test the live checkout's code", () => {
  const link = (target: string, at: string) =>
    fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");

  beforeEach(() => {
    // An npm/pnpm/yarn workspace: node_modules/lib links back into the repository.
    fs.mkdirSync(path.join(repo, "packages", "lib"), { recursive: true });
    fs.writeFileSync(path.join(repo, "packages", "lib", "index.js"), "module.exports = 'committed';\n");
    git("add", ".");
    git("commit", "-qm", "lib");
    fs.writeFileSync(path.join(repo, "packages", "lib", "index.js"), "module.exports = 'live edit';\n");
    fs.mkdirSync(path.join(repo, "node_modules", "@scope"), { recursive: true });
    link(path.join(repo, "packages", "lib"), path.join(repo, "node_modules", "lib"));
    link(path.join(repo, "packages", "lib"), path.join(repo, "node_modules", "@scope", "lib"));
    fs.writeFileSync(path.join(repo, "node_modules", ".package-lock.json"), "{}\n");
  });

  it("points workspace links at the worktree's own packages and keeps other dependencies", () => {
    const wt = createWorktree(repo, git("rev-parse", "HEAD"), { sitePackages: [] });
    try {
      const read = (rel: string) => fs.readFileSync(path.join(wt, "node_modules", rel, "index.js"), "utf8");
      expect(read("lib")).toContain("committed");
      expect(read("@scope/lib")).toContain("committed");
      expect(read("dep")).toContain("module.exports = 1");
      expect(fs.existsSync(path.join(wt, "node_modules", ".package-lock.json"))).toBe(true);
    } finally {
      removeWorktree(repo, wt);
    }
    expect(fs.existsSync(wt)).toBe(false);
    // The user's own links, packages and dependencies are untouched.
    expect(fs.readFileSync(path.join(repo, "node_modules", "lib", "index.js"), "utf8")).toContain("live edit");
    expect(fs.readFileSync(path.join(repo, "node_modules", "dep", "index.js"), "utf8")).toContain("module.exports");
  });

  it("puts the worktree's copy of editable Python installs first on PYTHONPATH", () => {
    const site = fs.mkdtempSync(path.join(os.tmpdir(), "skry-site-"));
    try {
      // setuptools/hatch/poetry path-style .pth and a setuptools editable finder.
      fs.writeFileSync(path.join(site, "__editable__.app-0.1.pth"), `${path.join(repo, "src")}\n`);
      fs.writeFileSync(path.join(site, "elsewhere.pth"), `${path.join(os.tmpdir(), "not-the-repo")}\nimport os\n`);
      const mapping = JSON.stringify({ tool: path.join(repo, "lib", "tool") });
      fs.writeFileSync(path.join(site, "__editable___tool_0_1_finder.py"), `import sys\nMAPPING: dict[str, str] = ${mapping}\n`);

      expect(editableImportRoots([site])).toEqual([path.join(repo, "src"), path.join(os.tmpdir(), "not-the-repo"), path.join(repo, "lib")]);

      const wt = createWorktree(repo, git("rev-parse", "HEAD"), { sitePackages: [site] });
      try {
        expect(worktreeEnv(wt).pythonPath).toEqual([path.join(wt, "src"), path.join(wt, "lib")]);
      } finally {
        removeWorktree(repo, wt);
      }
    } finally {
      fs.rmSync(site, { recursive: true, force: true });
    }
  });
});
