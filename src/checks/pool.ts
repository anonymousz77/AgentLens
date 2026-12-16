/**
 * Runs async tasks with a concurrency limit. Results keep input order.
 * When the signal aborts, tasks that have not started are skipped (their
 * result is `undefined`); running tasks receive the same signal and are
 * expected to stop themselves.
 */
export async function runPool<T>(
  tasks: ReadonlyArray<(signal: AbortSignal | undefined) => Promise<T>>,
  opts: { concurrency: number; signal?: AbortSignal }
): Promise<Array<T | undefined>> {
  const limit = Math.max(1, Math.floor(opts.concurrency));
  const results: Array<T | undefined> = new Array(tasks.length).fill(undefined);
  let next = 0;

  async function worker(): Promise<void> {
    while (next < tasks.length) {
      if (opts.signal?.aborted) return;
      const index = next++;
      results[index] = await tasks[index]!(opts.signal);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()));
  return results;
}

/** Default check concurrency: up to 3, leaving one core for the agent/editor. */
export function defaultConcurrency(cpuCount: number): number {
  return Math.max(1, Math.min(3, cpuCount - 1));
}
