import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectProjectSetup, toolManifest, workflowTemplate, type ProjectSetup } from "./scaffold";

const setups: ProjectSetup[] = ["npm", "pnpm", "yarn", "python", "none"];

describe("workflowTemplate (supply-chain safety)", () => {
  it.each(setups)("never resolves skry from the registry at run time (%s)", (setup) => {
    const yml = workflowTemplate(setup);
    expect(yml).not.toMatch(/npx\s+(--yes|-y)\b/);
    expect(yml).not.toMatch(/npx[^\n]*\bskry\b/);
    expect(yml).not.toMatch(/npx[^\n]*\bagentlens\b/);
    expect(yml).not.toMatch(/npm (i|install) [^\n]*skry/);
    expect(yml).toContain("npm ci --prefix .github/skry --ignore-scripts");
    expect(yml).toContain(".github/skry/node_modules/.bin/skry ci --comment");
  });

  it("grants only the permissions the job needs", () => {
    const yml = workflowTemplate("npm");
    expect(yml).toContain("contents: read");
    expect(yml).toContain("pull-requests: write");
    expect(yml).not.toContain("write-all");
    expect(yml).not.toContain("pull_request_target");
  });

  it("uses a Node version that ships node:sqlite", () => {
    expect(workflowTemplate("none")).toContain("node-version: '24'");
  });
});

describe("toolManifest", () => {
  it("pins the exact version, not a range", () => {
    const pkg = JSON.parse(toolManifest("1.2.3")) as { devDependencies: Record<string, string>; private: boolean };
    expect(pkg.devDependencies).toEqual({ skry: "1.2.3" });
    expect(pkg.private).toBe(true);
  });
});

describe("detectProjectSetup", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "skry-scaffold-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it.each([
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["package-lock.json", "npm"],
    ["pyproject.toml", "python"],
    ["requirements.txt", "python"],
  ])("%s → %s", (file, expected) => {
    fs.writeFileSync(path.join(dir, file), "");
    expect(detectProjectSetup(dir)).toBe(expected);
  });

  it("returns none for an empty repo", () => {
    expect(detectProjectSetup(dir)).toBe("none");
  });
});
