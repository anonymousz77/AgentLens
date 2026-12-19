import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const entry = path.resolve(__dirname, "..", "index.ts");
const tsx = path.resolve(__dirname, "..", "..", "node_modules", "tsx", "dist", "cli.mjs");

let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe", windowsHide: true });
const skry = (...args: string[]) =>
  spawnSync(process.execPath, [tsx, entry, ...args], { cwd: repo, encoding: "utf8", windowsHide: true });

beforeAll(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skry-run-argv-")));
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(repo, "README.md"), "x\n");
  git("add", ".");
  git("commit", "-qm", "init");
  expect(skry("init").status).toBe(0);
});

afterAll(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

describe("skry run", () => {
  it("passes the agent command its arguments exactly, without a shell", () => {
    const out = path.join(repo, "argv.json");
    const script = path.join(repo, "print-argv.cjs");
    fs.writeFileSync(
      script,
      `require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));\n`
    );
    const args = ["fix the failing test", "a&b", 'x"y', "$HOME", "%PATH%", "c|d", "e;f", "g>h"];
    const run = skry("run", "--agent", "test", "--", "node", script, ...args);
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(out, "utf8"))).toEqual(args);
    // A shell would also have run `b` (and `h` would be a file): nothing was created.
    expect(fs.existsSync(path.join(repo, "h"))).toBe(false);
    // Node warns (DEP0190) when arguments are passed to a shell: nothing of the kind.
    expect(run.stderr).not.toMatch(/DEP0190/);
  });

  it("reports a command that cannot be started and exits non-zero", () => {
    const run = skry("run", "--agent", "test", "--", "skry-no-such-program-xyz");
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/Failed to spawn command/);
  });
});
