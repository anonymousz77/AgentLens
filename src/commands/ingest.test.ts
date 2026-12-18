import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getUsageRows, storeUsage } from "../capture/usage";
import { openDatabase } from "../db/database";
import { getSessionById, insertDiff, insertSession, updateSession, updateSessionCost } from "../db/sessions";
import { ingestAgentUsage, resolveSession } from "./ingest";

const FIXTURES = path.resolve(__dirname, "../../test/fixtures/capture");

let repo: string;
beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skry-ingest-")));
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

function endedSession(opts: { cost?: [number | null, number | null, 0 | 1, "estimated" | "manual" | "reported" | "unknown"] } = {}): string {
  const db = openDatabase(repo);
  try {
    const id = insertSession(db, { repo_path: repo, agent_name: "aider", git_base_sha: null, notes: null });
    db.prepare("UPDATE sessions SET started_at = ? WHERE id = ?").run("2026-12-18T09:55:00.000Z", id);
    updateSession(db, { id, ended_at: "2026-12-18T10:30:00.000Z", git_head_sha: null });
    insertDiff(db, { session_id: id, files_changed: 1, lines_added: 40, lines_removed: 2, patch: "" });
    const [tokens, usd, est, source] = opts.cost ?? [500, 0.01, 1, "estimated"];
    updateSessionCost(db, id, tokens, usd, est, source);
    return id;
  } finally {
    db.close();
  }
}

function read<T>(fn: (db: ReturnType<typeof openDatabase>) => T): T {
  const db = openDatabase(repo);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

describe("skry ingest", () => {
  beforeEach(() => {
    fs.copyFileSync(path.join(FIXTURES, "aider/aider.chat.history.md"), path.join(repo, ".aider.chat.history.md"));
  });

  it("lists the agent sessions and attaches nothing when several are found", async () => {
    const id = endedSession();
    const r = await ingestAgentUsage(repo, "aider", { session: id });
    expect(r.attached).toBeNull();
    expect(r.candidates.map((c) => [c.usage.agentSessionId, c.overlaps])).toEqual([
      ["aider 2026-12-18 10:00:00", expect.any(Boolean)],
      ["aider 2026-12-18 14:30:05", expect.any(Boolean)],
    ]);
    expect(read((db) => getUsageRows(db, id))).toEqual([]);
  });

  it("attaches the chosen agent session with its reported cost, and can be repeated", async () => {
    const id = endedSession();
    const dry = await ingestAgentUsage(repo, "aider", { session: id, agentSession: "aider 2026-12-18 10:00:00", dryRun: true });
    expect(dry.cost).toMatchObject({ cost_usd: 0.0741, cost_source: "reported" });
    expect(read((db) => getUsageRows(db, id))).toEqual([]);
    expect(read((db) => getSessionById(db, id))!.cost_source).toBe("estimated");

    for (let i = 0; i < 2; i++) {
      const r = await ingestAgentUsage(repo, "aider", { session: id.slice(0, 8), agentSession: "aider 2026-12-18 10:00:00" });
      expect(r.attached!.usage.costUsd).toBe(0.0741);
    }
    const rows = read((db) => getUsageRows(db, id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "aider", agent_session_id: "aider 2026-12-18 10:00:00", cost_usd: 0.0741, cost_source: "reported", input_tokens: 19150 });
    const s = read((db) => getSessionById(db, id))!;
    expect(s).toMatchObject({ cost_usd: 0.0741, cost_source: "reported", cost_estimated: 0, tokens: 19150 + 2027 + 8000 + 3600 });
  });

  it("a file with one agent session is attached without naming it; Codex makes the cost unknown, not estimated", async () => {
    const id = endedSession();
    const r = await ingestAgentUsage(repo, "codex", { session: id, file: path.join(FIXTURES, "codex/rollout-records.jsonl") });
    expect(r.attached!.usage.agentSessionId).toBe("0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b");
    expect(read((db) => getSessionById(db, id))).toMatchObject({ cost_usd: null, cost_source: "unknown", tokens: 1300 + 900 + 2500 + 200 });
  });

  it("keeps a manual cost against a source with none, and Claude Code's reported OTLP cost always", async () => {
    const manual = endedSession({ cost: [1000, 0.003, 0, "manual"] });
    const r = await ingestAgentUsage(repo, "gemini", { session: manual, file: path.join(FIXTURES, "gemini/session-2025-09-01T14-20-8c1d.json") });
    expect(r.cost).toBeNull();
    expect(read((db) => getSessionById(db, manual))).toMatchObject({ cost_usd: 0.003, cost_source: "manual" });
    expect(read((db) => getUsageRows(db, manual)).map((u) => u.source)).toEqual(["gemini"]);

    const otel = endedSession({ cost: [2000, 0.5, 0, "reported"] });
    read((db) =>
      storeUsage(db, otel, [
        { source: "claude-code-otel", agentSessionId: "a", model: null, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.5, costSource: "reported", toolCalls: [], startedAt: null, endedAt: null, activeMs: null, parseStats: null },
      ])
    );
    const o = await ingestAgentUsage(repo, "aider", { session: otel, agentSession: "aider 2026-12-18 10:00:00" });
    expect(o.cost).toBeNull();
    expect(read((db) => getSessionById(db, otel))).toMatchObject({ cost_usd: 0.5, cost_source: "reported" });
  });

  it("refuses an open session, an unknown agent session and a missing file", async () => {
    const open = read((db) => insertSession(db, { repo_path: repo, agent_name: "aider", git_base_sha: null, notes: null }));
    await expect(ingestAgentUsage(repo, "aider", { session: open })).rejects.toThrow(/still open/);
    const id = endedSession();
    await expect(ingestAgentUsage(repo, "aider", { session: id, agentSession: "nope" })).rejects.toThrow(/not found/);
    await expect(ingestAgentUsage(repo, "codex", { session: id, file: "missing.jsonl" })).rejects.toThrow(/No such file/);
  });

  it("resolves a session by unique prefix only", () => {
    const a = endedSession();
    read((db) => {
      expect(resolveSession(db, a).id).toBe(a);
      expect(resolveSession(db, a.slice(0, 8)).id).toBe(a);
      expect(() => resolveSession(db, "zzzz")).toThrow(/not found/);
      expect(() => resolveSession(db, "%")).toThrow(/not found/);
    });
  });
});
