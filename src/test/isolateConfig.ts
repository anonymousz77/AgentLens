import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A throwaway Skry config directory per test file (see vitest.config.ts):
// commands that enrol a repository must never touch the developer's own.
process.env["SKRY_CONFIG_DIR"] = fs.mkdtempSync(path.join(os.tmpdir(), "skry-config-"));
