import pc from "picocolors";

const AIDER_RECIPE = `
# ─── Skry × Aider Integration ──────────────────────────────────────────
#
# RECOMMENDED: Universal wrapper (works with any Aider version)
# ─────────────────────────────────────────────────────────────
# Wrap your aider invocation with \`skry run\`. Skry captures a
# baseline before aider runs, then diffs/scores/stores the session when it exits.
#
# TEMPLATE — verify aider flags against your installed version:
#   https://aider.chat/docs/usage/options.html

skry run --agent aider --task "describe the task here" -- \\
  aider --message "describe the task here" [other aider flags]

# Examples:
#   skry run --agent aider --task "fix login bug" -- \\
#     aider --message "fix the login bug" --yes

#   skry run --agent aider --task "add unit tests" -- \\
#     aider --message "add unit tests for the auth module"

# If you know the actual token usage after the session, pass it to override
# the diff-based cost estimate:
#   skry session end --tokens-in 12000 --tokens-out 3000

# ─── Note on native Aider hooks ──────────────────────────────────────────────
# Aider does not expose a session-lifecycle hook that maps cleanly to Skry
# session start/end semantics. The wrapper above is the robust default.
# ─────────────────────────────────────────────────────────────────────────────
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
    case "claude-code":
      return CLAUDE_CODE_RECIPE;
    default:
      return GENERIC_RECIPE(tool);
  }
}

export function runAdapter(cwd: string, tool: string): void {
  const recipe = generateAdapterRecipe(tool);

  const supportedTools = ["aider", "claude-code"];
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
