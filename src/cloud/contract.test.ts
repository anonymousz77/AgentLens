/**
 * Contract between `skry push` and the ingest API: whatever the client
 * builds from a local database must pass the server's strict schema
 * (cloud/src/schema.ts), so a summary is never rejected for its shape and
 * the client can never send a field the server would not accept.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "../db/database";
import { transaction } from "../db/driver";
import { IngestEnvelope, MAX_BATCH, MAX_BODY_BYTES, SessionSummary } from "../../cloud/src/schema";
import { MAX_BATCH_SESSIONS, MAX_BODY_BYTES as CLIENT_MAX_BODY } from "./client";
import { DEFAULT_POLICY, type RedactionPolicy } from "./redact";
import { pushSessions } from "./push";
import { loadLocalSessions, toSummary } from "./summary";
import { demoSummaries } from "../../cloud/scripts/demo-data";

let repo: string;

beforeAll(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "skry-contract-"));
  const db = openDatabase(repo);
  const severities = ["low", "medium", "high", "critical"] as const;
  // One transaction: hundreds of separate commits outlast the hook timeout on hosted Windows runners.
  transaction(db, () => {
    for (let i = 0; i < 60; i++) {
      const id = `c-${i}`;
      db.prepare(
        "INSERT INTO sessions (id, repo_path, agent_name, started_at, ended_at, score, tokens, cost_usd, cost_estimated, task) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(
        id,
        repo,
        i % 7 === 0 ? null : `agent-${i % 5}`,
        new Date(Date.UTC(2026, 11, 1, i)).toISOString(),
        new Date(Date.UTC(2026, 11, 1, i, 30)).toISOString(),
        i % 9 === 0 ? null : (i * 7) % 101,
        i % 4 === 0 ? null : i * 1000,
        i % 4 === 0 ? null : i / 100,
        i % 2,
        i % 3 === 0 ? null : `task ${i} with secret sk-ant-${"x".repeat(30)} and /tmp/path/file.ts`.repeat(i % 5 === 0 ? 40 : 1)
      );
      if (i % 6 !== 0) {
        db.prepare("INSERT INTO diffs (id, session_id, files_changed, lines_added, lines_removed, patch) VALUES (?, ?, ?, ?, ?, 'p')").run(
          `${id}-d`, id, i, i * 10, i * 3
        );
      }
      for (const kind of ["test", "type", "lint", "coverage"] as const) {
        for (const phase of ["baseline", "final"] as const) {
          if ((i + kind.length) % 3 === 0) continue;
          db.prepare(
            "INSERT INTO checks (id, session_id, kind, phase, passed, failed, total, coverage_pct, runtime_ms, raw_output, cached) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'out', ?)"
          ).run(`${id}-${kind}-${phase}`, id, kind, phase, i, i % 3, i + (i % 3), kind === "coverage" ? (i * 13) % 100 : null, i * 10, i % 2);
        }
      }
      for (let r = 0; r < i % 4; r++) {
        db.prepare("INSERT INTO regressions (id, session_id, description, file, hunk, severity) VALUES (?, ?, ?, 'src/x.ts', '@@', ?)").run(
          `${id}-r${r}`, id, `${r + 1} tests regressed (were passing, now failing)`, severities[r % 4]!
        );
      }
    }
  });
  db.close();
});

afterAll(() => fs.rmSync(repo, { recursive: true, force: true }));

const policies = fc.record<RedactionPolicy>({
  task: fc.constantFrom("drop", "hash", "redact"),
  agent: fc.constantFrom("keep", "hash", "drop"),
  model: fc.constantFrom("keep", "hash", "drop"),
  repo: fc.constantFrom("hash", "drop"),
  regressions: fc.constantFrom("keep", "drop"),
});

describe("client output against the server schema", () => {
  it("shares the batch and body limits", () => {
    expect(MAX_BATCH_SESSIONS).toBe(MAX_BATCH);
    expect(CLIENT_MAX_BODY).toBe(MAX_BODY_BYTES);
  });

  it("every summary validates under every redaction policy, with or without a salt", () => {
    const db = openDatabase(repo);
    const local = loadLocalSessions(db);
    db.close();
    fc.assert(
      fc.property(policies, fc.option(fc.string({ minLength: 1, maxLength: 20 }), { nil: null }), (policy, salt) => {
        for (const s of local) {
          const summary = toSummary(s, {
            policy,
            salt,
            remoteUrl: "github.com/acme/app",
            breakdown: () => [{ reason: "tests regressed (2) in /abs/x.ts", delta: -10 }],
          });
          const parsed = SessionSummary.safeParse(summary);
          if (!parsed.success) throw new Error(`${s.id}: ${JSON.stringify(parsed.error.issues)}`);
          // Validation must not reshape what the client hashed.
          expect(JSON.stringify(parsed.data)).toBe(JSON.stringify(summary));
        }
      }),
      { numRuns: 25 }
    );
  });

  it("every request body of a real dry run passes the envelope schema and size limit", async () => {
    const report = await pushSessions(repo, {
      dryRun: true,
      env: { SKRY_CLOUD_URL: "https://cloud.example.com", APPDATA: repo, XDG_CONFIG_HOME: repo, HOME: repo },
    });
    expect(report.batches.length).toBe(2);
    for (const batch of report.batches) {
      expect(Buffer.byteLength(batch.body)).toBeLessThanOrEqual(MAX_BODY_BYTES);
      const env = IngestEnvelope.parse(JSON.parse(batch.body));
      for (const s of env.sessions) SessionSummary.parse(s);
    }
    expect(DEFAULT_POLICY.task).toBe("drop");
  });

  it("the public demo org's seed data passes too, labelled synthetic and ending on the seeding day", () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const items = demoSummaries(now);
    expect(items).toHaveLength(36);
    for (const { summary } of items) {
      SessionSummary.parse(summary);
      expect(summary.task).toMatch(/^Synthetic: /);
    }
    const newest = Math.max(...items.map((i) => Date.parse(i.summary.ended_at ?? i.summary.started_at)));
    expect(now.getTime() - newest).toBeGreaterThanOrEqual(0);
    expect(now.getTime() - newest).toBeLessThan(86_400_000);
    // Re-seeding on the same day sends identical content.
    expect(demoSummaries(new Date("2026-12-18T20:00:00Z")).map((i) => i.hash)).toEqual(items.map((i) => i.hash));
  });
});
