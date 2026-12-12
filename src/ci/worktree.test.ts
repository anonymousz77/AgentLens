import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorktree, removeLink, removeWorktree } from "./worktree";

// git worktree add/remove is slow on shared Windows CI runners.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" }).toString().trim();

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
