import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runCommand } from "./run";

vi.setConfig({ testTimeout: 60_000 });

const printPythonPath = { cmd: process.execPath, args: ["-e", "process.stdout.write(process.env.PYTHONPATH ?? '<unset>')"] };
const cfg = { timeout_ms: 30_000, env_allow: [] };

describe("runCommand", () => {
  it("puts worktree import roots ahead of any inherited PYTHONPATH", async () => {
    const before = process.env["PYTHONPATH"];
    process.env["PYTHONPATH"] = path.join(os.tmpdir(), "inherited");
    try {
      const roots = [path.join(os.tmpdir(), "wt", "src"), path.join(os.tmpdir(), "wt", "lib")];
      const r = await runCommand(printPythonPath, os.tmpdir(), cfg, undefined, undefined, { pythonPath: roots });
      expect(r.output).toBe([...roots, path.join(os.tmpdir(), "inherited")].join(path.delimiter));
    } finally {
      if (before === undefined) delete process.env["PYTHONPATH"];
      else process.env["PYTHONPATH"] = before;
    }
  });

  it("leaves PYTHONPATH alone outside worktrees", async () => {
    const before = process.env["PYTHONPATH"];
    delete process.env["PYTHONPATH"];
    try {
      const r = await runCommand(printPythonPath, os.tmpdir(), cfg);
      expect(r.output).toBe("<unset>");
    } finally {
      if (before !== undefined) process.env["PYTHONPATH"] = before;
    }
  });
});
