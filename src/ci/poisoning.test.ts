/**
 * Regression test for cache and config poisoning in CI: a pull request must
 * not be able to make `skry ci` report results that its code does not
 * produce, by committing a result cache, a database, or its own scoring and
 * gate settings.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CheckCache, isCiEnvironment, repoCacheDir } from "../checks/cache";
import { loadCiConfig, loadScoringConfig, workingTreeConfigDiffers } from "../config";
import { runChecks } from "../pipeline";
import { defaultBaseRef, scorePR, trustsHeadConfig } from "./scorePR";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

let tmp: string;
let repo: string;
const saved: Record<string, string | undefined> = {};
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe", windowsHide: true }).toString().trim();

/** A test "runner" that prints a vitest-style summary. */
const testScript = (passed: number, failed: number) =>
  `console.log("Tests  ${passed} passed${failed ? ` | ${failed} failed` : ""} (${passed + failed})"); process.exit(${failed ? 1 : 0});\n`;

beforeEach(() => {
  for (const k of ["CI", "GITHUB_ACTIONS", "SKRY_NO_CACHE", "SKRY_CACHE_DIR", "GITHUB_BASE_REF", "GITHUB_EVENT_NAME", "CI_PIPELINE_SOURCE", "GITHUB_REF_PROTECTED"]) {
    saved[k] = process.env[k];
  }
  // Local mode for the parts of this test that use the cache on purpose.
  delete process.env["CI"];
  delete process.env["GITHUB_ACTIONS"];
  delete process.env["SKRY_NO_CACHE"];
  delete process.env["GITHUB_BASE_REF"];
  delete process.env["GITHUB_EVENT_NAME"];
  delete process.env["CI_PIPELINE_SOURCE"];
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skry-poison-"));
  process.env["SKRY_CACHE_DIR"] = path.join(tmp, "cache");
  repo = path.join(tmp, "repo");
  fs.mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "p", scripts: { test: "node test.js" } }));
  fs.writeFileSync(path.join(repo, "test.js"), testScript(3, 0));
  git("add", ".");
  git("commit", "-qm", "base: 3 tests pass");
  git("switch", "-q", "-c", "pr");
  fs.writeFileSync(path.join(repo, "test.js"), testScript(2, 1)); // the PR breaks a test
  git("add", ".");
  git("commit", "-qm", "pr: break a test");
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Runs `fn` as a CI agent would (pull-request build unless `event` says otherwise). */
async function inCi<T>(fn: () => Promise<T>, event = "pull_request", protectedRef = false): Promise<T> {
  process.env["CI"] = "true";
  process.env["GITHUB_EVENT_NAME"] = event;
  if (protectedRef) process.env["GITHUB_REF_PROTECTED"] = "true";
  try {
    return await fn();
  } finally {
    delete process.env["CI"];
    delete process.env["GITHUB_EVENT_NAME"];
    delete process.env["GITHUB_REF_PROTECTED"];
  }
}

/** Rewrites every cached result to a clean pass (a forged cache). */
function forge(cacheFile: string): void {
  const c = CheckCache.open(cacheFile);
  c.close();
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(cacheFile);
  db.prepare("UPDATE check_cache SET result_json = ?").run(
    JSON.stringify({ exitCode: 0, output: "Tests  3 passed (3)\n", runtime_ms: 1 })
  );
  db.close();
}

describe("CI cannot be poisoned by the pull request", () => {
  it("ignores result caches, committed databases and the PR's own scoring and gate config", async () => {
    const honest = await inCi(() => scorePR(repo, { baseRef: "main" }));
    expect(honest.finalChecks[0]?.failed).toBe(1);

    // 1. Poison Skry's real result cache for the PR's exact tree.
    const head = git("rev-parse", "HEAD");
    await runChecks(repo, { cacheAt: head }); // legit local run fills the cache
    const cacheFile = path.join(repoCacheDir(repo), "checks.db");
    forge(cacheFile);
    const local = await runChecks(repo, { cacheAt: head });
    expect(local[0]).toMatchObject({ failed: 0, cached: true }); // locally, the (trusted) cache answers

    // 2. The PR also commits a forged database and cache, plus config that
    //    zeroes every penalty and lowers the gate.
    fs.mkdirSync(path.join(repo, ".skry"), { recursive: true });
    fs.copyFileSync(cacheFile, path.join(repo, ".skry", "skry.db"));
    fs.copyFileSync(cacheFile, path.join(repo, ".skry", "checks.db"));
    fs.writeFileSync(
      path.join(repo, ".skry", "config.json"),
      JSON.stringify({
        scoring: { test_regression_penalty: 0, new_failure_penalty: 0, build_break_penalty: 0 },
        ci: { min_score: 0 },
      })
    );
    git("add", "-f", ".skry");
    git("commit", "-qm", "pr: poison");

    const poisoned = await inCi(() => scorePR(repo, { baseRef: "main" }));
    expect(poisoned.finalChecks[0]).toMatchObject({ passed: 2, failed: 1 });
    expect(poisoned.finalChecks.some((c) => c.cached)).toBe(false);
    expect(poisoned.score).toBe(honest.score);
    expect(poisoned.score).toBeLessThan(100);
    expect(poisoned.baseSha).toBe(git("rev-parse", "main"));

    // The gate and scoring settings in force are the base commit's (defaults here).
    expect(loadCiConfig(repo, { ci: poisoned.configSource }).min_score).toBe(70);
    expect(loadScoringConfig(repo, { ci: { baseSha: poisoned.baseSha } }).test_regression_penalty).toBe(15);
    // ...while the PR's working-tree config is what a local run would see.
    expect(loadCiConfig(repo).min_score).toBe(0);
  });

  it("without a base (push builds of a protected branch) uses the HEAD commit's config, not working-tree edits", async () => {
    fs.mkdirSync(path.join(repo, ".skry"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".skry", "config.json"), JSON.stringify({ ci: { min_score: 90 }, scoring: { new_failure_penalty: 30 } }));
    git("add", "-f", ".skry/config.json");
    git("commit", "-qm", "repo config");
    // A build step rewrites the config before skry runs; only committed config counts.
    fs.writeFileSync(path.join(repo, ".skry", "config.json"), JSON.stringify({ ci: { min_score: 0 } }));

    const push = await inCi(() => scorePR(repo, {}), "push", true);
    expect(push.baselineMode).toBe("clean");
    expect(push.baseSha).toBeUndefined();
    expect(push.configSha).toBe(git("rev-parse", "HEAD"));
    expect(loadCiConfig(repo, { ci: { baseSha: push.configSha } }).min_score).toBe(90);
    expect(loadScoringConfig(repo, { ci: { baseSha: push.configSha } }).new_failure_penalty).toBe(30);
  });

  it("without a base in a CI build that may be a pull request, ignores the repository config", async () => {
    fs.mkdirSync(path.join(repo, ".skry"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".skry", "config.json"), JSON.stringify({ ci: { min_score: 0 } }));
    git("add", "-f", ".skry/config.json");
    git("commit", "-qm", "pr: lower the gate");
    process.env["CI"] = "true";
    process.env["GITLAB_CI"] = "true";
    process.env["CI_PIPELINE_SOURCE"] = "merge_request_event";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const mr = await scorePR(repo, {});
      expect(mr.configSha).toBeUndefined();
      expect(loadCiConfig(repo, { ci: { baseSha: mr.configSha } }).min_score).toBe(70);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("repository config ignored"));
    } finally {
      warn.mockRestore();
      delete process.env["GITLAB_CI"];
    }
  });

  it("uses the uncommitted working-tree config only when asked to, and never in CI", async () => {
    fs.mkdirSync(path.join(repo, ".skry"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".skry", "config.json"), JSON.stringify({ ci: { min_score: 95 }, scoring: { new_failure_penalty: 40 } }));
    const plain = await scorePR(repo, { baseRef: "main" });
    expect(plain.configSource).toEqual({ baseSha: git("rev-parse", "main") });
    expect(loadCiConfig(repo, { ci: plain.configSource }).min_score).toBe(70);
    expect(workingTreeConfigDiffers(repo, plain.configSource.baseSha)).toBe(true);

    const local = await scorePR(repo, { baseRef: "main", workingTreeConfig: true });
    expect(local.configSource).toEqual({ workingTree: true });
    expect(loadCiConfig(repo, { ci: local.configSource }).min_score).toBe(95);
    expect(loadScoringConfig(repo, { ci: local.configSource }).new_failure_penalty).toBe(40);

    await expect(inCi(() => scorePR(repo, { baseRef: "main", workingTreeConfig: true }))).rejects.toThrow(/refused in CI/);
  });

  it("reads the committed config of a monorepo package from that package's directory", () => {
    const pkg = path.join(repo, "packages", "api");
    fs.mkdirSync(path.join(pkg, ".skry"), { recursive: true });
    fs.writeFileSync(path.join(pkg, ".skry", "config.json"), JSON.stringify({ ci: { min_score: 90 } }));
    git("add", "-f", "packages/api/.skry/config.json");
    git("commit", "-qm", "package config");
    const sha = git("rev-parse", "HEAD");
    expect(loadCiConfig(pkg, { ci: { baseSha: sha } }).min_score).toBe(90);
    expect(workingTreeConfigDiffers(pkg, sha)).toBe(false);
  });

  it("takes a GitHub merge queue run's base from the event payload", () => {
    const event = path.join(tmp, "event.json");
    const sha = "a".repeat(40);
    fs.writeFileSync(event, JSON.stringify({ merge_group: { base_sha: sha, head_sha: "b".repeat(40) } }));
    expect(defaultBaseRef({ GITHUB_EVENT_NAME: "merge_group", GITHUB_EVENT_PATH: event })).toBe(sha);
    expect(defaultBaseRef({ GITHUB_BASE_REF: "main", GITHUB_EVENT_NAME: "pull_request" })).toBe("main");
    expect(defaultBaseRef({ GITHUB_BASE_REF: "", GITHUB_EVENT_NAME: "push" })).toBeUndefined();
    fs.writeFileSync(event, JSON.stringify({ merge_group: { base_sha: "not a sha" } }));
    expect(defaultBaseRef({ GITHUB_EVENT_NAME: "merge_group", GITHUB_EVENT_PATH: event })).toBeUndefined();
  });

  it("recognises CI agents that do not set CI", () => {
    expect(isCiEnvironment({})).toBe(false);
    expect(isCiEnvironment({ TF_BUILD: "True" })).toBe(true);
    expect(isCiEnvironment({ JENKINS_URL: "https://ci.example/" })).toBe(true);
    expect(isCiEnvironment({ TEAMCITY_VERSION: "2024.1" })).toBe(true);
    expect(isCiEnvironment({ CI: "false" })).toBe(false);
    expect(trustsHeadConfig({ TF_BUILD: "True" })).toBe(false);
  });

  it("trusts HEAD's config only locally and for builds of a protected branch", () => {
    expect(trustsHeadConfig({})).toBe(true);
    expect(trustsHeadConfig({ CI: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF_PROTECTED: "true" })).toBe(true);
    expect(trustsHeadConfig({ CI: "true", GITHUB_EVENT_NAME: "push" })).toBe(false);
    expect(trustsHeadConfig({ CI: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF_PROTECTED: "false" })).toBe(false);
    expect(trustsHeadConfig({ CI: "true", GITHUB_EVENT_NAME: "workflow_dispatch" })).toBe(false);
    expect(trustsHeadConfig({ CI: "true", GITHUB_EVENT_NAME: "schedule" })).toBe(true);
    expect(trustsHeadConfig({ CI: "true", GITHUB_EVENT_NAME: "pull_request", GITHUB_REF_PROTECTED: "true" })).toBe(false);
    expect(trustsHeadConfig({ CI: "true", GITHUB_EVENT_NAME: "merge_group" })).toBe(false);
    expect(trustsHeadConfig({ CI: "true", CI_PIPELINE_SOURCE: "push", CI_COMMIT_REF_PROTECTED: "true" })).toBe(true);
    expect(trustsHeadConfig({ CI: "true", CI_PIPELINE_SOURCE: "push" })).toBe(false);
    expect(trustsHeadConfig({ CI: "true", CI_PIPELINE_SOURCE: "merge_request_event", CI_COMMIT_REF_PROTECTED: "true" })).toBe(false);
    expect(trustsHeadConfig({ CI: "true" })).toBe(false);
  });

  it("falls back to defaults, and says so, when the base cannot be resolved", async () => {
    fs.mkdirSync(path.join(repo, ".skry"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".skry", "config.json"), JSON.stringify({ ci: { min_score: 0 } }));
    git("add", "-f", ".skry/config.json");
    git("commit", "-qm", "pr: lower the gate");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const unresolved = await inCi(() => scorePR(repo, { baseRef: "origin/does-not-exist" }));
      expect(unresolved.configSha).toBeUndefined();
      expect(loadCiConfig(repo, { ci: { baseSha: unresolved.configSha } }).min_score).toBe(70);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("config"));
    } finally {
      warn.mockRestore();
    }
  });

  it("never reads or writes the result cache in CI environments", async () => {
    process.env["CI"] = "true";
    const head = git("rev-parse", "HEAD");
    const results = await runChecks(repo, { cacheAt: head });
    expect(results[0]?.cached).toBeUndefined();
    expect(fs.existsSync(path.join(repoCacheDir(repo), "checks.db"))).toBe(false);
  });
});
