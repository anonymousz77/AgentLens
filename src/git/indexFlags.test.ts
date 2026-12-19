import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { indexHasAssumeUnchanged } from "./indexFlags";

// Real databases, repositories or files on disk: one test has taken 3.6 s on
// windows-latest, close to vitest's 5 s default.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let repo: string;
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
const index = () => fs.readFileSync(path.join(repo, ".git", "index"));

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "skry-idxflags-"));
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  // The long name passes Windows' 260-character path limit under a long temp dir.
  git("config", "core.longpaths", "true");
  for (const name of ["a.txt", "dir/b.txt", `long/${"x".repeat(5000)}.txt`.slice(0, 200)]) {
    fs.mkdirSync(path.join(repo, path.dirname(name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), name + "\n");
  }
  git("add", ".");
});

afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

describe("indexHasAssumeUnchanged", () => {
  it.each(["2", "3", "4"])("reads index version %s", (version) => {
    git("update-index", "--index-version", version);
    expect(indexHasAssumeUnchanged(index())).toBe(false);
    git("update-index", "--assume-unchanged", "dir/b.txt");
    expect(indexHasAssumeUnchanged(index())).toBe(true);
    git("update-index", "--no-assume-unchanged", "dir/b.txt");
    expect(indexHasAssumeUnchanged(index())).toBe(false);
  });

  it("reads entries with extended flags (skip-worktree)", () => {
    git("update-index", "--skip-worktree", "a.txt");
    expect(indexHasAssumeUnchanged(index())).toBe(false);
    git("update-index", "--assume-unchanged", "a.txt");
    expect(indexHasAssumeUnchanged(index())).toBe(true);
  });

  it("reads an index with extensions (cache tree after a commit)", () => {
    git("commit", "-qm", "init");
    expect(indexHasAssumeUnchanged(index())).toBe(false);
  });

  it("cannot tell for a split index, whose other entries live in a shared file", () => {
    git("update-index", "--split-index");
    expect(indexHasAssumeUnchanged(index())).toBeNull();
  });

  it("cannot tell for anything that is not a well-formed index", () => {
    expect(indexHasAssumeUnchanged(Buffer.alloc(0))).toBeNull();
    expect(indexHasAssumeUnchanged(Buffer.from("DIRC\0\0\0\x09\0\0\0\0"))).toBeNull();
    const truncated = index().subarray(0, 40);
    expect(indexHasAssumeUnchanged(truncated)).toBeNull();
    const corrupt = Buffer.from(index());
    corrupt.writeUInt32BE(corrupt.readUInt32BE(8) + 1, 8); // one more entry than present
    expect(indexHasAssumeUnchanged(corrupt)).toBeNull();
  });
});
