// Dashboard API with 10,000 sessions, measured over real HTTP.
// Budget (DESIGN §9): /api/sessions p95 ≤ 50 ms, for every list request the
// dashboard makes: the first page, the overview's recent sessions, and a deep
// page sorted on a computed column with a filter (the slowest shape).
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { openDatabase } from "../src/db/database";
import { transaction } from "../src/db/driver";
import { insertCheck, insertDiff, insertRegression, insertSession, updateSession, updateSessionCost, updateSessionScore } from "../src/db/sessions";
import { handleApi } from "../src/server/api";
import type { CheckKind } from "../src/types";
import { fmtMs, rng, summarize, tmpDir, writeResult } from "./lib/harness";

const SESSIONS = Number(process.env["SKRY_BENCH_SESSIONS"] ?? 10_000);
const REQUESTS = Number(process.env["SKRY_BENCH_REQUESTS"] ?? 100);
const WARMUP = 5;

const root = tmpDir("skry-bench-api-");
const rand = rng(7);
const agents = ["claude-code", "codex", "gemini", "cursor", "aider"];
const ids: string[] = [];

const t0 = performance.now();
const db = openDatabase(root);
transaction(db, () => {
  for (let i = 0; i < SESSIONS; i++) {
    const id = insertSession(db, {
      repo_path: root,
      agent_name: agents[i % agents.length]!,
      git_base_sha: "0".repeat(40),
      notes: null,
      task: `Synthetic task ${i}`,
    });
    ids.push(id);
    updateSession(db, { id, ended_at: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(), git_head_sha: "1".repeat(40) });
    const added = Math.floor(rand() * 400);
    const removed = Math.floor(rand() * 200);
    insertDiff(db, {
      session_id: id,
      files_changed: 1 + Math.floor(rand() * 12),
      lines_added: added,
      lines_removed: removed,
      patch: `diff --git a/src/f${i}.ts b/src/f${i}.ts\n--- a/src/f${i}.ts\n+++ b/src/f${i}.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n`,
    });
    for (const phase of ["baseline", "final"] as const) {
      for (const kind of ["test", "type", "lint"] as CheckKind[]) {
        const failed = kind === "test" ? Math.floor(rand() * 3) : Math.floor(rand() * 5);
        const passed = kind === "test" ? 200 + Math.floor(rand() * 50) : 0;
        insertCheck(db, {
          session_id: id, kind, phase, passed, failed, total: passed + failed,
          coverage_pct: kind === "test" ? 70 + rand() * 20 : null,
          runtime_ms: 1000 + Math.floor(rand() * 5000), raw_output: "",
        });
      }
    }
    if (rand() < 0.3) {
      insertRegression(db, { session_id: id, description: "1 test(s) regressed (were passing, now failing)", file: `src/f${i}.ts`, hunk: null, severity: "high" });
    }
    updateSessionScore(db, id, Math.floor(60 + rand() * 40));
    updateSessionCost(db, id, Math.floor(rand() * 200_000), rand() * 3, 0);
  }
});
db.close();
const seedMs = performance.now() - t0;
const dbBytes = fs.statSync(`${root}/.skry/skry.db`).size;

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (!handleApi(url.pathname, root, res, { query: url.searchParams })) {
    res.writeHead(404).end();
  }
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as AddressInfo).port;

async function timeGet(pathname: string): Promise<{ ms: number; bytes: number }> {
  const start = performance.now();
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`);
  const body = await res.arrayBuffer();
  const ms = performance.now() - start;
  if (res.status !== 200) throw new Error(`${pathname} -> ${res.status}`);
  return { ms, bytes: body.byteLength };
}

async function measure(pathFor: (i: number) => string): Promise<{ samples: number[]; bytes: number }> {
  for (let i = 0; i < WARMUP; i++) await timeGet(pathFor(i));
  const samples: number[] = [];
  let bytes = 0;
  for (let i = 0; i < REQUESTS; i++) {
    const r = await timeGet(pathFor(i));
    samples.push(r.ms);
    bytes = r.bytes;
  }
  return { samples, bytes };
}

const LIST_REQUESTS = {
  firstPage: "/api/sessions",
  overview: "/api/sessions?limit=200",
  sortedFilteredDeep: "/api/sessions?sort=regressions_count&dir=asc&q=co&offset=3000&limit=100",
} as const;
const lists = {
  firstPage: await measure(() => LIST_REQUESTS.firstPage),
  overview: await measure(() => LIST_REQUESTS.overview),
  sortedFilteredDeep: await measure(() => LIST_REQUESTS.sortedFilteredDeep),
};
const detail = await measure((i) => `/api/sessions/${ids[(i * 97) % ids.length]}`);
const stats = await measure(() => "/api/stats");
server.close();
// SKRY_BENCH_KEEP=1 keeps the seeded repository for inspection (path printed below).
const keep = process.env["SKRY_BENCH_KEEP"] === "1";
if (!keep) fs.rmSync(root, { recursive: true, force: true });

const sDetail = summarize(detail.samples);
const sStats = summarize(stats.samples);
const listSummaries = Object.fromEntries(
  Object.entries(lists).map(([name, m]) => [name, { path: LIST_REQUESTS[name as keyof typeof LIST_REQUESTS], ms: summarize(m.samples), bodyBytes: m.bytes }])
);
const met = Object.values(listSummaries).every((l) => l.ms.p95 <= 50);
console.log(`api: ${SESSIONS} sessions (db ${(dbBytes / 2 ** 20).toFixed(1)} MiB, seeded in ${(seedMs / 1000).toFixed(1)} s), ${REQUESTS} requests each`);
for (const l of Object.values(listSummaries)) {
  console.log(`  ${l.path.padEnd(72)} p50 ${fmtMs(l.ms.p50)}, p95 ${fmtMs(l.ms.p95)}, max ${fmtMs(l.ms.max)} (${(l.bodyBytes / 1024).toFixed(1)} KiB)`);
}
console.log(`  budget p95 ≤ 50 ms on every list request: ${met ? "met" : "NOT met"}`);
console.log(`  /api/sessions/:id  p50 ${fmtMs(sDetail.p50)}, p95 ${fmtMs(sDetail.p95)}, max ${fmtMs(sDetail.max)}`);
console.log(`  /api/stats         p50 ${fmtMs(sStats.p50)}, p95 ${fmtMs(sStats.p95)}, max ${fmtMs(sStats.max)}`);
const file = writeResult({
  bench: "api",
  budget: "/api/sessions with 10k sessions p95 <= 50 ms (first page, overview, sorted+filtered deep page)",
  met,
  summary: {
    sessions: SESSIONS, requests: REQUESTS, warmup: WARMUP, dbBytes, seedMs,
    sessionsList: listSummaries,
    sessionDetail: { ms: sDetail, bodyBytes: detail.bytes },
    stats: { ms: sStats, bodyBytes: stats.bytes },
  },
  samples: {
    sessionsFirstPage: lists.firstPage.samples,
    sessionsOverview: lists.overview.samples,
    sessionsSortedFilteredDeep: lists.sortedFilteredDeep.samples,
    sessionDetail: detail.samples,
    stats: stats.samples,
  },
});
console.log(`  -> ${file}`);
if (keep) console.log(`  kept ${root}`);
