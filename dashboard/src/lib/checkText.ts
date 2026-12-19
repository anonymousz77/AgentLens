import type { CheckDelta } from "../api/types";

/** One phase of a check, as the session page shows it. */
export function phaseText(kind: string, c: CheckDelta["baseline"]): string {
  if (!c) return "did not run";
  if (kind === "test") {
    // Output Skry could not read is missing data, never "0 / 0 passing".
    if (c.unparsed === 1) return c.failed > 0 ? "output not recognised · run failed" : "output not recognised";
    if (c.total === 0 && c.exit_code != null && c.exit_code !== 0) return "no tests ran · run failed";
    return `${c.passed} / ${c.total} passing${c.coverage_pct !== null ? ` · ${c.coverage_pct.toFixed(1)}%` : ""}`;
  }
  if (kind === "coverage") return c.coverage_pct !== null ? `${c.coverage_pct.toFixed(1)}%` : "n/a";
  return `${c.failed} error${c.failed === 1 ? "" : "s"}`;
}

/**
 * Signed change, coloured by whether it is good for the codebase. Worse tests
 * are high severity (red); worse types, lint or coverage are minor (copper).
 */
export function checkChange(delta: CheckDelta): { text: string; tone: string } {
  const sign = (n: number, digits = 0) => `${n > 0 ? "+" : n < 0 ? "−" : "±"}${Math.abs(n).toFixed(digits)}`;
  if (delta.kind === "test") {
    if (delta.baseline?.unparsed === 1 || delta.final?.unparsed === 1) return { text: "not compared", tone: "var(--text-dim)" };
    const parts = [`${sign(delta.passed_delta)} passing`];
    if (delta.failed_delta !== 0) parts.push(`${sign(delta.failed_delta)} failing`);
    const bad = delta.passed_delta < 0 || delta.failed_delta > 0;
    const good = !bad && (delta.passed_delta > 0 || delta.failed_delta < 0);
    return { text: parts.join(", "), tone: bad ? "var(--red)" : good ? "var(--gold-bright)" : "var(--text-dim)" };
  }
  if (delta.kind === "coverage" && delta.coverage_delta !== null) {
    const d = delta.coverage_delta;
    return { text: `${sign(d, 1)} pp`, tone: d < 0 ? "var(--copper)" : d > 0 ? "var(--gold-bright)" : "var(--text-dim)" };
  }
  const d = delta.failed_delta;
  return { text: `${sign(d)} errors`, tone: d > 0 ? "var(--copper)" : d < 0 ? "var(--gold-bright)" : "var(--text-dim)" };
}
