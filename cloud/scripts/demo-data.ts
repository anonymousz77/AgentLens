/**
 * The public demo org's sessions: the CLI's deterministic demo generator
 * (src/server/demo.ts, the same 36 sessions as `skry dashboard --demo` and
 * the site's /app), turned into push summaries by the real `skry push`
 * mapping. Every task is prefixed "Synthetic:" so no one mistakes it for a
 * real team's data, and the dates are moved so the newest session ends on
 * the day of seeding (whole days, so re-seeding the same day changes nothing).
 */
import { getDemoSession, getDemoSessions } from "../../src/server/demo";
import { DEFAULT_POLICY } from "../../src/cloud/redact";
import { summaryHash, toSummary, type CloudSessionSummary, type LocalSession } from "../../src/cloud/summary";

const DAY = 86_400_000;

export function demoSummaries(now: Date = new Date()): Array<{ summary: CloudSessionSummary; hash: string }> {
  const list = getDemoSessions();
  const latest = Math.max(...list.map((s) => Date.parse(s.ended_at ?? s.started_at)));
  const shiftDays = Math.max(0, Math.floor((now.getTime() - latest) / DAY));
  const shift = (iso: string | null) => (iso === null ? null : new Date(Date.parse(iso) + shiftDays * DAY).toISOString());

  return list
    .map((row) => getDemoSession(row.id)!)
    .sort((a, b) => a.session.started_at.localeCompare(b.session.started_at))
    .map((d) => {
      const local: LocalSession = {
        id: d.session.id,
        agent_name: d.session.agent_name,
        started_at: shift(d.session.started_at)!,
        ended_at: shift(d.session.ended_at),
        score: d.session.score,
        tokens: d.session.tokens,
        cost_usd: d.session.cost_usd,
        cost_estimated: d.session.cost_estimated,
        task: `Synthetic: ${d.session.task ?? "demo session"}`,
        score_status: null,
        cost_source: null,
        diff: d.diff
          ? { files_changed: d.diff.files_changed, lines_added: d.diff.lines_added, lines_removed: d.diff.lines_removed }
          : null,
        checks: [...d.baseline_checks, ...d.final_checks],
        regressions: d.regressions.map((r) => ({ description: r.description, severity: r.severity })),
        usage: [],
        tool_calls: [],
      };
      const summary = toSummary(local, {
        // The demo's task text is ours and synthetic, so it is shown (scrubbed like any other).
        policy: { ...DEFAULT_POLICY, task: "redact" },
        salt: null,
        remoteUrl: "github.com/anonymousz77/agentlens-demo",
        breakdown: () => d.score_breakdown,
      });
      return { summary, hash: summaryHash(summary) };
    });
}
