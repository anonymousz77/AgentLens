/**
 * The capture log, `.skry/logs/hooks.log` (docs/designs/capture.md §5.1):
 * error codes and exception classes, never input text.
 */
import fs from "node:fs";
import path from "node:path";
import { SKRY_DIR } from "../db/paths";

const LOG_LIMIT = 1024 * 1024;

/** Appends one line to `.skry/logs/hooks.log`, rotating it once at 1 MiB. Never throws. */
export function logHook(repoRoot: string | null, line: string): void {
  if (repoRoot === null) return;
  try {
    const dir = path.join(repoRoot, SKRY_DIR, "logs");
    if (!fs.existsSync(path.join(repoRoot, SKRY_DIR))) return;
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "hooks.log");
    try {
      if (fs.statSync(file).size > LOG_LIMIT) fs.renameSync(file, `${file}.1`);
    } catch {
      /* no log yet */
    }
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* logging must never fail the hook */
  }
}
