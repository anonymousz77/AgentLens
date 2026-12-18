import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enrol, enrolmentFile, isEnrolled, repoIdentity, skryConfigRoot, unenrol } from "./enrolment";

vi.setConfig({ testTimeout: 30_000 });

let tmp: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "skry-enrol-")));
  env = { ...process.env, SKRY_CONFIG_DIR: path.join(tmp, "config") };
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function repo(name: string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir, windowsHide: true });
  return dir;
}

describe("skryConfigRoot", () => {
  it("uses SKRY_CONFIG_DIR when absolute", () => {
    const abs = process.platform === "win32" ? "C:\\cfg" : "/cfg";
    expect(skryConfigRoot({ SKRY_CONFIG_DIR: abs })).toBe(path.resolve(abs));
  });

  it("ignores relative values, which would resolve inside a checkout", () => {
    expect(skryConfigRoot({ SKRY_CONFIG_DIR: "rel", XDG_CONFIG_HOME: "rel2", HOME: "/home/u" }, "linux")).toBe(
      path.join("/home/u", ".config", "skry")
    );
  });

  it("follows each platform's convention", () => {
    expect(skryConfigRoot({ HOME: "/home/u", XDG_CONFIG_HOME: "/x" }, "linux")).toBe(path.join("/x", "skry"));
    expect(skryConfigRoot({ HOME: "/Users/u" }, "darwin")).toBe(path.join("/Users/u", "Library", "Application Support", "skry"));
    expect(skryConfigRoot({ APPDATA: "C:\\Users\\u\\AppData\\Roaming", USERPROFILE: "C:\\Users\\u" }, "win32")).toBe(
      path.join("C:\\Users\\u\\AppData\\Roaming", "skry")
    );
  });
});

describe("enrolment", () => {
  it("enrols and unenrols a repository", () => {
    const r = repo("a");
    expect(isEnrolled(r, env)).toBe(false);
    expect(enrol(r, env)).toBe(true);
    expect(isEnrolled(r, env)).toBe(true);
    expect(unenrol(r, env)).toBe(true);
    expect(isEnrolled(r, env)).toBe(false);
    expect(unenrol(r, env)).toBe(false);
  });

  it("is keyed by the repository, so its worktrees and subdirectories count too", () => {
    const r = repo("b");
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e", "commit", "-q", "--allow-empty", "-m", "i"], { cwd: r, windowsHide: true });
    const wt = path.join(tmp, "b-wt");
    execFileSync("git", ["worktree", "add", "-q", "--detach", wt], { cwd: r, windowsHide: true });
    fs.mkdirSync(path.join(r, "sub"));
    enrol(r, env);
    expect(isEnrolled(wt, env)).toBe(true);
    expect(isEnrolled(path.join(r, "sub"), env)).toBe(true);
    expect(repoIdentity(wt)).toBe(repoIdentity(r));
  });

  it("does not enrol other repositories or non-repositories", () => {
    const a = repo("c");
    const b = repo("d");
    enrol(a, env);
    expect(isEnrolled(b, env)).toBe(false);
    const plain = path.join(tmp, "plain");
    fs.mkdirSync(plain);
    expect(enrol(plain, env)).toBe(false);
    expect(isEnrolled(plain, env)).toBe(false);
  });

  it("a .skry directory inside a checkout enrols nothing (threat C8)", () => {
    const r = repo("e");
    fs.mkdirSync(path.join(r, ".skry"));
    fs.writeFileSync(path.join(r, ".skry", "enrolled.json"), JSON.stringify({ version: 1, repositories: { [repoIdentity(r)!]: {} } }));
    expect(isEnrolled(r, env)).toBe(false);
  });

  it("treats a corrupt file as empty and repairs it on the next enrolment", () => {
    const r = repo("f");
    fs.mkdirSync(path.dirname(enrolmentFile(env)), { recursive: true });
    fs.writeFileSync(enrolmentFile(env), "{not json");
    expect(isEnrolled(r, env)).toBe(false);
    enrol(r, env);
    expect(isEnrolled(r, env)).toBe(true);
    expect(fs.readdirSync(path.dirname(enrolmentFile(env)))).toEqual(["enrolled.json"]);
  });
});
