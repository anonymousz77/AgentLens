/**
 * `hooks.granularity` in `.skry/config.json` (docs/designs/capture.md §4.2):
 * one Skry session per agent session, or per agent turn. Read by every hook,
 * so this module imports nothing heavy.
 */
import fs from "node:fs";
import path from "node:path";
import { SKRY_DIR } from "../db/paths";

export type Granularity = "session" | "turn";

export function readGranularity(repoRoot: string): Granularity {
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(repoRoot, SKRY_DIR, "config.json"), "utf8")) as {
      hooks?: { granularity?: unknown };
    };
    return doc.hooks?.granularity === "turn" ? "turn" : "session";
  } catch {
    return "session";
  }
}
