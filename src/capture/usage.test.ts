import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANARY, generateClaudeTranscript } from "../../test/fixtures/capture/generate";
import { generateOtlp } from "../../test/fixtures/capture/otlp";
import { parseLogs } from "../otel/otlp";
import { openOtelStore, storeTelemetry } from "../otel/store";
import { openDatabase } from "../db/database";
import { all, get, openSqlite, type Db } from "../db/driver";
import { insertSession } from "../db/sessions";
import { takeSnapshot } from "../git/snapshot";
import type { PreCheckResult } from "../pipeline";
import { TranscriptAccumulator } from "./claudeTranscript";
import { closeHookSession, openHookSession } from "./store";
import { addToolCall, getToolCallRows, getUsageRows, storeUsage } from "./usage";
import type { ReaderDeps } from "./readers";
import { drain } from "./worker";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let repo: string;
let claudeHome: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe", windowsHide: true }).toString().trim();

beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skry-usage-")));
  claudeHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skry-claude-home-")));
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "a.txt"), "1\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".skry/\n");
  git("add", ".");
  git("commit", "-qm", "init");
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(claudeHome, { recursive: true, force: true });
});

function withDb<T>(fn: (db: Db) => T): T {
  const db = openDatabase(repo);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const result = (kind: PreCheckResult["kind"], passed: number, failed: number): PreCheckResult => ({
  kind,
  passed,
  failed,
  total: passed + failed,
  coverage_pct: null,
  runtime_ms: 1,
  raw_output: "",
});

/** Every byte Skry wrote under `.skry/`: the database, its WAL and the logs. */
function skryBytes(): string {
  let out = "";
  for (const entry of fs.readdirSync(path.join(repo, ".skry"), { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) out += fs.readFileSync(path.join(entry.parentPath, entry.name)).toString("latin1");
  }
  return out;
}

async function scoreHookSession(fx: ReturnType<typeof generateClaudeTranscript>, readers: ReaderDeps = {}): Promise<string> {
  const id = withDb((db) => {
    const opened = openHookSession(db, {
      repoRoot: repo,
      dataDir: path.join(repo, ".skry"),
      source: "claude-code",
      agentSessionId: fx.sessionId,
      transcriptPath: fx.transcriptPath,
      s0Sha: takeSnapshot(repo),
      headSha: null,
      now: new Date(fx.window.startMs),
    });
    return (opened as { sessionId: string }).sessionId;
  });
  fs.writeFileSync(path.join(repo, "a.txt"), "1\n2\n");
  withDb((db) =>
    closeHookSession(db, {
      repoRoot: repo,
      source: "claude-code",
      agentSessionId: fx.sessionId,
      s1Sha: takeSnapshot(repo),
      headSha: null,
      reason: "prompt_input_exit",
      transcriptPath: fx.transcriptPath,
      now: new Date(fx.window.endMs),
    })
  );
  await drain(repo, {
    checkAt: async () => [result("test", 3, 0)],
    readers: { env: { CLAUDE_CONFIG_DIR: claudeHome }, quiet: async () => {}, sleep: async () => {}, ...readers },
  });
  return id;
}

describe("worker: transcript usage and cost for a Claude Code hook session", () => {
  it("stores the transcript's usage and tool calls and prices the session", async () => {
    const fx = generateClaudeTranscript(claudeHome, { seed: 42, subagents: 2, truncateLast: true, outsideWindow: 2 });
    const id = await scoreHookSession(fx);
    withDb((db) => {
      const s = get<{ tokens: number; cost_usd: number; cost_source: string; cost_estimated: number; capture_state: string }>(
        db,
        "SELECT tokens, cost_usd, cost_source, cost_estimated, capture_state FROM sessions WHERE id = ?",
        id
      )!;
      const e = fx.expected;
      expect(s.capture_state).toBe("done");
      expect(s.cost_source).toBe("priced");
      expect(s.cost_estimated).toBe(0);
      expect(s.cost_usd).toBeCloseTo(e.costUsd!, 9);
      expect(s.tokens).toBe(e.inputTokens! + e.outputTokens! + e.cacheReadTokens! + e.cacheWriteTokens!);

      const [row, ...more] = getUsageRows(db, id);
      expect(more).toEqual([]);
      expect(row).toMatchObject({
        source: "claude-code-transcript",
        agent_session_id: fx.sessionId,
        model: e.model,
        input_tokens: e.inputTokens,
        output_tokens: e.outputTokens,
        cache_read_tokens: e.cacheReadTokens,
        cache_write_tokens: e.cacheWriteTokens,
        cost_source: "priced",
        active_ms: e.activeMs,
        started_at: e.startedAt,
        ended_at: e.endedAt,
      });
      expect(row!.parse_stats).toEqual(e.parseStats);
      expect(getToolCallRows(db, id).map((t) => ({ name: t.tool_name, count: t.count, errors: t.errors, totalMs: t.total_ms }))).toEqual(
        [...e.toolCalls].sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1))
      );
    });
  });

  it("never lets prompt, assistant or tool text reach the database or the log (C1 canary)", async () => {
    const fx = generateClaudeTranscript(claudeHome, { seed: 7, subagents: 1, garbage: 2, truncateLast: true });
    expect(fs.readFileSync(fx.transcriptPath, "utf8")).toContain(CANARY);
    await scoreHookSession(fx);
    const bytes = skryBytes();
    expect(bytes.length).toBeGreaterThan(0);
    expect(bytes).not.toContain(CANARY);
  });

  it("still scores the session when a transcript file disappears between resolving and reading", async () => {
    const fx = generateClaudeTranscript(claudeHome, { seed: 11, subagents: 2 });
    let deleted = "";
    const id = await scoreHookSession(fx, {
      quiet: async (files) => {
        // A subagent transcript is removed after the files were resolved.
        expect(files.length).toBeGreaterThan(1);
        deleted = files[1]!;
        fs.rmSync(deleted);
      },
    });
    expect(deleted).not.toBe("");
    withDb((db) => {
      expect(getUsageRows(db, id)).toEqual([]);
      expect(get(db, "SELECT capture_state, score_status, cost_source FROM sessions WHERE id = ?", id)).toEqual({
        capture_state: "done",
        score_status: "scored",
        cost_source: "unknown",
      });
      expect(get<{ score: number | null }>(db, "SELECT score FROM sessions WHERE id = ?", id)!.score).not.toBeNull();
    });
    const log = fs.readFileSync(path.join(repo, ".skry", "logs", "hooks.log"), "utf8");
    expect(log).toContain("transcript-read-failed ENOENT");
    expect(log).not.toContain(path.basename(deleted));
  });

  it("still scores the session when the telemetry store cannot be read", async () => {
    const fx = generateClaudeTranscript(claudeHome, { seed: 12 });
    // A store from another version: the table exists but not the columns the reader queries.
    const store = path.join(claudeHome, "otel.db");
    const foreign = openSqlite(store);
    foreign.exec("CREATE TABLE otel_events (x INTEGER)");
    foreign.close();
    const id = await scoreHookSession(fx, { otelStore: store });
    withDb((db) => {
      expect(getUsageRows(db, id).map((u) => u.source)).toEqual(["claude-code-transcript"]);
      expect(get(db, "SELECT capture_state, cost_source FROM sessions WHERE id = ?", id)).toEqual({ capture_state: "done", cost_source: "priced" });
    });
    expect(fs.readFileSync(path.join(repo, ".skry", "logs", "hooks.log"), "utf8")).toMatch(/otel-read-failed/);
  });

  it("leaves usage out and logs a code when the transcript path points outside the projects directory", async () => {
    const fx = generateClaudeTranscript(claudeHome, { seed: 3 });
    const forged = path.join(repo, "forged.jsonl");
    fs.copyFileSync(fx.transcriptPath, forged);
    const id = await scoreHookSession({ ...fx, transcriptPath: forged });
    withDb((db) => {
      expect(getUsageRows(db, id)).toEqual([]);
      expect(get(db, "SELECT cost_usd, cost_source FROM sessions WHERE id = ?", id)).toEqual({ cost_usd: null, cost_source: "unknown" });
    });
    expect(fs.readFileSync(path.join(repo, ".skry", "logs", "hooks.log"), "utf8")).toContain("transcript-outside-projects");
  });
});

describe("worker: OTLP usage next to the transcript", () => {
  function storeFor(fx: ReturnType<typeof generateClaudeTranscript>, seed: number, drop: number): string {
    const file = path.join(claudeHome, "otel", "otel.db");
    const db = openOtelStore(file);
    try {
      storeTelemetry(db, generateOtlp(fx, { seed, drop }).logs.flatMap((b) => parseLogs(b, 1).kept), [], Date.now());
    } finally {
      db.close();
    }
    return file;
  }

  it("uses Claude Code's reported cost when the events cover every request", async () => {
    const fx = generateClaudeTranscript(claudeHome, { seed: 51, subagents: 1 });
    const otel = generateOtlp(fx, { seed: 51 });
    const id = await scoreHookSession(fx, { otelStore: storeFor(fx, 51, 0) });
    withDb((db) => {
      const s = get<{ cost_usd: number; cost_source: string; tokens: number }>(db, "SELECT cost_usd, cost_source, tokens FROM sessions WHERE id = ?", id)!;
      expect(s.cost_source).toBe("reported");
      expect(s.cost_usd).toBeCloseTo(otel.expected.costUsd!, 9);
      // Tokens still come from the transcript.
      const e = fx.expected;
      expect(s.tokens).toBe(e.inputTokens! + e.outputTokens! + e.cacheReadTokens! + e.cacheWriteTokens!);
      expect(getUsageRows(db, id).map((r) => [r.source, r.cost_source])).toEqual([
        ["claude-code-otel", "reported"],
        ["claude-code-transcript", "priced"],
      ]);
    });
    expect(skryBytes()).not.toContain(CANARY);
  });

  it("prices the transcript when the receiver missed a request", async () => {
    const fx = generateClaudeTranscript(claudeHome, { seed: 52 });
    const id = await scoreHookSession(fx, { otelStore: storeFor(fx, 52, 2) });
    withDb((db) => {
      const s = get<{ cost_usd: number; cost_source: string }>(db, "SELECT cost_usd, cost_source FROM sessions WHERE id = ?", id)!;
      expect(s.cost_source).toBe("priced");
      expect(s.cost_usd).toBeCloseTo(fx.expected.costUsd!, 9);
    });
  });
});

describe("C1 property: random extra fields carrying the canary never reach the database", () => {
  it("holds for any extra fields on any line type, and for malformed lines", () => {
    const key = fc.string({ minLength: 1, maxLength: 12 }).filter((k) => !["type", "message", "timestamp", "requestId", "subtype", "durationMs", "__proto__"].includes(k));
    const extra = fc.dictionary(key, fc.constant(`${CANARY} secret`), { maxKeys: 4 });
    const line = fc.oneof(
      extra.map((x) =>
        JSON.stringify({
          ...x,
          type: "assistant",
          timestamp: "2026-12-18T10:00:00Z",
          requestId: "req_1",
          message: { ...x, id: "m1", model: "claude-opus-5-5", content: [{ type: "text", text: CANARY, ...x }, { type: "tool_use", id: "t1", name: "Bash", input: { c: CANARY } }], usage: { input_tokens: 1, output_tokens: 2 } },
        })
      ),
      extra.map((x) =>
        JSON.stringify({ ...x, type: "user", timestamp: "2026-12-18T10:00:01Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: CANARY, ...x }] } })
      ),
      extra.map((x) => JSON.stringify({ ...x, type: "user", timestamp: "2026-12-18T10:00:02Z", message: { role: "user", content: `${CANARY} prompt` } })),
      extra.map((x) => JSON.stringify({ ...x, type: "ai-title", aiTitle: CANARY })),
      fc.constant(`{"type":"assistant","message":"${CANARY}`)
    );
    const db = openDatabase(repo);
    try {
      const sessionId = insertSession(db, { repo_path: repo, agent_name: "claude-code", git_base_sha: null, notes: null });
      fc.assert(
        fc.property(fc.array(line, { minLength: 1, maxLength: 20 }), (lines) => {
          const acc = new TranscriptAccumulator({ startMs: 0, endMs: Number.MAX_SAFE_INTEGER });
          for (const l of lines) acc.line(l);
          storeUsage(db, sessionId, [acc.result("agent")]);
          const stored = JSON.stringify([
            all(db, "SELECT * FROM agent_usage WHERE session_id = ?", sessionId),
            all(db, "SELECT * FROM tool_calls WHERE session_id = ?", sessionId),
          ]);
          expect(stored).not.toContain(CANARY);
        }),
        { numRuns: 150 }
      );
    } finally {
      db.close();
    }
  });
});

describe("tool call storage", () => {
  it("adds hook-reported tool calls one at a time and keeps durations that were reported", () => {
    withDb((db) => {
      const id = insertSession(db, { repo_path: repo, agent_name: "cursor", git_base_sha: null, notes: null });
      addToolCall(db, id, "cursor-hooks", "Shell", false, 120);
      addToolCall(db, id, "cursor-hooks", "Shell", true, null);
      addToolCall(db, id, "cursor-hooks", "Read", false, null);
      expect(getToolCallRows(db, id)).toEqual([
        { source: "cursor-hooks", tool_name: "Shell", count: 2, errors: 1, total_ms: 120 },
        { source: "cursor-hooks", tool_name: "Read", count: 1, errors: 0, total_ms: null },
      ]);
    });
  });

  it("a retried worker attempt replaces a source's rows instead of adding to them", () => {
    withDb((db) => {
      const id = insertSession(db, { repo_path: repo, agent_name: "claude-code", git_base_sha: null, notes: null });
      const u = {
        source: "claude-code-transcript" as const,
        agentSessionId: "a",
        model: "claude-opus-5-5",
        inputTokens: 1,
        outputTokens: 2,
        cacheReadTokens: 3,
        cacheWriteTokens: 4,
        costUsd: 0.1,
        costSource: "priced" as const,
        toolCalls: [{ name: "Bash", count: 2, errors: 0, totalMs: 10 }],
        startedAt: null,
        endedAt: null,
        activeMs: null,
        parseStats: null,
      };
      storeUsage(db, id, [u]);
      storeUsage(db, id, [u]);
      expect(getUsageRows(db, id)).toHaveLength(1);
      expect(getToolCallRows(db, id)).toEqual([{ source: "claude-code-transcript", tool_name: "Bash", count: 2, errors: 0, total_ms: 10 }]);
    });
  });
});
