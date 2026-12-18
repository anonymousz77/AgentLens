/**
 * Runs the readers that apply to a hook session (docs/designs/capture.md
 * §5.4 "Then"): the Claude Code transcript for Claude Code sessions. Each
 * reader returns an `AgentUsage`; a source that cannot be read is logged by
 * code and left out, and the session is still scored.
 */
import { readClaudeTranscript, resolveTranscriptFiles } from "./claudeTranscript";
import { logHook } from "./log";
import { waitForQuiet } from "./quiet";
import type { HookSessionRow } from "./store";
import type { AgentUsage } from "./usage";

export interface ReaderDeps {
  env?: NodeJS.ProcessEnv;
  /** Waits for the transcript to stop growing (default 500 ms quiet, at most 5 s). */
  quiet?: (files: readonly string[]) => Promise<unknown>;
}

function errorCode(err: unknown): string {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "error";
}

export function sessionWindow(row: Pick<HookSessionRow, "started_at" | "ended_at">): { startMs: number; endMs: number } {
  const startMs = Date.parse(row.started_at);
  const endMs = row.ended_at === null ? Number.POSITIVE_INFINITY : Date.parse(row.ended_at);
  return { startMs: Number.isNaN(startMs) ? 0 : startMs, endMs: Number.isNaN(endMs) ? Number.POSITIVE_INFINITY : endMs };
}

export async function collectHookUsage(repoRoot: string, row: HookSessionRow, deps: ReaderDeps = {}): Promise<AgentUsage[]> {
  const out: AgentUsage[] = [];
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
      } catch (err) {
        // A file deleted, renamed or locked between resolving and reading:
        // the source is left out (every retry would fail the same way) and the
        // session is still scored. Only the error code is logged, never a path.
        logHook(repoRoot, `worker ${row.id.slice(0, 8)} transcript-read-failed ${errorCode(err)}`);
      }
    }
  }
  return out;
}
