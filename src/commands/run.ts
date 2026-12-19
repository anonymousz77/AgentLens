import { spawn } from "cross-spawn";
import pc from "picocolors";
import { readableAgent, trackAgent } from "../capture/agentRun";
import { formatCostLine } from "../cost/format";
import { isInitialized, openDatabase } from "../db/database";
import { endUnstartedSession } from "../db/sessions";
import { assertGitRepo } from "../git/snapshot";
import { captureBaseline, finalizeSession } from "../pipeline";
import { printScoreReport, unrecognisedTestNote } from "../scoring/format";

export interface RunOptions {
  agent: string;
  task?: string;
  tokensIn?: number;
  tokensOut?: number;
}

/** Injectable for tests. */
export interface RunDeps {
  spawn?: typeof spawn;
}

/**
 * Why the agent could not be started, and what to do about it. cross-spawn
 * rejects values cmd.exe cannot take safely (a .cmd/.bat target with a line
 * break in an argument; `"`, `^` or `%` in the command; a trailing dot or
 * space) with ERR_INVALID_ARG_VALUE.
 */
export function spawnFailureMessage(cmd: string, err: unknown): string[] {
  const message = err instanceof Error ? err.message : String(err);
  const lines = [`Could not start ${cmd}: ${message}`];
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "ERR_INVALID_ARG_VALUE" && /line breaks/i.test(message)) {
    lines.push(
      "On Windows this command is a .cmd/.bat shim run through cmd.exe, which cannot pass a multi-line argument.",
      "Save the prompt to a file and pass it with the agent's own prompt-file option, or ask the agent to read that file."
    );
  }
  return lines;
}

export async function runAgentRun(cwd: string, command: string[], opts: RunOptions, deps: RunDeps = {}): Promise<void> {
  if (command.length === 0) {
    console.error(pc.red("No command provided. Usage: skry run --agent <name> -- <command...>"));
    process.exit(1);
  }

  assertGitRepo(cwd);

  if (!isInitialized(cwd)) {
    console.error(pc.red("Not initialized. Run `skry init` first."));
    process.exit(1);
  }

  const db = openDatabase(cwd);
  // Codex, Gemini CLI and Aider: record their session files now, read what the run added at the end.
  const readable = readableAgent(opts.agent);
  const tracking = readable === null ? null : trackAgent(readable, { repoRoot: cwd, cwd, argv: command });

  console.log(pc.dim("  capturing baseline..."));
  const handle = await captureBaseline(cwd, db, {
    agentName: opts.agent,
    task: opts.task ?? null,
    notes: null,
    livePid: process.pid,
    exclude: tracking?.exclude,
  });
  await tracking?.start();

  console.log(
    pc.dim(`  session #${handle.sessionId.slice(0, 8)} started — running: ${command.join(" ")}`)
  );

  const costOverride =
    opts.tokensIn !== undefined && opts.tokensOut !== undefined
      ? { tokensIn: opts.tokensIn, tokensOut: opts.tokensOut }
      : undefined;

  let finalized = false;
  // While finalizing, Ctrl+C cancels the running checks (process trees are
  // killed) and leaves the session unscored instead of half-written.
  const finalizeAbort = new AbortController();
  async function finalize(exitCode: number): Promise<void> {
    if (finalized) return;
    finalized = true;

    console.log(pc.dim("\n  finalizing session..."));
    try {
      const result = await finalizeSession(cwd, db, handle, costOverride, {
        signal: finalizeAbort.signal,
        exclude: tracking?.exclude,
        // An agent record that cannot be read leaves usage out; the session is still finalised.
        usage: tracking === null ? undefined : async (span) => ({ rows: await tracking.collect(span).catch(() => []), agentIdentified: true }),
      });
      db.close();

      const sid = pc.cyan("#" + handle.sessionId.slice(0, 8));
      if (result.filesChanged === 0) {
        console.log(pc.yellow("⚠") + " Session " + sid + " ended with no changes.");
      } else {
        console.log(
          pc.green(pc.bold("✓")) +
            " Session " +
            sid +
            " ended. " +
            pc.bold(String(result.filesChanged)) +
            (result.filesChanged === 1 ? " file changed, " : " files changed, ") +
            pc.green("+" + String(result.linesAdded)) +
            " / " +
            pc.red("-" + String(result.linesRemoved))
        );
      }

      printScoreReport(result.scoreResult, result.regressions, unrecognisedTestNote(result.baseline, result.final));

      console.log(pc.dim(`Cost: ${formatCostLine(result)}`));
    } catch (err) {
      console.error(pc.red("  finalization error: " + String(err)));
      try { db.close(); } catch { /* ignore */ }
    }

    process.exit(exitCode);
  }

  // argv only, never a shell: the agent receives each argument exactly as
  // typed. cross-spawn resolves Windows .cmd/.bat shims (npx, codex, claude)
  // and escapes their arguments for cmd.exe. stdio is inherited and the
  // console stays visible: the agent is interactive.
  const [cmd, ...args] = command;

  // The agent never ran: end the session without final checks or a score.
  function failStart(err: unknown): void {
    if (finalized) return;
    finalized = true;
    for (const line of spawnFailureMessage(cmd!, err)) console.error(pc.red(line));
    try {
      endUnstartedSession(db, handle.sessionId, "spawn-failed");
    } catch (e) {
      console.error(pc.red("  could not end the session: " + String(e)));
    }
    try { db.close(); } catch { /* ignore */ }
    console.error(pc.dim(`  session #${handle.sessionId.slice(0, 8)} ended without running the agent; it is not scored.`));
    process.exit(1);
  }

  let child: ReturnType<typeof spawn>;
  try {
    child = (deps.spawn ?? spawn)(cmd!, args, {
      cwd,
      stdio: "inherit",
      shell: false,
      env: process.env,
    });
  } catch (err) {
    failStart(err);
    return;
  }

  // Suppress the default SIGINT handler so we can finalize before exiting.
  // The child (in the same console session) will also receive Ctrl+C, exit,
  // and fire the 'close' event which triggers finalize.
  process.on("SIGINT", () => {
    if (finalized) finalizeAbort.abort();
  });

  // The program could not be started (missing, not executable): the same as
  // a synchronous failure. 'close' may follow; failStart already ended it.
  child.on("error", (err) => failStart(err));

  child.on("close", (code) => {
    void finalize(code ?? 1);
  });
}
