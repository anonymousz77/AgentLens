import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/database";
import { all, get, type Db } from "../db/driver";
import { getChecksByPhase, insertSession, setLivePid } from "../db/sessions";
import { takeSnapshot } from "../git/snapshot";
import { comparableKinds, type PreCheckResult } from "../pipeline";
import type { Check } from "../types";
import { handleHookEvent, openHookDatabase, sameTree } from "./hook";
import type { HookInput } from "./hookInput";
import {
  ABANDON_AFTER_MS,
  LOCK_STALE_MS,
  acquireLock,
  closeHookSession,
  heartbeat,
  nextQueued,
  openHookSession,
  recordCaptureEvent,
  releaseLock,
} from "./store";
import { drain } from "./worker";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe", windowsHide: true }).toString().trim();

beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skry-capture-")));
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "a.txt"), "1\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".skry/\n");
  git("add", ".");
  git("commit", "-qm", "init");
});
afterEach(() => {
  // A detached worker may still be closing its database handle on Windows.
  fs.rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const dataDir = () => path.join(repo, ".skry");

function withDb<T>(fn: (db: Db) => T): T {
  const db = openDatabase(repo);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const open = (db: Db, id: string, now?: Date) =>
  openHookSession(db, {
    repoRoot: repo,
    dataDir: dataDir(),
    source: "claude-code",
    agentSessionId: id,
    transcriptPath: null,
    s0Sha: takeSnapshot(repo),
    headSha: null,
    now,
  });

const close = (db: Db, id: string, now?: Date) =>
  closeHookSession(db, {
    repoRoot: repo,
    source: "claude-code",
    agentSessionId: id,
    s1Sha: takeSnapshot(repo),
    headSha: null,
    reason: "prompt_input_exit",
    transcriptPath: null,
    now,
  });

const state = (db: Db, id: string) =>
  get<{ capture_state: string; ended_reason: string | null; overlapped: number; s1_sha: string | null }>(
    db,
    "SELECT capture_state, ended_reason, overlapped, s1_sha FROM sessions WHERE id = ?",
    id
  );

describe("opening and closing hook sessions", () => {
  it("a repeated SessionStart for the same agent session keeps the open one", () => {
    withDb((db) => {
      const first = open(db, "s-1");
      const again = open(db, "s-1");
      expect(first.action).toBe("opened");
      expect(again).toEqual({ action: "kept", sessionId: (first as { sessionId: string }).sessionId });
      expect(all(db, "SELECT id FROM sessions")).toHaveLength(1);
    });
  });

  it("leaves the repository to a manual or live session already open", () => {
    withDb((db) => {
      fs.writeFileSync(path.join(dataDir(), "active.json"), "{}");
      expect(open(db, "s-1").action).toBe("skipped-live-session");
      fs.rmSync(path.join(dataDir(), "active.json"));

      const live = insertSession(db, { repo_path: repo, agent_name: "x", git_base_sha: null, notes: null });
      setLivePid(db, live, process.pid);
      expect(open(db, "s-1").action).toBe("skipped-live-session");
      // A `skry run` that died without ending its session does not block hooks.
      setLivePid(db, live, 2 ** 22 + 12345);
      expect(open(db, "s-1").action).toBe("opened");
    });
  });

  it("marks two active agent sessions as overlapped and abandons one idle for two hours", () => {
    withDb((db) => {
      const t0 = new Date("2026-12-17T10:00:00Z");
      const a = open(db, "agent-a", t0) as { sessionId: string };
      const b = open(db, "agent-b", new Date(t0.getTime() + 60_000)) as { sessionId: string; overlapped: boolean };
      expect(b.overlapped).toBe(true);
      expect(state(db, a.sessionId)?.overlapped).toBe(1);

      // agent-b stays active (a hook event); agent-a goes quiet.
      recordCaptureEvent(db, "claude-code", "agent-b", "PostToolUse", new Date(t0.getTime() + ABANDON_AFTER_MS));
      const c = open(db, "agent-c", new Date(t0.getTime() + ABANDON_AFTER_MS + 120_000)) as { abandoned: string[] };
      expect(c.abandoned).toEqual([a.sessionId]);
      expect(state(db, a.sessionId)).toMatchObject({ capture_state: "pending", ended_reason: "abandoned" });
      expect(state(db, b.sessionId)?.capture_state).toBe("open");
    });
  });

  it("a late SessionEnd for an abandoned session opens a continuation instead of rewriting it", () => {
    withDb((db) => {
      const t0 = new Date("2026-12-17T10:00:00Z");
      const a = open(db, "agent-a", t0) as { sessionId: string };
      open(db, "agent-b", new Date(t0.getTime() + ABANDON_AFTER_MS + 1)); // abandons agent-a
      const before = state(db, a.sessionId);
      fs.writeFileSync(path.join(repo, "a.txt"), "1\n2\n");
      const out = close(db, "agent-a", new Date(t0.getTime() + ABANDON_AFTER_MS + 60_000));
      expect(out.action).toBe("continuation");
      expect(state(db, a.sessionId)).toEqual(before);
      const cont = get<{ s0_sha: string; capture_state: string }>(
        db,
        "SELECT s0_sha, capture_state FROM sessions WHERE id = ?",
        (out as { sessionId: string }).sessionId
      );
      expect(cont).toEqual({ s0_sha: before?.s1_sha, capture_state: "pending" });
    });
  });

  it("SessionEnd closes the open session and queues it", () => {
    withDb((db) => {
      const a = open(db, "s-1") as { sessionId: string };
      expect(close(db, "s-1").action).toBe("closed");
      expect(state(db, a.sessionId)).toMatchObject({ capture_state: "pending", ended_reason: "prompt_input_exit" });
      expect(close(db, "unknown").action).toBe("none");
    });
  });
});

describe("worker lock", () => {
  it("one holder at a time; a stale heartbeat frees it; a taken-over worker learns it", () => {
    withDb((db) => {
      const t0 = new Date("2026-12-17T10:00:00Z");
      const a = { owner: "a", pid: 1 };
      const b = { owner: "b", pid: 2 };
      expect(acquireLock(db, a, t0)).toBe(true);
      expect(acquireLock(db, b, new Date(t0.getTime() + 1000))).toBe(false);
      expect(acquireLock(db, b, new Date(t0.getTime() + LOCK_STALE_MS + 1))).toBe(true);
      expect(heartbeat(db, a)).toBe(false);
      releaseLock(db, a); // not the holder: no effect
      expect(acquireLock(db, a, new Date(t0.getTime() + LOCK_STALE_MS + 2))).toBe(false);
      releaseLock(db, b);
      expect(acquireLock(db, a)).toBe(true);
    });
  });
});

const result = (kind: PreCheckResult["kind"], passed: number, failed: number, extra: Partial<PreCheckResult> = {}): PreCheckResult => ({
  kind,
  passed,
  failed,
  total: passed + failed,
  coverage_pct: null,
  runtime_ms: 1,
  raw_output: "",
  ...extra,
});

describe("worker", () => {
  it("checks s0 when the session opens and scores s1 against it when it ends", async () => {
    const opened = withDb((db) => open(db, "s-1") as { sessionId: string });
    const s0 = withDb((db) => get<{ s0_sha: string }>(db, "SELECT s0_sha FROM sessions")!.s0_sha);
    const checkAt = vi.fn(async (_root: string, sha: string) =>
      sha === s0 ? [result("test", 10, 0), result("lint", 0, 0)] : [result("test", 8, 2), result("lint", 0, 0)]
    );
    expect((await drain(repo, { checkAt })).processed).toEqual([opened.sessionId]);
    expect(checkAt).toHaveBeenCalledTimes(1);

    fs.writeFileSync(path.join(repo, "a.txt"), "1\n2\n");
    withDb((db) => close(db, "s-1"));
    await drain(repo, { checkAt });
    expect(checkAt).toHaveBeenCalledTimes(2);

    withDb((db) => {
      const row = get<{ score: number; score_status: string; capture_state: string; cost_source: string }>(
        db,
        "SELECT score, score_status, capture_state, cost_source FROM sessions WHERE id = ?",
        opened.sessionId
      );
      // No transcript: an agent session's cost is unknown, never a diff estimate (§9).
      expect(row).toMatchObject({ score_status: "scored", capture_state: "done", cost_source: "unknown" });
      expect(get(db, "SELECT cost_usd, cost_estimated FROM sessions WHERE id = ?", opened.sessionId)).toEqual({ cost_usd: null, cost_estimated: 0 });
      expect(row!.score).toBeLessThan(100);
      expect(getChecksByPhase(db, opened.sessionId, "baseline")).toHaveLength(2);
      expect(all(db, "SELECT id FROM regressions WHERE session_id = ?", opened.sessionId).length).toBeGreaterThan(0);
      expect(get<{ files_changed: number }>(db, "SELECT files_changed FROM diffs WHERE session_id = ?", opened.sessionId)?.files_changed).toBe(1);
      expect(nextQueued(db)).toBeUndefined();
    });
  });

  it("does nothing while another worker holds the lock", async () => {
    withDb((db) => {
      open(db, "s-1");
      acquireLock(db, { owner: "other", pid: 1 });
    });
    const checkAt = vi.fn(async () => [result("test", 1, 0)]);
    expect(await drain(repo, { checkAt })).toEqual({ ran: false, processed: [], failed: [] });
    expect(checkAt).not.toHaveBeenCalled();
  });

  it("sets a row aside as failed after three attempts and carries on with the next", async () => {
    const bad = withDb((db) => (open(db, "bad") as { sessionId: string }).sessionId);
    fs.writeFileSync(path.join(repo, "a.txt"), "different tree\n");
    const good = withDb((db) => (open(db, "good") as { sessionId: string }).sessionId);
    const badSha = withDb((db) => get<{ s0_sha: string }>(db, "SELECT s0_sha FROM sessions WHERE id = ?", bad)!.s0_sha);
    const checkAt = vi.fn(async (_r: string, sha: string) => {
      if (sha === badSha) throw new Error("worktree failed");
      return [result("test", 1, 0)];
    });
    const out = await drain(repo, { checkAt });
    expect(out.failed).toEqual([bad]);
    expect(out.processed).toEqual([good]);
    expect(checkAt.mock.calls.filter(([, sha]) => sha === badSha)).toHaveLength(3);
    withDb((db) => {
      expect(get(db, "SELECT capture_state, score_status FROM sessions WHERE id = ?", bad)).toEqual({
        capture_state: "failed",
        score_status: "capture-failed",
      });
      expect(get<{ baseline_at: string | null }>(db, "SELECT baseline_at FROM sessions WHERE id = ?", good)?.baseline_at).not.toBeNull();
      expect(nextQueued(db)).toBeUndefined();
    });
    // A later worker leaves the failed row alone.
    await drain(repo, { checkAt });
    expect(checkAt.mock.calls.filter(([, sha]) => sha === badSha)).toHaveLength(3);
  });
});

describe("score status", () => {
  const check = (kind: Check["kind"], total: number, extra: Partial<Check> = {}): Check => ({
    id: kind,
    session_id: "s",
    kind,
    phase: "baseline",
    passed: total,
    failed: 0,
    total,
    coverage_pct: null,
    runtime_ms: 1,
    raw_output: null,
    ...extra,
  });

  it("leaves out kinds whose baseline did not run, and never scores against nothing", () => {
    expect(comparableKinds([check("test", 5), check("lint", 0)], [check("test", 5), check("lint", 0)]).status).toBe("scored");
    const partial = comparableKinds([check("test", 5), check("type", 0, { timed_out: 1 })], [check("test", 5), check("type", 0)]);
    expect(partial).toEqual({ kinds: new Set(["test"]), status: "partial" });
    expect(comparableKinds([check("test", 0, { start_failed: 1 })], [check("test", 3)]).status).toBe("no-baseline");
    expect(comparableKinds([check("test", 0), check("lint", 2)], [check("test", 0), check("lint", 2)]).status).toBe("checks-unrunnable");
  });

  it("leaves out tests whose baseline output was not recognised", () => {
    const unparsed = check("test", 0, { unparsed: 1 });
    expect(comparableKinds([unparsed, check("lint", 2)], [unparsed, check("lint", 2)])).toEqual({ kinds: new Set(["lint"]), status: "partial" });
    expect(comparableKinds([unparsed], [check("test", 3)]).status).toBe("no-baseline");
  });
});

describe("hook entry", () => {
  const input = (event: string, id = "sess-1", cwd: string = repo): HookInput => ({
    agent: "claude-code",
    event,
    agentSessionId: id,
    transcriptPath: null,
    cwd,
    source: "startup",
    reason: event === "SessionEnd" ? "logout" : null,
    model: null,
    workspaceRoots: [],
    toolName: null,
    durationMs: null,
    toolUseId: null,
    interrupted: false,
  });

  it("does nothing in a repository that was never initialised, or needs a migration", () => {
    expect(handleHookEvent(input("SessionStart"), "project").result).toBe("not-initialised");
    fs.mkdirSync(path.join(repo, ".agentlens"));
    expect(openHookDatabase(repo)).toEqual({ skip: "needs-migration" });
    fs.rmSync(path.join(repo, ".agentlens"), { recursive: true });
    withDb((db) => db.prepare("UPDATE meta SET value = '4' WHERE key = 'schema_version'").run());
    expect(handleHookEvent(input("SessionStart"), "project").result).toBe("needs-migration");
  });

  it("does nothing for a user-scope hook in a repository that is not enrolled", () => {
    withDb(() => undefined);
    const env = { ...process.env, SKRY_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "skry-cfg-")) };
    expect(handleHookEvent(input("SessionStart"), "user", { env, startWorker: () => undefined }).result).toBe("not-enrolled");
  });

  it("opens on SessionStart, records other events, closes on SessionEnd, and starts the worker for both", () => {
    withDb(() => undefined);
    const started: string[] = [];
    const startWorker = (root: string) => started.push(root);
    expect(handleHookEvent(input("SessionStart"), "project", { startWorker }).result).toBe("opened");
    expect(handleHookEvent(input("PostToolUse"), "project", { startWorker }).result).toBe("recorded");
    expect(handleHookEvent(input("SessionEnd"), "project", { startWorker }).result).toBe("closed");
    expect(started).toEqual([repo, repo]);
    withDb((db) => expect(all(db, "SELECT event FROM capture_events").map((r) => (r as { event: string }).event)).toEqual([
      "SessionStart",
      "PostToolUse",
      "SessionEnd",
    ]));
  });
});

describe("turn granularity", () => {
  const input = (event: string, id = "sess-t"): HookInput => ({
    agent: "claude-code",
    event,
    agentSessionId: id,
    transcriptPath: null,
    cwd: repo,
    source: "startup",
    reason: event === "SessionEnd" ? "logout" : null,
    model: null,
    workspaceRoots: [],
    toolName: null,
    durationMs: null,
    toolUseId: null,
    interrupted: false,
  });
  const setTurn = () => {
    withDb(() => undefined);
    fs.writeFileSync(path.join(repo, ".skry", "config.json"), JSON.stringify({ hooks: { granularity: "turn" } }));
  };
  const rows = () =>
    withDb((db) =>
      all<{ turn_index: number; capture_state: string; ended_reason: string | null }>(
        db,
        "SELECT turn_index, capture_state, ended_reason FROM sessions ORDER BY turn_index"
      )
    );
  const fire = (event: string, started: string[] = []) =>
    handleHookEvent(input(event), "project", { startWorker: (root: string) => started.push(root) }).result;

  it("opens a session per prompt and closes it at Stop; SessionStart only records", () => {
    setTurn();
    const started: string[] = [];
    expect(fire("SessionStart", started)).toBe("recorded");
    expect(fire("UserPromptSubmit", started)).toBe("opened-turn");
    fs.writeFileSync(path.join(repo, "a.txt"), "2\n");
    expect(fire("Stop", started)).toBe("closed");
    expect(fire("UserPromptSubmit", started)).toBe("opened-turn");
    fs.writeFileSync(path.join(repo, "b.txt"), "x\n");
    expect(fire("StopFailure", started)).toBe("closed");
    // SessionEnd after the last Stop has nothing to close and takes no snapshot.
    expect(fire("SessionEnd", started)).toBe("none");
    expect(rows()).toEqual([
      { turn_index: 1, capture_state: "pending", ended_reason: "turn-end" },
      { turn_index: 2, capture_state: "pending", ended_reason: "api-error" },
    ]);
    expect(started).toHaveLength(4);
  });

  it("deletes a turn that changed nothing", () => {
    setTurn();
    expect(fire("UserPromptSubmit")).toBe("opened-turn");
    expect(fire("Stop")).toBe("discarded-unchanged");
    expect(rows()).toEqual([]);
  });

  it("an interrupted turn (no Stop) ends at the next prompt and is still scored", () => {
    setTurn();
    expect(fire("UserPromptSubmit")).toBe("opened-turn");
    fs.writeFileSync(path.join(repo, "a.txt"), "3\n");
    expect(fire("UserPromptSubmit")).toBe("opened-turn");
    expect(rows()).toEqual([
      { turn_index: 1, capture_state: "pending", ended_reason: "interrupted" },
      { turn_index: 2, capture_state: "open", ended_reason: null },
    ]);
  });

  it("an interrupted turn that changed nothing is dropped, not scored", () => {
    setTurn();
    fire("UserPromptSubmit");
    fire("UserPromptSubmit");
    // Turn numbers count kept turns, so the dropped one frees its number.
    expect(rows()).toEqual([{ turn_index: 1, capture_state: "open", ended_reason: null }]);
  });

  it("a late Stop for an abandoned turn scores the work after it as a continuation, once", () => {
    setTurn();
    const t0 = new Date("2026-12-17T10:00:00Z");
    const turnA = withDb((db) =>
      openHookSession(db, {
        repoRoot: repo,
        dataDir: dataDir(),
        source: "claude-code",
        agentSessionId: "sess-t",
        transcriptPath: null,
        s0Sha: takeSnapshot(repo),
        headSha: null,
        now: t0,
        turn: { sameTree: sameTree(repo) },
      })
    ) as { sessionId: string };
    // Another agent session starts two idle hours later and abandons the turn.
    withDb((db) => open(db, "other", new Date(t0.getTime() + ABANDON_AFTER_MS + 1)));
    withDb((db) => expect(state(db, turnA.sessionId)?.ended_reason).toBe("abandoned"));
    fs.writeFileSync(path.join(repo, "a.txt"), "after\n");
    expect(fire("Stop")).toBe("continuation");
    // A second late event has nothing left to continue.
    expect(fire("SessionEnd")).toBe("none");
    withDb((db) =>
      expect(
        all(db, "SELECT notes FROM sessions WHERE agent_session_id = 'sess-t' AND notes IS NOT NULL").map((r) => (r as { notes: string }).notes)
      ).toEqual(["continuation of an abandoned session"])
    );
  });

  it("the worker stores nothing for a turn deleted while its baseline ran", async () => {
    setTurn();
    fire("UserPromptSubmit");
    const id = withDb((db) => get<{ id: string }>(db, "SELECT id FROM sessions")!.id);
    await drain(repo, {
      checkAt: async () => {
        // The agent's Stop lands mid-baseline with an unchanged tree.
        expect(fire("Stop")).toBe("discarded-unchanged");
        return [result("test", 1, 0)];
      },
    });
    withDb((db) => {
      expect(get(db, "SELECT 1 AS x FROM sessions WHERE id = ?", id)).toBeUndefined();
      expect(all(db, "SELECT * FROM checks")).toEqual([]);
    });
  });
});

describe("skry hook as an agent runs it", () => {
  const entry = path.resolve(__dirname, "..", "index.ts");
  const tsx = path.resolve(__dirname, "..", "..", "node_modules", "tsx", "dist", "cli.mjs");

  it("exits 0 with empty stdout on bad input and logs a code, never the input", () => {
    withDb(() => undefined);
    const secret = "user-prompt-text-that-must-not-leak";
    const run = spawnSync(process.execPath, [tsx, entry, "hook", "claude-code", "SessionStart", "--scope", "project"], {
      cwd: repo,
      input: `{"session_id": "bad id!", "prompt": "${secret}"`,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("");
    const log = fs.readFileSync(path.join(repo, ".skry", "logs", "hooks.log"), "utf8");
    expect(log).toMatch(/claude-code SessionStart bad-json/);
    expect(log).not.toContain(secret);
  });

  it("opens a session from real hook input, the detached worker checks its baseline, and no prompt text is stored", async () => {
    withDb(() => undefined);
    const secret = "please-refactor-the-billing-module";
    const run = spawnSync(process.execPath, [tsx, entry, "hook", "claude-code", "SessionStart", "--scope", "project"], {
      cwd: repo,
      input: JSON.stringify({ session_id: "abc-123", cwd: repo, hook_event_name: "SessionStart", source: "startup", prompt: secret }),
      encoding: "utf8",
      windowsHide: true,
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("");
    // The hook returned at once; the worker it started runs the baseline (no
    // checks are configured here) and releases its lock.
    // Generous: on a loaded Windows runner one worktree check takes many seconds.
    const deadline = Date.now() + 150_000;
    let row: { baseline_at: string | null; held: number } | undefined;
    while (Date.now() < deadline) {
      row = withDb((db) =>
        get<{ baseline_at: string | null; held: number }>(
          db,
          "SELECT baseline_at, (SELECT COUNT(*) FROM capture_worker) AS held FROM sessions WHERE agent_session_id = 'abc-123'"
        )
      );
      if (row?.baseline_at && row.held === 0) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(row?.baseline_at).not.toBeNull();
    expect(row?.held).toBe(0);
    const bytes = fs.readFileSync(path.join(repo, ".skry", "skry.db"));
    expect(bytes.includes(Buffer.from(secret))).toBe(false);
  }, 180_000);
});
