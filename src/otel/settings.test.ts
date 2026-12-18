import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findConflicts, installOtel, otelEnvBlock, otelStatus, OtelConflictError, uninstallOtel, type OtelContext } from "./settings";

let tmp: string;
let ctx: OtelContext;
let userFile: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skry-otel-settings-")));
  const repoRoot = path.join(tmp, "repo");
  fs.mkdirSync(path.join(repoRoot, ".claude"), { recursive: true });
  ctx = {
    repoRoot,
    home: path.join(tmp, "home"),
    env: { CLAUDE_CONFIG_DIR: path.join(tmp, "claude"), SKRY_CONFIG_DIR: path.join(tmp, "skry"), PATH: process.env["PATH"] ?? "" },
    managedDir: path.join(tmp, "managed"),
  };
  userFile = path.join(tmp, "claude", "settings.json");
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const write = (file: string, value: unknown, raw?: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, raw ?? JSON.stringify(value, null, 2) + "\n");
};

describe("skry hooks install --otel", () => {
  it("writes the telemetry block into user settings, where Claude Code reads it", () => {
    const r = installOtel(ctx);
    expect(r).toEqual({ file: userFile, changed: true, endpoint: "http://127.0.0.1:14318" });
    expect(JSON.parse(fs.readFileSync(userFile, "utf8"))).toEqual({ env: otelEnvBlock() });
    expect(otelStatus(ctx)).toEqual({ file: userFile, endpoint: "http://127.0.0.1:14318", port: 14318 });
    // Not in the repository's own settings: Claude Code ignores these variables there.
    expect(fs.existsSync(path.join(ctx.repoRoot, ".claude", "settings.local.json"))).toBe(false);
  });

  it("is idempotent, also when Claude Code passes Skry's own values in the environment", () => {
    installOtel(ctx);
    const before = fs.readFileSync(userFile, "utf8");
    expect(installOtel({ ...ctx, env: { ...ctx.env, ...otelEnvBlock() } }).changed).toBe(false);
    expect(fs.readFileSync(userFile, "utf8")).toBe(before);
  });

  it("moves its own endpoint to another port", () => {
    installOtel(ctx);
    expect(installOtel(ctx, 15000).endpoint).toBe("http://127.0.0.1:15000");
    expect(otelStatus(ctx).port).toBe(15000);
  });

  it("refuses, naming variables but never values, when anyone else configured telemetry", () => {
    const cases: Array<[string, () => void]> = [
      ["environment", () => (ctx.env = { ...ctx.env, OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.secret.example:4318" })],
      [userFile, () => write(userFile, { env: { OTEL_RESOURCE_ATTRIBUTES: "team=secret" } })],
      [path.join(ctx.repoRoot, ".claude", "settings.json"), () => write(path.join(ctx.repoRoot, ".claude", "settings.json"), { env: { OTEL_LOGS_EXPORTER: "none" } })],
      [path.join(ctx.repoRoot, ".claude", "settings.local.json"), () => write(path.join(ctx.repoRoot, ".claude", "settings.local.json"), { env: { CLAUDE_CODE_ENABLE_TELEMETRY: "1" } })],
      [path.join(tmp, "managed", "managed-settings.json"), () => write(path.join(tmp, "managed", "managed-settings.json"), { env: { OTEL_METRICS_EXPORTER: "otlp" } })],
      [path.join(tmp, "managed", "managed-settings.d", "10-otel.json"), () => write(path.join(tmp, "managed", "managed-settings.d", "10-otel.json"), { env: { OTEL_EXPORTER_OTLP_HEADERS: "Authorization=secret" } })],
    ];
    for (const [where, arrange] of cases) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(path.join(ctx.repoRoot, ".claude"), { recursive: true });
      ctx.env = { CLAUDE_CONFIG_DIR: path.join(tmp, "claude"), SKRY_CONFIG_DIR: path.join(tmp, "skry") };
      arrange();
      const userBefore = fs.existsSync(userFile) ? fs.readFileSync(userFile, "utf8") : null;
      let err: unknown;
      try {
        installOtel(ctx);
      } catch (e) {
        err = e;
      }
      expect(err, where).toBeInstanceOf(OtelConflictError);
      expect((err as OtelConflictError).conflicts.map((c) => c.where)).toEqual([where]);
      expect((err as Error).message).not.toContain("secret");
      expect(fs.existsSync(userFile) ? fs.readFileSync(userFile, "utf8") : null).toBe(userBefore);
    }
  });

  it("ignores settings files it cannot read and variables that are not telemetry", () => {
    write(path.join(ctx.repoRoot, ".claude", "settings.json"), null, "{ not json");
    ctx.env = { ...ctx.env, OTELLO: "x", ANTHROPIC_MODEL: "y" };
    expect(findConflicts(ctx)).toEqual([]);
  });

  it("uninstall returns the user settings to their exact bytes", () => {
    const original = '{\r\n\t"model": "opus",\r\n\t"env": {\r\n\t\t"FOO": "1"\r\n\t}\r\n}\r\n';
    write(userFile, null, original);
    installOtel(ctx);
    const doc = JSON.parse(fs.readFileSync(userFile, "utf8"));
    expect(doc.env).toEqual({ FOO: "1", ...otelEnvBlock() });
    expect(uninstallOtel(ctx)).toEqual({ file: userFile, removed: 5 });
    expect(fs.readFileSync(userFile, "utf8")).toBe(original);
    expect(otelStatus(ctx)).toEqual({ file: null, endpoint: null, port: null });
    expect(uninstallOtel(ctx)).toEqual({ file: null, removed: 0 });
  });

  it("uninstall removes the env object it created, and leaves values someone changed", () => {
    write(userFile, { model: "opus" });
    installOtel(ctx);
    const doc = JSON.parse(fs.readFileSync(userFile, "utf8"));
    doc.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:9999";
    write(userFile, doc);
    expect(otelStatus(ctx).endpoint).toBeNull();
    expect(uninstallOtel(ctx).removed).toBe(4);
    expect(JSON.parse(fs.readFileSync(userFile, "utf8"))).toEqual({ model: "opus", env: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9999" } });

    write(userFile, { model: "opus" });
    installOtel(ctx);
    uninstallOtel(ctx);
    expect(JSON.parse(fs.readFileSync(userFile, "utf8"))).toEqual({ model: "opus" });
  });

  it("refuses an env value that is not an object and changes nothing", () => {
    write(userFile, { env: "nope" });
    expect(() => installOtel(ctx)).toThrow(/"env" is not an object/);
    expect(JSON.parse(fs.readFileSync(userFile, "utf8"))).toEqual({ env: "nope" });
  });
});
