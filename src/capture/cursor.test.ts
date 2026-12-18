import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSessionUsage } from "../api/usage";
import { openDatabase } from "../db/database";
import { all, get, type Db } from "../db/driver";
import { getSessionById } from "../db/sessions";
import type { PreCheckResult } from "../pipeline";
import { handleHookEvent } from "./hook";
import { parseHookInput } from "./hookInput";
import { getToolCallRows, getUsageRows, storeUsage } from "./usage";
import { drain } from "./worker";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe", windowsHide: true }).toString().trim();

beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skry-cursor-")));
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
});

function withDb<T>(fn: (db: Db) => T): T {
  const db = openDatabase(repo);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const CANARY = "SKRY-CANARY-7f3a9c";

/** The input Cursor sends (cursor.com/docs/agent/hooks, common schema plus the event's fields). */
function cursorInput(event: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    conversation_id: "conv-1",
    generation_id: "gen-1",
    model: "claude-opus-4-7-thinking-max",
    hook_event_name: event,
    cursor_version: "3.4.0",
    workspace_roots: [repo],
    user_email: "dev@example.com",
    transcript_path: null,
    ...extra,
  });
}

const fire = (event: string, extra: Record<string, unknown> = {}) =>
  handleHookEvent(parseHookInput("cursor", event, cursorInput(event, extra)), "project", { startWorker: () => undefined }).result;

const tool = (name: string, id: string | null, duration: number, extra: Record<string, unknown> = {}) => ({
  tool_name: name,
  tool_input: { command: CANARY },
  tool_output: JSON.stringify({ stdout: CANARY }),
  ...(id === null ? {} : { tool_use_id: id }),
  cwd: repo,
  duration,
  ...extra,
});

describe("Cursor postToolUse input", () => {
  it("reads tool name, duration, tool use id and interruption, nothing else", () => {
    const ok = parseHookInput("cursor", "postToolUse", cursorInput("postToolUse", tool("Shell", "abc123", 5432)));
    expect(ok).toMatchObject({ toolName: "Shell", durationMs: 5432, toolUseId: "abc123", interrupted: false });
    expect(JSON.stringify(ok)).not.toContain(CANARY);
    const failed = parseHookInput(
      "cursor",
      "postToolUseFailure",
      cursorInput("postToolUseFailure", tool("Shell", "x", 5000, { error_message: CANARY, failure_type: "timeout", is_interrupt: true }))
    );
    expect(failed).toMatchObject({ toolName: "Shell", durationMs: 5000, interrupted: true });
    expect(JSON.stringify(failed)).not.toContain(CANARY);
  });

  it("stores odd tool names as unknown and drops odd ids and durations", () => {
    const odd = parseHookInput("cursor", "postToolUse", cursorInput("postToolUse", tool("bad\nname", "id with spaces", -1)));
    expect(odd).toMatchObject({ toolName: "unknown", toolUseId: null, durationMs: null });
    expect(parseHookInput("cursor", "postToolUse", cursorInput("postToolUse", tool("MCP:github/search_issues", "t1", 12))).toolName).toBe("MCP:github/search_issues");
  });
});

describe("Cursor tool calls from postToolUse hooks", () => {
  const checkAt = async (): Promise<PreCheckResult[]> => [{ kind: "test", passed: 1, failed: 0, total: 1, coverage_pct: null, runtime_ms: 1, raw_output: "" }];

  it("counts calls, failures and durations on the open session; tokens and cost stay not reported", async () => {
    withDb(() => undefined);
    expect(fire("postToolUse", tool("Shell", "t0", 10))).toBe("tool-no-session");
    expect(fire("sessionStart")).toBe("opened");
    expect(fire("postToolUse", tool("Shell", "t1", 5432))).toBe("tool-counted");
    // The same call from a second hook scope.
    expect(fire("postToolUse", tool("Shell", "t1", 5432))).toBe("tool-duplicate");
    expect(fire("postToolUse", tool("Read", "t2", 40))).toBe("tool-counted");
    expect(fire("postToolUseFailure", tool("Shell", "t3", 30000, { failure_type: "timeout", error_message: CANARY, is_interrupt: false }))).toBe("tool-counted");
    expect(fire("postToolUseFailure", tool("Write", "t4", 15, { failure_type: "error", is_interrupt: true }))).toBe("tool-counted");
    // No id: counted, not de-duplicated.
    expect(fire("postToolUse", tool("Read", null, 60))).toBe("tool-counted");
    fs.writeFileSync(path.join(repo, "a.txt"), "1\n2\n");
    expect(fire("sessionEnd", { reason: "completed", duration_ms: 60000 })).toBe("closed");
    // Just after sessionEnd, before the worker ran: still this session's.
    expect(fire("postToolUse", tool("Grep", "t5", 7))).toBe("tool-counted");

    await drain(repo, { checkAt });

    const id = withDb((db) => get<{ id: string }>(db, "SELECT id FROM sessions WHERE capture_source = 'cursor'")!.id);
    withDb((db) => {
      const calls = getToolCallRows(db, id).map((t) => [t.source, t.tool_name, t.count, t.errors, t.total_ms]);
      expect(calls).toEqual([
        ["cursor-hooks", "Read", 2, 0, 100],
        ["cursor-hooks", "Shell", 2, 1, 35432],
        ["cursor-hooks", "Grep", 1, 0, 7],
        ["cursor-hooks", "Write", 1, 0, 15],
      ]);
      const [row, ...more] = getUsageRows(db, id);
      expect(more).toEqual([]);
      expect(row).toMatchObject({ source: "cursor-hooks", agent_session_id: "conv-1", input_tokens: null, output_tokens: null, cost_usd: null, cost_source: null });
      const s = getSessionById(db, id)!;
      expect(s).toMatchObject({ capture_state: "done", cost_usd: null, cost_source: "unknown", tokens: null });
      const usage = buildSessionUsage(s, getUsageRows(db, id) as never, getToolCallRows(db, id));
      expect(usage.tool_calls.map((t) => t.tool_name)).toEqual(["Read", "Shell", "Grep", "Write"]);
      expect(usage.input_tokens).toBeNull();
      // Nothing the tools carried reached the database.
      expect(JSON.stringify(all(db, "SELECT * FROM capture_events")) + JSON.stringify(calls)).not.toContain(CANARY);
    });

    // Once the session is scored, a late hook has nowhere to go.
    expect(fire("postToolUse", tool("Shell", "t6", 1))).toBe("tool-no-session");
  });

  it("a retried worker attempt keeps the counts the hooks added", () => {
    withDb(() => undefined);
    expect(fire("sessionStart")).toBe("opened");
    expect(fire("postToolUse", tool("Shell", "t1", 100))).toBe("tool-counted");
    const id = withDb((db) => get<{ id: string }>(db, "SELECT id FROM sessions")!.id);
    const row = { source: "cursor-hooks" as const, agentSessionId: "conv-1", model: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null, costSource: null, toolCalls: [], startedAt: null, endedAt: null, activeMs: null, parseStats: null };
    withDb((db) => {
      storeUsage(db, id, [row]);
      storeUsage(db, id, [row]);
      expect(getToolCallRows(db, id).map((t) => [t.tool_name, t.count])).toEqual([["Shell", 1]]);
      expect(getUsageRows(db, id)).toHaveLength(1);
    });
  });

  it("ignores tool events from Claude Code (its tool calls come from the transcript)", () => {
    withDb(() => undefined);
    const input = parseHookInput("claude-code", "PostToolUse", JSON.stringify({ session_id: "s1", cwd: repo, tool_name: "Bash", duration: 5 }));
    expect(handleHookEvent(input, "project", { startWorker: () => undefined }).result).toBe("recorded");
  });
});
