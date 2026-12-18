import pc from "picocolors";

const AIDER_RECIPE = `
# ─── Skry × Aider ──────────────────────────────────────────────────────
#
# Wrap your aider invocation with \`skry run --agent aider\`. Skry snapshots
# the repository before aider runs, then diffs, scores and stores the session
# when it exits.
#
# TEMPLATE — verify aider flags against your installed version:
#   https://aider.chat/docs/config/options.html

skry run --agent aider --task "describe the task here" -- \\
  aider --message "describe the task here" [other aider flags]

# Examples:
#   skry run --agent aider --task "fix login bug" -- \\
#     aider --message "fix the login bug" --yes-always
#
#   skry run --agent aider --task "add unit tests" -- \\
#     aider --message "add unit tests for the auth module"

# Usage and cost: with --agent aider, Skry reads the lines aider appends to
# .aider.chat.history.md during the run ("Tokens: … sent, … received. Cost:
# $… message, …") and records aider's own reported cost. --chat-history-file
# and AIDER_CHAT_HISTORY_FILE are honoured. The history, .aider.input.history
# and aider's tag caches are left out of the session's diff.
#
# Aider prints token counts rounded (1.2k, 12k), so token totals are close,
# not exact; the cost is aider's own. A model aider has no prices for has no
# cost lines, and the session's cost shows as unknown.
#
# A session recorded without the wrapper can be given aider's usage later:
#   skry ingest aider --session <id> --dry-run     # list aider's runs
#   skry ingest aider --session <id> --agent-session "aider 2026-12-18 10:00:00"
#
# Aider has no session-lifecycle hooks, so the wrapper is the way to record it.
`.trim();

const CODEX_RECIPE = `
# ─── Skry × Codex CLI ──────────────────────────────────────────────────
#
# Wrap codex with \`skry run --agent codex\`. Skry snapshots the repository
# before codex runs, then diffs, scores and stores the session when it exits.
#
# TEMPLATE — verify codex flags against your installed version:
#   https://developers.openai.com/codex/cli

skry run --agent codex --task "describe the task here" -- \\
  codex exec "describe the task here"

# Interactive sessions work the same way:
#   skry run --agent codex -- codex

# Usage: Skry reads the rollouts codex writes during the run under
# $CODEX_HOME/sessions (default ~/.codex/sessions), only those whose working
# directory is inside this repository, and only what was added during the run
# (a resumed session's earlier turns are not counted again). Tokens, cached
# input, model and tool-call counts are recorded. Codex reports no cost, so
# the session's cost shows as unknown rather than estimated.
#
# Backfill a session recorded without the wrapper:
#   skry ingest codex --session <id> --dry-run
#   skry ingest codex --session <id> ~/.codex/sessions/2026/12/18/rollout-….jsonl
`.trim();

const GEMINI_RECIPE = `
# ─── Skry × Gemini CLI ─────────────────────────────────────────────────
#
# Wrap gemini with \`skry run --agent gemini\`. Skry snapshots the repository
# before gemini runs, then diffs, scores and stores the session when it exits.
#
# TEMPLATE — verify gemini flags against your installed version:
#   https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/cli-reference.md

skry run --agent gemini --task "describe the task here" -- \\
  gemini --prompt "describe the task here"

# Interactive sessions work the same way:
#   skry run --agent gemini -- gemini

# Usage: Skry reads this project's chat files under ~/.gemini/tmp/<project>/
# chats (GEMINI_CLI_HOME is honoured), replays them as gemini does, and counts
# the messages the run added or changed. Tokens, cached input, model and
# tool calls (with failures) are recorded. Gemini CLI reports no cost, so the
# session's cost shows as unknown rather than estimated.
#
# Backfill a session recorded without the wrapper:
#   skry ingest gemini --session <id> --dry-run
#   skry ingest gemini --session <id> --agent-session <gemini session id>
`.trim();

const CLAUDE_CODE_RECIPE = `
# ─── Skry × Claude Code ────────────────────────────────────────────────
#
# Claude Code is recorded through its hooks. In the repository:
#
skry hooks install                       # this repository, this machine
skry hooks install --scope project       # committed in .claude/settings.json
skry hooks install --scope user          # every repository you enrol
skry hooks install --granularity turn    # one Skry session per prompt
#
# Each Claude Code session (or turn) is snapshotted when it starts and
# ends and scored in the background; the agent never waits for checks.
# \`skry hooks status\` shows where hooks are installed, and
# \`skry hooks uninstall\` restores the settings file exactly.
#
# Without hooks, wrap a one-off run instead:
#   skry run --agent claude-code -- claude --print "describe the task"
`.trim();

const GENERIC_RECIPE = (tool: string) => `
# ─── Skry × ${tool} Integration ─────────────────────────────────────────
#
# Universal wrapper — works with any CLI agent tool
# ─────────────────────────────────────────────────
# Wrap your ${tool} invocation with \`skry run\`. Skry captures a
# baseline before ${tool} runs, then diffs/scores/stores the session when it exits.
#
# TEMPLATE — adapt flags to match your tool's CLI:

skry run --agent ${tool} --task "describe the task here" -- \\
  ${tool} [flags and arguments]

# If you know the actual token usage after the session, pass it to override
# the diff-based cost estimate:
#   skry session end --tokens-in <n> --tokens-out <n>

# For tool-specific hook integration, consult your tool's documentation
# and verify any hook schema against your installed version.
`.trim();

/**
 * Returns a clearly-commented integration recipe for the given agent tool.
 * This is a pure function, suitable for testing.
 */
export function generateAdapterRecipe(tool: string): string {
  switch (tool) {
    case "aider":
      return AIDER_RECIPE;
    case "codex":
      return CODEX_RECIPE;
    case "gemini":
      return GEMINI_RECIPE;
    case "claude-code":
      return CLAUDE_CODE_RECIPE;
    default:
      return GENERIC_RECIPE(tool);
  }
}

export function runAdapter(cwd: string, tool: string): void {
  const recipe = generateAdapterRecipe(tool);

  const supportedTools = ["aider", "claude-code", "codex", "gemini"];
  if (!supportedTools.includes(tool)) {
    console.log(
      pc.yellow(`Unknown tool "${tool}". Showing generic recipe.`) +
        ` Supported: ${supportedTools.join(", ")}\n`
    );
  }

  console.log(recipe);
  console.log();
  console.log(
    pc.dim(
      "Run `skry run --help` for full wrapper options.\n" +
        "Run `skry sessions` to view recorded sessions."
    )
  );

  void cwd; // cwd reserved for future --write support
}
