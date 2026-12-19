import pc from "picocolors";
import { detectChecks } from "../checks/detect";
import { takeSnapshot } from "../git/snapshot";
import { runChecks } from "../pipeline";
import type { PreCheckResult } from "../pipeline";

/** `skry check` — detect and run the project's checks once (no session). */
export async function runCheck(cwd: string, signal?: AbortSignal): Promise<void> {
  const detected = detectChecks(cwd);
  const specs = [
    ["test", detected.test],
    ["type", detected.type],
    ["lint", detected.lint],
  ] as const;

  if (specs.every(([, s]) => s === null)) {
    console.log(pc.yellow("No checks detected in this directory."));
    return;
  }
  for (const [kind, spec] of specs) {
    if (spec) console.log(pc.dim(`  ${kind}: ${[spec.cmd, ...spec.args].join(" ")}`));
  }
  console.log(pc.dim("  running in parallel…"));

  // A snapshot of the working tree lets an unchanged tree reuse cached results.
  let cacheAt: string | undefined;
  try {
    cacheAt = takeSnapshot(cwd);
  } catch {
    cacheAt = undefined; // not a git repository: run without the cache
  }
  const results = await runChecks(cwd, { signal, ...(cacheAt ? { cacheAt } : {}) });
  for (const r of results) console.log("  " + formatResult(r));
}

export function formatResult(r: PreCheckResult): string {
  const label = pc.bold(r.kind.padEnd(5));
  const time = pc.dim(r.cached ? ` (cached, ran in ${r.runtime_ms}ms)` : ` (${r.runtime_ms}ms)`);
  if (r.kind === "test") {
    if (r.unparsed) {
      return label + "  " + pc.yellow(`output not recognised${r.failed > 0 ? ", command failed" : ""}`) + time;
    }
    if (r.total === 0 && r.exit_code !== undefined && r.exit_code !== 0) {
      return label + "  " + pc.red(`no tests ran, command failed (exit ${r.exit_code})`) + time;
    }
    const body =
      r.failed === 0
        ? pc.green(`${r.passed}/${r.total} passed`)
        : pc.red(`${r.passed}/${r.total} passed, ${r.failed} failed`);
    return label + "  " + body + time;
  }
  return label + "  " + (r.failed === 0 ? pc.green("0 errors") : pc.red(`${r.failed} ${r.failed === 1 ? "error" : "errors"}`)) + time;
}
