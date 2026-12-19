/**
 * `skry doctor`: how session capture is doing in this repository
 * (docs/designs/capture.md §5.4, §6). It shows the last hook event per agent,
 * the worker queue, sessions whose capture failed or whose checks could not
 * run, and the parse statistics of the agents' records, which is how a change
 * in an agent's log format shows up on a real machine.
 */
import fs from "node:fs";
import path from "node:path";
import pc from "picocolors";
import { isInitialized, openDatabase } from "../db/database";
import { all, type Db } from "../db/driver";
import { SKRY_DIR } from "../db/paths";
import { parseStoredStats, type ParseStats } from "../capture/usage";
import { localTime } from "./time";
import { openOtelStoreReadOnly, otelStorePath, storeSummary, type StoreSummary } from "../otel/store";

export interface DoctorReport {
  lastEvents: Array<{ source: string; event: string; at: string }>;
  queue: { open: number; pending: number };
  failed: Array<{ id: string; source: string | null; agent_session_id: string | null; attempts: number; started_at: string; ended_at: string | null }>;
  unrunnable: Array<{ id: string; started_at: string }>;
  parse: Array<{ session_id: string; started_at: string; source: string; agent_session_id: string; stats: ParseStats }>;
  /** Last lines of `.skry/logs/hooks.log`: error codes, never input text. */
  log: string[];
  /** The per-user OTLP store of `skry otel serve`; null when the receiver never ran. */
  otel: (StoreSummary & { file: string }) | null;
}

/** What `skry otel serve` has stored on this machine, for every repository. */
export function collectOtel(file: string = otelStorePath()): DoctorReport["otel"] {
  const db = openOtelStoreReadOnly(file);
  if (db === null) return null;
  try {
    return { file, ...storeSummary(db) };
  } finally {
    db.close();
  }
}

const PARSE_ROWS = 10;
const LOG_LINES = 10;

export function collectDoctor(db: Db, repoRoot: string): DoctorReport {
  const lastEvents = all<{ source: string; event: string; at: string }>(
    db,
    "SELECT e.source, e.event, e.at FROM capture_events e " +
      "JOIN (SELECT source, MAX(at) AS at FROM capture_events GROUP BY source) m ON m.source = e.source AND m.at = e.at " +
      "GROUP BY e.source ORDER BY e.source"
  ).map((r) => ({ ...r }));
  const counts = all<{ capture_state: string; n: number }>(
    db,
    "SELECT capture_state, COUNT(*) AS n FROM sessions WHERE capture_state IN ('open', 'pending') GROUP BY capture_state"
  );
  const failed = all<DoctorReport["failed"][number]>(
    db,
    "SELECT id, capture_source AS source, agent_session_id, capture_attempts AS attempts, started_at, ended_at FROM sessions " +
      "WHERE capture_state = 'failed' OR score_status = 'capture-failed' ORDER BY started_at DESC"
  ).map((r) => ({ ...r }));
  const unrunnable = all<DoctorReport["unrunnable"][number]>(
    db,
    "SELECT id, started_at FROM sessions WHERE score_status = 'checks-unrunnable' ORDER BY started_at DESC LIMIT 20"
  ).map((r) => ({ ...r }));
  const parse = all<{ session_id: string; started_at: string; source: string; agent_session_id: string; parse_stats: string | null }>(
    db,
    "SELECT u.session_id, s.started_at, u.source, u.agent_session_id, u.parse_stats FROM agent_usage u " +
      "JOIN sessions s ON s.id = u.session_id WHERE u.parse_stats IS NOT NULL ORDER BY s.started_at DESC LIMIT ?",
    PARSE_ROWS
  ).flatMap((r) => {
    const stats = parseStoredStats(r.parse_stats);
    return stats === null ? [] : [{ session_id: r.session_id, started_at: r.started_at, source: r.source, agent_session_id: r.agent_session_id, stats }];
  });
  let log: string[] = [];
  try {
    log = fs
      .readFileSync(path.join(repoRoot, SKRY_DIR, "logs", "hooks.log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .slice(-LOG_LINES);
  } catch {
    /* no log yet */
  }
  return {
    lastEvents,
    queue: {
      open: counts.find((c) => c.capture_state === "open")?.n ?? 0,
      pending: counts.find((c) => c.capture_state === "pending")?.n ?? 0,
    },
    failed,
    unrunnable,
    parse,
    log,
    otel: collectOtel(),
  };
}

const short = (id: string) => id.slice(0, 8);

export function formatParseStats(s: ParseStats): string {
  const skipped = Object.entries(s.skippedByType)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([t, n]) => `${t} ${n.toLocaleString("en-US")}`)
    .join(", ");
  return (
    `${s.files} ${s.files === 1 ? "file" : "files"}, ${s.linesRead.toLocaleString("en-US")} lines, ` +
    `${s.malformed} malformed, ${s.oversize} oversize, ${s.outOfWindow.toLocaleString("en-US")} outside the session` +
    (skipped ? `; not used: ${skipped}` : "")
  );
}

export function runDoctor(cwd: string, opts: { json?: boolean } = {}): void {
  if (!isInitialized(cwd)) throw new Error("Skry is not initialized here. Run `skry init` first.");
  const db = openDatabase(cwd);
  let report: DoctorReport;
  try {
    report = collectDoctor(db, cwd);
  } finally {
    db.close();
  }
  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return;
  }

  console.log(pc.bold("Capture"));
  if (report.lastEvents.length === 0) console.log(pc.dim("  no hook events recorded (see `skry hooks status`)"));
  for (const e of report.lastEvents) console.log(`  last ${e.source} event: ${e.event} at ${localTime(e.at)}`);
  console.log(`  worker queue: ${report.queue.open} open, ${report.queue.pending} waiting to be scored`);

  console.log(pc.bold("\nFailed captures"));
  if (report.failed.length === 0) console.log(pc.dim("  none"));
  for (const f of report.failed) {
    console.log(
      pc.red(`  #${short(f.id)}`) +
        ` ${f.source ?? "?"} session ${f.agent_session_id ?? "?"}, started ${localTime(f.started_at)}, ${f.attempts} attempts` +
        pc.dim(" (capture-failed: the worker gave up; see the log below)")
    );
  }

  if (report.unrunnable.length > 0) {
    console.log(pc.bold("\nChecks that could not run in a worktree"));
    for (const u of report.unrunnable) console.log(`  #${short(u.id)} started ${localTime(u.started_at)}`);
    console.log(pc.dim("  The test run found no tests on either side, usually because it needs a gitignored file (.env, generated code)."));
    console.log(pc.dim("  `skry watch` checks the live tree instead."));
  }

  console.log(pc.bold("\nParse statistics (latest sessions)"));
  if (report.parse.length === 0) console.log(pc.dim("  no agent records read yet"));
  for (const p of report.parse) {
    const status = p.stats.failed ? pc.red("FAILED: more than half the lines were malformed") : pc.green("ok");
    console.log(`  #${short(p.session_id)} ${p.source} ${status}`);
    console.log(pc.dim(`    ${formatParseStats(p.stats)}`));
  }

  console.log(pc.bold("\nClaude Code telemetry (skry otel serve)"));
  if (report.otel === null) console.log(pc.dim("  no telemetry received on this machine"));
  else {
    const last = report.otel.lastReceivedMs === null ? "never" : localTime(report.otel.lastReceivedMs);
    console.log(`  ${report.otel.events.toLocaleString("en-US")} events from ${report.otel.sessions} agent sessions, ${report.otel.points.toLocaleString("en-US")} metric points; last received ${last}`);
    console.log(pc.dim(`  ${report.otel.file}`));
  }

  if (report.log.length > 0) {
    console.log(pc.bold("\nRecent capture log (.skry/logs/hooks.log)"));
    for (const l of report.log) console.log(pc.dim(`  ${l}`));
  }
}
