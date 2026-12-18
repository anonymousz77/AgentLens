// Load test for POST /api/v1/ingest (DESIGN §9): batches of 50 session
// summaries at a sustained 10 requests per second, every batch new data with
// its own Idempotency-Key, so each request does the full write path.
//
//   BASE_URL=https://<deployment> SKRY_CLOUD_KEY=<key> k6 run cloud/load/ingest.k6.js
//
// Optional: RATE (requests/s, default 10), DURATION (default 2m),
// BATCH (sessions per request, default 50), RESULT (summary file name),
// LABEL (free text stored in the summary, e.g. "local dev server").
// The key needs a rate limit above RATE: create it with
//   npm run admin -- create-key <org> --name k6 --rate-capacity 600 --rate-refill 50
import http from "k6/http";
import exec from "k6/execution";
import { check } from "k6";
import { Counter } from "k6/metrics";

const BASE_URL = (__ENV.BASE_URL || "").replace(/\/+$/, "");
const KEY = __ENV.SKRY_CLOUD_KEY || "";
const RATE = Number(__ENV.RATE || 10);
const DURATION = __ENV.DURATION || "2m";
const BATCH = Number(__ENV.BATCH || 50);
const RESULT = __ENV.RESULT || "ingest-summary.json";
const LABEL = __ENV.LABEL || "";

if (!BASE_URL || !KEY) throw new Error("Set BASE_URL and SKRY_CLOUD_KEY");
if (!(BATCH >= 1 && BATCH <= 50)) throw new Error("BATCH must be 1..50 (the API's limit)");

const accepted = new Counter("sessions_accepted");
const rejected = new Counter("sessions_rejected");
const throttled = new Counter("requests_throttled");

export const options = {
  scenarios: {
    ingest: {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: Math.max(10, RATE * 2),
      maxVUs: Math.max(50, RATE * 10),
    },
  },
  thresholds: {
    // DESIGN §9: ingest p95 at most 800 ms for a 50-session batch.
    "http_req_duration{name:ingest}": ["p(95)<=800"],
    http_req_failed: ["rate<0.01"],
    checks: ["rate>0.99"],
    dropped_iterations: ["count<1"],
  },
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max", "count"],
};

const AGENTS = ["claude-code", "cursor", "codex", "copilot", "windsurf", "aider"];
const SEVERITIES = ["low", "medium", "high", "critical"];
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

function hex(n, seed) {
  let out = "";
  let x = seed >>> 0 || 1;
  while (out.length < n) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out += (x >>> 0).toString(16).padStart(8, "0");
  }
  return out.slice(0, n);
}

// One summary as `skry push` sends it (src/cloud/summary.ts), sized like a
// typical session: three checks each side, a breakdown, usage and tool calls.
function summary(iter, i) {
  const n = iter * BATCH + i;
  const start = Date.now() - (n % 86_400) * 1000 - 3_600_000;
  const failed = n % 7 === 0 ? 2 : 0;
  const score = Math.max(0, 100 - failed * 8 - (n % 5));
  return {
    id: `k6-${RUN}-${n}`,
    agent: AGENTS[n % AGENTS.length],
    model: "model-large",
    started_at: new Date(start).toISOString(),
    ended_at: new Date(start + 600_000 + (n % 3_000) * 1000).toISOString(),
    score,
    score_status: "scored",
    score_breakdown: failed ? [{ reason: `new test failures (${failed})`, delta: -failed * 8 }] : [],
    checks: [
      { kind: "test", phase: "baseline", passed: 212, failed: 0, total: 212, coverage_pct: 81.4, runtime_ms: 9120, cached: false },
      { kind: "type", phase: "baseline", passed: 0, failed: 0, total: 0, coverage_pct: null, runtime_ms: 4110, cached: true },
      { kind: "lint", phase: "baseline", passed: 0, failed: 1, total: 1, coverage_pct: null, runtime_ms: 2050, cached: true },
      { kind: "test", phase: "final", passed: 214 - failed, failed, total: 214, coverage_pct: 81.9, runtime_ms: 9480, cached: false },
      { kind: "type", phase: "final", passed: 0, failed: 0, total: 0, coverage_pct: null, runtime_ms: 4020, cached: false },
      { kind: "lint", phase: "final", passed: 0, failed: 1, total: 1, coverage_pct: null, runtime_ms: 1990, cached: false },
    ],
    diff: { files_changed: 1 + (n % 9), lines_added: 10 + (n % 140), lines_removed: n % 60 },
    usage: {
      tokens: 40_000 + (n % 90_000),
      input_tokens: 30_000 + (n % 60_000),
      output_tokens: 6_000 + (n % 20_000),
      cache_read_tokens: 120_000,
      cache_write_tokens: 8_000,
      cost_usd: Math.round((0.05 + (n % 400) / 1000) * 10_000) / 10_000,
      cost_source: "reported",
      active_ms: 540_000,
    },
    tool_calls: [
      { tool: "Read", calls: 31, errors: 0, total_ms: 1200 },
      { tool: "Edit", calls: 12, errors: 1, total_ms: 800 },
      { tool: "Bash", calls: 9, errors: 1, total_ms: 64_000 },
    ],
    regressions: failed ? [{ description: `${failed} new test failures introduced`, severity: SEVERITIES[2] }] : [],
    task: null,
    repo: `sha256:${hex(64, n % 25 + 1)}`,
  };
}

export default function () {
  const iter = exec.scenario.iterationInTest;
  const sessions = [];
  for (let i = 0; i < BATCH; i++) sessions.push(summary(iter, i));
  const res = http.post(`${BASE_URL}/api/v1/ingest`, JSON.stringify({ schema_version: 1, sessions }), {
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
      "Idempotency-Key": `k6-${RUN}-${iter}`,
      "User-Agent": "skry-k6",
    },
    tags: { name: "ingest" },
    timeout: "30s",
  });
  if (res.status === 429) throttled.add(1);
  let body = null;
  try {
    body = res.json();
  } catch (_) {
    body = null;
  }
  const ok = check(res, {
    "status 200": (r) => r.status === 200,
    "all sessions accepted": () => body !== null && body.accepted === BATCH && body.rejected.length === 0,
  });
  if (ok) accepted.add(BATCH);
  else if (body && Array.isArray(body.rejected)) rejected.add(body.rejected.length);
}

export function handleSummary(data) {
  const trend = data.metrics["http_req_duration{name:ingest}"] || data.metrics.http_req_duration;
  const result = {
    label: LABEL,
    base_url_host: BASE_URL.replace(/^https?:\/\//, "").split("/")[0],
    finished_at: new Date().toISOString(),
    profile: { rate_per_s: RATE, duration: DURATION, sessions_per_request: BATCH },
    ingest_ms: trend ? trend.values : null,
    requests: data.metrics.http_reqs ? data.metrics.http_reqs.values : null,
    failed_rate: data.metrics.http_req_failed ? data.metrics.http_req_failed.values.rate : null,
    checks_rate: data.metrics.checks ? data.metrics.checks.values.rate : null,
    dropped_iterations: data.metrics.dropped_iterations ? data.metrics.dropped_iterations.values.count : 0,
    sessions_accepted: data.metrics.sessions_accepted ? data.metrics.sessions_accepted.values.count : 0,
    requests_throttled: data.metrics.requests_throttled ? data.metrics.requests_throttled.values.count : 0,
    thresholds: Object.fromEntries(
      Object.entries(data.metrics)
        .filter(([, m]) => m.thresholds)
        .map(([name, m]) => [name, m.thresholds])
    ),
  };
  return {
    [`cloud/load/results/${RESULT}`]: JSON.stringify(result, null, 2) + "\n",
    stdout: `\ningest p95 ${trend ? trend.values["p(95)"].toFixed(1) : "?"} ms over ${result.requests ? result.requests.count : 0} requests (${RATE}/s, ${BATCH} sessions each)\n`,
  };
}
