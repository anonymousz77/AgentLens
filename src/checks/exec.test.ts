import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildCheckEnv } from "./env";
import { TailBuffer, execCheck } from "./exec";
import { defaultConcurrency, runPool } from "./pool";

const node = process.execPath;
const cwd = os.tmpdir();
const env = buildCheckEnv(process.env).env;
const script = (code: string) => ({ cmd: node, args: ["-e", code] });

describe("buildCheckEnv", () => {
  it("passes toolchain variables and strips credentials", () => {
    const { env: out, stripped } = buildCheckEnv({
      PATH: "/bin",
      HOME: "/home/u",
      NODE_OPTIONS: "--max-old-space-size=4096",
      PYTHONPATH: "src",
      GITHUB_TOKEN: "ghp_x",
      AWS_SECRET_ACCESS_KEY: "y",
      ANTHROPIC_API_KEY: "z",
      NODE_AUTH_TOKEN: "npm-token",
      RANDOM_APP_SETTING: "1",
    });
    expect(out).toEqual({
      PATH: "/bin",
      HOME: "/home/u",
      NODE_OPTIONS: "--max-old-space-size=4096",
      PYTHONPATH: "src",
    });
    expect(stripped).toEqual([
      "ANTHROPIC_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
      "GITHUB_TOKEN",
      "NODE_AUTH_TOKEN",
      "RANDOM_APP_SETTING",
    ]);
  });

  it("keeps explicitly allowed variables, case-insensitively", () => {
    const { env: out } = buildCheckEnv({ DATABASE_URL: "postgres://x", TEST_API_KEY: "k" }, ["database_url", "TEST_API_KEY"]);
    expect(out).toEqual({ DATABASE_URL: "postgres://x", TEST_API_KEY: "k" });
  });
});

describe("execCheck", () => {
  it("captures stdout, stderr and the exit code without a shell", async () => {
    const r = await execCheck(script("console.log('out'); console.error('err'); process.exit(3)"), { cwd, env });
    expect(r.exitCode).toBe(3);
    expect(r.output).toContain("out");
    expect(r.output).toContain("err");
    expect(r.timedOut).toBe(false);
  });

  it("passes arguments literally (no shell interpretation)", async () => {
    const r = await execCheck(
      { cmd: node, args: ["-e", "console.log(process.argv[1])", "a && echo injected; $(whoami) | x"] },
      { cwd, env }
    );
    expect(r.output.trim()).toBe("a && echo injected; $(whoami) | x");
  });

  it("does not expose stripped secrets to the child", async () => {
    const { env: scrubbed } = buildCheckEnv({ ...process.env, SKRY_TEST_SECRET_TOKEN: "leak" });
    const r = await execCheck(script("console.log(process.env.SKRY_TEST_SECRET_TOKEN ?? 'absent')"), {
      cwd,
      env: scrubbed,
    });
    expect(r.output.trim()).toBe("absent");
  });

  it("times out and kills the whole process tree", async () => {
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "skry-exec-")), "grandchild-alive");
    // The child spawns a grandchild that would write a marker after 3s.
    const grandchild = `setTimeout(() => require("fs").writeFileSync(${JSON.stringify(marker)}, "x"), 3000)`;
    const code = `
      const { spawn } = require("node:child_process");
      spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "ignore" });
      setInterval(() => {}, 1000);`;
    const r = await execCheck(script(code), { cwd, env, timeoutMs: 800, killGraceMs: 200 });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).not.toBe(0);
    expect(r.output).toContain("timed out after 800 ms");
    await new Promise((res) => setTimeout(res, 3500));
    expect(fs.existsSync(marker)).toBe(false);
  }, 10_000);

  it("stops when the signal aborts", async () => {
    const ac = new AbortController();
    const p = execCheck(script("setInterval(() => {}, 1000)"), { cwd, env, signal: ac.signal, killGraceMs: 100 });
    setTimeout(() => ac.abort(), 200);
    const r = await p;
    expect(r.aborted).toBe(true);
    expect(r.runtime_ms).toBeLessThan(5_000);
  }, 10_000);

  it("returns immediately when already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await execCheck(script("console.log('never')"), { cwd, env, signal: ac.signal });
    expect(r.aborted).toBe(true);
    expect(r.output).toBe("");
  });

  it("keeps only the tail of oversized output", async () => {
    const r = await execCheck(
      script("for (let i = 0; i < 2000; i++) console.log('line ' + i); console.log('SUMMARY 5 passed')"),
      { cwd, env, maxOutputBytes: 200 }
    );
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(r.output)).toBeLessThanOrEqual(200);
    expect(r.output).toContain("SUMMARY 5 passed");
  });

  it("reports a missing executable instead of throwing", async () => {
    const r = await execCheck({ cmd: "skry-definitely-missing-binary", args: [] }, { cwd, env });
    expect(r.exitCode).not.toBe(0);
  });
});

describe("TailBuffer", () => {
  it("drops from the front across chunk boundaries", () => {
    const b = new TailBuffer(5);
    b.push(Buffer.from("abc"));
    b.push(Buffer.from("defg"));
    expect(b.toString()).toBe("cdefg");
    expect(b.truncated).toBe(true);
  });
});

describe("runPool", () => {
  it("respects the concurrency limit and preserves order", async () => {
    let running = 0;
    let peak = 0;
    const tasks = [30, 10, 20, 5, 15].map((ms, i) => async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, ms));
      running--;
      return i;
    });
    expect(await runPool(tasks, { concurrency: 2 })).toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(2);
  });

  it("skips tasks that have not started after abort", async () => {
    const ac = new AbortController();
    const started: number[] = [];
    const tasks = [0, 1, 2, 3].map((i) => async () => {
      started.push(i);
      if (i === 0) ac.abort();
      return i;
    });
    const out = await runPool(tasks, { concurrency: 1, signal: ac.signal });
    expect(started).toEqual([0]);
    expect(out).toEqual([0, undefined, undefined, undefined]);
  });

  it("defaultConcurrency leaves a core free and caps at 3", () => {
    expect(defaultConcurrency(1)).toBe(1);
    expect(defaultConcurrency(2)).toBe(1);
    expect(defaultConcurrency(4)).toBe(3);
    expect(defaultConcurrency(16)).toBe(3);
  });
});
