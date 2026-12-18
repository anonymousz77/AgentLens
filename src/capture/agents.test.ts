import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CANARY } from "../../test/fixtures/capture/generate";
import { generateAiderHistory, generateCodexRollout, generateGeminiChat, type ExpectedUsage } from "../../test/fixtures/capture/agents";
import { aiderHistoryFile, aiderUsage, parseAiderCount, readAiderHistory } from "./aider";
import { listAgentSessions, readableAgent, trackAgent } from "./agentRun";
import { isInside, listRollouts, readCodexRollout } from "./codex";
import { fingerprints, geminiUsage, listGeminiChats, replayGeminiFile } from "./gemini";
import type { AgentUsage } from "./usage";

const FIXTURES = path.resolve(__dirname, "../../test/fixtures/capture");
const ALL = { startMs: -Infinity, endMs: Infinity };

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skry-agents-")));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function toolsOf(u: AgentUsage): Record<string, { count: number; errors: number }> {
  return Object.fromEntries(u.toolCalls.map((t) => [t.name, { count: t.count, errors: t.errors }]));
}

function expectUsage(u: AgentUsage | null, e: ExpectedUsage): void {
  expect(u).not.toBeNull();
  expect({
    sessionId: u!.agentSessionId,
    model: u!.model,
    input: u!.inputTokens,
    output: u!.outputTokens,
    cacheRead: u!.cacheReadTokens,
    cacheWrite: u!.cacheWriteTokens,
    costUsd: u!.costUsd,
    tools: toolsOf(u!),
  }).toEqual(e);
  expect(JSON.stringify(u)).not.toContain(CANARY);
}

function write(file: string, lines: readonly string[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((l) => l + "\n").join(""));
}

describe("Codex rollouts (hand-written fixtures)", () => {
  it("reads per-response token_usage_record lines and ignores the token_count events beside them", async () => {
    const u = await readCodexRollout(path.join(FIXTURES, "codex/rollout-records.jsonl"), { window: ALL, repoRoot: null });
    expectUsage(u, {
      sessionId: "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
      model: "gpt-5.5-codex",
      // input excludes its cached and cache-write details: (1200-1000) + (2000-1500-200) + 800
      input: 1300,
      output: 900,
      cacheRead: 2500,
      cacheWrite: 200,
      costUsd: null,
      tools: { shell: { count: 1, errors: 0 }, apply_patch: { count: 1, errors: 0 }, local_shell: { count: 1, errors: 0 }, web_search: { count: 1, errors: 0 } },
    });
    expect(u!.costSource).toBeNull();
    expect(u!.toolCalls.every((t) => t.totalMs === null)).toBe(true);
    expect(u!.parseStats!.skippedByType).toEqual({ compacted: 1, "response_item:message": 1, "event_msg:agent_message": 1, "response_item:function_call_output": 1, "response_item:custom_tool_call_output": 1 });
    expect(u!.startedAt).toBe("2026-12-18T10:00:01.500Z");
  });

  it("reads older rollouts from last_token_usage, counting a repeated total once", async () => {
    const u = await readCodexRollout(path.join(FIXTURES, "codex/rollout-token-count.jsonl"), { window: ALL, repoRoot: null });
    expectUsage(u, {
      sessionId: "5973b6c0-94b8-487b-a530-2aeb6098ae0e",
      model: "gpt-5",
      input: 1500,
      output: 900,
      cacheRead: 2500,
      cacheWrite: 0,
      costUsd: null,
      tools: { shell: { count: 1, errors: 0 }, apply_patch: { count: 1, errors: 0 } },
    });
  });

  it("counts a rollout only when its working directory is inside the repository", async () => {
    const repo = path.join(dir, "repo");
    fs.mkdirSync(path.join(repo, "packages", "api"), { recursive: true });
    const text = fs.readFileSync(path.join(FIXTURES, "codex/rollout-token-count.jsonl"), "utf8").replaceAll("/work/repo", repo.replaceAll("\\", "\\\\"));
    const file = path.join(dir, "r.jsonl");
    fs.writeFileSync(file, text);
    expect(await readCodexRollout(file, { window: ALL, repoRoot: repo })).not.toBeNull();
    fs.mkdirSync(path.join(dir, "other"));
    expect(await readCodexRollout(file, { window: ALL, repoRoot: path.join(dir, "other") })).toBeNull();
    expect(await readCodexRollout(file, { window: ALL, repoRoot: path.join(repo, "packages", "web") })).toBeNull();
  });
});

describe("Codex rollouts (generated)", () => {
  for (const variant of ["records", "token_count"] as const) {
    it(`matches the generator's totals over 25 seeds (${variant})`, async () => {
      for (let seed = 1; seed <= 25; seed++) {
        const fx = generateCodexRollout({ seed, cwd: "/w", startMs: Date.UTC(2026, 11, 18, 9), variant });
        const file = path.join(dir, `${variant}-${seed}.jsonl`);
        write(file, fx.lines);
        expectUsage(await readCodexRollout(file, { window: ALL, repoRoot: null }), fx.expectedAll);
      }
    });

    it(`reads a resumed rollout from the recorded offset only (${variant})`, async () => {
      for (let seed = 30; seed <= 40; seed++) {
        const fx = generateCodexRollout({ seed, cwd: "/w", startMs: Date.UTC(2026, 11, 18, 9), variant, turns: 7, turnsBefore: 3 });
        const file = path.join(dir, `resumed-${seed}.jsonl`);
        write(file, fx.lines.slice(0, fx.linesBefore));
        const offset = fs.statSync(file).size;
        fs.appendFileSync(file, fx.lines.slice(fx.linesBefore).map((l) => l + "\n").join(""));
        expectUsage(await readCodexRollout(file, { window: ALL, repoRoot: null, fromOffset: offset }), fx.expected);
      }
    });
  }

  it("leaves out lines outside the run's time span (a .zst rollout materialised again on resume)", async () => {
    const fx = generateCodexRollout({ seed: 7, cwd: "/w", startMs: Date.UTC(2026, 11, 18, 9), variant: "records", turns: 6, turnsBefore: 2 });
    const file = path.join(dir, "rollout.jsonl");
    write(file, fx.lines);
    const u = await readCodexRollout(file, { window: { startMs: fx.span.startMs, endMs: fx.span.endMs }, repoRoot: null });
    expectUsage(u, fx.expected);
    expect(u!.parseStats!.outOfWindow).toBeGreaterThan(0);
  });

  it("counts a response once when a parent and a subagent rollout both record it", async () => {
    const fx = generateCodexRollout({ seed: 3, cwd: "/w", startMs: Date.UTC(2026, 11, 18, 9), variant: "records" });
    write(path.join(dir, "a.jsonl"), fx.lines);
    write(path.join(dir, "b.jsonl"), fx.lines);
    const seen = new Set<string>();
    const a = await readCodexRollout(path.join(dir, "a.jsonl"), { window: ALL, repoRoot: null, seenResponses: seen });
    const b = await readCodexRollout(path.join(dir, "b.jsonl"), { window: ALL, repoRoot: null, seenResponses: seen });
    expect(a!.outputTokens).toBe(fx.expectedAll.output);
    expect(b!.outputTokens).toBe(0);
  });

  it("never drops a record without a response id because another rollout had one on the same line", async () => {
    const fx = generateCodexRollout({ seed: 9, cwd: "/w", startMs: Date.UTC(2026, 11, 18, 9), variant: "records" });
    const anonymous = fx.lines.map((l) => {
      const o = JSON.parse(l) as { type: string; payload: Record<string, unknown> };
      if (o.type !== "token_usage_record") return l;
      delete o.payload["response_id"];
      return JSON.stringify(o);
    });
    write(path.join(dir, "a.jsonl"), anonymous);
    write(path.join(dir, "b.jsonl"), anonymous);
    const seen = new Set<string>();
    const a = await readCodexRollout(path.join(dir, "a.jsonl"), { window: ALL, repoRoot: null, seenResponses: seen });
    const b = await readCodexRollout(path.join(dir, "b.jsonl"), { window: ALL, repoRoot: null, seenResponses: seen });
    expect(a!.outputTokens).toBe(fx.expectedAll.output);
    expect(b!.outputTokens).toBe(fx.expectedAll.output);
    expect(seen.size).toBe(0);
  });

  it("withholds the numbers when most lines are malformed", async () => {
    const file = path.join(dir, "bad.jsonl");
    write(file, ['{"timestamp":"2026-12-18T10:00:00Z","type":"session_meta","payload":{"id":"x","cwd":"/w"}}', "not json", "{", '{"type":1}', "[]"]);
    const u = await readCodexRollout(file, { window: ALL, repoRoot: null });
    // Nothing to count at all: no row.
    expect(u).toBeNull();
    const fx = generateCodexRollout({ seed: 5, cwd: "/w", startMs: Date.UTC(2026, 11, 18, 9), variant: "records", turns: 1 });
    write(file, [...fx.lines, ...Array.from({ length: fx.lines.length + 1 }, () => "garbage")]);
    const v = await readCodexRollout(file, { window: ALL, repoRoot: null });
    expect(v!.parseStats!.failed).toBe(true);
    expect(v!.inputTokens).toBeNull();
    expect(v!.toolCalls).toEqual([]);
  });

  it("lists plain rollouts under $CODEX_HOME/sessions, not compressed ones", () => {
    const home = path.join(dir, "codex");
    write(path.join(home, "sessions/2026/12/18/rollout-2026-12-18T10-00-00-abc.jsonl"), ["{}"]);
    write(path.join(home, "sessions/2026/12/18/rollout-2026-12-18T09-00-00-def.jsonl.zst"), ["x"]);
    write(path.join(home, "sessions/2026/12/18/notes.jsonl"), ["{}"]);
    expect([...listRollouts(home).keys()].map((f) => path.basename(f))).toEqual(["rollout-2026-12-18T10-00-00-abc.jsonl"]);
  });
});

describe("isInside", () => {
  it("resolves a missing path through its nearest existing ancestor, like the existing side", () => {
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    expect(isInside(repo, path.join(repo, "gone", "deeper"))).toBe(true);
    expect(isInside(path.join(repo, "gone"), path.join(repo, "gone", "x"))).toBe(true);
    expect(isInside(repo, path.join(dir, "repo-other", "x"))).toBe(false);
    expect(isInside(repo, dir)).toBe(false);
  });

  it.runIf(process.platform === "win32")("matches a Windows short (8.3) name against the long name", () => {
    const long = path.join(dir, "a long directory name");
    fs.mkdirSync(path.join(long, "sub"), { recursive: true });
    // cmd.exe parses its own quoting: the argument is passed verbatim.
    const short = spawnSync("cmd.exe", ["/d", "/c", `for %I in ("${long}") do @echo %~sI`], { windowsHide: true, windowsVerbatimArguments: true })
      .stdout.toString()
      .trim();
    if (short === long || !short.includes("~")) return; // short names disabled on this volume
    expect(isInside(long, path.join(short, "sub", "missing"))).toBe(true);
    expect(isInside(short, path.join(long, "missing"))).toBe(true);
  });
});

describe("Gemini CLI chats", () => {
  const jsonl = path.join(FIXTURES, "gemini/session-2026-12-18T10-00-5f0c7a52.jsonl");

  it("replays a JSONL chat: same-id updates, $set, $patch and $rewindTo", async () => {
    const chat = await replayGeminiFile(jsonl);
    expect([...chat.messages.keys()]).toEqual(["g1", "g2"]);
    expectUsage(geminiUsage(chat, null), {
      sessionId: "5f0c7a52-2b8e-4c1d-9a3e-7d6b1e0f4c21",
      model: "gemini-3-pro-preview",
      // (10000-6000+0) + (12000-11000+300); output includes thoughts
      input: 5300,
      output: 1100,
      cacheRead: 17000,
      cacheWrite: null,
      costUsd: null,
      tools: { read_file: { count: 1, errors: 0 }, run_shell_command: { count: 1, errors: 1 }, replace: { count: 1, errors: 0 } },
    });
  });

  it("counts only the messages new or changed since the chat was recorded before the run", async () => {
    const before = fingerprints(await replayGeminiFile(jsonl, Buffer.byteLength(fs.readFileSync(jsonl, "utf8").split("\n").slice(0, 6).join("\n") + "\n")));
    expect([...before.keys()]).toEqual(["g1"]);
    expectUsage(geminiUsage(await replayGeminiFile(jsonl), before), {
      sessionId: "5f0c7a52-2b8e-4c1d-9a3e-7d6b1e0f4c21",
      model: "gemini-3-flash-preview",
      input: 1300,
      output: 500,
      cacheRead: 11000,
      cacheWrite: null,
      costUsd: null,
      tools: { replace: { count: 1, errors: 0 } },
    });
  });

  it("reads a legacy whole-file .json chat", async () => {
    const chat = await replayGeminiFile(path.join(FIXTURES, "gemini/session-2025-09-01T14-20-8c1d.json"));
    expectUsage(geminiUsage(chat, null), {
      sessionId: "8c1d0e4a-6f7b-4a2c-9d3e-1b5f7a9c0e2d",
      model: "gemini-2.5-pro",
      input: 4000,
      output: 250,
      cacheRead: 1000,
      cacheWrite: null,
      costUsd: null,
      tools: { glob: { count: 1, errors: 0 } },
    });
  });

  it("a $set with messages replaces them all; a rewind to an unknown id clears them", async () => {
    const file = path.join(dir, "c.jsonl");
    const g = (id: string, out: number) => JSON.stringify({ id, timestamp: "2026-12-18T10:00:00Z", type: "gemini", tokens: { input: 10, output: out, cached: 0 }, model: "gemini-3-flash-preview" });
    write(file, ['{"sessionId":"s1","projectHash":"h"}', g("a", 1), g("b", 2), JSON.stringify({ $set: { messages: [JSON.parse(g("c", 4))] } })]);
    expect(geminiUsage(await replayGeminiFile(file), null)!.outputTokens).toBe(4);
    write(file, ['{"sessionId":"s1","projectHash":"h"}', g("a", 1), '{"$rewindTo":"zz"}', g("d", 8)]);
    expect(geminiUsage(await replayGeminiFile(file), null)!.outputTokens).toBe(8);
    write(file, ['{"sessionId":"s1","projectHash":"h"}', g("a", 1), g("b", 2), '{"$patch":{"removeIds":["a"]}}']);
    expect(geminiUsage(await replayGeminiFile(file), null)!.outputTokens).toBe(2);
  });

  it("matches the generator over 25 seeds, whole and split before a run", async () => {
    for (let seed = 1; seed <= 25; seed++) {
      const fx = generateGeminiChat({ seed, startMs: Date.UTC(2026, 11, 18, 9), splitAt: seed % 9 });
      const file = path.join(dir, `chat-${seed}.jsonl`);
      write(file, fx.lines);
      const after = await replayGeminiFile(file);
      if (fx.expectedAll.output > 0) expectUsage(geminiUsage(after, null), fx.expectedAll);
      const offset = Buffer.byteLength(fx.lines.slice(0, fx.linesBefore).map((l) => l + "\n").join(""));
      const before = fingerprints(await replayGeminiFile(file, offset));
      const u = geminiUsage(after, before);
      if (Object.keys(fx.expected.tools).length === 0 && fx.expected.output === 0 && fx.expected.input === 0) expect(u === null || u.outputTokens === 0).toBe(true);
      else expectUsage(u, fx.expected);
    }
  });

  it("finds this project's chats by .project_root marker or legacy hash, and no one else's", () => {
    const home = path.join(dir, "home");
    const repo = path.join(dir, "repo");
    fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
    const tmp = path.join(home, ".gemini", "tmp");
    write(path.join(tmp, "repo", ".project_root"), [path.join(repo, "sub")]);
    write(path.join(tmp, "repo", "chats", "session-2026-12-18T10-00-aaaa.jsonl"), ["{}"]);
    write(path.join(tmp, "repo", "chats", "parent-id", "child.jsonl"), ["{}"]);
    write(path.join(tmp, "other", ".project_root"), [path.join(dir, "elsewhere")]);
    write(path.join(tmp, "other", "chats", "session-x.jsonl"), ["{}"]);
    const hash = crypto.createHash("sha256").update(repo).digest("hex");
    write(path.join(tmp, hash, "chats", "session-2025-01-01T00-00-bbbb.json"), ["{}"]);
    const found = [...listGeminiChats(repo, { GEMINI_CLI_HOME: home }).keys()].map((f) => path.relative(tmp, f).split(path.sep).join("/")).sort();
    expect(found).toEqual([`${hash}/chats/session-2025-01-01T00-00-bbbb.json`, "repo/chats/parent-id/child.jsonl", "repo/chats/session-2026-12-18T10-00-aaaa.jsonl"].sort());
  });
});

describe("Aider chat history", () => {
  it("parses 950, 1.2k, 12k and 1,234 counts", () => {
    expect(parseAiderCount("950")).toBe(950);
    expect(parseAiderCount("1.2k")).toBe(1200);
    expect(parseAiderCount("12k")).toBe(12000);
    expect(parseAiderCount("1,234")).toBe(1234);
    expect(parseAiderCount("1,23")).toBeNull();
    expect(parseAiderCount("k")).toBeNull();
  });

  it("reads runs, cache counts, cost on the same or the next line, and runs with no prices", async () => {
    const h = await readAiderHistory(path.join(FIXTURES, "aider/aider.chat.history.md"));
    expect(h.runs.map((r) => r.startedAt)).toEqual(["2026-12-18 10:00:00", "2026-12-18 14:30:05"]);
    expect(h.orphan).toBeNull();
    expectUsage(aiderUsage([h.runs[0]!], h.stats), {
      sessionId: "aider 2026-12-18 10:00:00",
      model: "anthropic/claude-sonnet-4-5",
      // sent includes cache writes: 9800 + 12000 + 950 - (2100 + 1500)
      input: 19150,
      output: 2027,
      cacheRead: 8000,
      cacheWrite: 3600,
      costUsd: 0.0741,
      tools: {},
    });
    const second = aiderUsage([h.runs[1]!], h.stats);
    expectUsage(second, { sessionId: "aider 2026-12-18 14:30:05", model: "ollama_chat/qwen2.5-coder", input: 3400, output: 250, cacheRead: 0, cacheWrite: 0, costUsd: null, tools: {} });
    expect(second!.costSource).toBeNull();
    expect(aiderUsage([h.runs[0]!], h.stats)!.costSource).toBe("reported");
    // Both runs together: one has no cost, so the total cost is unknown.
    expect(aiderUsage(h.runs, h.stats)!.costUsd).toBeNull();
  });

  it("reads older histories with comma-grouped counts", async () => {
    const h = await readAiderHistory(path.join(FIXTURES, "aider/aider.chat.history.legacy.md"));
    expectUsage(aiderUsage(h.runs, h.stats), { sessionId: "aider 2024-05-14 09:12:44", model: "gpt-4o", input: 17106, output: 1080, cacheRead: 0, cacheWrite: 0, costUsd: 0.0971, tools: {} });
  });

  it("reads from an offset: replies of a run that started earlier are an orphan", async () => {
    const file = path.join(FIXTURES, "aider/aider.chat.history.md");
    const text = fs.readFileSync(file, "utf8");
    const h = await readAiderHistory(file, Buffer.byteLength(text.slice(0, text.indexOf("#### SKRY", text.indexOf("Tokens: 9.8k")))));
    expect(h.orphan!.replies).toBe(2);
    expect(h.orphan!.model).toBeNull();
    expect(h.runs).toHaveLength(1);
  });

  it("matches the generator over 25 seeds", async () => {
    for (let seed = 1; seed <= 25; seed++) {
      const starts = [new Date(2026, 11, 18, 9, seed, 0), new Date(2026, 11, 18, 11, seed, 30)];
      const fx = generateAiderHistory({ seed, runStarts: starts, unpriced: seed % 5 === 0, commaCounts: seed % 7 === 0 });
      const file = path.join(dir, `h-${seed}.md`);
      fs.writeFileSync(file, fx.text);
      const h = await readAiderHistory(file);
      expect(h.runs).toHaveLength(2);
      h.runs.forEach((run, i) => {
        const u = aiderUsage([run], h.stats)!;
        expectUsage({ ...u, costUsd: u.costUsd === null ? null : Number(u.costUsd.toFixed(6)) }, fx.expected[i]!);
        expect(u.startedAt).toBe(starts[i]!.toISOString());
      });
    }
  });

  it("finds the history file Aider writes, honouring --chat-history-file and AIDER_CHAT_HISTORY_FILE", () => {
    expect(aiderHistoryFile("/r", "/r/sub", ["aider", "--yes"], {})).toBe(path.join("/r", ".aider.chat.history.md"));
    expect(aiderHistoryFile("/r", "/r", ["aider", "--chat-history-file", "logs/h.md"], {})).toBe(path.resolve("/r", "logs/h.md"));
    expect(aiderHistoryFile("/r", "/r", ["aider", "--chat-history-file=/tmp/h.md"], {})).toBe(path.resolve("/tmp/h.md"));
    expect(aiderHistoryFile("/r", "/r", ["aider"], { AIDER_CHAT_HISTORY_FILE: "x.md" })).toBe(path.resolve("/r", "x.md"));
  });
});

describe("skry run --agent tracking", () => {
  it("accepts the agents it can read, by their usual names", () => {
    expect(readableAgent("Codex")).toBe("codex");
    expect(readableAgent("gemini-cli")).toBe("gemini");
    expect(readableAgent("aider")).toBe("aider");
    expect(readableAgent("claude-code")).toBeNull();
    expect(readableAgent(undefined)).toBeNull();
  });

  it("Codex: counts new rollouts and the new part of resumed ones, inside this repository only", async () => {
    const home = path.join(dir, "codex");
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    const now = Date.now();
    const resumed = generateCodexRollout({ seed: 11, cwd: repo, startMs: now - 60_000, variant: "records", turns: 5, turnsBefore: 2 });
    const fresh = generateCodexRollout({ seed: 12, cwd: path.join(repo, "src"), startMs: now - 30_000, variant: "token_count", turns: 2 });
    const foreign = generateCodexRollout({ seed: 13, cwd: path.join(dir, "elsewhere"), startMs: now - 30_000, variant: "records", turns: 2 });
    const day = path.join(home, "sessions", "2026", "12", "18");
    write(path.join(day, "rollout-a.jsonl"), resumed.lines.slice(0, resumed.linesBefore));
    const t = trackAgent("codex", { repoRoot: repo, cwd: repo, argv: [], env: { CODEX_HOME: home } });
    expect(t.exclude).toEqual([]);
    await t.start();
    fs.appendFileSync(path.join(day, "rollout-a.jsonl"), resumed.lines.slice(resumed.linesBefore).map((l) => l + "\n").join(""));
    write(path.join(day, "rollout-b.jsonl"), fresh.lines);
    write(path.join(day, "rollout-c.jsonl"), foreign.lines);
    const rows = await t.collect({ startedAt: new Date(now - 120_000).toISOString(), endedAt: new Date(now + 600_000).toISOString() });
    expect(rows).toHaveLength(2);
    const bySession = new Map(rows.map((r) => [r.agentSessionId, r]));
    expectUsage(bySession.get(resumed.sessionId)!, resumed.expected);
    expectUsage(bySession.get(fresh.sessionId)!, fresh.expectedAll);
  });

  it("Gemini: counts what the run added to this project's chats", async () => {
    const home = path.join(dir, "home");
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    const proj = path.join(home, ".gemini", "tmp", "repo");
    write(path.join(proj, ".project_root"), [repo]);
    const fx = generateGeminiChat({ seed: 21, startMs: Date.UTC(2026, 11, 18, 9), splitAt: 3 });
    const file = path.join(proj, "chats", "session-2026-12-18T09-00-abcd.jsonl");
    write(file, fx.lines.slice(0, fx.linesBefore));
    const t = trackAgent("gemini", { repoRoot: repo, cwd: repo, argv: [], env: { GEMINI_CLI_HOME: home } });
    await t.start();
    fs.appendFileSync(file, fx.lines.slice(fx.linesBefore).map((l) => l + "\n").join(""));
    const rows = await t.collect({ startedAt: null, endedAt: new Date().toISOString() });
    expect(rows).toHaveLength(1);
    expectUsage(rows[0]!, fx.expected);
  });

  it("Aider: reads the history from the recorded offset and keeps it out of snapshots", async () => {
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    const fx = generateAiderHistory({ seed: 4, runStarts: [new Date(2026, 11, 18, 9), new Date(2026, 11, 18, 10)] });
    const file = path.join(repo, ".aider.chat.history.md");
    fs.writeFileSync(file, fx.text.slice(0, fx.runOffsets[1]));
    const t = trackAgent("aider", { repoRoot: repo, cwd: repo, argv: ["aider", "--yes"], env: {} });
    expect(t.exclude).toEqual([".aider.chat.history.md", ".aider.input.history", ".aider.tags.cache.v3", ".aider.tags.cache.v4"]);
    await t.start();
    fs.appendFileSync(file, fx.text.slice(fx.runOffsets[1]));
    const rows = await t.collect({ startedAt: null, endedAt: new Date().toISOString() });
    expect(rows).toHaveLength(1);
    expectUsage({ ...rows[0]!, costUsd: Number(rows[0]!.costUsd!.toFixed(6)) }, fx.expected[1]!);
    expect(trackAgent("aider", { repoRoot: repo, cwd: repo, argv: ["aider", "--chat-history-file", path.join(dir, "h.md")], env: {} }).exclude).toEqual([".aider.input.history", ".aider.tags.cache.v3", ".aider.tags.cache.v4"]);
  });

  it("lists every agent session for ingest, whole files and runs", async () => {
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    fs.copyFileSync(path.join(FIXTURES, "aider/aider.chat.history.md"), path.join(repo, ".aider.chat.history.md"));
    const aider = await listAgentSessions("aider", { repoRoot: repo, cwd: repo, argv: [] });
    expect(aider.map((c) => c.usage.agentSessionId)).toEqual(["aider 2026-12-18 10:00:00", "aider 2026-12-18 14:30:05"]);
    const codex = await listAgentSessions("codex", { repoRoot: repo, cwd: repo, argv: [] }, path.join(FIXTURES, "codex/rollout-records.jsonl"));
    expect(codex).toHaveLength(1);
    expect(codex[0]!.usage.inputTokens).toBe(1300);
    const gemini = await listAgentSessions("gemini", { repoRoot: repo, cwd: repo, argv: [], env: { GEMINI_CLI_HOME: path.join(dir, "none") } });
    expect(gemini).toEqual([]);
  });
});
