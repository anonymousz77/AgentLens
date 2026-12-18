/**
 * Runs the readers that apply to a hook session (docs/designs/capture.md
 * §5.4 "Then"): for Claude Code sessions, the transcript and then the rows
 * `skry otel serve` stored for the same agent session. Each reader returns an
 * `AgentUsage`; a source that cannot be read is logged by code and left out,
 * and the session is still scored.
 */
import { openOtelStoreReadOnly, otelStorePath } from "../otel/store";
import { readOtelUsage } from "../otel/reader";
import { readClaudeTranscript, resolveTranscriptFiles } from "./claudeTranscript";
import { logHook } from "./log";
import { waitForQuiet } from "./quiet";
import type { HookSessionRow } from "./store";
import type { AgentUsage } from "./usage";

export interface ReaderDeps {
  env?: NodeJS.ProcessEnv;
  /** Waits for the transcript to stop growing (default 500 ms quiet, at most 5 s). */
  quiet?: (files: readonly string[]) => Promise<unknown>;
  /** The per-user OTLP store; default `otelStorePath()` (from the process environment). */
  otelStore?: string;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Claude Code exports events every 5 s by default, so the last requests of a
 * session can reach the receiver after it ends. When the store already has
 * events for the session but not all of them, the worker waits this long.
 */
export const OTEL_WAIT_MAX_MS = 7000;
const OTEL_POLL_MS = 500;

function errorCode(err: unknown): string {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "error";
}

/**
 * Cursor reports no tokens or cost through its hooks (§7.3): the row says so
 * with nulls, and its tool calls are the counts the hooks added as they came.
 */
export function cursorUsage(row: Pick<HookSessionRow, "agent_session_id" | "started_at" | "ended_at">): AgentUsage {
  return {
    source: "cursor-hooks",
    agentSessionId: row.agent_session_id,
    model: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    costUsd: null,
    costSource: null,
    toolCalls: [],
    startedAt: row.started_at,
    endedAt: row.ended_at,
    activeMs: null,
    parseStats: null,
  };
}

export function sessionWindow(row: Pick<HookSessionRow, "started_at" | "ended_at">): { startMs: number; endMs: number } {
  const startMs = Date.parse(row.started_at);
  const endMs = row.ended_at === null ? Number.POSITIVE_INFINITY : Date.parse(row.ended_at);
  return { startMs: Number.isNaN(startMs) ? 0 : startMs, endMs: Number.isNaN(endMs) ? Number.POSITIVE_INFINITY : endMs };
}

export async function collectHookUsage(repoRoot: string, row: HookSessionRow, deps: ReaderDeps = {}): Promise<AgentUsage[]> {
  const out: AgentUsage[] = [];
  let transcript: AgentUsage | null = null;
  if (row.capture_source === "claude-code" && row.transcript_path !== null) {
    const found = resolveTranscriptFiles(row.transcript_path, row.agent_session_id, deps.env);
    if ("rejected" in found) {
      logHook(repoRoot, `worker ${row.id.slice(0, 8)} transcript-${found.rejected}`);
    } else {
      try {
        await (deps.quiet ?? ((files: readonly string[]) => waitForQuiet(files)))(found.files);
        const usage = await readClaudeTranscript(found.files, sessionWindow(row), row.agent_session_id);
        if (usage.parseStats?.failed) logHook(repoRoot, `worker ${row.id.slice(0, 8)} transcript-parse-failed`);
        out.push(usage);
        transcript = usage;
      } catch (err) {
        // A file deleted, renamed or locked between resolving and reading:
        // the source is left out (every retry would fail the same way) and the
        // session is still scored. Only the error code is logged, never a path.
        logHook(repoRoot, `worker ${row.id.slice(0, 8)} transcript-read-failed ${errorCode(err)}`);
      }
    }
  }
  if (row.capture_source === "cursor") out.push(cursorUsage(row));
  if (row.capture_source === "claude-code" && row.agent_session_id !== null) {
    try {
      const otel = await collectOtelUsage(row.agent_session_id, sessionWindow(row), transcript, deps);
      if (otel !== null) out.push(otel);
    } catch (err) {
      // A locked or damaged telemetry store: the source is left out, the session is still scored.
      logHook(repoRoot, `worker ${row.id.slice(0, 8)} otel-read-failed ${errorCode(err)}`);
    }
  }
  return out;
}

async function collectOtelUsage(agentSessionId: string, window: { startMs: number; endMs: number }, transcript: AgentUsage | null, deps: ReaderDeps): Promise<AgentUsage | null> {
  const db = openOtelStoreReadOnly(deps.otelStore ?? otelStorePath());
  if (db === null) return null;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  try {
    let usage = readOtelUsage(db, agentSessionId, window, transcript);
    for (let waited = 0; usage !== null && usage.complete !== true && (usage.requestIds?.length ?? 0) > 0 && waited < OTEL_WAIT_MAX_MS; waited += OTEL_POLL_MS) {
      await sleep(OTEL_POLL_MS);
      usage = readOtelUsage(db, agentSessionId, window, transcript);
    }
    return usage;
  } finally {
    db.close();
  }
}
