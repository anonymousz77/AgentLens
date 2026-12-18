import { describe, expect, it } from "vitest";
import { getDemoSession, getDemoSessions } from "../../../src/server/demo";
import { toSessionDetail, type CloudSession } from "./cloud";

/** What the org API returns for a session the CLI pushed (cloud/supabase skry_session_row). */
function asCloudRow(id: string): CloudSession {
  const d = getDemoSession(id)!;
  return {
    id: d.session.id,
    agent_name: d.session.agent_name,
    model: null,
    started_at: d.session.started_at,
    ended_at: d.session.ended_at,
    score: d.session.score,
    score_status: null,
    score_breakdown: d.score_breakdown,
    checks: [...d.baseline_checks, ...d.final_checks].map((c) => ({
      kind: c.kind,
      phase: c.phase,
      passed: c.passed,
      failed: c.failed,
      total: c.total,
      coverage_pct: c.coverage_pct,
      runtime_ms: c.runtime_ms,
      cached: c.cached === 1,
    })),
    files_changed: d.diff?.files_changed ?? 0,
    lines_added: d.diff?.lines_added ?? 0,
    lines_removed: d.diff?.lines_removed ?? 0,
    tokens: d.session.tokens,
    cost_usd: d.session.cost_usd,
    cost_source: d.session.cost_estimated ? "estimated" : "reported",
    regressions: d.regressions.map((r) => ({ description: r.description, severity: r.severity })),
    task: d.session.task,
  };
}

describe("cloud session detail", () => {
  const ids = getDemoSessions().map((s) => s.id);

  it("keeps everything a pushed summary carries, as the local dashboard shows it", () => {
    for (const id of ids) {
      const local = getDemoSession(id)!;
      const cloud = toSessionDetail(asCloudRow(id));
      expect(cloud.score).toBe(local.score);
      expect(cloud.score_breakdown).toEqual(local.score_breakdown);
      expect(cloud.session.task).toBe(local.session.task);
      expect(cloud.session.cost_estimated).toBe(local.session.cost_estimated);
      expect(cloud.regressions.map((r) => [r.description, r.severity])).toEqual(
        local.regressions.map((r) => [r.description, r.severity])
      );
      // Unrounded, as the local API (src/api/read.ts) computes it; the demo generator rounds to 0.1.
      const tenth = (x: number | null) => (x === null ? null : Math.round(x * 10) / 10);
      expect(cloud.deltas.map((d) => [d.kind, d.passed_delta, d.failed_delta, tenth(d.coverage_delta)])).toEqual(
        local.deltas.map((d) => [d.kind, d.passed_delta, d.failed_delta, d.coverage_delta])
      );
      expect(cloud.diff).toMatchObject({
        files_changed: local.diff?.files_changed ?? 0,
        lines_added: local.diff?.lines_added ?? 0,
        lines_removed: local.diff?.lines_removed ?? 0,
      });
    }
  });

  it("shows the pushed cost with its source label and model, and no per-source breakdown", () => {
    for (const id of ids) {
      const row = asCloudRow(id);
      const cloud = toSessionDetail({ ...row, model: "claude-opus-5-5" });
      expect(cloud.usage).toMatchObject({ cost_usd: row.cost_usd, cost_source: row.cost_source, model: "claude-opus-5-5", sources: [], tool_calls: [] });
    }
    expect(toSessionDetail({ ...asCloudRow(ids[0]!), cost_source: "made-up" }).usage.cost_source).toBeNull();
    expect(toSessionDetail({ ...asCloudRow(ids[0]!), cost_source: null }).usage.cost_source).toBeNull();
  });

  it("has no source, paths, check output or commits, since Cloud never receives them", () => {
    for (const id of ids) {
      const cloud = toSessionDetail(asCloudRow(id));
      expect(cloud.diff?.patch).toBeNull();
      expect(cloud.session.repo_path).toBe("");
      expect([cloud.session.git_base_sha, cloud.session.git_head_sha]).toEqual([null, null]);
      expect([...cloud.baseline_checks, ...cloud.final_checks].every((c) => c.raw_output === null)).toBe(true);
      expect(cloud.regressions.every((r) => r.file === null && r.hunk === null)).toBe(true);
    }
  });

  it("derives the score from the breakdown when the session stored none, within 0..100", () => {
    const row = asCloudRow(ids[0]!);
    expect(toSessionDetail({ ...row, score: null, score_breakdown: [{ reason: "x", delta: -30 }] }).score).toBe(70);
    expect(toSessionDetail({ ...row, score: null, score_breakdown: [{ reason: "x", delta: -300 }] }).score).toBe(0);
    expect(toSessionDetail({ ...row, score: null, score_breakdown: [] }).score).toBe(100);
  });
});
