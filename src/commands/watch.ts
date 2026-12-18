import path from "node:path";
import { watch as watchFs } from "chokidar";
import pc from "picocolors";
import { isInitialized, openDatabase } from "../db/database";
import { cancelRunningChecks } from "../checks/exec";
import { assertGitRepo, currentHead, takeSnapshot } from "../git/snapshot";
import {
  openSessionFromPreBaseline,
  finalizeSession,
  runChecks,
  runChecksAt,
  snapshotSessionEnd,
} from "../pipeline";
import { SessionWatcher, realTimer } from "../watch/watcher";
import { snapshotChecker } from "../watch/snapshotChecks";
import type { WatchPreBaseline, BaselineHandle, SessionEndSnapshot } from "../pipeline";

export const WATCH_IGNORED = /(^|\/)(\.git|\.skry|\.agentlens|node_modules|dist)(\/|$)/;

/**
 * Builds chokidar's ignore matcher. The pattern is tested against the path
 * *relative to the watched root*, so a repository that itself lives under a
 * directory named `dist` or `node_modules` is still watched.
 */
export function watchIgnoreMatcher(root: string): (p: string) => boolean {
  return (p: string) => {
    const rel = path.relative(root, p).replace(/\\/g, "/");
    if (rel === "" || rel.startsWith("../")) return false;
    return WATCH_IGNORED.test(rel);
  };
}

export interface WatchOptions {
  agent?: string;
  quiet?: number; // seconds, default 45
}

export async function runWatch(cwd: string, opts: WatchOptions = {}): Promise<void> {
  if (!isInitialized(cwd)) {
    throw new Error("Skry is not initialized here. Run `skry init` first.");
  }
  assertGitRepo(cwd);

  const quietMs = (opts.quiet ?? 45) * 1000;
  const agentName = opts.agent ?? "watch";

  // Every file event bumps this counter. A snapshot remembers the value it
  // was taken at, so check results can be matched to the exact tree state.
  let fileEvents = 0;
  const fsWatcher = watchFs(cwd, {
    ignored: watchIgnoreMatcher(cwd),
    ignoreInitial: true,
    persistent: true,
    awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
  });
  await new Promise<void>((resolve) => fsWatcher.once("ready", () => resolve()));

  const checksFor = snapshotChecker({
    events: () => fileEvents,
    runLive: (sha, mayStore) => runChecks(cwd, { cacheAt: sha, mayStore }),
    runAtSnapshot: (sha) => {
      console.log(pc.dim("files changed while checks ran: re-checking the snapshot in an isolated worktree..."));
      return runChecksAt(cwd, sha);
    },
    // Longer than awaitWriteFinish (100 ms stable + 50 ms poll), so writes
    // that finished during the run have been reported.
    settle: () => new Promise((r) => setTimeout(r, 400)),
  });

  console.log(pc.dim("skry watch: capturing baseline..."));
  const capture = async (): Promise<WatchPreBaseline | null> => {
    try {
      const mark = fileEvents;
      const s0Sha = takeSnapshot(cwd);
      const headSha = currentHead(cwd);
      return { s0Sha, headSha, checkResults: await checksFor(s0Sha, mark) };
    } catch (e) {
      console.error(pc.red("⚠ baseline capture failed:"), String(e));
      return null;
    }
  };
  // The baseline the *next* session will use. After a session ends it is
  // replaced synchronously by a promise of that session's final state, so a
  // session that starts while the previous one is still finalizing waits for
  // it instead of reusing a stale baseline.
  let preBaseline: Promise<WatchPreBaseline | null> = capture();
  let currentHandle: Promise<BaselineHandle | null> | null = null;
  // Finalizations run strictly one at a time, in order.
  let queue: Promise<void> = Promise.resolve();

  console.log(
    pc.dim(`watching ${cwd}`) + pc.dim(` (quiet: ${opts.quiet ?? 45}s) — `) + pc.dim("Ctrl+C to stop")
  );

  const machine = new SessionWatcher(
    quietMs,
    {
      onSessionStart: () => {
        currentHandle = preBaseline
          .then((pre) => {
            if (pre === null) return null;
            const db = openDatabase(cwd);
            try {
              const handle = openSessionFromPreBaseline(db, cwd, pre, agentName, process.pid);
              console.log(pc.green("▶") + " session started");
              return handle;
            } finally {
              db.close();
            }
          })
          .catch((e: unknown) => {
            console.error(pc.red("⚠ could not open session:"), String(e));
            return null;
          });
      },
      onSessionEnd: () => {
        const pending = currentHandle;
        currentHandle = null;
        if (pending === null) return;
        // Capture the end state now: finalization may wait behind the previous
        // session, and by then the next session may already be editing.
        const mark = fileEvents;
        let end: SessionEndSnapshot | null = null;
        try {
          end = snapshotSessionEnd(cwd);
        } catch (e) {
          console.error(pc.red("⚠ could not snapshot the session end:"), String(e));
        }
        const finished: Promise<WatchPreBaseline | null> = queue.then(async () => {
          const handle = await pending; // never rejects (caught above)
          if (handle === null || end === null) return capture();
          const db = openDatabase(cwd);
          try {
            const result = await finalizeSession(cwd, db, handle, undefined, {
              snapshot: end,
              finalChecks: (s1Sha) => checksFor(s1Sha, mark),
            });
            const costStr = `${result.cost_estimated ? "est. " : ""}$${result.cost_usd.toFixed(4)}`;
            const diffStr = `${result.filesChanged} ${result.filesChanged === 1 ? "file" : "files"} changed`;
            console.log(
              pc.green("◼") + ` scored ${pc.bold(String(result.score))}/100` + pc.dim(` · ${diffStr} · ${costStr}`)
            );
            return result.next; // this session's end state is the next baseline
          } catch (e) {
            console.error(pc.red("⚠ session finalization failed:"), String(e));
            return capture();
          } finally {
            db.close();
            console.log(pc.dim("watching..."));
          }
        });
        preBaseline = finished;
        queue = finished.then(
          () => undefined,
          () => undefined
        );
      },
    },
    realTimer
  );

  fsWatcher.on("all", () => {
    fileEvents++;
    machine.fileChanged();
  });

  let stopping = false;
  process.on("SIGINT", () => {
    if (stopping) {
      // Second Ctrl+C: stop now, without scoring the open session.
      console.log(pc.dim("stopping now (open session not scored)."));
      cancelRunningChecks();
      process.exit(130);
    }
    stopping = true;
    console.log(pc.dim("\nshutting down (finishing the open session; Ctrl+C again to stop now)..."));
    machine.stop();
    void Promise.allSettled([fsWatcher.close(), queue]).then(() => {
      console.log(pc.dim("skry watch stopped."));
      process.exit(0);
    });
  });

  // Runs until SIGINT.
  return new Promise(() => {});
}
