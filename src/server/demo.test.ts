import { describe, it, expect } from "vitest";
import { getDemoSessions, getDemoSession, getDemoStats } from "./demo";
import { countPatchLines } from "./demoPatches";
import { computeScore } from "../scoring/score";
import { detectRegressions } from "../scoring/regressions";
import { DEFAULT_CONFIG } from "../types";

describe("getDemoSessions", () => {
  it("returns exactly 36 sessions", () => {
    expect(getDemoSessions()).toHaveLength(36);
  });

  it("all session IDs are prefixed with 'demo-'", () => {
    const sessions = getDemoSessions();
    expect(sessions.every((s) => s.id.startsWith("demo-"))).toBe(true);
  });

  it("score distribution matches spec: ≥18 green, ≥6 amber, ≥3 red", () => {
    const sessions = getDemoSessions();
    const green = sessions.filter((s) => s.score !== null && s.score >= 80);
    const amber = sessions.filter((s) => s.score !== null && s.score >= 50 && s.score < 80);
    const red   = sessions.filter((s) => s.score !== null && s.score < 50);
    expect(green.length).toBeGreaterThanOrEqual(18);
    expect(amber.length).toBeGreaterThanOrEqual(6);
    expect(red.length).toBeGreaterThanOrEqual(3);
  });

  it("is deterministic — two calls return identical arrays", () => {
    expect(getDemoSessions()).toEqual(getDemoSessions());
  });

  it("SessionSummary shape: all required fields present with correct types", () => {
    const sessions = getDemoSessions();
    for (const s of sessions) {
      expect(typeof s.id).toBe("string");
      expect(typeof s.started_at).toBe("string");
      expect(s.ended_at === null || typeof s.ended_at === "string").toBe(true);
      expect(s.score === null || typeof s.score === "number").toBe(true);
      expect(typeof s.files_changed).toBe("number");
      expect(typeof s.lines_added).toBe("number");
      expect(typeof s.lines_removed).toBe("number");
      expect(typeof s.regressions_count).toBe("number");
      expect(s.task === null || typeof s.task === "string").toBe(true);
      expect(typeof s.cost_estimated).toBe("number");
    }
  });

  it("every session has its own task, so lists never show the same line twice", () => {
    const tasks = getDemoSessions().map((s) => s.task);
    expect(tasks.every((t) => typeof t === "string" && t.length > 0)).toBe(true);
    expect(new Set(tasks).size).toBe(tasks.length);
  });

  it("regression descriptions are pluralised, never written as \"(s)\"", () => {
    for (const s of getDemoSessions()) {
      for (const r of getDemoSession(s.id)!.regressions) expect(r.description).not.toContain("(s)");
    }
  });

  it("started_at values are valid ISO 8601 timestamps", () => {
    const sessions = getDemoSessions();
    for (const s of sessions) {
      const ms = Date.parse(s.started_at);
      expect(Number.isNaN(ms)).toBe(false);
    }
  });

  it("agents are drawn from the expected pool", () => {
    const allowed = new Set(["claude-code", "cursor", "aider", "copilot", "windsurf"]);
    const sessions = getDemoSessions();
    for (const s of sessions) {
      if (s.agent_name !== null) {
        expect(allowed.has(s.agent_name)).toBe(true);
      }
    }
  });
});

describe("getDemoSession", () => {
  it("returns a non-null SessionDetail for any valid demo session ID", () => {
    const sessions = getDemoSessions();
    const first = sessions[0];
    expect(first).toBeDefined();
    const detail = getDemoSession(first!.id);
    expect(detail).not.toBeNull();
  });

  it("returns null for an unknown ID", () => {
    expect(getDemoSession("nonexistent-id")).toBeNull();
  });

  it("SessionDetail shape: all top-level fields present", () => {
    const sessions = getDemoSessions();
    const detail = getDemoSession(sessions[0]!.id);
    expect(detail).not.toBeNull();
    expect(detail!.session).toBeDefined();
    expect(detail!.diff).toBeDefined();
    expect(Array.isArray(detail!.baseline_checks)).toBe(true);
    expect(Array.isArray(detail!.final_checks)).toBe(true);
    expect(Array.isArray(detail!.deltas)).toBe(true);
    expect(Array.isArray(detail!.regressions)).toBe(true);
    expect(Array.isArray(detail!.score_breakdown)).toBe(true);
    expect(typeof detail!.score).toBe("number");
  });

  it("detail.session conforms to Session type", () => {
    const sessions = getDemoSessions();
    const detail = getDemoSession(sessions[0]!.id);
    const sess = detail!.session;
    expect(typeof sess.id).toBe("string");
    expect(typeof sess.repo_path).toBe("string");
    expect(sess.git_base_sha === null || typeof sess.git_base_sha === "string").toBe(true);
    expect(sess.git_head_sha === null || typeof sess.git_head_sha === "string").toBe(true);
    expect(sess.score === null || typeof sess.score === "number").toBe(true);
  });

  it("deltas are consistent with baseline and final checks", () => {
    const sessions = getDemoSessions();
    for (const summary of sessions.slice(0, 5)) {
      const detail = getDemoSession(summary.id)!;
      for (const delta of detail.deltas) {
        const b = delta.baseline;
        const f = delta.final;
        expect(delta.passed_delta).toBe((f?.passed ?? 0) - (b?.passed ?? 0));
        expect(delta.failed_delta).toBe((f?.failed ?? 0) - (b?.failed ?? 0));
      }
    }
  });
});

describe("getDemoStats", () => {
  it("sessions_count is 36", () => {
    expect(getDemoStats().sessions_count).toBe(36);
  });

  it("score_over_time has 36 entries", () => {
    expect(getDemoStats().score_over_time).toHaveLength(36);
  });

  it("coverage_over_time has 36 entries", () => {
    expect(getDemoStats().coverage_over_time).toHaveLength(36);
  });

  it("avg_score is between 0 and 100", () => {
    const { avg_score } = getDemoStats();
    expect(avg_score).not.toBeNull();
    expect(avg_score!).toBeGreaterThanOrEqual(0);
    expect(avg_score!).toBeLessThanOrEqual(100);
  });

  it("score_over_time is ordered oldest → newest", () => {
    const { score_over_time } = getDemoStats();
    for (let i = 1; i < score_over_time.length; i++) {
      const prev = Date.parse(score_over_time[i - 1]!.started_at);
      const curr = Date.parse(score_over_time[i]!.started_at);
      expect(curr).toBeGreaterThanOrEqual(prev);
    }
  });
});

describe("demo data honesty", () => {
  it("every score and breakdown is what the scoring engine computes from the checks", () => {
    for (const s of getDemoSessions()) {
      const d = getDemoSession(s.id)!;
      const recomputed = computeScore(
        { baseline: d.baseline_checks, final: d.final_checks },
        DEFAULT_CONFIG.scoring
      );
      expect(d.score).toBe(recomputed.score);
      expect(s.score).toBe(recomputed.score);
      expect(d.score_breakdown).toEqual(recomputed.breakdown);
    }
  });

  it("regressions are the detector's output, attributed to files in the session's diff", () => {
    for (const s of getDemoSessions()) {
      const d = getDemoSession(s.id)!;
      const detected = detectRegressions(d.baseline_checks, d.final_checks, d.diff!.patch);
      expect(d.regressions.map(({ id: _id, session_id: _sid, ...r }) => r)).toEqual(detected);
      expect(s.regressions_count).toBe(detected.length);
      for (const r of d.regressions) {
        expect(d.diff!.patch).toContain(`+++ b/${r.file}`);
      }
    }
  });

  it("diff counts match the patch itself", () => {
    for (const s of getDemoSessions()) {
      const d = getDemoSession(s.id)!;
      const patch = d.diff!.patch;
      expect(countPatchLines(patch)).toEqual({ added: s.lines_added, removed: s.lines_removed });
      expect(patch.match(/^diff --git /gm)!.length).toBe(s.files_changed);
    }
  });

  it("every hunk header matches its body", () => {
    for (const s of getDemoSessions()) {
      const patch = getDemoSession(s.id)!.diff!.patch;
      const hunks = patch.split(/^(?=@@ )/m).slice(1);
      for (const h of hunks) {
        const [header, ...rest] = h.replace(/\ndiff --git[\s\S]*$/, "").replace(/\n$/, "").split("\n");
        const m = /^@@ -\d+,(\d+) \+\d+,(\d+) @@/.exec(header!)!;
        const oldLines = rest.filter((l) => !l.startsWith("+")).length;
        const newLines = rest.filter((l) => !l.startsWith("-")).length;
        expect([oldLines, newLines]).toEqual([Number(m[1]), Number(m[2])]);
      }
    }
  });

  it("includes exactly one build break, scored as one", () => {
    const breaks = getDemoSessions()
      .map((s) => getDemoSession(s.id)!)
      .filter((d) => d.score_breakdown.some((b) => b.reason.startsWith("build break")));
    expect(breaks).toHaveLength(1);
    expect(breaks[0]!.regressions[0]!.severity).toBe("critical");
  });
});

describe("demo usage (capture design §9)", () => {
  const details = () => getDemoSessions().map((s) => getDemoSession(s.id)!);

  it("gives every agent the cost source its reader would produce", () => {
    const expected: Record<string, string[]> = {
      "claude-code": ["priced", "reported"],
      cursor: ["unknown"],
      aider: ["reported"],
      copilot: ["estimated"],
      windsurf: ["estimated"],
    };
    for (const d of details()) {
      expect(expected[d.session.agent_name!]).toContain(d.usage.cost_source);
      expect(d.session.cost_source).toBe(d.usage.cost_source);
      expect(d.session.cost_estimated).toBe(d.usage.cost_source === "estimated" ? 1 : 0);
    }
    const sources = new Set(details().map((d) => d.usage.cost_source));
    expect([...sources].sort()).toEqual(["estimated", "priced", "reported", "unknown"]);
  });

  it("keeps session totals consistent with the usage shown", () => {
    for (const d of details()) {
      const u = d.usage;
      expect(u.cost_usd).toBe(d.session.cost_usd);
      if (d.session.agent_name === "claude-code") {
        expect(u.token_source).toBe("claude-code-transcript");
        expect(u.input_tokens! + u.output_tokens! + u.cache_read_tokens! + u.cache_write_tokens!).toBe(d.session.tokens);
        expect(u.model).toMatch(/^claude-(opus|sonnet)-5-5$/);
        expect(u.tool_calls.length).toBeGreaterThan(0);
        expect(u.tool_calls.every((t) => t.source === "claude-code-transcript")).toBe(true);
        expect(u.cost_usd).toBeGreaterThan(0);
      }
      if (d.session.agent_name === "cursor") {
        expect([u.input_tokens, u.output_tokens, u.cost_usd, d.session.tokens]).toEqual([null, null, null, null]);
        expect(u.tool_calls.length).toBeGreaterThan(0);
        expect(u.capture_source).toBe("cursor");
      }
      if (d.session.agent_name === "aider") {
        expect(u.cache_read_tokens).toBeNull();
        expect(u.input_tokens! + u.output_tokens!).toBe(d.session.tokens);
      }
    }
  });

  it("is deterministic", () => {
    expect(details().map((d) => d.usage)).toEqual(details().map((d) => d.usage));
  });
});
