/**
 * Starting the capture worker from a hook. Kept apart from ./worker.ts so the
 * hook never imports the check runner.
 */
import { spawn } from "node:child_process";
import os from "node:os";

/** Starts a detached worker for a repository: argv only, no shell, no window. */
export function spawnWorker(repoRoot: string, entry: string = process.argv[1] ?? ""): void {
  // execArgv carries the flags this process was started with (a loader, for one).
  const child = spawn(process.execPath, [...process.execArgv, entry, "internal", "drain", repoRoot], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    // Not the repository: on Windows a running process's working directory
    // cannot be renamed or deleted, and the worker can run for minutes.
    cwd: os.tmpdir(),
  });
  child.on("error", () => {
    /* the next hook starts another worker */
  });
  child.unref();
}
