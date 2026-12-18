/**
 * The capture worker (`skry internal drain <repo>`, docs/designs/capture.md
 * §5.4). Hooks never wait for checks: they record snapshots and start this
 * process, which checks both snapshots of each queued hook session in
 * detached worktrees, scores it, and reads the agent's usage. One worker per repository, guarded by
 * a heartbeat lock row.
 */
import crypto from "node:crypto";
import { openDatabase } from "../db/database";
import { get, transaction, type Db } from "../db/driver";
import { finalizeHookSession, runChecksAt, storeChecks, type PreCheckResult } from "../pipeline";
import { logHook } from "./log";
import { collectHookUsage, type ReaderDeps } from "./readers";
import {
  MAX_ATTEMPTS,
  acquireLock,
  beginAttempt,
  heartbeat,
  markFailed,
  nextQueued,
  releaseLock,
  type HookSessionRow,
  type WorkerLock,
} from "./store";

const HEARTBEAT_MS = 20_000;

export interface DrainDeps {
  /** Runs the checks of one snapshot (default: in a detached worktree). */
  checkAt?: (repoRoot: string, sha: string, signal: AbortSignal) => Promise<PreCheckResult[]>;
  now?: () => Date;
  /** Reader environment and transcript wait (tests make it instant). */
  readers?: ReaderDeps;
}

export interface DrainResult {
  /** False when another worker held the lock. */
  ran: boolean;
  processed: string[];
  failed: string[];
}

/**
 * Processes the queue until it is empty. Each row is one attempt: a baseline
 * for an open session, or baseline (if missing), final checks and score for a
 * pending one. A row that fails `MAX_ATTEMPTS` times is set aside as failed so
 * it never blocks the sessions after it.
 */
export async function drain(repoRoot: string, deps: DrainDeps = {}): Promise<DrainResult> {
  const checkAt = deps.checkAt ?? ((root, sha, signal) => runChecksAt(root, sha, { signal }));
  const now = deps.now ?? (() => new Date());
  const lock: WorkerLock = { owner: crypto.randomUUID(), pid: process.pid };
  const db = openDatabase(repoRoot);
  const out: DrainResult = { ran: false, processed: [], failed: [] };
  try {
    for (;;) {
      if (!acquireLock(db, lock, now())) return out;
      out.ran = true;
      const abort = new AbortController();
      const timer = setInterval(() => {
        try {
          if (!heartbeat(db, lock, now())) abort.abort();
        } catch {
          /* a busy database delays one beat; the lock stays fresh for two minutes */
        }
      }, HEARTBEAT_MS);
      timer.unref();
      try {
        for (let row = nextQueued(db); row !== undefined && !abort.signal.aborted; row = nextQueued(db)) {
          const attempt = beginAttempt(db, row.id);
          if (attempt > MAX_ATTEMPTS) {
            markFailed(db, row.id);
            out.failed.push(row.id);
            continue;
          }
          try {
            await processRow(repoRoot, db, row, (sha) => checkAt(repoRoot, sha, abort.signal), now, deps.readers);
            out.processed.push(row.id);
          } catch (e) {
            // Left as it was; the attempt counter decides when to give up.
            // Worker errors carry no hook input; the first line is kept for
            // `skry doctor` (a git or file-system message, a path at most).
            const first = e instanceof Error ? (e.message.split("\n")[0] ?? "").slice(0, 300) : "";
            logHook(repoRoot, `worker ${row.id.slice(0, 8)} attempt ${attempt} ${e instanceof Error ? e.constructor.name : typeof e}: ${first}`);
            if (attempt >= MAX_ATTEMPTS) {
              markFailed(db, row.id);
              out.failed.push(row.id);
            }
          }
        }
      } finally {
        clearInterval(timer);
        releaseLock(db, lock);
      }
      if (abort.signal.aborted) return out;
      // A hook may have queued a row after the last read but before the lock
      // was released, and its worker found the lock held: look once more.
      if (nextQueued(db) === undefined) return out;
    }
  } finally {
    db.close();
  }
}

async function processRow(
  repoRoot: string,
  db: Db,
  row: HookSessionRow,
  checkAt: (sha: string) => Promise<PreCheckResult[]>,
  now: () => Date,
  readers: ReaderDeps | undefined
): Promise<void> {
  if (row.s0_sha === null) throw new Error("hook session without s0");
  if (row.baseline_at === null) {
    const baseline = await checkAt(row.s0_sha);
    const stored = transaction(db, () => {
      // A turn that changed nothing is deleted at its Stop, possibly while
      // its baseline ran: then there is nothing to store.
      if (get(db, "SELECT 1 AS x FROM sessions WHERE id = ?", row.id) === undefined) return false;
      db.prepare("DELETE FROM checks WHERE session_id = ? AND phase = 'baseline'").run(row.id);
      storeChecks(db, row.id, baseline, "baseline");
      db.prepare("UPDATE sessions SET baseline_at = ? WHERE id = ?").run(now().toISOString(), row.id);
      return true;
    });
    if (!stored) return;
  }
  if (row.capture_state !== "pending") {
    // Baseline done; the attempt counter restarts for the final run.
    db.prepare("UPDATE sessions SET capture_attempts = 0 WHERE id = ?").run(row.id);
    return;
  }
  if (row.s1_sha === null) throw new Error("pending hook session without s1");
  const finalChecks = await checkAt(row.s1_sha);
  const usage = await collectHookUsage(repoRoot, row, readers);
  finalizeHookSession(repoRoot, db, { sessionId: row.id, s0Sha: row.s0_sha, s1Sha: row.s1_sha, finalChecks, usage });
}
