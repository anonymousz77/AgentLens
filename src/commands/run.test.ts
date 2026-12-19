import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/database";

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

  it("reports a command that cannot be started, ends the session unscored and exits non-zero", () => {
    const run = skry("run", "--agent", "test", "--", "skry-no-such-program-xyz");
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/Could not start skry-no-such-program-xyz: .*ENOENT/);
    expect(run.stderr).toMatch(/ended without running the agent; it is not scored/);
    const db = openDatabase(repo);
    try {
      const last = db.prepare("SELECT ended_at, ended_reason, live_pid FROM sessions ORDER BY started_at DESC LIMIT 1").get() as {
        ended_at: string | null;
        ended_reason: string | null;
        live_pid: number | null;
      };
      expect(last.ended_reason).toBe("spawn-failed");
      expect(last.ended_at).not.toBeNull();
      expect(last.live_pid).toBeNull();
    } finally {
      db.close();
    }
  });
});
