import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// Every database runAgentRun opens, to check it is closed.
const opened: Array<{ closed: boolean }> = [];
vi.mock("../db/database", async (importOriginal) => {
  const m = await importOriginal<typeof import("../db/database")>();
  return {
    ...m,
    openDatabase: (repoRoot: string) => {
      const db = m.openDatabase(repoRoot);
      const entry = { closed: false };
      opened.push(entry);
      const close = db.close.bind(db);
      db.close = () => {
        entry.closed = true;
        close();
      };
      return db;
    },
  };
});

const { openDatabase } = await import("../db/database");
const { runAgentRun } = await import("./run");

let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe", windowsHide: true });

beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skry-run-start-")));
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(repo, "README.md"), "x\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".skry/\n");
  git("add", ".");
  git("commit", "-qm", "init");
  openDatabase(repo).close(); // as `skry init` leaves it
  opened.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(repo, { recursive: true, force: true });
});

/** Runs `skry run` with a spawn that throws synchronously, as cross-spawn does for values cmd.exe cannot take. */
async function runWithThrowingSpawn(command: string[], error: Error) {
  const exits: Array<number | undefined> = [];
  const errors: string[] = [];
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exits.push(code);
  }) as never);
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    errors.push(a.map(String).join(" "));
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  const spawn = vi.fn(() => {
    throw error;
  });
  await runAgentRun(repo, command, { agent: "test" }, { spawn: spawn as never });
  return { exits, errors: errors.join("\n"), spawn };
}

function lastSession() {
  const db = openDatabase(repo);
  try {
    const s = db.prepare("SELECT id, ended_at, ended_reason, live_pid FROM sessions").all() as Array<{
      id: string;
      ended_at: string | null;
      ended_reason: string | null;
      live_pid: number | null;
    }>;
    const finals = db.prepare("SELECT COUNT(*) AS n FROM checks WHERE phase = 'final'").get() as { n: number };
    return { sessions: s, finalChecks: finals.n };
  } finally {
    db.close();
  }
}

const invalid = (message: string) => Object.assign(new TypeError(message), { code: "ERR_INVALID_ARG_VALUE" });

describe("skry run when the agent cannot be started", () => {
  it("ends the session unscored, closes the database and exits non-zero on a synchronous spawn error", async () => {
    const { exits, errors, spawn } = await runWithThrowingSpawn(
      ["codex", "line one\nline two"],
      invalid("Arguments cannot contain line breaks when executed through cmd.exe")
    );
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(exits).toEqual([1]);
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.every((d) => d.closed)).toBe(true);

    const { sessions, finalChecks } = lastSession();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.ended_at).not.toBeNull();
    expect(sessions[0]!.ended_reason).toBe("spawn-failed");
    expect(sessions[0]!.live_pid).toBeNull();
    expect(finalChecks).toBe(0);

    expect(errors).toMatch(/Could not start codex: Arguments cannot contain line breaks/);
    // A multi-line prompt through a Windows .cmd shim: say what to do instead.
    expect(errors).toMatch(/prompt.*file/i);
    expect(errors).toMatch(/not scored/);
  });

  it("does not suggest a prompt file for other values cmd.exe cannot take", async () => {
    const { exits, errors } = await runWithThrowingSpawn(
      ["agent%x"],
      invalid("The command and the file it resolves to cannot contain ^ or % on Windows")
    );
    expect(exits).toEqual([1]);
    expect(errors).toMatch(/Could not start agent%x: The command and the file it resolves to cannot contain \^ or %/);
    expect(errors).not.toMatch(/prompt/i);
    expect(lastSession().sessions[0]!.ended_reason).toBe("spawn-failed");
  });
});
