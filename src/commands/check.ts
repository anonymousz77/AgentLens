import pc from "picocolors";
import { detectChecks } from "../checks/detect";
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

  const results = await runChecks(cwd, { signal });
  for (const r of results) console.log("  " + formatResult(r));
}

function formatResult(r: PreCheckResult): string {
  const label = pc.bold(r.kind.padEnd(5));
  const time = pc.dim(` (${r.runtime_ms}ms)`);
  if (r.kind === "test") {
    const body =
      r.failed === 0
        ? pc.green(`${r.passed}/${r.total} passed`)
        : pc.red(`${r.passed}/${r.total} passed, ${r.failed} failed`);
    return label + "  " + body + time;
  }
  return label + "  " + (r.failed === 0 ? pc.green("0 errors") : pc.red(`${r.failed} error(s)`)) + time;
}
