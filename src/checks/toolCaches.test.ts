import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { installedTypescriptMajor, pytestCacheDisabled, withToolCachePolicy, type ToolCacheMode } from "./toolCaches";

const scratch = path.resolve("/tmp/skry-scratch");
const isolated: ToolCacheMode = { kind: "isolated", scratch };
const local: ToolCacheMode = { kind: "local", dir: path.resolve("/home/u/.cache/skry/repos/abc/tools"), scratch };
const cwd = path.resolve("/repo");

describe("withToolCachePolicy", () => {
  it("never lets tsc read build info from the checkout", () => {
    const tsc = { cmd: "npx", args: ["tsc", "--noEmit"] };
    expect(withToolCachePolicy(tsc, isolated, cwd, { typescriptMajor: 5 }).args).toEqual([
      "tsc", "--noEmit", "--incremental", "--tsBuildInfoFile", path.join(scratch, "tsc.tsbuildinfo"),
    ]);
    const localArgs = withToolCachePolicy(tsc, local, cwd, { typescriptMajor: 5 }).args;
    expect(localArgs.slice(0, 4)).toEqual(["tsc", "--noEmit", "--incremental", "--tsBuildInfoFile"]);
    expect(localArgs[4]?.startsWith(path.join(local.kind === "local" ? local.dir : "", "tsc"))).toBe(true);
  });

  it("leaves tsc alone where --incremental cannot be combined with --noEmit (TypeScript < 4) or tsc is not installed", () => {
    const tsc = { cmd: "npx", args: ["tsc", "--noEmit"] };
    expect(withToolCachePolicy(tsc, isolated, cwd, { typescriptMajor: 3 })).toEqual(tsc);
    expect(withToolCachePolicy(tsc, local, cwd, { typescriptMajor: null })).toEqual(tsc);
  });

  it("finds the TypeScript version npx would run, up the directory tree", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "skry-ts-"));
    try {
      const pkg = path.join(root, "packages", "a");
      fs.mkdirSync(pkg, { recursive: true });
      expect(installedTypescriptMajor(pkg)).toBeNull();
      fs.mkdirSync(path.join(root, "node_modules", "typescript"), { recursive: true });
      fs.writeFileSync(path.join(root, "node_modules", "typescript", "package.json"), JSON.stringify({ version: "3.9.10" }));
      expect(installedTypescriptMajor(pkg)).toBe(3);
      fs.mkdirSync(path.join(pkg, "node_modules", "typescript"), { recursive: true });
      fs.writeFileSync(path.join(pkg, "node_modules", "typescript", "package.json"), JSON.stringify({ version: "5.7.2" }));
      expect(installedTypescriptMajor(pkg)).toBe(5);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves pytest alone when its cache plugin is switched off (no cache to redirect; --strict-config would reject it)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "skry-pytest-"));
    try {
      const pytest = { cmd: "python", args: ["-m", "pytest"] };
      expect(pytestCacheDisabled(pytest, root, {})).toBe(false);
      expect(pytestCacheDisabled({ ...pytest, args: [...pytest.args, "-p", "no:cacheprovider"] }, root, {})).toBe(true);
      expect(pytestCacheDisabled(pytest, root, { PYTEST_ADDOPTS: "-p no:cacheprovider" })).toBe(true);
      fs.writeFileSync(path.join(root, "pyproject.toml"), '[tool.pytest.ini_options]\naddopts = "-p no:cacheprovider --strict-config"\n');
      expect(pytestCacheDisabled(pytest, root, {})).toBe(true);
      expect(withToolCachePolicy(pytest, isolated, root)).toEqual(pytest);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("switches off or relocates Python tool caches", () => {
    const ruff = { cmd: "python", args: ["-m", "ruff", "check", "."] };
    const mypy = { cmd: "python", args: ["-m", "mypy", "."] };
    const pytest = { cmd: "python", args: ["-m", "pytest"] };
    expect(withToolCachePolicy(ruff, isolated, cwd).args).toEqual(["-m", "ruff", "check", ".", "--no-cache"]);
    expect(withToolCachePolicy(mypy, isolated, cwd).args).toEqual([
      "-m", "mypy", ".", "--no-incremental", "--cache-dir", path.join(scratch, "mypy"),
    ]);
    expect(withToolCachePolicy(pytest, isolated, cwd).args).toEqual(["-m", "pytest", "-o", `cache_dir=${path.join(scratch, "pytest")}`]);
    expect(withToolCachePolicy(pytest, local, cwd).args).toEqual(["-m", "pytest", "-o", `cache_dir=${path.join(scratch, "pytest")}`]);
    expect(withToolCachePolicy(ruff, local, cwd).args.slice(-2)[0]).toBe("--cache-dir");
  });

  it("disables jest's transform cache in isolation", () => {
    expect(withToolCachePolicy({ cmd: "npx", args: ["jest"] }, isolated, cwd).args).toEqual(["jest", "--no-cache"]);
  });

  it("leaves repository-defined scripts and cache-free tools alone", () => {
    for (const spec of [
      { cmd: "npm", args: ["test"] },
      { cmd: "npx", args: ["vitest", "run"] },
      { cmd: "npx", args: ["eslint", "."] },
    ]) {
      expect(withToolCachePolicy(spec, isolated, cwd)).toEqual(spec);
    }
  });
});
