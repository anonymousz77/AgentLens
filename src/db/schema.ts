/**
 * Canonical Skry database schema.
 *
 * Kept as an inlined string (rather than a separate .sql file) so it survives
 * compilation/bundling without any runtime file-path resolution. This is the
 * single source of truth for the DB shape; src/types.ts mirrors it.
 *
 * Bump SCHEMA_VERSION whenever the shape changes and add a migration step.
 */

export const SCHEMA_VERSION = 6;

/** Columns added to `sessions` in v5, in the order a fresh database gets them. */
export const V5_SESSION_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  // Which agent hook opened the session ('claude-code', 'cursor'); NULL for
  // manual, `skry run` and `skry watch` sessions.
  ["capture_source", "TEXT"],
  ["agent_session_id", "TEXT"],
  ["capture_state", "TEXT CHECK (capture_state IN ('open','pending','done','failed'))"],
  ["capture_attempts", "INTEGER NOT NULL DEFAULT 0"],
  ["transcript_path", "TEXT"],
  ["s0_sha", "TEXT"],
  ["s1_sha", "TEXT"],
  // When the worker stored the baseline checks of a hook session.
  ["baseline_at", "TEXT"],
  ["turn_index", "INTEGER"],
  ["ended_reason", "TEXT"],
  ["overlapped", "INTEGER NOT NULL DEFAULT 0"],
  [
    "score_status",
    "TEXT CHECK (score_status IN ('scored','partial','no-baseline','checks-unrunnable','capture-failed'))",
  ],
  ["cost_source", "TEXT CHECK (cost_source IN ('reported','priced','manual','unknown','estimated'))"],
  // PID of the `skry run` or `skry watch` process holding a live session open.
  ["live_pid", "INTEGER"],
];

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id            TEXT PRIMARY KEY,
  repo_path     TEXT NOT NULL,
  agent_name    TEXT,
  started_at    TEXT NOT NULL,
  ended_at      TEXT,
  git_base_sha  TEXT,
  git_head_sha  TEXT,
  score          REAL,
  tokens         INTEGER,
  cost_usd       REAL,
  cost_estimated INTEGER NOT NULL DEFAULT 1,
  notes          TEXT,
  task           TEXT,
  -- v5: session capture (docs/designs/capture.md §8)
  ${V5_SESSION_COLUMNS.map(([name, type]) => `${name} ${type}`).join(",\n  ")}
);

CREATE TABLE IF NOT EXISTS diffs (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  files_changed INTEGER NOT NULL DEFAULT 0,
  lines_added   INTEGER NOT NULL DEFAULT 0,
  lines_removed INTEGER NOT NULL DEFAULT 0,
  patch         TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS checks (
  id           TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('test','type','lint','coverage')),
  phase        TEXT NOT NULL DEFAULT 'final' CHECK (phase IN ('baseline','final')),
  passed       INTEGER NOT NULL DEFAULT 0,
  failed       INTEGER NOT NULL DEFAULT 0,
  total        INTEGER NOT NULL DEFAULT 0,
  coverage_pct REAL,
  runtime_ms   INTEGER,
  raw_output   TEXT,
  cached       INTEGER NOT NULL DEFAULT 0,
  timed_out    INTEGER NOT NULL DEFAULT 0,
  start_failed INTEGER NOT NULL DEFAULT 0,
  unparsed     INTEGER NOT NULL DEFAULT 0,
  exit_code    INTEGER
);

CREATE TABLE IF NOT EXISTS regressions (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  file        TEXT,
  hunk        TEXT,
  severity    TEXT NOT NULL DEFAULT 'medium'
                CHECK (severity IN ('low','medium','high','critical'))
);

CREATE TABLE IF NOT EXISTS judge_scores (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  dimension  TEXT NOT NULL,
  score      REAL NOT NULL,
  confidence REAL NOT NULL,
  rationale  TEXT
);

-- v5: usage per source and agent session (§8). Token counts and cost are
-- NULL when the source does not report them.
CREATE TABLE IF NOT EXISTS agent_usage (
  id                 TEXT PRIMARY KEY,
  session_id         TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source             TEXT NOT NULL,
  agent_session_id   TEXT NOT NULL DEFAULT '',
  model              TEXT,
  input_tokens       INTEGER,
  output_tokens      INTEGER,
  cache_read_tokens  INTEGER,
  cache_write_tokens INTEGER,
  cost_usd           REAL,
  cost_source        TEXT,
  started_at         TEXT,
  ended_at           TEXT,
  active_ms          INTEGER,
  parse_stats        TEXT,
  UNIQUE (session_id, source, agent_session_id)
);

CREATE TABLE IF NOT EXISTS tool_calls (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source     TEXT NOT NULL,
  tool_name  TEXT NOT NULL,
  count      INTEGER NOT NULL DEFAULT 0,
  errors     INTEGER NOT NULL DEFAULT 0,
  total_ms   INTEGER,
  PRIMARY KEY (session_id, source, tool_name)
);

-- Tool uses already counted from Cursor's postToolUse hooks, by tool_use_id:
-- hooks installed in two scopes fire twice for the same call.
CREATE TABLE IF NOT EXISTS hook_tool_uses (
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  tool_use_id TEXT NOT NULL,
  PRIMARY KEY (session_id, tool_use_id)
) WITHOUT ROWID;

-- One row per hook event: what fired, never what it carried.
CREATE TABLE IF NOT EXISTS capture_events (
  id               INTEGER PRIMARY KEY,
  source           TEXT NOT NULL,
  agent_session_id TEXT NOT NULL,
  event            TEXT NOT NULL,
  at               TEXT NOT NULL
);

-- The single worker lock row (§5.4): staleness is decided by heartbeat_at.
CREATE TABLE IF NOT EXISTS capture_worker (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  owner        TEXT NOT NULL,
  pid          INTEGER NOT NULL,
  heartbeat_at TEXT NOT NULL
);

-- Skry Cloud push cursor (DESIGN §5.10): the summary hash last acknowledged
-- by each endpoint. A new table needs no migration step: this script runs on
-- every open.
CREATE TABLE IF NOT EXISTS sync_state (
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  endpoint     TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  pushed_at    TEXT NOT NULL,
  PRIMARY KEY (session_id, endpoint)
);

CREATE INDEX IF NOT EXISTS idx_sessions_repo    ON sessions(repo_path);
CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions(started_at);
CREATE INDEX IF NOT EXISTS idx_diffs_session    ON diffs(session_id);
CREATE INDEX IF NOT EXISTS idx_checks_session   ON checks(session_id);
CREATE INDEX IF NOT EXISTS idx_regr_session     ON regressions(session_id);
CREATE INDEX IF NOT EXISTS idx_usage_session    ON agent_usage(session_id);
CREATE INDEX IF NOT EXISTS idx_capture_events   ON capture_events(source, agent_session_id, at);
`;

/**
 * Indexes on v5 columns: created after the columns exist (an older database
 * gets them through ALTER TABLE first).
 */
export const V5_INDEX_SQL = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_open_hook
  ON sessions(capture_source, agent_session_id) WHERE capture_state = 'open';
CREATE INDEX IF NOT EXISTS idx_sessions_capture_queue
  ON sessions(capture_state, started_at) WHERE capture_state IN ('open', 'pending');
`;
