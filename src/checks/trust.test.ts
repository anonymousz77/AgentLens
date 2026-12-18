import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCheckEnv, trustedAllowFromEnv } from "./env";
import { CHECK_LIMITS, loadChecksConfig } from "../config";
import { resetDataDirCache } from "../db/paths";

const visible = (env: NodeJS.ProcessEnv) => {
  const out = { ...env };
  delete out["NoDefaultCurrentDirectoryInExePath"];
  return out;
};

describe("env allow-list trust levels", () => {
  const parent = {
    DATABASE_URL: "postgres://localhost/test",
    TEST_SHARD: "2",
    GITHUB_TOKEN: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    PROD_DB_PASSWORD: "hunter2",
    SERVICE_URL: "https://admin:secret@internal.example",
  };

  it("repository config can add only curated, non-credential test settings", () => {
    const { env } = buildCheckEnv(parent, { repo: ["DATABASE_URL", "TEST_SHARD"] });
    // DATABASE_URL is not in the curated set: connection URLs often carry credentials.
    expect(visible(env)).toEqual({ TEST_SHARD: "2" });
  });

  it.each(["MYSQL_PWD", "AWS_CREDS", "API_BEARER", "ID_JWT", "DB_CONNECTION_STRING", "SQL_CONN_STR", "SSH_PRIVATE"])(
    "refuses credential-looking name %s from repository config",
    (name) => {
      expect(visible(buildCheckEnv({ [name]: "x" }, { repo: [name] }).env)[name]).toBeUndefined();
    }
  );

  it("repository config can never allow credential-looking names", () => {
    const { env } = buildCheckEnv(parent, { repo: ["GITHUB_TOKEN", "PROD_DB_PASSWORD"] });
    expect(visible(env)).toEqual({});
  });

  it("values allowed by repository config are still screened", () => {
    const { env } = buildCheckEnv(parent, { repo: ["SERVICE_URL"] });
    expect(visible(env)["SERVICE_URL"]).toBeUndefined();
  });

  it("trusted names (SKRY_CHECKS_ENV_ALLOW / CLI) bypass every layer", () => {
    const { env } = buildCheckEnv(parent, { trusted: ["GITHUB_TOKEN"], repo: [] });
    expect(visible(env)).toEqual({ GITHUB_TOKEN: parent.GITHUB_TOKEN });
  });

  it("parses SKRY_CHECKS_ENV_ALLOW and ignores malformed names", () => {
    expect(trustedAllowFromEnv({ SKRY_CHECKS_ENV_ALLOW: "DATABASE_URL, API_TOKEN  bad-name ;rm" })).toEqual([
      "DATABASE_URL",
      "API_TOKEN",
    ]);
  });
});

describe("loadChecksConfig trust model", () => {
  let repo: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe", windowsHide: true }).toString().trim();
  const writeConfig = (checks: unknown) => {
    fs.mkdirSync(path.join(repo, ".skry"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".skry", "config.json"), JSON.stringify({ version: 1, checks }));
  };

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "skry-trust-"));
    resetDataDirCache();
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
  });
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  it("uses the working tree's allow-list locally", () => {
    writeConfig({ env: { allow: ["DATABASE_URL"] } });
    expect(loadChecksConfig(repo).env_allow).toEqual(["DATABASE_URL"]);
  });

  it("ignores the working tree's allow-list in CI when there is no base", () => {
    writeConfig({ env: { allow: ["DATABASE_URL"] } });
    expect(loadChecksConfig(repo, { ci: {} }).env_allow).toEqual([]);
  });

  it("reads the allow-list from the base commit in CI, not from the PR", () => {
    writeConfig({ env: { allow: ["TEST_SHARD"] } });
    git("add", "-f", ".skry/config.json");
    git("commit", "-qm", "base config");
    const base = git("rev-parse", "HEAD");
    // The pull request tries to widen the allow-list.
    writeConfig({ env: { allow: ["TEST_SHARD", "DATABASE_URL", "AWS_ACCESS_KEY_ID"] } });
    expect(loadChecksConfig(repo, { ci: { baseSha: base } }).env_allow).toEqual(["TEST_SHARD"]);
  });

  it("clamps repository-supplied timeout and concurrency", () => {
    writeConfig({ timeout_ms: 10 ** 12, concurrency: 999 });
    const cfg = loadChecksConfig(repo);
    expect(cfg.timeout_ms).toBe(CHECK_LIMITS.maxTimeoutMs);
    expect(cfg.concurrency).toBe(CHECK_LIMITS.maxConcurrency);
    writeConfig({ timeout_ms: 1 });
    expect(loadChecksConfig(repo).timeout_ms).toBe(CHECK_LIMITS.minTimeoutMs);
  });
});
