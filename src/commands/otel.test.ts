import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { otelEnvBlock } from "../otel/settings";
import { runHooksInstall, runHooksStatus, runHooksUninstall } from "./hooks";
import { parsePort, settingsBlock } from "./otel";

describe("skry otel serve options", () => {
  it("takes a port from 1 to 65535 and defaults to 14318", () => {
    expect(parsePort(undefined)).toBe(14318);
    expect(parsePort("4318")).toBe(4318);
    for (const bad of ["0", "65536", "-1", "12ab", "", "1e3"]) expect(() => parsePort(bad)).toThrow(/--port/);
  });

  it("prints the settings block for the port it listens on", () => {
    expect(JSON.parse(settingsBlock(15000))).toEqual({ env: otelEnvBlock(15000) });
  });
});

describe("skry hooks install --otel", () => {
  let tmp: string;
  let repo: string;
  const saved = { ...process.env };
  let out: string[];

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skry-hooks-otel-")));
    repo = path.join(tmp, "repo");
    fs.mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo, windowsHide: true });
    for (const k of Object.keys(process.env)) if (k.startsWith("OTEL_") || k === "CLAUDE_CODE_ENABLE_TELEMETRY") delete process.env[k];
    process.env["CLAUDE_CONFIG_DIR"] = path.join(tmp, "claude");
    out = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...saved };
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("installs the hooks in local scope and the telemetry block in user settings, and removes both", () => {
    runHooksInstall(repo, { otel: true, otelPort: "14400", json: true });
    const result = JSON.parse(out.join("\n"));
    expect(result.otel).toEqual({ file: path.join(tmp, "claude", "settings.json"), changed: true, endpoint: "http://127.0.0.1:14400" });
    expect(JSON.parse(fs.readFileSync(path.join(tmp, "claude", "settings.json"), "utf8")).env).toEqual(otelEnvBlock(14400));
    expect(fs.readFileSync(path.join(repo, ".claude", "settings.local.json"), "utf8")).not.toContain("OTEL_");

    out = [];
    runHooksStatus(repo, { json: true });
    expect(JSON.parse(out.join("\n")).otel.port).toBe(14400);

    out = [];
    runHooksUninstall(repo, { otel: true, json: true });
    expect(JSON.parse(out.join("\n")).otel.removed).toBe(5);
    expect(JSON.parse(fs.readFileSync(path.join(tmp, "claude", "settings.json"), "utf8"))).toEqual({});
  });

  it("writes nothing at all when telemetry is already configured", () => {
    process.env["OTEL_EXPORTER_OTLP_ENDPOINT"] = "https://collector.example:4318";
    expect(() => runHooksInstall(repo, { otel: true })).toThrow(/OTEL_EXPORTER_OTLP_ENDPOINT in environment/);
    expect(fs.existsSync(path.join(repo, ".claude", "settings.local.json"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, "claude", "settings.json"))).toBe(false);
  });

  it("rejects --otel for Cursor and a bad --otel-port", () => {
    expect(() => runHooksInstall(repo, { agent: "cursor", scope: "project", otel: true })).toThrow(/Claude Code/);
    expect(() => runHooksInstall(repo, { otel: true, otelPort: "70000" })).toThrow(/--otel-port/);
  });
});
