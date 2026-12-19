import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInit } from "./init";

// Real databases, repositories or files on disk: one test has taken 3.2 s on
// windows-latest, close to vitest's 5 s default.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "skry-init-"));
  git("init", "-q");
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(repo, { recursive: true, force: true });
});

describe("skry init", () => {
  it("lets config.json be committed and keeps the database out of git", () => {
    runInit(repo);
    const status = git("status", "--porcelain", "--untracked-files=all", ".skry");
    expect(status).toContain(".skry/config.json");
    expect(status).toContain(".skry/.gitignore");
    expect(status).not.toContain("skry.db");
  });

  it("upgrades the bare ignore-everything file earlier versions wrote, and leaves a user's own alone", () => {
    runInit(repo);
    const ignore = path.join(repo, ".skry", ".gitignore");
    fs.writeFileSync(ignore, "*\n");
    runInit(repo);
    expect(fs.readFileSync(ignore, "utf8")).toBe("*\n!.gitignore\n!config.json\n");
    fs.writeFileSync(ignore, "*\n!config.json\n# mine\n");
    runInit(repo);
    expect(fs.readFileSync(ignore, "utf8")).toBe("*\n!config.json\n# mine\n");
  });
});
