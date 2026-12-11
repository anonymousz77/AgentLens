import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectProjectSetup, toolManifest, workflowTemplate, type ProjectSetup } from "./scaffold";

const setups: ProjectSetup[] = ["npm", "pnpm", "pnpm-pinned", "yarn-classic", "yarn-berry", "python", "none"];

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

describe("workflowTemplate install steps", () => {
  it("gives pnpm an explicit version only when package.json does not pin one", () => {
    expect(workflowTemplate("pnpm")).toContain("version: 10");
    expect(workflowTemplate("pnpm-pinned")).not.toContain("version: 10");
  });

  it("uses the right frozen-lockfile flag per Yarn generation", () => {
    expect(workflowTemplate("yarn-classic")).toContain("yarn install --frozen-lockfile");
    expect(workflowTemplate("yarn-classic")).not.toContain("--immutable");
    expect(workflowTemplate("yarn-berry")).toContain("yarn install --immutable");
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
    ["package-lock.json", "npm"],
    ["pyproject.toml", "python"],
    ["requirements.txt", "python"],
  ])("%s → %s", (file, expected) => {
    fs.writeFileSync(path.join(dir, file), "");
    expect(detectProjectSetup(dir)).toBe(expected);
  });

  it("uses the packageManager field for pnpm when present", () => {
    fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), "");
    fs.writeFileSync(path.join(dir, "package.json"), '{"packageManager":"pnpm@9.15.0"}');
    expect(detectProjectSetup(dir)).toBe("pnpm-pinned");
  });

  it("distinguishes Yarn Classic from Yarn Berry lockfiles", () => {
    fs.writeFileSync(path.join(dir, "yarn.lock"), '# yarn lockfile v1\n\nlodash@^4:\n  version "4.17.21"\n');
    expect(detectProjectSetup(dir)).toBe("yarn-classic");
    fs.writeFileSync(path.join(dir, "yarn.lock"), "__metadata:\n  version: 8\n");
    expect(detectProjectSetup(dir)).toBe("yarn-berry");
  });

  it("returns none for an empty repo", () => {
    expect(detectProjectSetup(dir)).toBe("none");
  });
});
