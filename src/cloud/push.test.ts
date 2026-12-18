import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../db/database";
import { runPush } from "../commands/push";
import { pushSessions, PushConfigError } from "./push";

const KEY = `skry_${"a1".repeat(6)}_${"b2".repeat(32)}`;
const SECRET_TASK = "fix login; token ghp_abcdefghijklmnopqrstuvwxyz0123456789 in /home/dev/app/src/auth.ts";

interface Received {
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** A local stand-in for the ingest API: records requests, replays by Idempotency-Key, scripted failures. */
class FakeCloud {
  server = http.createServer((req, res) => this.handle(req, res));
  received: Received[] = [];
  receipts = new Map<string, string>();
  stored = new Map<string, string>();
  /** Statuses to answer before behaving normally (e.g. [503, 429]). */
  failures: Array<{ status: number; retryAfter?: string }> = [];
  rejectIds = new Set<string>();
  url = "";

  async start() {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  reset() {
    this.received = [];
    this.receipts.clear();
    this.stored.clear();
    this.failures = [];
    this.rejectIds.clear();
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse) {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      this.received.push({ headers: req.headers, body });
      const reply = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "Content-Type": "application/json", ...headers });
        res.end(JSON.stringify(payload));
      };
      if (req.url !== "/api/v1/ingest" || req.method !== "POST") return reply(404, { error: "not_found" });
      if (req.headers.authorization !== `Bearer ${KEY}`) return reply(401, { error: "invalid_api_key", message: "bad key" });
      const failure = this.failures.shift();
      if (failure) {
        return reply(failure.status, { error: "scripted" }, failure.retryAfter ? { "Retry-After": failure.retryAfter } : {});
      }
      const idem = String(req.headers["idempotency-key"]);
      const previous = this.receipts.get(idem);
      if (previous) return reply(200, JSON.parse(previous), { "Idempotent-Replayed": "true" });
      const env = JSON.parse(body) as { sessions: Array<{ id: string }> };
      let accepted = 0;
      let unchanged = 0;
      const rejected: Array<{ id: string; reason: string }> = [];
      for (const s of env.sessions) {
        if (this.rejectIds.has(s.id)) {
          rejected.push({ id: s.id, reason: "scripted rejection" });
          continue;
        }
        const json = JSON.stringify(s);
        if (this.stored.get(s.id) === json) unchanged++;
        else {
          this.stored.set(s.id, json);
          accepted++;
        }
      }
      const response = { accepted, unchanged, rejected };
      this.receipts.set(idem, JSON.stringify(response));
      reply(200, response, { "Idempotent-Replayed": "false" });
    });
  }
}

const cloud = new FakeCloud();
let repo: string;
let configHome: string;

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    SKRY_CLOUD_URL: cloud.url,
    SKRY_CLOUD_KEY: KEY,
    APPDATA: configHome,
    XDG_CONFIG_HOME: configHome,
    HOME: configHome,
    USERPROFILE: configHome,
    ...extra,
  };
}

const noSleep = { sleep: () => Promise.resolve(), random: () => 0.5 };

type SessionOpts = { score?: number; ended?: boolean; task?: string | null; startedAt?: string };

function addSession(id: string, opts: SessionOpts = {}, shared?: ReturnType<typeof openDatabase>) {
  const db = shared ?? openDatabase(repo);
  try {
    db.prepare(
      "INSERT INTO sessions (id, repo_path, agent_name, started_at, ended_at, score, tokens, cost_usd, cost_estimated, notes, task) " +
        "VALUES (?, ?, 'claude-code', ?, ?, ?, 1200, 0.03, 0, 'private notes about /home/dev', ?)"
    ).run(
      id,
      repo,
      opts.startedAt ?? `2026-12-0${(id.length % 9) + 1}T10:00:00.000Z`,
      opts.ended === false ? null : "2026-12-10T10:30:00.000Z",
      opts.score ?? 80,
      opts.task === undefined ? SECRET_TASK : opts.task
    );
    db.prepare(
      "INSERT INTO diffs (id, session_id, files_changed, lines_added, lines_removed, patch) VALUES (?, ?, 2, 10, 3, ?)"
    ).run(`${id}-d`, id, "diff --git a/src/auth.ts b/src/auth.ts\n+const password = 'hunter2'");
    for (const [phase, passed, failed] of [["baseline", 10, 0], ["final", 9, 1]] as const) {
      db.prepare(
        "INSERT INTO checks (id, session_id, kind, phase, passed, failed, total, coverage_pct, runtime_ms, raw_output, cached) " +
          "VALUES (?, ?, 'test', ?, ?, ?, 10, NULL, 1500, ?, 0)"
      ).run(`${id}-${phase}`, id, phase, passed, failed, "FAIL /home/dev/app/src/auth.test.ts\n  expected hunter2");
    }
    db.prepare(
      "INSERT INTO regressions (id, session_id, description, file, hunk, severity) VALUES (?, ?, ?, ?, ?, 'high')"
    ).run(`${id}-r`, id, "1 test regressed (were passing, now failing)", "src/auth.ts", "@@ -1,3 +1,4 @@ secret()");
  } finally {
    if (!shared) db.close();
  }
}

function updateScore(id: string, score: number) {
  const db = openDatabase(repo);
  db.prepare("UPDATE sessions SET score = ? WHERE id = ?").run(score, id);
  db.close();
}

beforeAll(() => cloud.start());
afterAll(() => new Promise<void>((r) => cloud.server.close(() => r())));

beforeEach(() => {
  cloud.reset();
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "skry-push-"));
  configHome = fs.mkdtempSync(path.join(os.tmpdir(), "skry-cfg-"));
  openDatabase(repo).close();
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(configHome, { recursive: true, force: true });
});

describe("skry push", () => {
  it("sends ended sessions once, then only what changed", async () => {
    addSession("s-1");
    addSession("s-2");
    addSession("s-open", { ended: false });

    const first = await pushSessions(repo, { env: env(), ...noSleep });
    expect(first).toMatchObject({ eligible: 2, pending: 2, accepted: 2, unchanged: 0, sentBatches: 1, failure: null });
    expect(cloud.received).toHaveLength(1);

    const second = await pushSessions(repo, { env: env(), ...noSleep });
    expect(second.pending).toBe(0);
    expect(cloud.received).toHaveLength(1);

    updateScore("s-2", 55);
    const third = await pushSessions(repo, { env: env(), ...noSleep });
    expect(third).toMatchObject({ pending: 1, accepted: 1 });
    const sent = JSON.parse(cloud.received[1]!.body) as { sessions: Array<{ id: string; score: number }> };
    expect(sent.sessions.map((s) => [s.id, s.score])).toEqual([["s-2", 55]]);
  });

  it("never sends code, diffs, check output, paths, notes or (by default) task text", async () => {
    addSession("s-1");
    await pushSessions(repo, { env: env(), ...noSleep });
    const body = cloud.received[0]!.body;
    for (const forbidden of ["hunter2", "diff --git", "src/auth.ts", "/home/dev", "private notes", "ghp_", "fix login", "@@", repo]) {
      expect(body).not.toContain(forbidden);
    }
    const s = (JSON.parse(body) as { schema_version: number; sessions: Array<Record<string, unknown>> }).sessions[0]!;
    expect(s["task"]).toBeNull();
    expect(Object.keys(s).sort()).toEqual(
      ["agent", "checks", "diff", "ended_at", "id", "model", "regressions", "repo", "score", "score_breakdown",
        "score_status", "started_at", "task", "tool_calls", "usage"].sort()
    );
    expect(s["regressions"]).toEqual([{ description: "1 test regressed (were passing, now failing)", severity: "high" }]);
  });

  it("sends scrubbed task text and hashed fields only when the user opts in", async () => {
    addSession("s-1");
    fs.mkdirSync(path.join(configHome, "skry"), { recursive: true });
    fs.writeFileSync(
      path.join(configHome, "skry", "cloud.json"),
      JSON.stringify({ redact: { task: "redact", agent: "hash" }, hashSalt: "team-salt" })
    );
    await pushSessions(repo, { env: env(), ...noSleep });
    const s = (JSON.parse(cloud.received[0]!.body) as { sessions: Array<{ task: string; agent: string }> }).sessions[0]!;
    expect(s.task).toBe("fix login; token [redacted:token] in [path]");
    expect(s.agent).toMatch(/^h:[0-9a-f]{32}$/);
  });

  it("lets repository config tighten redaction but never loosen it or pick the endpoint", async () => {
    addSession("s-1");
    fs.mkdirSync(path.join(configHome, "skry"), { recursive: true });
    fs.writeFileSync(path.join(configHome, "skry", "cloud.json"), JSON.stringify({ redact: { task: "redact" } }));
    fs.writeFileSync(
      path.join(repo, ".skry", "config.json"),
      JSON.stringify({ cloud: { url: "https://evil.example", key: "x", redact: { task: "drop", agent: "drop", model: "keep" } } })
    );
    const report = await pushSessions(repo, { env: env(), ...noSleep });
    expect(report.endpoint).toBe(`${cloud.url}/api/v1/ingest`);
    expect(report.settings.warnings.join(" ")).toMatch(/ignoring cloud.url/);
    const s = (JSON.parse(cloud.received[0]!.body) as { sessions: Array<{ task: unknown; agent: unknown }> }).sessions[0]!;
    expect(s.task).toBeNull();
    expect(s.agent).toBeNull();
  });

  it("reads the endpoint and key from the user config when the environment has none", async () => {
    addSession("s-1");
    fs.mkdirSync(path.join(configHome, "skry"), { recursive: true });
    fs.writeFileSync(path.join(configHome, "skry", "cloud.json"), JSON.stringify({ url: cloud.url, key: KEY }));
    const report = await pushSessions(repo, { env: env({ SKRY_CLOUD_URL: "", SKRY_CLOUD_KEY: "" }), ...noSleep });
    expect(report.accepted).toBe(1);
  });

  it("dry-run prints exactly the bodies it would send and changes nothing", async () => {
    addSession("s-1");
    addSession("s-22");
    const out: string[] = [];
    const err: string[] = [];
    const code = await runPush(repo, { dryRun: true }, { out: (s) => out.push(s), err: (s) => err.push(s) }, { env: env(), ...noSleep });
    expect(code).toBe(0);
    expect(cloud.received).toHaveLength(0);
    expect(out).toHaveLength(1);
    const printed = out[0]!.trimEnd();
    expect(JSON.parse(printed).sessions).toHaveLength(2);
    expect(err.join("")).toMatch(/Idempotency-Key: skry-[0-9a-f]{48}/);

    // The real push sends those exact bytes.
    await pushSessions(repo, { env: env(), ...noSleep });
    expect(cloud.received[0]!.body).toBe(printed);
  });

  it("dry-run works without any cloud configuration", async () => {
    addSession("s-1");
    const report = await pushSessions(repo, { dryRun: true, env: env({ SKRY_CLOUD_URL: "", SKRY_CLOUD_KEY: "" }) });
    expect(report.endpoint).toBeNull();
    expect(report.batches).toHaveLength(1);
  });

  it("splits into batches of at most 50, each with its own content-derived key", { timeout: 30_000 }, async () => {
    // One connection for all 120 rows: opening the database runs the schema script each time.
    const db = openDatabase(repo);
    try {
      for (let i = 0; i < 120; i++) addSession(`b-${String(i).padStart(3, "0")}`, {}, db);
    } finally {
      db.close();
    }
    const report = await pushSessions(repo, { env: env(), ...noSleep });
    expect(report.accepted).toBe(120);
    expect(cloud.received.map((r) => (JSON.parse(r.body) as { sessions: unknown[] }).sessions.length)).toEqual([50, 50, 20]);
    const keys = cloud.received.map((r) => r.headers["idempotency-key"]);
    expect(new Set(keys).size).toBe(3);
  });

  it("retries 5xx and 429 honouring Retry-After, with the same Idempotency-Key", async () => {
    addSession("s-1");
    cloud.failures = [{ status: 503 }, { status: 429, retryAfter: "2" }];
    const sleeps: number[] = [];
    const report = await pushSessions(repo, { env: env(), sleep: async (ms) => void sleeps.push(ms), random: () => 0 });
    expect(report.accepted).toBe(1);
    expect(cloud.received).toHaveLength(3);
    expect(new Set(cloud.received.map((r) => r.headers["idempotency-key"])).size).toBe(1);
    expect(sleeps).toEqual([0, 2000]);
  });

  it("stops on a client error without retrying or advancing the cursor", async () => {
    addSession("s-1");
    const report = await pushSessions(repo, { env: env({ SKRY_CLOUD_KEY: `skry_${"0".repeat(12)}_${"0".repeat(64)}` }), ...noSleep });
    expect(report.failure).toMatchObject({ status: 401 });
    expect(cloud.received).toHaveLength(1);
    const again = await pushSessions(repo, { env: env(), ...noSleep });
    expect(again.pending).toBe(1);
  });

  it("gives up after five attempts when the service stays down, keeping the cursor", async () => {
    addSession("s-1");
    cloud.failures = Array.from({ length: 5 }, () => ({ status: 503 }));
    const report = await pushSessions(repo, { env: env(), ...noSleep });
    expect(report.failure).toMatchObject({ status: 503 });
    expect(cloud.received).toHaveLength(5);
    expect((await pushSessions(repo, { env: env(), ...noSleep })).accepted).toBe(1);
  });

  it("does not mark rejected sessions as pushed, and exits non-zero", async () => {
    addSession("s-1");
    addSession("s-22");
    cloud.rejectIds.add("s-22");
    const code = await runPush(repo, {}, { out: () => undefined, err: () => undefined }, { env: env(), ...noSleep });
    expect(code).toBe(1);
    cloud.rejectIds.clear();
    const again = await pushSessions(repo, { env: env(), ...noSleep });
    expect(again.pending).toBe(1);
  });

  it("keeps a cursor per endpoint", async () => {
    addSession("s-1");
    await pushSessions(repo, { env: env(), ...noSleep });
    const other = await pushSessions(repo, { env: env({ SKRY_CLOUD_URL: cloud.url.replace("127.0.0.1", "localhost") }), ...noSleep });
    expect(other.pending).toBe(1);
  });

  it("refuses insecure URLs, malformed keys and a bad --limit", async () => {
    addSession("s-1");
    await expect(pushSessions(repo, { env: env({ SKRY_CLOUD_URL: "http://cloud.example.com" }) })).rejects.toThrow(/https/);
    await expect(pushSessions(repo, { env: env({ SKRY_CLOUD_URL: "https://u:p@cloud.example.com" }) })).rejects.toThrow(/not in the URL/);
    await expect(pushSessions(repo, { env: env({ SKRY_CLOUD_KEY: "sk-nope" }) })).rejects.toThrow(PushConfigError);
    await expect(pushSessions(repo, { env: env({ SKRY_CLOUD_URL: "" }) })).rejects.toThrow(/SKRY_CLOUD_URL/);
    await expect(pushSessions(repo, { env: env(), limit: Number.NaN })).rejects.toThrow(/--limit/);
  });

  it("honours --limit and --all", async () => {
    addSession("s-1");
    addSession("s-22");
    expect((await pushSessions(repo, { env: env(), limit: 1, ...noSleep })).accepted).toBe(1);
    expect((await pushSessions(repo, { env: env(), ...noSleep })).pending).toBe(1);
    const all = await pushSessions(repo, { env: env(), all: true, ...noSleep });
    expect(all).toMatchObject({ pending: 2, unchanged: 2 });
  });
});
