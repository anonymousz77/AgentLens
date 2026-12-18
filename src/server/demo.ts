// Deterministic in-memory demo data generator. Never reads from or writes to
// the real SQLite database. The dashboard's demo build imports this module
// directly, so `skry dashboard --demo` and the hosted demo show the same 36
// sessions. Scores, breakdowns and regressions are produced by the real
// scoring engine from each session's checks and authored multi-file diff.

import type { Session, Check, Diff, Regression } from "../types";
import { DEFAULT_CONFIG } from "../types";
import type {
  SessionSummary,
  SessionDetail,
  CheckDelta,
  AgentStats,
  ScoreOverTimePoint,
  CoverageOverTimePoint,
} from "../api/types";
import { computeScore } from "../scoring/score";
import { detectRegressions } from "../scoring/regressions";
import { DEMO_CHANGE_SETS, buildPatch, countPatchLines, type DemoChangeSet } from "./demoPatches";
import { buildSessionUsage } from "../api/usage";
import type { CostSource, ToolCallRow, UsageSourceRow } from "../api/types";
import { priceRequest } from "../capture/pricing";
import { estimateCost } from "../cost/estimate";

// ── Seeded LCG PRNG ───────────────────────────────────────────────────────────

function makeLcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

// ── Constants ─────────────────────────────────────────────────────────────────

// Fixed anchor keeps screenshots reproducible across runs.
const ANCHOR_MS = Date.parse("2026-05-24T00:00:00Z");
const SPAN_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_COUNT = 36;

const AGENTS = ["claude-code", "cursor", "aider", "copilot", "windsurf"] as const;

/** The session that breaks the build: the test suite no longer starts. */
const BUILD_BREAK_INDEX = 33;

// ── Score band helpers ────────────────────────────────────────────────────────

type Band = "green" | "amber" | "red";

function bandForIndex(i: number): Band {
  if (i < 22) return "green"; // 22/36 ≈ 61 %
  if (i < 31) return "amber"; //  9/36 ≈ 25 %
  return "red";               //  5/36 ≈ 14 %
}

function int(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

// ── Check helpers ─────────────────────────────────────────────────────────────

function makeCheck(
  sid: string,
  kind: "test" | "type" | "lint",
  phase: "baseline" | "final",
  passed: number,
  failed: number,
  coveragePct: number | null,
  rng: () => number
): Check {
  return {
    id: `demo-check-${sid}-${kind}-${phase}`,
    session_id: sid,
    kind,
    phase,
    passed,
    failed,
    total: passed + failed,
    coverage_pct: coveragePct,
    runtime_ms: Math.floor(500 + rng() * 7500),
    raw_output: null,
  };
}

/** Number of test cases a diff adds (lines like `+  it("...`). */
function addedTestCases(patch: string): number {
  return patch.split("\n").filter((l) => /^\+\s*(it|test)\(/.test(l)).length;
}

// ── Usage per agent (capture design §9) ──────────────────────────────────────

interface DemoUsage {
  tokens: number | null;
  costUsd: number | null;
  costSource: CostSource;
  captureSource: string | null;
  sources: UsageSourceRow[];
  toolCalls: ToolCallRow[];
}

/** Tool calls per name: [min calls, max calls, min ms per call, max ms per call, error rate]. */
type ToolMix = ReadonlyArray<readonly [string, number, number, number, number, number]>;

const CLAUDE_TOOLS: ToolMix = [
  ["Read", 12, 70, 20, 140, 0],
  ["Edit", 6, 34, 30, 220, 0.03],
  ["Bash", 4, 40, 700, 24_000, 0.12],
  ["Grep", 3, 24, 40, 320, 0],
  ["Glob", 0, 10, 20, 150, 0],
  ["Write", 0, 6, 30, 200, 0],
  ["TodoWrite", 2, 10, 5, 30, 0],
];

const CURSOR_TOOLS: ToolMix = [
  ["read_file", 10, 60, 15, 120, 0],
  ["edit_file", 5, 30, 40, 400, 0.04],
  ["run_terminal_cmd", 3, 25, 900, 30_000, 0.15],
  ["codebase_search", 2, 16, 200, 1_800, 0],
  ["grep_search", 2, 18, 40, 260, 0],
  ["list_dir", 0, 8, 10, 80, 0],
];

function demoTools(rng: () => number, mix: ToolMix, source: string): ToolCallRow[] {
  const rows: ToolCallRow[] = [];
  for (const [name, lo, hi, msLo, msHi, errRate] of mix) {
    const count = int(rng, lo, hi);
    if (count === 0) continue;
    let errors = 0;
    let total = 0;
    for (let k = 0; k < count; k++) {
      if (rng() < errRate) errors++;
      total += int(rng, msLo, msHi);
    }
    rows.push({ source, tool_name: name, count, errors, total_ms: total });
  }
  return rows.sort((a, b) => b.count - a.count || (a.tool_name < b.tool_name ? -1 : 1));
}

function usageRow(source: string, agentSessionId: string, startedMs: number, durationMs: number, extra: Partial<UsageSourceRow>): UsageSourceRow {
  return {
    source,
    agent_session_id: agentSessionId,
    model: null,
    input_tokens: null,
    output_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    cost_usd: null,
    cost_source: null,
    started_at: new Date(startedMs).toISOString(),
    ended_at: new Date(startedMs + durationMs).toISOString(),
    active_ms: null,
    parse_stats: null,
    ...extra,
  };
}

/**
 * Synthetic usage that follows the cost rules: Claude Code sessions are priced
 * from their transcript (a third also have complete OTLP, so their cost is
 * reported), Cursor reports tool calls but no tokens, Aider reports its own
 * cost, and agents Skry has no reader for get a diff estimate. Its own seeded
 * generator, so adding it changed nothing else in the demo.
 */
function demoUsage(i: number, agent: string, startedMs: number, durationMs: number, linesAdded: number, linesRemoved: number): DemoUsage {
  const rng = makeLcg(0x5eed0000 + i);
  const agentSessionId = `${Math.floor(rng() * 0xffffffff).toString(16).padStart(8, "0")}-demo-${i}`;
  if (agent === "claude-code") {
    const model = rng() < 0.75 ? "claude-opus-5-5" : "claude-sonnet-5-5";
    const responses = int(rng, 40, 260);
    const input = responses * int(rng, 3, 30);
    const output = responses * int(rng, 180, 900);
    const cacheRead = responses * int(rng, 40_000, 140_000);
    const write1h = responses * int(rng, 600, 4_000);
    const write5m = int(rng, 0, 20_000);
    const cost = priceRequest({ model, inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWrite5mTokens: write5m, cacheWrite1hTokens: write1h })!;
    const toolCalls = demoTools(rng, CLAUDE_TOOLS, "claude-code-transcript");
    const linesRead = responses * 3 + toolCalls.reduce((n, t) => n + t.count, 0) + int(rng, 20, 120);
    const transcript = usageRow("claude-code-transcript", agentSessionId, startedMs, durationMs, {
      model,
      input_tokens: input,
      output_tokens: output,
      cache_read_tokens: cacheRead,
      cache_write_tokens: write1h + write5m,
      cost_usd: cost,
      cost_source: "priced",
      active_ms: Math.floor(durationMs * (0.55 + rng() * 0.35)),
      parse_stats: {
        files: int(rng, 1, 3),
        linesRead,
        malformed: 0,
        oversize: 0,
        outOfWindow: 0,
        skippedByType: { "file-history-snapshot": int(rng, 4, 40), "ai-title": 1, "last-prompt": int(rng, 1, 6) },
        failed: false,
      },
    });
    const sources = [transcript];
    let costSource: CostSource = "priced";
    if (i % 3 === 0) {
      // Claude Code's own cost over OTLP, covering every request: reported.
      sources.push(
        usageRow("claude-code-otel", agentSessionId, startedMs, durationMs, {
          model,
          input_tokens: input,
          output_tokens: output,
          cache_read_tokens: cacheRead,
          cache_write_tokens: write1h + write5m,
          cost_usd: Math.round(cost * 10_000) / 10_000,
          cost_source: "reported",
        })
      );
      costSource = "reported";
    }
    const costUsd = costSource === "reported" ? sources[1]!.cost_usd : cost;
    return { tokens: input + output + cacheRead + write1h + write5m, costUsd, costSource, captureSource: "claude-code", sources, toolCalls };
  }
  if (agent === "cursor") {
    const toolCalls = demoTools(rng, CURSOR_TOOLS, "cursor-hooks");
    const row = usageRow("cursor-hooks", agentSessionId, startedMs, durationMs, { model: rng() < 0.5 ? "claude-sonnet-5-5" : "claude-opus-5-5" });
    return { tokens: null, costUsd: null, costSource: "unknown", captureSource: "cursor", sources: [row], toolCalls };
  }
  if (agent === "aider") {
    const sent = int(rng, 18_000, 220_000);
    const received = int(rng, 1_500, 22_000);
    // Aider prints its own cost per message; the session total is what it reported.
    const cost = Math.round(((sent * 2 + received * 10) / 1_000_000) * 100) / 100;
    const row = usageRow("aider", "", startedMs, durationMs, {
      model: "claude-sonnet-5-5",
      input_tokens: sent,
      output_tokens: received,
      cost_usd: cost,
      cost_source: "reported",
      parse_stats: { files: 1, linesRead: int(rng, 60, 400), malformed: 0, oversize: 0, outOfWindow: 0, skippedByType: {}, failed: false },
    });
    return { tokens: sent + received, costUsd: cost, costSource: "reported", captureSource: null, sources: [row], toolCalls: [] };
  }
  // No reader for this agent: a diff estimate, marked as one.
  const est = estimateCost({ lines_added: linesAdded, lines_removed: linesRemoved }, DEFAULT_CONFIG.cost);
  return { tokens: est.tokens, costUsd: est.cost_usd, costSource: "estimated", captureSource: null, sources: [], toolCalls: [] };
}

// ── Per-session generation ────────────────────────────────────────────────────

interface DemoSession {
  summary: SessionSummary;
  detail: SessionDetail;
}

function generateSession(i: number, rng: () => number, uses: Map<DemoChangeSet, number>): DemoSession {
  const sid  = `demo-${String(i).padStart(4, "0")}`;
  const band = bandForIndex(i);
  const agent = AGENTS[i % AGENTS.length] as string;

  // Bigger change sets go to the riskier sessions, as in real usage.
  const sets = DEMO_CHANGE_SETS;
  const changeSet = band === "green" ? sets[i % sets.length]! : sets[int(rng, 0, sets.length - 1)]!;
  // Each reuse of a change set takes its next phrasing, so no two sessions share a task.
  const used = uses.get(changeSet) ?? 0;
  uses.set(changeSet, used + 1);
  const task = changeSet.tasks[used % changeSet.tasks.length]!;
  const patch = buildPatch(changeSet.files);
  const { added: linesAdded, removed: linesRemoved } = countPatchLines(patch);
  const filesChanged = changeSet.files.length;

  // Timestamps — evenly spaced with small jitter so spread reads as real usage.
  const baseMs     = ANCHOR_MS - SPAN_MS + (i / (SESSION_COUNT - 1)) * SPAN_MS;
  const jitter     = (rng() - 0.5) * 4 * 60 * 60 * 1000; // ±2 h
  const startedMs  = baseMs + jitter;
  const durationMs = (8 + rng() * 82) * 60 * 1000;        // 8-90 min
  const startedAt  = new Date(startedMs).toISOString();
  const endedAt    = new Date(startedMs + durationMs).toISOString();

  // Usage comes from its own generator (demoUsage); these two draws keep the
  // rest of the generated data exactly as it was before usage was added.
  if (rng() < 0.7) rng();

  // Git SHAs — 7-char hex strings.
  const sha     = () => Math.floor(rng() * 0xfffffff).toString(16).padStart(7, "0");
  const baseSha = sha();
  const headSha = sha();

  // ── Baseline checks (clean starting state) ──────────────────────────────────
  const baseTestPassed = int(rng, 180, 420);
  const baseTypeFailed = rng() < 0.25 ? int(rng, 1, 3) : 0;
  const baseLintFailed = int(rng, 0, 9);
  const hasCoverage    = rng() < 0.7;
  const baseCovPct     = hasCoverage ? Math.round((68 + rng() * 22) * 10) / 10 : null;

  // ── Final checks — what the agent's change did to them ─────────────────────
  const newTests = addedTestCases(patch);
  let regressed = 0;
  let typeAdded = 0;
  let lintDelta = 0;
  let covDelta  = 0;

  if (band === "green") {
    typeAdded = rng() < 0.3 ? int(rng, 1, 3) : -Math.min(baseTypeFailed, int(rng, 0, 1));
    lintDelta = rng() < 0.5 ? int(rng, 1, 4) : -Math.min(baseLintFailed, int(rng, 0, 2));
    covDelta  = newTests > 0 ? int(rng, 0, 25) / 10 : -int(rng, 0, 20) / 10;
  } else if (band === "amber") {
    regressed = int(rng, 1, 2);
    typeAdded = regressed === 1 ? int(rng, 2, 4) : int(rng, 0, 1);
    lintDelta = int(rng, 1, 3);
    covDelta  = -int(rng, 0, 30) / 10;
  } else {
    regressed = int(rng, 3, 5);
    typeAdded = int(rng, 2, 4);
    lintDelta = int(rng, 1, 5);
    covDelta  = -int(rng, 10, 60) / 10;
  }

  const buildBreak = i === BUILD_BREAK_INDEX;
  const finalTestTotal  = buildBreak ? 0 : baseTestPassed + newTests;
  const finalTestFailed = buildBreak ? 0 : regressed;
  const finalTestPassed = finalTestTotal - finalTestFailed;
  let finalTypeFailed = baseTypeFailed + typeAdded;
  const finalLintFailed = Math.max(0, baseLintFailed + lintDelta);
  const finalCovPct =
    baseCovPct === null || buildBreak
      ? null
      : Math.min(100, Math.max(0, Math.round((baseCovPct + covDelta) * 10) / 10));

  const baselineChecks: Check[] = [
    makeCheck(sid, "test", "baseline", baseTestPassed, 0,              baseCovPct, rng),
    makeCheck(sid, "type", "baseline", 0,              baseTypeFailed, null,       rng),
    makeCheck(sid, "lint", "baseline", 0,              baseLintFailed, null,       rng),
  ];

  const finalChecks: Check[] = [
    makeCheck(sid, "test", "final", finalTestPassed, finalTestFailed, finalCovPct, rng),
    makeCheck(sid, "type", "final", 0,               finalTypeFailed, null,        rng),
    makeCheck(sid, "lint", "final", 0,               finalLintFailed, null,        rng),
  ];

  // The scorer only sees aggregate counts, so tests the agent added can mask
  // regressions. Keep each band's sessions in band by adding type errors; the
  // score itself still comes from computeScore below.
  const ceiling = band === "amber" ? 78 : band === "red" ? 49 : 100;
  const typeFinal = finalChecks[1]!;
  while (
    computeScore({ baseline: baselineChecks, final: finalChecks }, DEFAULT_CONFIG.scoring).score > ceiling
  ) {
    finalTypeFailed += 1;
    typeFinal.failed = finalTypeFailed;
    typeFinal.total = finalTypeFailed;
  }

  // Deltas (mirrors what src/api/read.ts computes from DB rows).
  const deltas: CheckDelta[] = (["test", "type", "lint"] as const).map((kind) => {
    const b = baselineChecks.find((c) => c.kind === kind) ?? null;
    const f = finalChecks.find((c) => c.kind === kind)    ?? null;
    const coverage_delta =
      b?.coverage_pct != null && f?.coverage_pct != null
        ? Math.round((f.coverage_pct - b.coverage_pct) * 10) / 10
        : null;
    return {
      kind,
      baseline: b,
      final: f,
      passed_delta:  (f?.passed ?? 0) - (b?.passed ?? 0),
      failed_delta:  (f?.failed ?? 0) - (b?.failed ?? 0),
      coverage_delta,
    };
  });

  // ── Score and regressions from the real engine ──────────────────────────────
  const { score, breakdown } = computeScore(
    { baseline: baselineChecks, final: finalChecks },
    DEFAULT_CONFIG.scoring,
  );
  const regressions: Regression[] = detectRegressions(baselineChecks, finalChecks, patch).map(
    (r, idx) => ({ id: `demo-reg-${sid}-${idx}`, session_id: sid, ...r }),
  );

  // ── Assemble objects conforming to the type contract ─────────────────────────

  const diff: Diff = {
    id: `demo-diff-${sid}`,
    session_id: sid,
    files_changed: filesChanged,
    lines_added:   linesAdded,
    lines_removed: linesRemoved,
    patch,
  };

  const usageParts = demoUsage(i, agent, startedMs, durationMs, linesAdded, linesRemoved);

  const session: Session = {
    id: sid,
    repo_path: "/demo/my-project",
    agent_name: agent,
    started_at: startedAt,
    ended_at:   endedAt,
    git_base_sha: baseSha,
    git_head_sha: headSha,
    score,
    tokens: usageParts.tokens,
    cost_usd: usageParts.costUsd,
    cost_estimated: usageParts.costSource === "estimated" ? 1 : 0,
    cost_source: usageParts.costSource,
    capture_source: usageParts.captureSource,
    score_status: "scored",
    notes: null,
    task,
  };

  const summary: SessionSummary = {
    id: sid,
    agent_name: agent,
    started_at: startedAt,
    ended_at:   endedAt,
    score,
    files_changed:    filesChanged,
    lines_added:      linesAdded,
    lines_removed:    linesRemoved,
    regressions_count: regressions.length,
    task,
    cost_estimated: session.cost_estimated,
  };

  const detail: SessionDetail = {
    session,
    diff,
    baseline_checks: baselineChecks,
    final_checks:    finalChecks,
    deltas,
    regressions,
    score_breakdown: breakdown,
    score,
    usage: buildSessionUsage(session, usageParts.sources, usageParts.toolCalls),
  };

  return { summary, detail };
}

// ── Module-level cache (generated once, reused across requests) ───────────────

let _sessions: DemoSession[] | null = null;

function getAll(): DemoSession[] {
  if (_sessions !== null) return _sessions;
  const rng = makeLcg(0xdeadbeef);
  const uses = new Map<DemoChangeSet, number>();
  _sessions = Array.from({ length: SESSION_COUNT }, (_, i) => generateSession(i, rng, uses));
  return _sessions;
}

// ── Public API ────────────────────────────────────────────────────────────────

export function getDemoSessions(): SessionSummary[] {
  return getAll().map((s) => s.summary);
}

export function getDemoSession(id: string): SessionDetail | null {
  return getAll().find((s) => s.summary.id === id)?.detail ?? null;
}

export function getDemoStats(): AgentStats {
  const all = getAll();

  // Chronological order (oldest → newest) for time-series charts.
  const sorted = [...all].sort(
    (a, b) =>
      new Date(a.summary.started_at).getTime() -
      new Date(b.summary.started_at).getTime()
  );

  let scoreSum = 0, scoreCount = 0;
  let costSum  = 0, costCount  = 0;
  let tokenSum = 0, tokenCount = 0;
  let totalRegressions = 0;

  for (const s of all) {
    const sess = s.detail.session;
    if (s.summary.score !== null) { scoreSum += s.summary.score; scoreCount++; }
    totalRegressions += s.summary.regressions_count;
    if (sess.cost_usd !== null) { costSum += sess.cost_usd; costCount++; }
    if (sess.tokens  !== null) { tokenSum += sess.tokens;  tokenCount++; }
  }

  const score_over_time: ScoreOverTimePoint[] = sorted.map((s) => ({
    started_at: s.summary.started_at,
    score: s.summary.score,
  }));

  const coverage_over_time: CoverageOverTimePoint[] = sorted.map((s) => {
    const finalChecks = s.detail.final_checks;
    const covCheck =
      finalChecks.find((c) => c.kind === "coverage") ??
      finalChecks.find((c) => c.kind === "test" && c.coverage_pct !== null);
    return {
      started_at: s.summary.started_at,
      coverage_pct: covCheck?.coverage_pct ?? null,
    };
  });

  return {
    sessions_count: SESSION_COUNT,
    avg_score:    scoreCount > 0 ? scoreSum / scoreCount : null,
    total_regressions_caught: totalRegressions,
    avg_cost_usd: costCount  > 0 ? costSum  / costCount  : null,
    avg_tokens:   tokenCount > 0 ? tokenSum / tokenCount : null,
    score_over_time,
    coverage_over_time,
  };
}
