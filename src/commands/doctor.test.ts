import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/database";
import { insertSession } from "../db/sessions";
import { recordCaptureEvent } from "../capture/store";
import { storeUsage } from "../capture/usage";
import { openOtelStore, storeTelemetry } from "../otel/store";
import { collectDoctor, collectOtel, formatParseStats } from "./doctor";

// Real databases on disk: as slow as the other database tests on windows-latest.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let repo: string;
beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skry-doctor-")));
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

describe("skry doctor", () => {
  it("reports the last event per agent, failed captures, unrunnable checks and parse statistics", () => {
    const db = openDatabase(repo);
    try {
      recordCaptureEvent(db, "claude-code", "a1", "SessionStart", new Date("2026-12-18T10:00:00Z"));
      recordCaptureEvent(db, "claude-code", "a1", "SessionEnd", new Date("2026-12-18T11:00:00Z"));
      recordCaptureEvent(db, "cursor", "c1", "sessionStart", new Date("2026-12-18T09:00:00Z"));
      const failed = insertSession(db, { repo_path: repo, agent_name: "claude-code", git_base_sha: null, notes: null });
      db.prepare("UPDATE sessions SET capture_source = 'claude-code', agent_session_id = 'a0', capture_state = 'failed', score_status = 'capture-failed', capture_attempts = 3 WHERE id = ?").run(failed);
      const unrunnable = insertSession(db, { repo_path: repo, agent_name: "claude-code", git_base_sha: null, notes: null });
      db.prepare("UPDATE sessions SET score_status = 'checks-unrunnable' WHERE id = ?").run(unrunnable);
      const pending = insertSession(db, { repo_path: repo, agent_name: "claude-code", git_base_sha: null, notes: null });
      db.prepare("UPDATE sessions SET capture_state = 'pending' WHERE id = ?").run(pending);
      const stats = { files: 2, linesRead: 1200, malformed: 3, oversize: 1, outOfWindow: 40, skippedByType: { "cost-state": 4, "ai-title": 9 }, failed: false };
      storeUsage(db, unrunnable, [
        {
          source: "claude-code-transcript",
          agentSessionId: "a1",
          model: "claude-opus-5-5",
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
          costSource: "priced",
          toolCalls: [],
          startedAt: null,
          endedAt: null,
          activeMs: null,
          parseStats: stats,
        },
      ]);
      fs.mkdirSync(path.join(repo, ".skry", "logs"), { recursive: true });
      fs.writeFileSync(path.join(repo, ".skry", "logs", "hooks.log"), "2026-12-18T10:00:00.000Z worker 1234abcd transcript-missing\n");

      const r = collectDoctor(db, repo);
      expect(r.lastEvents).toEqual([
        { source: "claude-code", event: "SessionEnd", at: "2026-12-18T11:00:00.000Z" },
        { source: "cursor", event: "sessionStart", at: "2026-12-18T09:00:00.000Z" },
      ]);
      expect(r.queue).toEqual({ open: 0, pending: 1 });
      expect(r.failed).toMatchObject([{ id: failed, source: "claude-code", agent_session_id: "a0", attempts: 3 }]);
      expect(r.unrunnable.map((u) => u.id)).toEqual([unrunnable]);
      expect(r.parse).toMatchObject([{ session_id: unrunnable, source: "claude-code-transcript", stats }]);
      expect(r.log).toEqual(["2026-12-18T10:00:00.000Z worker 1234abcd transcript-missing"]);
      expect(formatParseStats(stats)).toBe("2 files, 1,200 lines, 3 malformed, 1 oversize, 40 outside the session; not used: ai-title 9, cost-state 4");
      // The test setup points the data directory at an empty temporary one.
      expect(r.otel).toBeNull();
    } finally {
      db.close();
    }
  });

  it("summarises the OTLP store when the receiver has run", () => {
    const file = path.join(repo, "otel.db");
    expect(collectOtel(file)).toBeNull();
    const db = openOtelStore(file);
    const tool = (key: string) => ({ kind: "tool_result" as const, sessionId: "s1", timeMs: 1, key, toolName: "Bash", success: true, durationMs: 5 });
    storeTelemetry(db, [tool("a"), tool("b")], [], 1_766_000_000_000);
    db.close();
    expect(collectOtel(file)).toEqual({ file, events: 2, points: 0, sessions: 1, lastReceivedMs: 1_766_000_000_000 });
  });
});

describe("skry doctor times", () => {
  it("prints local times in the format skry sessions uses, and keeps ISO in --json", async () => {
    const { runDoctor } = await import("./doctor");
    const { localTime } = await import("./time");
    const db = openDatabase(repo);
    try {
      recordCaptureEvent(db, "claude-code", "a1", "SessionStart", new Date("2026-12-18T10:00:00Z"));
      const failed = insertSession(db, { repo_path: repo, agent_name: "claude-code", git_base_sha: null, notes: null });
      db.prepare("UPDATE sessions SET started_at = '2026-12-18T09:30:00.000Z', capture_state = 'failed', capture_attempts = 3 WHERE id = ?").run(failed);
    } finally {
      db.close();
    }
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      runDoctor(repo);
      const text = log.mock.calls.map((c) => String(c[0])).join("\n");
      expect(text).toContain(`at ${localTime("2026-12-18T10:00:00.000Z")}`);
      expect(text).toContain(`started ${localTime("2026-12-18T09:30:00.000Z")}`);
      expect(text).not.toMatch(/\d{4}-\d\d-\d\dT\d\d:\d\d/);
    } finally {
      log.mockRestore();
    }
    const out: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((s) => (out.push(String(s)), true));
    try {
      runDoctor(repo, { json: true });
    } finally {
      write.mockRestore();
    }
    const report = JSON.parse(out.join("")) as { lastEvents: Array<{ at: string }>; failed: Array<{ started_at: string }> };
    expect(report.lastEvents[0]!.at).toMatch(/^2026-12-18T10:00:00/);
    expect(report.failed[0]!.started_at).toBe("2026-12-18T09:30:00.000Z");
  });
});
