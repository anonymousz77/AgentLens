/**
 * The full command line. Loaded by ./index.ts for every command except the
 * hook and worker entries, which must not pay for importing all of this.
 */
import { Command } from "commander";
import pc from "picocolors";
import { runInit } from "./commands/init";
import { runSessionStart, runSessionEnd } from "./commands/session";
import { runSessions } from "./commands/sessions";
import { runCheck } from "./commands/check";
import { runScore } from "./commands/score";
import { runStats } from "./commands/stats";
import { runDashboard } from "./commands/dashboard";
import { runWatch } from "./commands/watch";
import { runJudge, runJudgeCalibrate } from "./commands/judge";
import { runCI, runCIInit, parseCICommandOpts } from "./commands/ci";
import { runAgentRun } from "./commands/run";
import { runAdapter } from "./commands/adapter";
import { runHooksInstall, runHooksStatus, runHooksUnenrol, runHooksUninstall, type HooksCommandOptions } from "./commands/hooks";
import { runBisect } from "./commands/bisect";
import { runDoctor } from "./commands/doctor";
import { runCompare, type CompareOptions } from "./compare/run";
import type { CheckKind } from "./types";
import { VERSION } from "./version";
import { ENV_VARS, readIntEnv } from "./env";

const program = new Command();

program
  .name("skry")
  .description(
    "Observability & evaluation for AI coding agents — measure whether an agent session improved or quietly degraded your codebase."
  )
  .version(VERSION, "-v, --version", "print version")
  .option("--no-cache", "re-run every check instead of reusing cached results (also SKRY_NO_CACHE=1)")
  .hook("preAction", (thisCommand) => {
    // Read by the check runner (src/checks/cache.ts), including in workers.
    if ((thisCommand.opts() as { cache?: boolean }).cache === false) process.env["SKRY_NO_CACHE"] = "1";
  });

program
  .command("init")
  .description("initialize Skry in the current repository")
  .option("-f, --force", "reset config (session data is preserved)", false)
  .action((opts: { force?: boolean }) => {
    runInit(process.cwd(), { force: opts.force });
  });

const sessionCmd = program
  .command("session")
  .description("start or end a tracked agent session");

sessionCmd
  .command("start")
  .description("snapshot the repo and begin a session")
  .option("--agent <name>", "name of the agent (e.g. claude-code)")
  .option("--task <description>", "task description for this session")
  .option("--notes <text>", "free-form notes for this session")
  .action((opts: { agent?: string; task?: string; notes?: string }) => {
    return runSessionStart(process.cwd(), opts);
  });

sessionCmd
  .command("end")
  .description("snapshot the repo, compute diff, and close the session")
  .option("--tokens-in <n>", "actual input token count — overrides diff-based cost estimate", parseInt)
  .option("--tokens-out <n>", "actual output token count — overrides diff-based cost estimate", parseInt)
  .action((opts: { tokensIn?: number; tokensOut?: number }) => {
    return runSessionEnd(process.cwd(), opts);
  });

program
  .command("sessions")
  .description("list all recorded sessions")
  .option("--json", "output machine-readable JSON", false)
  .action((opts: { json?: boolean }) => {
    runSessions(process.cwd(), opts);
  });

program
  .command("check")
  .description("detect and run checks once (no session) — for debugging detection")
  .action(() => {
    const interrupt = new AbortController();
    process.once("SIGINT", () => interrupt.abort());
    return runCheck(process.cwd(), interrupt.signal);
  });

program
  .command("score")
  .description("recompute and display score for a session (default: latest)")
  .argument("[session-id]", "full id or a unique prefix of 4+ characters, as `skry sessions` shows")
  .option("--json", "output machine-readable JSON", false)
  .action((sessionId: string | undefined, opts: { json?: boolean }) => {
    runScore(process.cwd(), sessionId, opts);
  });

program
  .command("stats")
  .description("aggregate stats across all recorded sessions")
  .option("--json", "output machine-readable JSON", false)
  .action((opts: { json?: boolean }) => {
    runStats(process.cwd(), opts);
  });

program
  .command("watch")
  .description("watch the repo and auto-record sessions when an agent works")
  .option("--agent <name>", "name of the agent (e.g. claude-code)")
  .option("--quiet <seconds>", "quiet period before session close (default: 45, env SKRY_WATCH_QUIET)")
  .action((opts: { agent?: string; quiet?: string }) => {
    runWatch(process.cwd(), {
      agent: opts.agent,
      quiet: opts.quiet ? parseInt(opts.quiet, 10) : readIntEnv(ENV_VARS.WATCH_QUIET, 45),
    }).catch((err: unknown) => {
      console.error(pc.red("skry watch: " + String(err)));
      process.exit(1);
    });
  });

const judgeCmd = program
  .command("judge")
  .description(
    "run the LLM judge on a session diff (qualitative scores — separate from deterministic score)"
  )
  .argument("[session-id]", "session to judge: full id or a unique prefix of 4+ characters (default: latest)")
  .option("--task <description>", "task description — activates task_match scoring dimension")
  .action((sessionId: string | undefined, opts: { task?: string }) => {
    runJudge(process.cwd(), sessionId, opts).catch((err: unknown) => {
      console.error(pc.red("skry judge: " + String(err)));
      process.exit(1);
    });
  });

judgeCmd
  .command("calibrate")
  .description(
    "measure judge reliability against hand-labeled fixtures (runs offline with MockProvider if no provider configured)"
  )
  .action(() => {
    runJudgeCalibrate(process.cwd()).catch((err: unknown) => {
      console.error(pc.red("skry judge calibrate: " + String(err)));
      process.exit(1);
    });
  });

const ciCmd = program
  .command("ci")
  .description("score the current PR/commit and gate the build (CI mode)")
  .option("--base <ref>", "base ref for delta mode (default: GITHUB_BASE_REF env var)")
  .option("--min-score <n>", "minimum passing score (default: 70)")
  .option("--comment", "post a sticky PR comment (requires GITHUB_TOKEN)", false)
  .option("--no-fail", "always exit 0 — report-only mode")
  .option("--json", "output machine-readable JSON", false)
  .option("--working-tree-config", "use the uncommitted .skry/config.json (local runs only; refused in CI)", false)
  .action((opts: { base?: string; minScore?: string; comment?: boolean; fail?: boolean; json?: boolean; workingTreeConfig?: boolean }) => {
    runCI(process.cwd(), parseCICommandOpts(opts)).catch((err: unknown) => {
      console.error(pc.red("skry ci: " + String(err)));
      process.exit(1);
    });
  });

ciCmd
  .command("init")
  .description("write a starter .github/workflows/skry.yml")
  .option("-f, --force", "overwrite an existing workflow file", false)
  .action((opts: { force?: boolean }) => {
    runCIInit(process.cwd(), { force: opts.force });
  });

program
  .command("run")
  .description("wrap a CLI agent command and auto-record the session (baseline → run → finalize)")
  .requiredOption("--agent <name>", "agent name; codex, gemini and aider usage is read from their own records")
  .option("--task <description>", "task description for this session")
  .option("--tokens-in <n>", "actual input token count — overrides diff-based cost estimate", parseInt)
  .option("--tokens-out <n>", "actual output token count — overrides diff-based cost estimate", parseInt)
  .argument("[args...]", "command to run (pass after --)")
  .action((args: string[], opts: { agent: string; task?: string; tokensIn?: number; tokensOut?: number }) => {
    return runAgentRun(process.cwd(), args, opts);
  });

const hooksCmd = program.command("hooks").description("record agent sessions automatically through Claude Code or Cursor hooks");

const hookAction = (fn: (cwd: string, opts: HooksCommandOptions) => void) => (opts: HooksCommandOptions) => {
  try {
    fn(process.cwd(), opts);
  } catch (err) {
    console.error(pc.red("skry hooks: " + (err instanceof Error ? err.message : String(err))));
    process.exit(1);
  }
};

hooksCmd
  .command("install")
  .description("install Skry's hooks so every agent session in this repository is scored")
  .option("--agent <agent>", "claude-code or cursor", "claude-code")
  .option("--scope <scope>", "local (this repository, this machine), project (committed) or user (every enrolled repository)")
  .option("--granularity <mode>", "one Skry session per agent session or per turn (session | turn)")
  .option("--replace-legacy", "remove the older `skry session end` hook from `skry adapter claude-code`", false)
  .option("--otel", "also send Claude Code's telemetry to `skry otel serve` (written to user settings)", false)
  .option("--otel-port <port>", "port of `skry otel serve` (default 14318)")
  .option("--json", "output machine-readable JSON", false)
  .action(hookAction(runHooksInstall));

hooksCmd
  .command("uninstall")
  .description("remove Skry's hooks; everything else in the settings file stays")
  .option("--agent <agent>", "claude-code or cursor", "claude-code")
  .option("--scope <scope>", "local, project or user")
  .option("--otel", "also remove the telemetry variables `--otel` wrote", false)
  .option("--json", "output machine-readable JSON", false)
  .action(hookAction(runHooksUninstall));

hooksCmd
  .command("status")
  .description("show where Skry's hooks are installed and whether they will run")
  .option("--json", "output machine-readable JSON", false)
  .action(hookAction(runHooksStatus));

hooksCmd
  .command("unenrol")
  .description("stop user-scope hooks from recording in this repository")
  .option("--json", "output machine-readable JSON", false)
  .action(hookAction(runHooksUnenrol));

const otelCmd = program.command("otel").description("receive Claude Code's OpenTelemetry events for reported cost");

otelCmd
  .command("serve")
  .description("run a local OTLP/HTTP JSON receiver on 127.0.0.1 (foreground)")
  .option("--port <port>", "port to listen on (default 14318)")
  .action(async (opts: { port?: string }) => {
    try {
      const { runOtelServe } = await import("./commands/otel");
      await runOtelServe(opts);
    } catch (err) {
      console.error(pc.red("skry otel serve: " + (err instanceof Error ? err.message : String(err))));
      process.exit(1);
    }
  });

program
  .command("ingest <agent>")
  .description("attach a Codex, Gemini CLI or Aider session's usage to a Skry session (backfill)")
  .requiredOption("--session <id>", "Skry session: full id or a unique prefix of 4+ characters")
  .option("--agent-session <id>", "which agent session to attach, when several are found")
  .option("--dry-run", "list the agent sessions found and what would change; write nothing", false)
  .option("--json", "output machine-readable JSON", false)
  .argument("[file]", "a rollout, chat or history file (default: the agent's files for this repository)")
  .action(async (agent: string, file: string | undefined, opts: { session: string; agentSession?: string; dryRun?: boolean; json?: boolean }) => {
    const { runIngest } = await import("./commands/ingest");
    await runIngest(process.cwd(), agent, { ...opts, file });
  });

program
  .command("doctor")
  .description("show how session capture is doing: last hook events, failed captures and parse statistics")
  .option("--json", "output machine-readable JSON", false)
  .action((opts: { json?: boolean }) => {
    runDoctor(process.cwd(), opts);
  });

program
  .command("adapter <tool>")
  .description("print integration recipe for a supported agent tool (aider, claude-code, codex, gemini)")
  .action((tool: string) => {
    runAdapter(process.cwd(), tool);
  });

program
  .command("bisect")
  .description(
    "binary-search git history to find the first commit that introduced a check regression"
  )
  .argument("<session-id>", "full id or a unique prefix of 4+ characters, as `skry sessions` shows")
  .option(
    "--check <name>",
    "check kind to bisect: test, type, or lint (default: auto-select by severity)"
  )
  .option(
    "--retries <n>",
    "retry count per commit to guard against flaky checks (default: 1)",
    "1"
  )
  .option("--json", "output machine-readable JSON", false)
  .action(
    (
      sessionId: string,
      opts: { check?: string; retries?: string; json?: boolean }
    ) => {
      runBisect(process.cwd(), sessionId, {
        checkFilter: opts.check as CheckKind | undefined,
        retries: opts.retries ? parseInt(opts.retries, 10) : 1,
        json: opts.json ?? false,
      }).catch((err: unknown) => {
        console.error(pc.red("skry bisect: " + String(err)));
        process.exit(1);
      });
    }
  );

program
  .command("compare")
  .description("compare agent quality statistics across recorded sessions")
  .option("--agent <name>", "first agent for pairwise comparison")
  .option("--vs <name>", "second agent for pairwise comparison")
  .option("--metric <m>", "score or cost", "score")
  .option("--json", "output structured JSON")
  .action((opts: CompareOptions) => {
    runCompare(process.cwd(), opts);
  });

program
  .command("dashboard")
  .description("launch the local web dashboard")
  .option("-p, --port <number>", "port to listen on (default: 4319, env SKRY_DASHBOARD_PORT)")
  .option("--demo", "show ~36 synthetic sessions instead of real DB data", false)
  .action((opts: { port?: string; demo?: boolean }) => {
    runDashboard(process.cwd(), {
      port: opts.port ? parseInt(opts.port, 10) : readIntEnv(ENV_VARS.DASHBOARD_PORT, 4319),
      demo: opts.demo,
    });
  });

program
  .command("push")
  .description("send session summaries (never code, diffs, check output or paths) to Skry Cloud")
  .option("--dry-run", "print the exact JSON that would be sent; send nothing", false)
  .option("--all", "send every ended session again, ignoring what was already pushed", false)
  .option("--limit <n>", "send at most n sessions (oldest first)", (v) => parseInt(v, 10))
  .option("--json", "print a machine-readable report", false)
  .action(async (opts: { dryRun?: boolean; all?: boolean; limit?: number; json?: boolean }) => {
    // Loaded on demand: commands that never push do not pay for it.
    const { runPush } = await import("./commands/push");
    const code = await runPush(process.cwd(), opts);
    if (code !== 0) process.exitCode = code;
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  if (err instanceof Error && err.name === "AbortError") {
    console.error(pc.yellow("skry: cancelled — no session was scored."));
    process.exit(130);
  }
  console.error(pc.red("skry: " + (err instanceof Error ? err.message : String(err))));
  if (process.env["SKRY_DEBUG"]) console.error(err);
  process.exit(1);
});
