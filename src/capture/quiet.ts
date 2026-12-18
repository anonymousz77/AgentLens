/**
 * Claude Code can still be writing a transcript when `SessionEnd` fires
 * (docs/designs/capture.md §2): the worker waits until the files stop growing
 * for `quietMs`, or `maxMs` has passed, before reading them.
 */
import fs from "node:fs";

function signature(files: readonly string[]): string {
  return files
    .map((f) => {
      try {
        const s = fs.statSync(f);
        return `${s.size}:${s.mtimeMs}`;
      } catch {
        return "-";
      }
    })
    .join("|");
}

export async function waitForQuiet(
  files: readonly string[],
  opts: { quietMs?: number; maxMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {}
): Promise<{ quiet: boolean; waitedMs: number }> {
  const quietMs = opts.quietMs ?? 500;
  const maxMs = opts.maxMs ?? 5000;
  const pollMs = opts.pollMs ?? 100;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? (() => Date.now());
  const start = now();
  let last = signature(files);
  let stableSince = start;
  for (;;) {
    const t = now();
    if (t - stableSince >= quietMs) return { quiet: true, waitedMs: t - start };
    if (t - start >= maxMs) return { quiet: false, waitedMs: t - start };
    await sleep(pollMs);
    const sig = signature(files);
    if (sig !== last) {
      last = sig;
      stableSince = now();
    }
  }
}
