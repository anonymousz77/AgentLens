import path from "node:path";
import { describe, expect, it } from "vitest";
import { withToolCachePolicy, type ToolCacheMode } from "./toolCaches";

const scratch = path.resolve("/tmp/skry-scratch");
const isolated: ToolCacheMode = { kind: "isolated", scratch };
const local: ToolCacheMode = { kind: "local", dir: path.resolve("/home/u/.cache/skry/repos/abc/tools"), scratch };
const cwd = path.resolve("/repo");

describe("withToolCachePolicy", () => {
  it("never lets tsc read build info from the checkout", () => {
    const tsc = { cmd: "npx", args: ["tsc", "--noEmit"] };
    expect(withToolCachePolicy(tsc, isolated, cwd).args).toEqual([
      "tsc", "--noEmit", "--incremental", "--tsBuildInfoFile", path.join(scratch, "tsc.tsbuildinfo"),
    ]);
    const localArgs = withToolCachePolicy(tsc, local, cwd).args;
    expect(localArgs.slice(0, 4)).toEqual(["tsc", "--noEmit", "--incremental", "--tsBuildInfoFile"]);
    expect(localArgs[4]?.startsWith(path.join(local.kind === "local" ? local.dir : "", "tsc"))).toBe(true);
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
