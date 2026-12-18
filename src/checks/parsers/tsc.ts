export type { ParseResult } from "./types";
import type { ParseResult } from "./types";

export function parse(output: string, exitCode: number): ParseResult {
  const matches = output.match(/error TS\d+:/g);
  const errorCount = matches ? matches.length : 0;
  // A non-zero exit with no diagnostics means tsc itself crashed or was misconfigured:
  // that is a failed check, not a clean one.
  if (errorCount === 0 && exitCode !== 0) {
    return { passed: 0, failed: 1, total: 1, coverage_pct: null };
  }
  return {
    passed: 0,
    failed: errorCount,
    total: errorCount,
    coverage_pct: null,
  };
}
