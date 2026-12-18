import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeDiff } from "./diff";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

describe("computeDiff", () => {
  it("stores a/ b/ prefixed, uncoloured patches whatever the user's diff config", () => {
    const repo = mkdtempSync(join(tmpdir(), "skry-diff-"));
    dirs.push(repo);
    git(repo, "init", "-q");
    for (const [k, v] of [
      ["user.email", "test@example.com"],
      ["user.name", "test"],
      ["core.autocrlf", "false"],
      ["diff.noprefix", "true"],
      ["diff.mnemonicPrefix", "true"],
      ["color.diff", "always"],
    ] as const) {
      git(repo, "config", k, v);
    }
    writeFileSync(join(repo, "schema.sql"), "-- old index\nselect 1;\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "s0");
    const s0 = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "schema.sql"), "select 1;\n");
    git(repo, "commit", "-q", "-am", "s1");
    const s1 = git(repo, "rev-parse", "HEAD");

    const diff = computeDiff(repo, s0, s1);
    expect(diff.patch).toContain("diff --git a/schema.sql b/schema.sql");
    expect(diff.patch).not.toContain("\u001b[");
    expect(diff.patch).toContain("\n--- old index");
    expect(diff).toMatchObject({ filesChanged: 1, linesAdded: 0, linesRemoved: 1 });
    // Twelve git processes: seconds on a loaded Windows runner.
  }, 60_000);
});
