import type { PreCheckResult } from "../pipeline";

export interface SnapshotCheckerDeps {
  /** Number of file events seen so far (monotonic). */
  events: () => number;
  /** Runs the checks on the live working tree, whose state was snapshotted as `sha`. */
  runLive: (sha: string) => Promise<PreCheckResult[]>;
  /** Runs the checks on a snapshot commit, in a detached worktree. */
  runAtSnapshot: (sha: string) => Promise<PreCheckResult[]>;
  /** Waits long enough for the file watcher to report writes that just finished. */
  settle: () => Promise<void>;
}

/**
 * Check results for a snapshot taken when the event counter read `mark`.
 *
 * Checks normally run on the live tree (DESIGN §5.2: it already has build
 * state and installed dependencies). If any file changed after the snapshot,
 * the live results may describe those newer edits (in `skry watch`, the next
 * session's) rather than the snapshot, so the snapshot is checked again in
 * isolation and only those results are used.
 */
export function snapshotChecker(deps: SnapshotCheckerDeps) {
  return async (sha: string, mark: number): Promise<PreCheckResult[]> => {
    if (deps.events() === mark) {
      const live = await deps.runLive(sha);
      await deps.settle();
      if (deps.events() === mark) return live;
    }
    return deps.runAtSnapshot(sha);
  };
}
