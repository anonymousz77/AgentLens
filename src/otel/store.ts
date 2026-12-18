/**
 * The per-user OTLP store (docs/designs/capture.md §7.1).
 *
 * Telemetry belongs to the machine, not to a repository: one Claude Code
 * session can touch several checkouts, and the receiver cannot tell which.
 * Rows are keyed by Claude Code's `session.id`; a repository's worker reads
 * the rows of its own agent session and window. Rows older than 30 days are
 * deleted.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { all, get, openSqlite, transaction, type Db } from "../db/driver";
import type { MetricPoint, OtelEvent } from "./otlp";

export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const SCHEMA_VERSION = 1;

/**
 * Skry's per-user data directory: `SKRY_DATA_DIR`, else the platform's
 * per-user data location (not roaming on Windows: telemetry stays on the
 * machine that produced it).
 */
export function skryDataRoot(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const isAbs = platform === "win32" ? path.win32.isAbsolute : path.posix.isAbsolute;
  const abs = (v: string | undefined): string | undefined => (v && isAbs(v) ? v : undefined);
  const explicit = abs(env["SKRY_DATA_DIR"]);
  if (explicit) return path.resolve(explicit);
  const home = abs(env["HOME"]) ?? abs(env["USERPROFILE"]) ?? os.homedir();
  if (platform === "win32") return path.join(abs(env["LOCALAPPDATA"]) ?? path.join(home, "AppData", "Local"), "skry");
  if (platform === "darwin") return path.join(home, "Library", "Application Support", "skry");
  return path.join(abs(env["XDG_DATA_HOME"]) ?? path.join(home, ".local", "share"), "skry");
}

export function otelStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(skryDataRoot(env), "otel.db");
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS otel_events (
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('api_request', 'tool_result')),
  key TEXT NOT NULL,
  time_ms INTEGER NOT NULL,
  request_id TEXT,
  model TEXT,
  cost_usd REAL,
  duration_ms REAL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_creation_tokens INTEGER,
  tool_name TEXT,
  success INTEGER,
  received_ms INTEGER NOT NULL,
  PRIMARY KEY (session_id, kind, key)
);
CREATE INDEX IF NOT EXISTS otel_events_received ON otel_events (received_ms);
CREATE TABLE IF NOT EXISTS otel_points (
  session_id TEXT NOT NULL,
  metric TEXT NOT NULL CHECK (metric IN ('cost', 'tokens')),
  type TEXT NOT NULL,
  model TEXT NOT NULL,
  temporality TEXT NOT NULL CHECK (temporality IN ('delta', 'cumulative')),
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  value REAL NOT NULL,
  received_ms INTEGER NOT NULL,
  PRIMARY KEY (session_id, metric, type, model, temporality, start_ms, end_ms)
);
CREATE INDEX IF NOT EXISTS otel_points_received ON otel_points (received_ms);
`;

/** Opens (creating when needed) the store for writing. */
export function openOtelStore(file: string): Db {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = openSqlite(file);
  const version = get<{ user_version: number }>(db, "PRAGMA user_version")?.user_version ?? 0;
  if (version > SCHEMA_VERSION) {
    db.close();
    throw new Error(`${file} was written by a newer Skry (store version ${version}); upgrade Skry`);
  }
  db.exec(SCHEMA);
  if (version < SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  return db;
}

/** Opens an existing store read-only; null when there is none (the receiver never ran). */
export function openOtelStoreReadOnly(file: string): Db | null {
  if (!fs.existsSync(file)) return null;
  let db: Db | null = null;
  try {
    db = openSqlite(file, { readOnly: true });
    if (get<{ n: number }>(db, "SELECT count(*) AS n FROM sqlite_master WHERE name = 'otel_events'")?.n === 1) return db;
  } catch {
    /* not a Skry store */
  }
  db?.close();
  return null;
}

/** Stores kept events and points; repeated exports of the same record are ignored. */
export function storeTelemetry(db: Db, events: readonly OtelEvent[], points: readonly MetricPoint[], receivedMs: number): void {
  if (events.length === 0 && points.length === 0) return;
  transaction(db, () => {
    const ev = db.prepare(
      `INSERT OR IGNORE INTO otel_events (session_id, kind, key, time_ms, request_id, model, cost_usd, duration_ms,
         input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, tool_name, success, received_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const e of events) {
      if (e.kind === "api_request") {
        ev.run(e.sessionId, e.kind, e.key, e.timeMs, e.requestId, e.model, e.costUsd, e.durationMs, e.inputTokens, e.outputTokens, e.cacheReadTokens, e.cacheCreationTokens, null, null, receivedMs);
      } else {
        ev.run(e.sessionId, e.kind, e.key, e.timeMs, null, null, null, e.durationMs, null, null, null, null, e.toolName, e.success ? 1 : 0, receivedMs);
      }
    }
    const pt = db.prepare(
      `INSERT OR REPLACE INTO otel_points (session_id, metric, type, model, temporality, start_ms, end_ms, value, received_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const p of points) pt.run(p.sessionId, p.metric, p.type, p.model, p.temporality, p.startMs, p.endMs, p.value, receivedMs);
  });
}

/** Deletes rows received more than 30 days before `nowMs`; returns how many. */
export function purgeExpired(db: Db, nowMs: number): number {
  const cutoff = nowMs - RETENTION_MS;
  const a = db.prepare("DELETE FROM otel_events WHERE received_ms < ?").run(cutoff).changes;
  const b = db.prepare("DELETE FROM otel_points WHERE received_ms < ?").run(cutoff).changes;
  return Number(a) + Number(b);
}

export interface EventRow {
  kind: "api_request" | "tool_result";
  time_ms: number;
  request_id: string | null;
  model: string | null;
  cost_usd: number | null;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  tool_name: string | null;
  success: number | null;
}

export function eventsFor(db: Db, sessionId: string, window: { startMs: number; endMs: number }): EventRow[] {
  const end = Number.isFinite(window.endMs) ? window.endMs : Number.MAX_SAFE_INTEGER;
  return all<EventRow>(
    db,
    `SELECT kind, time_ms, request_id, model, cost_usd, duration_ms, input_tokens, output_tokens, cache_read_tokens,
            cache_creation_tokens, tool_name, success
       FROM otel_events WHERE session_id = ? AND time_ms >= ? AND time_ms <= ? ORDER BY time_ms`,
    sessionId,
    window.startMs,
    end
  );
}

export interface PointRow {
  metric: "cost" | "tokens";
  type: string;
  model: string;
  temporality: "delta" | "cumulative";
  start_ms: number;
  end_ms: number;
  value: number;
}

export function pointsFor(db: Db, sessionId: string): PointRow[] {
  return all<PointRow>(
    db,
    "SELECT metric, type, model, temporality, start_ms, end_ms, value FROM otel_points WHERE session_id = ? ORDER BY end_ms",
    sessionId
  );
}

export interface StoreSummary {
  events: number;
  points: number;
  sessions: number;
  lastReceivedMs: number | null;
}

export function storeSummary(db: Db): StoreSummary {
  const e = get<{ n: number; s: number; last: number | null }>(db, "SELECT count(*) AS n, count(DISTINCT session_id) AS s, max(received_ms) AS last FROM otel_events");
  const p = get<{ n: number; last: number | null }>(db, "SELECT count(*) AS n, max(received_ms) AS last FROM otel_points");
  const last = Math.max(e?.last ?? 0, p?.last ?? 0);
  return { events: e?.n ?? 0, points: p?.n ?? 0, sessions: e?.s ?? 0, lastReceivedMs: last > 0 ? last : null };
}
