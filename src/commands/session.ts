import fs from "node:fs";
import path from "node:path";
import pc from "picocolors";
import { formatCostLine } from "../cost/format";
import { skryDir, isInitialized, openDatabase } from "../db/database";
import { assertGitRepo } from "../git/snapshot";
import { captureBaseline, finalizeSession } from "../pipeline";
import { getChecksByPhase } from "../db/sessions";
import { printScoreReport, unrecognisedTestNote } from "../scoring/format";
import { failedWithoutResults } from "../scoring/tests";
import type { Check } from "../types";
import type { BaselineHandle } from "../pipeline";

export interface SessionStartOptions {
  agent?: string;
  notes?: string;
  task?: string;
}

interface ActiveSession {
  sessionId: string;
  s0Sha: string;
}

function activePath(repoRoot: string): string {
  return path.join(skryDir(repoRoot), "active.json");
}

function shortId(id: string): string {
  return id.substring(0, 8);
}

/**
 * "3/5", or what was seen when the test output was not recognised (never
 * "0/0"); "0/0 (failed)" when no test ran and the command failed.
 */
export function testCount(c: Pick<Check, "passed" | "total" | "failed" | "unparsed" | "exit_code">): string {
  if (c.unparsed) return c.failed > 0 ? "not recognised (failed)" : "not recognised";
  if (failedWithoutResults(c)) return "0/0 (failed)";
  return `${c.passed}/${c.total}`;
}

export function testDeltaLine(b: Check, f: Check): string {
  const change =
    b.unparsed || f.unparsed
      ? pc.yellow("(output not recognised)")
      : f.passed === b.passed && f.total === b.total
      ? pc.dim("(no change)")
      : f.passed < b.passed
      ? pc.red("↓")
      : pc.green("↑");
  return `  tests:       ${testCount(b)} → ${testCount(f)} ${change}`;
}

function printDeltas(baseline: Check[], final: Check[]): void {
  const kinds: Array<"test" | "type" | "lint"> = ["test", "type", "lint"];
  const lines: string[] = [];

  for (const kind of kinds) {
    const b = baseline.find((c) => c.kind === kind);
    const f = final.find((c) => c.kind === kind);
    if (!b || !f) continue;

    if (kind === "test") {
      lines.push(testDeltaLine(b, f));
      if (b.coverage_pct !== null || f.coverage_pct !== null) {
        const bCov = b.coverage_pct !== null ? b.coverage_pct.toFixed(1) + "%" : "n/a";
        const fCov = f.coverage_pct !== null ? f.coverage_pct.toFixed(1) + "%" : "n/a";
        lines.push(`  coverage:    ${bCov} → ${fCov}`);
      }
    } else if (kind === "type") {
      const change =
        f.failed === b.failed
          ? pc.dim("(no change)")
          : f.failed > b.failed
          ? pc.red("↑")
          : pc.green("↓");
      lines.push(`  type errors: ${b.failed} → ${f.failed} ${change}`);
    } else {
      const change =
        f.failed === b.failed
          ? pc.dim("(no change)")
          : f.failed > b.failed
          ? pc.red("↑")
          : pc.green("↓");
      lines.push(`  lint errors: ${b.failed} → ${f.failed} ${change}`);
    }
  }

  if (lines.length > 0) {
    console.log(pc.bold("Deltas:"));
    for (const line of lines) console.log(line);
  }
}

export async function runSessionStart(
  cwd: string,
  opts: SessionStartOptions = {}
): Promise<void> {
  assertGitRepo(cwd);

  if (!isInitialized(cwd)) {
    throw new Error(
      "Skry is not initialized here. Run `skry init` first."
    );
  }

  const active = activePath(cwd);
  if (fs.existsSync(active)) {
    throw new Error(
      "A session is already active. Run `skry session end` first."
    );
  }

  console.log(pc.dim("  running baseline checks..."));
  const db = openDatabase(cwd);
  const handle: BaselineHandle = await captureBaseline(cwd, db, {
    agentName: opts.agent ?? null,
    notes: opts.notes ?? null,
    task: opts.task ?? null,
  });

  const baselineChecks = getChecksByPhase(db, handle.sessionId, "baseline");
  db.close();

  const summaryLines: string[] = [];
  const bTest = baselineChecks.find((c) => c.kind === "test");
  const bType = baselineChecks.find((c) => c.kind === "type");
  const bLint = baselineChecks.find((c) => c.kind === "lint");
  if (bTest) {
    summaryLines.push(`tests: ${testCount(bTest)}`);
    if (bTest.coverage_pct !== null) summaryLines.push(`coverage: ${bTest.coverage_pct.toFixed(1)}%`);
  }
  if (bType) summaryLines.push(`type errors: ${bType.failed}`);
  if (bLint) summaryLines.push(`lint errors: ${bLint.failed}`);

  const payload: ActiveSession = { sessionId: handle.sessionId, s0Sha: handle.s0Sha };
  fs.writeFileSync(active, JSON.stringify(payload, null, 2) + "\n");

  const sid = pc.cyan("#" + shortId(handle.sessionId));
  const baselineSummary = summaryLines.length > 0 ? " " + summaryLines.join(", ") : "";
  console.log(
    pc.green(pc.bold("✓")) +
      " Session " +
      sid +
      " started." +
      (baselineSummary ? pc.dim(" Baseline:" + baselineSummary + ".") : "") +
      " Run your agent, then " +
      pc.bold("skry session end") +
      "."
  );
}

export interface SessionEndOptions {
  tokensIn?: number;
  tokensOut?: number;
}

export async function runSessionEnd(cwd: string, opts: SessionEndOptions = {}): Promise<void> {
  const active = activePath(cwd);

  if (!fs.existsSync(active)) {
    throw new Error(
      "No active session. Run `skry session start` first."
    );
  }

  assertGitRepo(cwd);

  const raw = fs.readFileSync(active, "utf8");
  const { sessionId, s0Sha } = JSON.parse(raw) as ActiveSession;

  const costOverride =
    opts.tokensIn !== undefined && opts.tokensOut !== undefined
      ? { tokensIn: opts.tokensIn, tokensOut: opts.tokensOut }
      : undefined;

  console.log(pc.dim("  running final checks..."));
  const db = openDatabase(cwd);
  const result = await finalizeSession(cwd, db, { sessionId, s0Sha }, costOverride);
  db.close();

  fs.unlinkSync(active);

  const sid = pc.cyan("#" + shortId(sessionId));
  if (result.filesChanged === 0) {
    console.log(
      pc.yellow("⚠") + " Session " + sid + " ended with no changes."
    );
  } else {
    console.log(
      pc.green(pc.bold("✓")) +
        " Session " +
        sid +
        " ended. " +
        pc.bold(String(result.filesChanged)) +
        (result.filesChanged === 1 ? " file changed, " : " files changed, ") +
        pc.green("+" + String(result.linesAdded)) +
        " / " +
        pc.red("-" + String(result.linesRemoved))
    );
  }

  printDeltas(result.baseline, result.final);
  printScoreReport(result.scoreResult, result.regressions, unrecognisedTestNote(result.baseline, result.final));

  console.log(pc.dim(`Cost: ${formatCostLine(result)}`));
}
