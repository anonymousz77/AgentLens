// Serves the built dashboard (dist/dashboard) over the real HTTP API, backed by
// a freshly seeded SQLite database, for the Playwright tests in this folder.
// It uses the same handlers as `skry dashboard` but never opens a browser.
//
//   tsx e2e/live-server.ts <port> [sessions]
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { openDatabase } from "../src/db/database";
import { transaction } from "../src/db/driver";
import { insertCheck, insertDiff, insertRegression, insertSession, updateSession, updateSessionCost, updateSessionScore } from "../src/db/sessions";
import { handleApi } from "../src/server/api";
import { serveStatic } from "../src/server/static";
import type { CheckKind } from "../src/types";

const port = Number(process.argv[2] ?? 4330);
const count = Number(process.argv[3] ?? 130);
const staticRoot = path.resolve(import.meta.dirname, "../dist/dashboard");
if (!fs.existsSync(path.join(staticRoot, "index.html"))) {
  console.error(`live-server: no dashboard build at ${staticRoot}; run "npm run build" first`);
  process.exit(1);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "skry-e2e-"));
const agents = ["claude-code", "codex", "cursor", "aider", "gemini"];
const db = openDatabase(root);
transaction(db, () => {
  for (let i = 0; i < count; i++) {
    const agent = agents[i % agents.length]!;
    const id = insertSession(db, { repo_path: root, agent_name: agent, git_base_sha: "0".repeat(40), notes: null, task: `Task ${i}` });
    updateSession(db, { id, ended_at: new Date(Date.UTC(2026, 0, 1) + (i + 1) * 3_600_000).toISOString(), git_head_sha: "1".repeat(40) });
    insertDiff(db, {
      session_id: id,
      files_changed: 1 + (i % 7),
      lines_added: 10 + i,
      lines_removed: i % 13,
      patch: `diff --git a/src/f${i}.ts b/src/f${i}.ts\n--- a/src/f${i}.ts\n+++ b/src/f${i}.ts\n@@ -1,2 +1,2 @@\n-old line\n+new line ${i}\n context\n`,
    });
    const regressed = i % 5 === 0;
    for (const phase of ["baseline", "final"] as const) {
      for (const kind of ["test", "type", "lint"] as CheckKind[]) {
        const failed = phase === "final" && regressed && kind === "test" ? 2 : 0;
        const passed = kind === "test" ? 50 - failed : 0;
        insertCheck(db, { session_id: id, kind, phase, passed, failed, total: passed + failed, coverage_pct: kind === "test" ? 80 : null, runtime_ms: 1200, raw_output: "" });
      }
    }
    if (regressed) {
      insertRegression(db, { session_id: id, description: "2 new test failures introduced", file: `src/f${i}.ts`, hunk: null, severity: "high" });
    }
    // Scores are unique and ordered, so sort assertions have one right answer.
    updateSessionScore(db, id, regressed ? 40 + (i % 30) : 70 + (i % 30));
    updateSessionCost(db, id, 1000 * (i + 1), 0.01 * (i + 1), 0);
  }
});
db.close();

http
  .createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!handleApi(url.pathname, root, res, { query: url.searchParams })) serveStatic(staticRoot, req, res);
  })
  .listen(port, "127.0.0.1", () => console.log(`live-server ready on ${port} with ${count} sessions`));
