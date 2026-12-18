import path from "node:path";
import fs from "node:fs";
import pc from "picocolors";
import { openDatabase, skryDir, isInitialized } from "../db/database";
import { DEFAULT_CONFIG } from "../types";
import { enrol } from "../capture/enrolment";

const CONFIG_FILENAME = "config.json";

export interface InitOptions {
  force?: boolean;
}

/**
 * `skry init` — prepare the current repo for tracking.
 *
 * Creates .skry/ with a SQLite database and a default config.json.
 * Idempotent unless --force is passed (which only rewrites config, never
 * touches existing session data).
 */
export function runInit(cwd: string, opts: InitOptions = {}): void {
  const repoRoot = cwd;
  const dir = skryDir(repoRoot);
  const configPath = path.join(dir, CONFIG_FILENAME);

  const alreadyInitialized = isInitialized(repoRoot);

  if (alreadyInitialized && !opts.force) {
    ensureSkryGitignore(dir);
    console.log(
      pc.yellow("Skry is already initialized here.") +
        `\n  ${pc.dim("db:")}     ${pc.cyan(path.join(dir, "skry.db"))}` +
        `\n  ${pc.dim("config:")} ${pc.cyan(configPath)}` +
        `\n\nRun ${pc.bold("skry init --force")} to reset the config (session data is preserved).`
    );
    return;
  }

  // Open (creates dir + db + schema).
  const db = openDatabase(repoRoot);
  db.close();
  // User-scope hooks act only in repositories the user enrolled (capture.md §4.1).
  enrol(repoRoot);

  ensureSkryGitignore(dir);

  // Write default config if missing or forced.
  if (!fs.existsSync(configPath) || opts.force) {
    fs.writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n");
  }

  console.log(
    pc.green(pc.bold("✓ Skry initialized")) +
      `\n  ${pc.dim("repo:")}   ${pc.cyan(repoRoot)}` +
      `\n  ${pc.dim("db:")}     ${pc.cyan(path.join(dir, "skry.db"))}` +
      `\n  ${pc.dim("config:")} ${pc.cyan(configPath)}` +
      `\n\nNext: ${pc.bold("skry run --agent <name> -- <agent command>")} to score one agent run,` +
      `\n      or ${pc.bold("skry watch")} to record sessions automatically.`
  );
}

/**
 * Keeps the database out of git, so its writes never pollute session diffs,
 * but lets config.json be committed: CI trusts only committed config. A
 * `.gitignore` the user wrote is left alone; the bare "*" earlier versions
 * wrote is upgraded.
 */
export function ensureSkryGitignore(dir: string): void {
  const file = path.join(dir, ".gitignore");
  let current: string | null = null;
  try {
    current = fs.readFileSync(file, "utf8");
  } catch {
    // missing
  }
  if (current === null || current === "*\n") fs.writeFileSync(file, "*\n!.gitignore\n!config.json\n");
}
