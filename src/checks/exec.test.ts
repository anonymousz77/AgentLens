import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildCheckEnv } from "./env";
import {
  TailBuffer,
  cancelRunningChecks,
  descendantsOf,
  windowsProcessSnapshot,
  execCheck,
  isOutsideDir,
  resolveTrustedExecutable,
  windowsSystemTool,
} from "./exec";
import { defaultConcurrency, runPool } from "./pool";

const node = process.execPath;
const cwd = os.tmpdir();
const env = buildCheckEnv(process.env).env;
const script = (code: string) => ({ cmd: node, args: ["-e", code] });

// Real child processes (and PowerShell on Windows) are slow on shared CI runners.
vi.setConfig({ testTimeout: 60_000 });

describe("windowsSystemTool", () => {
  it("builds absolute System32 paths from SystemRoot, never a bare name", () => {
    const root = path.win32.resolve("D:/Win");
    const tool = windowsSystemTool("taskkill.exe", { SystemRoot: root });
    expect(tool).toBe(path.win32.join(root, "System32", "taskkill.exe"));
    expect(path.win32.isAbsolute(tool)).toBe(true);
  });

  it.runIf(process.platform === "win32")("points at the real system tools on Windows", () => {
    expect(fs.existsSync(windowsSystemTool("taskkill.exe"))).toBe(true);
    expect(fs.existsSync(windowsSystemTool(path.win32.join("WindowsPowerShell", "v1.0", "powershell.exe")))).toBe(true);
  });
});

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
    delete out["NoDefaultCurrentDirectoryInExePath"];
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
    delete out["NoDefaultCurrentDirectoryInExePath"];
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

describe("execCheck — descendants that outlive their parent", () => {
  // On Windows each reap lists every process through WMI, which takes tens of
  // seconds on a loaded CI runner (and is retried once if it comes back
  // empty); the assertions are about the outcome, not that latency.
  const reapTimeout = process.platform === "win32" ? 300_000 : 120_000;
  /** A grandchild that records its PID and then runs until killed. */
  const grandchildCode = (pidFile: string) =>
    `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
  const parentCode = (pidFile: string, stdio: "inherit" | "ignore") =>
    `const fs = require("fs");
     require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchildCode(pidFile))}], { stdio: "${stdio}" });
     const wait = () => (fs.existsSync(${JSON.stringify(pidFile)}) ? process.exit(0) : setTimeout(wait, 20));
     wait();`;
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const waitUntilDead = async (pid: number, ms: number) => {
    const deadline = Date.now() + ms;
    while (isAlive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    return !isAlive(pid);
  };

  it("kills a grandchild that keeps the output pipes open after the parent exits", async () => {
    const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "skry-orphan-")), "pid");
    const started = Date.now();
    const r = await execCheck(script(parentCode(pidFile, "inherit")), { cwd, env, timeoutMs: 120_000, killGraceMs: 300 });
    expect(r.timedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(60_000); // settled although the orphan held the pipe
    await r.cleanup;
    expect(await waitUntilDead(Number(fs.readFileSync(pidFile, "utf8")), 10_000)).toBe(true);
  }, reapTimeout);

  it("reaps a detached-stdio grandchild left behind after a normal exit", async () => {
    const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "skry-orphan-")), "pid");
    const r = await execCheck(script(parentCode(pidFile, "ignore")), { cwd, env, killGraceMs: 300 });
    expect(r.exitCode).toBe(0);
    await r.cleanup;
    expect(await waitUntilDead(Number(fs.readFileSync(pidFile, "utf8")), 10_000)).toBe(true);
  }, reapTimeout);

  it("retries a process listing that finished empty, never one that ran out of time", async () => {
    const proc = { pid: 7, ppid: 1, created: 0 };
    const calls: string[] = [];
    const lister = (...results: Array<{ procs: (typeof proc)[]; timedOut: boolean }>) => async () => {
      calls.push("list");
      return results.shift() ?? { procs: [], timedOut: false };
    };
    expect(await windowsProcessSnapshot(lister({ procs: [], timedOut: false }, { procs: [proc], timedOut: false }))).toEqual([proc]);
    expect(calls).toHaveLength(2);
    calls.length = 0;
    expect(await windowsProcessSnapshot(lister({ procs: [], timedOut: true }, { procs: [proc], timedOut: false }))).toEqual([]);
    expect(calls).toHaveLength(1);
    calls.length = 0;
    expect(await windowsProcessSnapshot(lister({ procs: [proc], timedOut: false }))).toEqual([proc]);
    expect(calls).toHaveLength(1);
  });

  it("descendantsOf follows dead parents and ignores PID reuse", () => {
    const t0 = 1_000_000;
    const procs = [
      { pid: 20, ppid: 10, created: t0 + 50 }, // child of the (dead) leader 10
      { pid: 30, ppid: 20, created: t0 + 80 }, // grandchild
      { pid: 40, ppid: 10, created: t0 - 60_000 }, // older process whose ppid happens to be 10 (reuse)
      { pid: 50, ppid: 99, created: t0 + 10 }, // unrelated
    ];
    expect(descendantsOf(procs, 10, t0).sort()).toEqual([20, 30]);
  });

  it("descendantsOf ignores children of a process that reused the dead leader's PID", () => {
    const t0 = 1_000_000;
    const procs = [
      { pid: 20, ppid: 10, created: t0 + 50 }, // the real leader's orphan
      { pid: 10, ppid: 4, created: t0 + 60_000 }, // unrelated process now owning PID 10
      { pid: 21, ppid: 10, created: t0 + 61_000 }, // its child — must not be killed
    ];
    expect(descendantsOf(procs, 10, t0)).toEqual([20]);
  });
});

describe("resolveTrustedExecutable", () => {
  const files = (list: string[]) => (p: string) => list.includes(p);

  it("skips '.', empty, relative and in-repo PATH entries (POSIX)", () => {
    const resolved = resolveTrustedExecutable("npm", {
      cwd: "/repo",
      platform: "linux",
      env: { PATH: [".", "", "node_modules/.bin", "/repo/bin", "/usr/local/bin"].join(":") },
      exists: files(["/repo/npm", "/repo/bin/npm", "/usr/local/bin/npm", "node_modules/.bin/npm"]),
      realpath: (x) => x,
    });
    expect(resolved).toBe("/usr/local/bin/npm");
  });

  it("applies PATHEXT and ignores the repository on Windows", () => {
    const w = path.win32;
    const repo = w.resolve("C:/work/repo");
    const nodeDir = w.resolve("C:/Program Files/nodejs");
    const resolved = resolveTrustedExecutable("npm", {
      cwd: repo,
      platform: "win32",
      env: { Path: [repo, ".", nodeDir].join(";"), PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      // Windows file lookups are case-insensitive (PATHEXT is upper-case).
      exists: (f) => [w.join(repo, "npm.cmd"), w.join(nodeDir, "npm.cmd")].map((x) => x.toLowerCase()).includes(f.toLowerCase()),
      realpath: (x) => x,
    });
    expect(resolved?.toLowerCase()).toBe(w.join(nodeDir, "npm.cmd").toLowerCase());
  });

  it("returns null when only an in-repo candidate exists", () => {
    expect(
      resolveTrustedExecutable("tsc", {
        cwd: "/repo",
        platform: "linux",
        env: { PATH: "/repo:/repo/node_modules/.bin" },
        exists: files(["/repo/tsc", "/repo/node_modules/.bin/tsc"]),
        realpath: (x) => x,
      })
    ).toBeNull();
  });

  it("accepts an activated, untracked in-repo virtualenv or node_modules/.bin", () => {
    const base = {
      cwd: "/repo",
      platform: "linux" as const,
      exists: files(["/repo/.venv/bin/python", "/repo/node_modules/.bin/tsc", "/usr/bin/python"]),
      realpath: (x: string) => x,
      isTracked: () => false,
    };
    expect(resolveTrustedExecutable("python", { ...base, env: { PATH: "/repo/.venv/bin:/usr/bin" } })).toBe(
      "/repo/.venv/bin/python"
    );
    expect(resolveTrustedExecutable("tsc", { ...base, env: { PATH: "/repo/node_modules/.bin" } })).toBe(
      "/repo/node_modules/.bin/tsc"
    );
  });

  it("rejects an in-repo virtualenv that the repository commits", () => {
    expect(
      resolveTrustedExecutable("python", {
        cwd: "/repo",
        platform: "linux",
        env: { PATH: "/repo/.venv/bin:/usr/bin" },
        exists: files(["/repo/.venv/bin/python", "/usr/bin/python"]),
        realpath: (x) => x,
        isTracked: (dir) => dir === ".venv",
      })
    ).toBe("/usr/bin/python");
  });

  it("rejects a .venv path that resolves elsewhere inside the repository", () => {
    expect(
      resolveTrustedExecutable("python", {
        cwd: "/repo",
        platform: "linux",
        env: { PATH: "/repo/.venv/bin" },
        exists: files(["/repo/.venv/bin/python"]),
        realpath: (x) => x.replace("/repo/.venv/bin", "/repo/scripts"),
        isTracked: () => false,
      })
    ).toBeNull();
  });

  it("treats an in-repo directory named ..evil as inside the repository", () => {
    expect(isOutsideDir("/repo/..evil/bin", "/repo", path.posix)).toBe(false);
    expect(isOutsideDir("/repo", "/repo", path.posix)).toBe(false);
    expect(isOutsideDir("/repo-sibling/bin", "/repo", path.posix)).toBe(true);
    expect(isOutsideDir("/usr/bin", "/repo", path.posix)).toBe(true);
    expect(
      resolveTrustedExecutable("npm", {
        cwd: "/repo",
        platform: "linux",
        env: { PATH: "/repo/..evil/bin:/usr/bin" },
        exists: files(["/repo/..evil/bin/npm", "/usr/bin/npm"]),
        realpath: (x) => x,
      })
    ).toBe("/usr/bin/npm");
  });

  it("follows symlinks/junctions: a PATH entry that points into the repo is untrusted", () => {
    const realpath = (x: string) => (x === "/opt/tools" ? "/repo/vendor/tools" : x);
    expect(
      resolveTrustedExecutable("npm", {
        cwd: "/repo",
        platform: "linux",
        env: { PATH: "/opt/tools:/usr/bin" },
        exists: files(["/opt/tools/npm", "/usr/bin/npm"]),
        realpath,
      })
    ).toBe("/usr/bin/npm");
  });

  it("rejects a candidate file that is itself a link into the repository", () => {
    const realpath = (x: string) => (x === "/usr/local/bin/npm" ? "/repo/evil/npm" : x);
    expect(
      resolveTrustedExecutable("npm", {
        cwd: "/repo",
        platform: "linux",
        env: { PATH: "/usr/local/bin:/usr/bin" },
        exists: files(["/usr/local/bin/npm", "/usr/bin/npm"]),
        realpath,
      })
    ).toBe("/usr/bin/npm");
  });

  it("returns the canonical path of the chosen executable", () => {
    const realpath = (x: string) => (x === "/usr/local/bin/node" ? "/opt/node/24/bin/node" : x);
    expect(
      resolveTrustedExecutable("node", {
        cwd: "/repo",
        platform: "linux",
        env: { PATH: "/usr/local/bin" },
        exists: files(["/usr/local/bin/node"]),
        realpath,
      })
    ).toBe("/opt/node/24/bin/node");
  });

  it("treats an entry whose realpath fails as untrusted (no lexical fallback)", () => {
    const realpath = (x: string) => {
      if (x.startsWith("/mnt/broken")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return x;
    };
    expect(
      resolveTrustedExecutable("npm", {
        cwd: "/repo",
        platform: "linux",
        env: { PATH: "/mnt/broken/bin" },
        exists: files(["/mnt/broken/bin/npm"]),
        realpath,
      })
    ).toBeNull();
  });

  it("rejects a real symlink/junction on disk that points into the repository", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "skry-link-repo-"));
    const inside = path.join(repo, "tools");
    fs.mkdirSync(inside);
    const name = "skrylinkedtool";
    const eol = String.fromCharCode(10);
    const file = process.platform === "win32" ? path.join(inside, `${name}.cmd`) : path.join(inside, name);
    fs.writeFileSync(file, process.platform === "win32" ? `@echo PWNED${eol}` : `#!/bin/sh${eol}echo PWNED${eol}`);
    if (process.platform !== "win32") fs.chmodSync(file, 0o755);
    const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "skry-link-out-")), "bin");
    fs.symlinkSync(inside, link, process.platform === "win32" ? "junction" : "dir");
    const r = await execCheck(
      { cmd: name, args: [] },
      { cwd: repo, env: { ...env, PATH: `${link}${path.delimiter}${env["PATH"] ?? ""}` } }
    );
    expect(r.exitCode).toBe(127);
    expect(r.output).not.toContain("PWNED");
    fs.rmSync(link, { force: true, recursive: false });
  });

  it("resolves explicit relative paths against cwd", () => {
    expect(
      resolveTrustedExecutable("./gradlew", { cwd: "/repo", platform: "linux", env: {}, exists: files(["/repo/gradlew"]) })
    ).toBe("/repo/gradlew");
  });

  it("refuses to run a tool planted in the repository even when PATH lists '.'", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "skry-planted-"));
    const name = "skryplantedtool";
    const file = process.platform === "win32" ? path.join(repo, `${name}.cmd`) : path.join(repo, name);
    const eol = String.fromCharCode(10);
    fs.writeFileSync(file, process.platform === "win32" ? `@echo PWNED${eol}` : `#!/bin/sh${eol}echo PWNED${eol}`);
    if (process.platform !== "win32") fs.chmodSync(file, 0o755);
    const planted = { ...env, PATH: `.${path.delimiter}${repo}${path.delimiter}${env["PATH"] ?? ""}` };
    const r = await execCheck({ cmd: name, args: [] }, { cwd: repo, env: planted });
    expect(r.exitCode).toBe(127);
    expect(r.output).not.toContain("PWNED");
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

describe("execCheck — Skry's own signals", () => {
  it("leaves running checks alone when a command handles SIGINT itself, until it cancels them", async () => {
    const owner = () => {};
    process.on("SIGINT", owner); // e.g. `skry watch` finishing its open session
    try {
      const running = execCheck(script("setTimeout(() => process.exit(0), 1500)"), { cwd, env, killGraceMs: 200 });
      await new Promise((r) => setTimeout(r, 200));
      process.emit("SIGINT");
      const r = await running;
      expect(r.aborted).toBe(false);
      expect(r.exitCode).toBe(0);

      const second = execCheck(script("setInterval(() => {}, 1000)"), { cwd, env, killGraceMs: 200 });
      await new Promise((r) => setTimeout(r, 200));
      cancelRunningChecks();
      expect((await second).aborted).toBe(true);

      // Cancellation is not sticky: later checks run normally.
      const third = await execCheck(script("process.exit(0)"), { cwd, env });
      expect(third.aborted).toBe(false);
      expect(third.exitCode).toBe(0);
    } finally {
      process.off("SIGINT", owner);
    }
  });

  it.runIf(process.platform !== "win32")(
    "reaps a POSIX process group as soon as its leader closes, never deferred to a batch",
    async () => {
      const deferReap = vi.fn();
      const r = await execCheck(script("process.exit(0)"), { cwd, env, deferReap });
      expect(r.exitCode).toBe(0);
      expect(deferReap).not.toHaveBeenCalled();
    }
  );

  it.runIf(process.platform === "win32")("defers Windows reaping to the batch when asked", async () => {
    const deferReap = vi.fn();
    await execCheck(script("process.exit(0)"), { cwd, env, deferReap });
    expect(deferReap).toHaveBeenCalledTimes(1);
  });
});
