import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { takeSnapshot } from "./snapshot";

// Many git processes per test: slow on loaded Windows runners.
vi.setConfig({ testTimeout: 60_000 });

let repo: string;
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
const treeOf = (commit: string) => git("rev-parse", `${commit}^{tree}`);
const write = (rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), content);
};

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "skry-snap-"));
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "core.autocrlf", "false");
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

describe("takeSnapshot", () => {
  it("records the working tree, not the index: edits, untracked files, deletions and staged-then-changed files", () => {
    write("a.txt", "a1\n");
    write("b.txt", "b1\n");
    write("dir/c.txt", "c1\n");
    write(".gitignore", "ignored/\n");
    git("add", ".");
    git("commit", "-qm", "init");

    write("a.txt", "a2\n"); // modified, unstaged
    write("b.txt", "b-staged\n");
    git("add", "b.txt");
    write("b.txt", "b-final\n"); // staged, then changed again
    fs.rmSync(path.join(repo, "dir", "c.txt")); // deleted
    write("new.txt", "n\n"); // untracked
    write("ignored/x.txt", "x\n"); // ignored

    const snap = takeSnapshot(repo);
    const files = git("ls-tree", "-r", "--name-only", snap).split("\n").sort();
    expect(files).toEqual([".gitignore", "a.txt", "b.txt", "new.txt"]);
    expect(git("show", `${snap}:a.txt`)).toBe("a2");
    expect(git("show", `${snap}:b.txt`)).toBe("b-final");
    expect(git("rev-parse", `${snap}^`)).toBe(git("rev-parse", "HEAD"));
  });

  it("leaves the user's index, HEAD and branches untouched", () => {
    write("a.txt", "a1\n");
    git("add", ".");
    git("commit", "-qm", "init");
    write("a.txt", "a2\n");
    write("staged.txt", "s\n");
    git("add", "staged.txt");
    const index = path.join(repo, ".git", "index");
    const before = fs.readFileSync(index);
    const head = git("rev-parse", "HEAD");
    const status = git("status", "--porcelain");

    takeSnapshot(repo);

    expect(fs.readFileSync(index).equals(before)).toBe(true);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("status", "--porcelain")).toBe(status);
    expect(git("for-each-ref", "--format=%(refname)")).toBe("refs/heads/" + git("branch", "--show-current"));
  });

  it("gives the same tree whether or not the index is up to date", () => {
    write("a.txt", "a1\n");
    write("b.txt", "b1\n");
    git("add", ".");
    git("commit", "-qm", "init");
    write("a.txt", "a2\n");
    const fromStale = treeOf(takeSnapshot(repo));
    git("add", "-A");
    const fromFresh = treeOf(takeSnapshot(repo));
    expect(fromStale).toBe(fromFresh);
    expect(treeOf(takeSnapshot(repo, { seed: false }))).toBe(fromFresh);
    fs.rmSync(path.join(repo, ".git", "index"));
    expect(treeOf(takeSnapshot(repo))).toBe(fromFresh);
  });

  it("still snapshots when the user's index cannot be used as a starting point", () => {
    write("a.txt", "a\n");
    git("add", ".");
    git("commit", "-qm", "init");
    const index = path.join(repo, ".git", "index");
    fs.writeFileSync(index, "not an index");
    const snap = takeSnapshot(repo);
    expect(git("show", `${snap}:a.txt`)).toBe("a");
    expect(fs.readFileSync(index, "utf8")).toBe("not an index");
  });

  it("sees changes to files the user marked assume-unchanged", () => {
    write("a.txt", "a1\n");
    git("add", ".");
    git("commit", "-qm", "init");
    git("update-index", "--assume-unchanged", "a.txt");
    write("a.txt", "a2-longer\n");
    expect(git("show", `${takeSnapshot(repo)}:a.txt`)).toBe("a2-longer");
    expect(git("ls-files", "-v", "a.txt")).toBe("h a.txt");
  });

  it("works on a machine with no git identity configured", () => {
    write("a.txt", "a\n");
    git("add", ".");
    git("commit", "-qm", "init");
    git("config", "--unset", "user.email");
    git("config", "--unset", "user.name");
    const emptyGlobal = path.join(repo, "..", path.basename(repo) + "-gitconfig");
    fs.writeFileSync(emptyGlobal, "");
    const saved = { g: process.env["GIT_CONFIG_GLOBAL"], s: process.env["GIT_CONFIG_NOSYSTEM"] };
    process.env["GIT_CONFIG_GLOBAL"] = emptyGlobal;
    process.env["GIT_CONFIG_NOSYSTEM"] = "1";
    try {
      write("a.txt", "b\n");
      expect(git("show", `${takeSnapshot(repo)}:a.txt`)).toBe("b");
    } finally {
      if (saved.g === undefined) delete process.env["GIT_CONFIG_GLOBAL"];
      else process.env["GIT_CONFIG_GLOBAL"] = saved.g;
      if (saved.s === undefined) delete process.env["GIT_CONFIG_NOSYSTEM"];
      else process.env["GIT_CONFIG_NOSYSTEM"] = saved.s;
      fs.rmSync(emptyGlobal, { force: true });
    }
  });

  it("records files as they are even when the user's config refuses irreversible line-ending conversion", () => {
    write("a.txt", "a\n");
    git("add", ".");
    git("commit", "-qm", "init");
    git("config", "core.autocrlf", "true");
    git("config", "core.safecrlf", "true");
    fs.writeFileSync(path.join(repo, "mixed.txt"), "one\r\ntwo\n");
    const snap = takeSnapshot(repo);
    expect(git("ls-tree", "--name-only", snap)).toContain("mixed.txt");
  });

  it("works in a repository without commits", () => {
    write("a.txt", "a\n");
    const snap = takeSnapshot(repo);
    expect(git("show", `${snap}:a.txt`)).toBe("a");
    expect(git("rev-list", "--parents", "-n", "1", snap)).toBe(snap);
  });

  it("works from a linked worktree, using that worktree's files", () => {
    write("a.txt", "main\n");
    git("add", ".");
    git("commit", "-qm", "init");
    const wt = path.join(repo, "..", path.basename(repo) + "-wt");
    git("worktree", "add", "-q", "--detach", wt);
    try {
      fs.writeFileSync(path.join(wt, "a.txt"), "worktree\n");
      const snap = takeSnapshot(wt);
      expect(git("show", `${snap}:a.txt`)).toBe("worktree");
    } finally {
      git("worktree", "remove", "--force", wt);
    }
  });
});
