import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });

const entry = path.resolve(__dirname, "index.ts");
const tsx = path.resolve(__dirname, "..", "node_modules", "tsx", "dist", "cli.mjs");
const help = (...args: string[]) =>
  spawnSync(process.execPath, [tsx, entry, ...args, "--help"], { encoding: "utf8", windowsHide: true }).stdout;

describe("command help", () => {
  it("shows each default once", () => {
    const text = help("compare");
    expect(text).toMatch(/--metric <m>\s+score or cost \(default: "score"\)/);
    expect(text.match(/default/g)).toHaveLength(1);
  });

  it("says where a session id may be a prefix", () => {
    for (const cmd of ["score", "bisect", "judge"]) expect(help(cmd)).toMatch(/unique prefix of 4\+\s+characters/);
  });
});
