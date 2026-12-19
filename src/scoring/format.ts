import pc from "picocolors";
import type { ScoreResult } from "./score";
import type { DetectedRegression } from "./regressions";

function scoreColor(score: number): string {
  if (score >= 80) return pc.green(String(score));
  if (score >= 60) return pc.yellow(String(score));
  return pc.red(String(score));
}

function deltaColor(delta: number): string {
  const formatted =
    delta >= 0 ? `+${delta.toFixed(2)}` : delta.toFixed(2);
  return delta >= 0 ? pc.green(formatted) : pc.red(formatted);
}

function severityLabel(s: DetectedRegression["severity"]): string {
  switch (s) {
    case "critical": return pc.red("[critical]");
    case "high":     return pc.red("[high]    ");
    case "medium":   return pc.yellow("[medium]  ");
    case "low":      return pc.dim("[low]     ");
  }
}

type TestSide = { kind: string; failed: number; unparsed?: number | boolean };

const READS = "Skry reads Vitest, Jest, node --test and pytest summaries.";

/**
 * Explains a score whose test output Skry did not recognise (see
 * comparableTests), or null when both test results were read.
 */
export function unrecognisedTestNote(baseline: readonly TestSide[], final: readonly TestSide[]): string | null {
  const b = baseline.find((c) => c.kind === "test");
  const f = final.find((c) => c.kind === "test");
  if (b?.unparsed) return `The baseline test output was not recognised, so tests were not scored. ${READS}`;
  if (!f?.unparsed) return null;
  if (f.failed > 0) {
    return `The final test run failed and its output was not recognised: it counts as a suite that produced no results. ${READS}`;
  }
  return `The final test output was not recognised, so tests were not scored. ${READS}`;
}

export function printScoreReport(
  result: ScoreResult,
  regressions: DetectedRegression[],
  note: string | null = null
): void {
  const sep = pc.dim("─".repeat(48));

  console.log("");
  console.log(
    pc.bold("Score: ") + scoreColor(result.score) + pc.dim(" / 100")
  );
  console.log(sep);

  if (result.breakdown.length === 0) {
    // With a note, part of the comparison was skipped: "unchanged" would overstate it.
    console.log(pc.dim(note === null ? "  (no adjustments — baseline unchanged)" : "  (no adjustments)"));
  } else {
    for (const item of result.breakdown) {
      const reason = item.reason.padEnd(36);
      console.log(`  ${reason} ${deltaColor(item.delta)}`);
    }
  }

  if (note !== null) console.log(pc.yellow(`  ! ${note}`));

  console.log(sep);

  if (regressions.length === 0) {
    console.log(pc.dim("  No regressions detected."));
  } else {
    console.log(
      pc.bold(`Regressions (${regressions.length}):`)
    );
    for (const reg of regressions) {
      console.log(`  ${severityLabel(reg.severity)} ${reg.description}`);
      if (reg.file !== null) {
        const hunkPart = reg.hunk !== null ? `  ${pc.dim(reg.hunk)}` : "";
        console.log(`             ${pc.cyan(reg.file)}${hunkPart}`);
      }
    }
  }
}
