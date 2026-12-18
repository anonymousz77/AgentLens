/**
 * Database side of hook sessions (docs/designs/capture.md §5.2–§5.4): opening
 * and closing them, the worker queue and the worker lock. Every decision runs
 * inside one `BEGIN IMMEDIATE` transaction, so two hook processes for the same
 * event cannot both act on it.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { all, get, transaction, type Db } from "../db/driver";
import type { HookAgent } from "./hookInput";
import { addToolCall } from "./usage";

/** An agent session with no activity for this long is abandoned (§5.2). */
export const ABANDON_AFTER_MS = 2 * 60 * 60 * 1000;
/** A worker lock whose heartbeat is older than this is free (§5.4). */
export const LOCK_STALE_MS = 2 * 60 * 1000;
/** Attempts before a queued session is marked failed (§5.4). */
export const MAX_ATTEMPTS = 3;

export interface HookSessionRow {
  id: string;
  capture_source: HookAgent;
  agent_session_id: string;
  capture_state: "open" | "pending" | "done" | "failed";
  capture_attempts: number;
  transcript_path: string | null;
  s0_sha: string | null;
  s1_sha: string | null;
  baseline_at: string | null;
  started_at: string;
  ended_at: string | null;
  ended_reason: string | null;
}

const ROW_COLUMNS =
  "id, capture_source, agent_session_id, capture_state, capture_attempts, transcript_path, " +
  "s0_sha, s1_sha, baseline_at, started_at, ended_at, ended_reason";

export function recordCaptureEvent(db: Db, source: HookAgent, agentSessionId: string, event: string, at = new Date()): void {
  db.prepare("INSERT INTO capture_events (source, agent_session_id, event, at) VALUES (?, ?, ?, ?)").run(
    source,
    agentSessionId,
    event,
    at.toISOString()
  );
}

export type ToolUseOutcome = "counted" | "duplicate" | "no-session";

/**
 * Adds one Cursor tool call (docs/designs/capture.md §7.3) to the agent
 * session's Skry session: the open one, or one that has ended and is still
 * waiting for the worker (a hook can arrive just after `sessionEnd`). A call
 * already counted (same `tool_use_id`, from a second hook scope) is ignored.
 */
export function recordToolUse(
  db: Db,
  p: { source: HookAgent; agentSessionId: string; toolName: string; toolUseId: string | null; failed: boolean; durationMs: number | null }
): ToolUseOutcome {
  return transaction(db, () => {
    const row = get<{ id: string }>(
      db,
      "SELECT id FROM sessions WHERE capture_source = ? AND agent_session_id = ? AND capture_state IN ('open', 'pending') " +
        "ORDER BY started_at DESC LIMIT 1",
      p.source,
      p.agentSessionId
    );
    if (!row) return "no-session";
    if (p.toolUseId !== null) {
      const res = db.prepare("INSERT OR IGNORE INTO hook_tool_uses (session_id, tool_use_id) VALUES (?, ?)").run(row.id, p.toolUseId);
      if (Number(res.changes) === 0) return "duplicate";
    }
    addToolCall(db, row.id, "cursor-hooks", p.toolName, p.failed, p.durationMs);
    return "counted";
  });
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * True when a manual (`skry session start`), `skry run` or `skry watch`
 * session is open in this repository: that session already covers the work.
 */
export function liveSessionOpen(db: Db, dataDir: string): boolean {
  if (fs.existsSync(path.join(dataDir, "active.json"))) return true;
  const rows = all<{ live_pid: number }>(
    db,
    "SELECT live_pid FROM sessions WHERE live_pid IS NOT NULL AND ended_at IS NULL"
  );
  return rows.some((r) => isAlive(r.live_pid));
}

function mtimeMs(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Newest sign of life of an agent session: its transcript, the transcripts of
 * its subagents (kept in a folder named after the session next to it) and its
 * last hook event.
 */
export function lastActivityMs(db: Db, row: Pick<HookSessionRow, "capture_source" | "agent_session_id" | "transcript_path" | "started_at">): number {
  let newest = Date.parse(row.started_at) || 0;
  const event = get<{ at: string }>(
    db,
    "SELECT MAX(at) AS at FROM capture_events WHERE source = ? AND agent_session_id = ?",
    row.capture_source,
    row.agent_session_id
  );
  if (event?.at) newest = Math.max(newest, Date.parse(event.at) || 0);
  if (row.transcript_path) {
    newest = Math.max(newest, mtimeMs(row.transcript_path));
    const sub = path.join(path.dirname(row.transcript_path), row.agent_session_id);
    try {
      for (const entry of fs.readdirSync(sub, { recursive: true, withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          newest = Math.max(newest, mtimeMs(path.join(entry.parentPath, entry.name)));
        }
      }
    } catch {
      /* no subagent transcripts */
    }
  }
  return newest;
}

export type OpenOutcome =
  | { action: "kept"; sessionId: string }
  | { action: "opened-turn"; sessionId: string; interrupted: string | null; turnIndex: number }
  | { action: "skipped-live-session" }
  | { action: "opened"; sessionId: string; abandoned: string[]; overlapped: boolean };

export interface OpenParams {
  repoRoot: string;
  dataDir: string;
  source: HookAgent;
  agentSessionId: string;
  transcriptPath: string | null;
  s0Sha: string;
  headSha: string | null;
  now?: Date;
  /**
   * `turn` granularity: one session per prompt. An open turn of the same
   * agent session was interrupted; it is closed at this snapshot. `sameTree`
   * tells whether two snapshots hold the same tree (a turn that changed
   * nothing is deleted instead of scored).
   */
  turn?: { sameTree: (a: string, b: string) => boolean };
}

function findOpen(db: Db, source: HookAgent, agentSessionId: string): HookSessionRow | undefined {
  return get<HookSessionRow>(
    db,
    `SELECT ${ROW_COLUMNS} FROM sessions WHERE capture_source = ? AND agent_session_id = ? AND capture_state = 'open'`,
    source,
    agentSessionId
  );
}

/**
 * Ends an open turn at `s1`: queued for scoring, or deleted when the turn
 * changed nothing (§5.3). Returns whether a row is left to score.
 */
function endTurn(db: Db, row: HookSessionRow, s1Sha: string, endedAt: string, headSha: string | null, reason: string | null, sameTree: (a: string, b: string) => boolean): boolean {
  if (row.s0_sha !== null && sameTree(row.s0_sha, s1Sha)) {
    db.prepare("DELETE FROM sessions WHERE id = ?").run(row.id); // checks cascade
    return false;
  }
  db.prepare(
    "UPDATE sessions SET s1_sha = ?, ended_at = ?, git_head_sha = ?, ended_reason = ?, capture_state = 'pending' WHERE id = ?"
  ).run(s1Sha, endedAt, headSha, reason, row.id);
  return true;
}

/**
 * Opens a hook session (§5.2): at `SessionStart` in `session` granularity, at
 * `UserPromptSubmit` in `turn` granularity. The snapshot `s0` is taken by the
 * caller before this runs.
 */
export function openHookSession(db: Db, p: OpenParams): OpenOutcome {
  const now = p.now ?? new Date();
  return transaction(db, (): OpenOutcome => {
    const same = findOpen(db, p.source, p.agentSessionId);
    let interrupted: string | null = null;
    if (same && !p.turn) return { action: "kept", sessionId: same.id };
    if (same && p.turn) {
      if (endTurn(db, same, p.s0Sha, now.toISOString(), p.headSha, "interrupted", p.turn.sameTree)) interrupted = same.id;
    }
    if (liveSessionOpen(db, p.dataDir)) return { action: "skipped-live-session" };

    const others = all<HookSessionRow>(db, `SELECT ${ROW_COLUMNS} FROM sessions WHERE capture_state = 'open'`);
    const abandoned: string[] = [];
    let overlapped = false;
    for (const other of others) {
      if (now.getTime() - lastActivityMs(db, other) >= ABANDON_AFTER_MS) {
        // Closed at this snapshot: everything up to now is its work.
        db.prepare(
          "UPDATE sessions SET s1_sha = ?, ended_at = ?, ended_reason = 'abandoned', capture_state = 'pending' WHERE id = ?"
        ).run(p.s0Sha, now.toISOString(), other.id);
        abandoned.push(other.id);
      } else {
        db.prepare("UPDATE sessions SET overlapped = 1 WHERE id = ?").run(other.id);
        overlapped = true;
      }
    }

    const turnIndex = p.turn
      ? (get<{ n: number | null }>(
          db,
          "SELECT MAX(turn_index) AS n FROM sessions WHERE capture_source = ? AND agent_session_id = ?",
          p.source,
          p.agentSessionId
        )?.n ?? 0) + 1
      : null;
    const id = crypto.randomUUID();
    db.prepare(
      "INSERT INTO sessions (id, repo_path, agent_name, started_at, git_base_sha, notes, task, " +
        "capture_source, agent_session_id, capture_state, transcript_path, s0_sha, overlapped, turn_index) " +
        "VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, 'open', ?, ?, ?, ?)"
    ).run(
      id,
      p.repoRoot,
      p.source,
      now.toISOString(),
      p.headSha,
      p.source,
      p.agentSessionId,
      p.transcriptPath,
      p.s0Sha,
      overlapped ? 1 : 0,
      turnIndex
    );
    if (turnIndex !== null) return { action: "opened-turn", sessionId: id, interrupted, turnIndex };
    return { action: "opened", sessionId: id, abandoned, overlapped };
  });
}

export type CloseOutcome =
  | { action: "closed"; sessionId: string }
  | { action: "discarded-unchanged" }
  | { action: "continuation"; sessionId: string }
  | { action: "none" };

export interface CloseParams {
  repoRoot: string;
  source: HookAgent;
  agentSessionId: string;
  s1Sha: string;
  headSha: string | null;
  reason: string | null;
  transcriptPath: string | null;
  now?: Date;
  /** `turn` granularity: a turn that changed nothing is deleted, and no continuation is opened. */
  turn?: { sameTree: (a: string, b: string) => boolean };
}

/**
 * Closes the open hook session of an agent session at `SessionEnd` (§5.3).
 * A late end for a session that was already abandoned opens and closes a
 * continuation from the abandoned session's `s1`, so the work after it is
 * still scored and the closed row is never rewritten.
 */
export function closeHookSession(db: Db, p: CloseParams): CloseOutcome {
  const now = (p.now ?? new Date()).toISOString();
  return transaction(db, (): CloseOutcome => {
    const open = findOpen(db, p.source, p.agentSessionId);
    if (open && p.turn) {
      return endTurn(db, open, p.s1Sha, now, p.headSha, p.reason, p.turn.sameTree)
        ? { action: "closed", sessionId: open.id }
        : { action: "discarded-unchanged" };
    }
    if (open) {
      db.prepare(
        "UPDATE sessions SET s1_sha = ?, ended_at = ?, git_head_sha = ?, ended_reason = ?, capture_state = 'pending' WHERE id = ?"
      ).run(p.s1Sha, now, p.headSha, p.reason, open.id);
      return { action: "closed", sessionId: open.id };
    }
    // Between turns (a Stop already closed the turn) there is nothing to close,
    // unless the agent session's last row was abandoned: then this is a late
    // event and the work since the abandonment is a continuation (§5.2).
    const abandoned = latestAbandoned(db, p.source, p.agentSessionId);
    if (!abandoned || abandoned.s1_sha === null) return { action: "none" };
    if (p.turn && p.turn.sameTree(abandoned.s1_sha, p.s1Sha)) return { action: "none" };
    const id = crypto.randomUUID();
    db.prepare(
      "INSERT INTO sessions (id, repo_path, agent_name, started_at, ended_at, git_base_sha, git_head_sha, notes, task, " +
        "capture_source, agent_session_id, capture_state, transcript_path, s0_sha, s1_sha, ended_reason) " +
        "VALUES (?, ?, ?, ?, ?, NULL, ?, 'continuation of an abandoned session', NULL, ?, ?, 'pending', ?, ?, ?, ?)"
    ).run(
      id,
      p.repoRoot,
      p.source,
      abandoned.ended_at ?? now,
      now,
      p.headSha,
      p.source,
      p.agentSessionId,
      p.transcriptPath ?? abandoned.transcript_path,
      abandoned.s1_sha,
      p.s1Sha,
      p.reason
    );
    return { action: "continuation", sessionId: id };
  });
}

/**
 * The agent session's most recent row, if it was closed as abandoned. Only the
 * most recent: once a continuation (or a later turn) exists, a further late
 * event has nothing left to continue, and the same work is never scored twice.
 */
export function latestAbandoned(db: Db, source: HookAgent, agentSessionId: string): HookSessionRow | undefined {
  const last = get<HookSessionRow>(
    db,
    `SELECT ${ROW_COLUMNS} FROM sessions WHERE capture_source = ? AND agent_session_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1`,
    source,
    agentSessionId
  );
  return last?.ended_reason === "abandoned" ? last : undefined;
}

/** Next row the worker should process: open without a baseline, or pending; oldest first. */
export function nextQueued(db: Db): HookSessionRow | undefined {
  return get<HookSessionRow>(
    db,
    `SELECT ${ROW_COLUMNS} FROM sessions WHERE capture_state IN ('open', 'pending') ` +
      "AND (capture_state = 'pending' OR baseline_at IS NULL) ORDER BY started_at, id LIMIT 1"
  );
}

/** Counts an attempt before work starts, so a worker that dies still uses one up. */
export function beginAttempt(db: Db, id: string): number {
  return transaction(db, () => {
    db.prepare("UPDATE sessions SET capture_attempts = capture_attempts + 1 WHERE id = ?").run(id);
    return get<{ n: number }>(db, "SELECT capture_attempts AS n FROM sessions WHERE id = ?", id)?.n ?? 0;
  });
}

export function markFailed(db: Db, id: string): void {
  db.prepare("UPDATE sessions SET capture_state = 'failed', score_status = 'capture-failed' WHERE id = ?").run(id);
}

export interface WorkerLock {
  owner: string;
  pid: number;
}

/** Takes the single worker lock when it is free or stale; false when another worker holds it. */
export function acquireLock(db: Db, lock: WorkerLock, now = new Date()): boolean {
  return transaction(db, () => {
    const row = get<{ owner: string; heartbeat_at: string }>(db, "SELECT owner, heartbeat_at FROM capture_worker WHERE id = 1");
    if (row && row.owner !== lock.owner && now.getTime() - Date.parse(row.heartbeat_at) < LOCK_STALE_MS) return false;
    db.prepare(
      "INSERT INTO capture_worker (id, owner, pid, heartbeat_at) VALUES (1, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, pid = excluded.pid, heartbeat_at = excluded.heartbeat_at"
    ).run(lock.owner, lock.pid, now.toISOString());
    return true;
  });
}

/** Refreshes the heartbeat; false when the lock was taken over (this worker must stop). */
export function heartbeat(db: Db, lock: WorkerLock, now = new Date()): boolean {
  const res = db
    .prepare("UPDATE capture_worker SET heartbeat_at = ? WHERE id = 1 AND owner = ?")
    .run(now.toISOString(), lock.owner);
  return Number(res.changes) === 1;
}

export function releaseLock(db: Db, lock: WorkerLock): void {
  db.prepare("DELETE FROM capture_worker WHERE id = 1 AND owner = ?").run(lock.owner);
}
