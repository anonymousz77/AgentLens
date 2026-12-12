/**
 * Runs one check command as a child process (ADR-0005): no shell, scrubbed
 * environment, executable resolved from trusted PATH entries only, timeout,
 * AbortSignal cancellation, whole-process-tree termination (including
 * descendants that outlive their parent) and a bounded output buffer that
 * keeps the tail (where runners print summaries).
 */
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn as crossSpawn } from "cross-spawn";
import type { CommandSpec } from "./detect";

export interface ExecOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Max bytes of combined stdout+stderr kept (the tail is kept). */
  maxOutputBytes?: number;
  /** Grace period: SIGTERM→SIGKILL, and how long stdio may stay open after the leader exits. */
  killGraceMs?: number;
  /** Optional argv prefix that wraps the command (OS sandbox launcher). */
  wrapper?: readonly string[];
}

export interface ExecResult {
  exitCode: number;
  output: string;
  runtime_ms: number;
  timedOut: boolean;
  aborted: boolean;
  /** True when output exceeded the cap and the head was dropped. */
  truncated: boolean;
  /** Settles when background cleanup of leftover descendants has finished. */
  cleanup: Promise<void>;
}

export const DEFAULT_TIMEOUT_MS = 300_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

/** Keeps the last `cap` bytes of a stream of chunks. */
export class TailBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  truncated = false;
  constructor(private readonly cap: number) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.cap && this.chunks.length > 0) {
      const first = this.chunks[0]!;
      const excess = this.size - this.cap;
      this.truncated = true;
      if (first.length <= excess) {
        this.chunks.shift();
        this.size -= first.length;
      } else {
        this.chunks[0] = first.subarray(excess);
        this.size -= excess;
      }
    }
  }

  toString(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

// ─── Trusted executable resolution ──────────────────────────────────────────

/**
 * Resolves a bare command name (`npm`, `python`) to an absolute path using
 * only absolute PATH entries that are outside `cwd`, so a repository under
 * test cannot shadow a toolchain binary by planting `npm.cmd` or `python.exe`
 * in its own tree (Windows otherwise searches the current directory first).
 * Commands containing a path separator are explicit (user configuration) and
 * are resolved against `cwd` as written.
 */
export function resolveTrustedExecutable(
  cmd: string,
  opts: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    exists?: (p: string) => boolean;
    /** Canonicalises a path (symlinks, junctions, 8.3 names); defaults to fs.realpathSync.native. */
    realpath?: (p: string) => string;
  }
): string | null {
  const platform = opts.platform ?? process.platform;
  const exists =
    opts.exists ??
    ((p: string) => {
      try {
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    });
  const p = platform === "win32" ? path.win32 : path.posix;
  if (p.isAbsolute(cmd)) return exists(cmd) ? cmd : null;
  if (cmd.includes("/") || (platform === "win32" && cmd.includes("\\"))) {
    const full = p.resolve(opts.cwd, cmd);
    return exists(full) ? full : null;
  }

  const pathVar = opts.env["PATH"] ?? opts.env["Path"] ?? "";
  /** Canonical path, or null when it cannot be resolved (treated as untrusted). */
  const real = (x: string): string | null => {
    try {
      return (opts.realpath ?? fs.realpathSync.native)(x);
    } catch {
      return null;
    }
  };
  const lexicalCwd = p.resolve(opts.cwd);
  const canonicalCwd = real(lexicalCwd) ?? lexicalCwd;
  /** Outside the repository both as written and after resolving links. */
  const trusted = (lexical: string, canonical: string) =>
    isOutsideDir(lexical, lexicalCwd, p) &&
    isOutsideDir(lexical, canonicalCwd, p) &&
    isOutsideDir(canonical, lexicalCwd, p) &&
    isOutsideDir(canonical, canonicalCwd, p);
  const exts =
    platform === "win32" ? (opts.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  const hasExt = platform === "win32" && exts.some((e) => cmd.toUpperCase().endsWith(e.toUpperCase()));

  for (const raw of pathVar.split(p.delimiter)) {
    const dir = raw.replace(/^"(.*)"$/, "$1");
    if (dir === "" || !p.isAbsolute(dir)) continue; // ".", "", relative entries
    const lexicalDir = p.resolve(dir);
    const canonicalDir = real(lexicalDir);
    if (canonicalDir === null || !trusted(lexicalDir, canonicalDir)) continue;
    for (const ext of hasExt ? [""] : exts) {
      const candidate = p.join(lexicalDir, cmd + ext);
      if (!exists(candidate)) continue;
      // Spawn the canonical file, re-checked, so swapping a link later cannot
      // redirect execution into the repository.
      const canonical = real(candidate);
      if (canonical !== null && trusted(candidate, canonical)) return canonical;
    }
  }
  return null;
}

/**
 * True when `candidate` is not `root` and not below it. A directory *named*
 * `..evil` inside the repository yields `rel === "..evil"`, which must count
 * as inside — only `..` itself or `../…` leaves the root.
 */
export function isOutsideDir(candidate: string, root: string, p: typeof path.posix = path): boolean {
  const rel = p.relative(root, candidate);
  if (rel === "") return false;
  return rel === ".." || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel);
}

// ─── Process-tree termination ────────────────────────────────────────────────

/** POSIX: signal the whole process group (reaches orphaned descendants too). */
function signalGroup(pgid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pgid, sig);
  } catch {
    /* group already empty */
  }
}

export interface WinProcess {
  pid: number;
  ppid: number;
  /** Creation time, ms since epoch. */
  created: number;
}

/**
 * Windows has no process groups for console children, and `taskkill /T`
 * cannot find descendants once their parent has exited. Windows does not
 * re-parent orphans, though — their ParentProcessId still names the dead
 * leader — so the tree is rebuilt from a process snapshot, with creation times
 * guarding against PID reuse.
 */
/**
 * Absolute path of a Windows system tool under %SystemRoot%\System32, so the
 * reaper never resolves `powershell.exe`/`taskkill.exe` through PATH or the
 * repository's working directory.
 */
export function windowsSystemTool(relative: string, env: NodeJS.ProcessEnv = process.env): string {
  const root = env["SystemRoot"] ?? env["SYSTEMROOT"] ?? env["windir"] ?? "C:\\Windows";
  return path.win32.join(root, "System32", relative);
}

/** Minimal, repository-independent spawn options for system tools. */
function systemToolOptions(): { cwd: string; env: NodeJS.ProcessEnv; windowsHide: true } {
  const systemRoot = process.env["SystemRoot"] ?? process.env["SYSTEMROOT"] ?? "C:\\Windows";
  return { cwd: os.tmpdir(), env: { SystemRoot: systemRoot }, windowsHide: true };
}

/** Runs a system tool asynchronously (never blocks the event loop). */
function runSystemTool(relative: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    let out = "";
    const child = nodeSpawn(windowsSystemTool(relative), args, { ...systemToolOptions(), stdio: ["ignore", "pipe", "ignore"] });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    timer.unref();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (c: string) => (out += c));
    child.on("error", () => {
      clearTimeout(timer);
      resolve("");
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
}

async function windowsProcessSnapshot(): Promise<WinProcess[]> {
  const out = await runSystemTool(
    path.win32.join("WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process | ForEach-Object { '{0},{1},{2}' -f $_.ProcessId,$_.ParentProcessId,([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }",
    ],
    60_000
  );
  return out
    .split(/\r?\n/)
    .map((l) => l.trim().split(","))
    .filter((f) => f.length === 3)
    .map(([pid, ppid, created]) => ({ pid: Number(pid), ppid: Number(ppid), created: Number(created) }))
    .filter((x) => Number.isFinite(x.pid) && Number.isFinite(x.ppid) && Number.isFinite(x.created));
}

/** Transitive descendants of `rootPid` created at/after `rootStart` (PID-reuse guard). */
export function descendantsOf(procs: WinProcess[], rootPid: number, rootStart: number): number[] {
  const byParent = new Map<number, WinProcess[]>();
  for (const proc of procs) {
    const list = byParent.get(proc.ppid) ?? [];
    list.push(proc);
    byParent.set(proc.ppid, list);
  }
  const out: number[] = [];
  const queue = [rootPid];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const child of byParent.get(parent) ?? []) {
      // 1 s slack for clock granularity between Node's and Windows' timestamps.
      if (seen.has(child.pid) || child.created + 1_000 < rootStart) continue;
      seen.add(child.pid);
      out.push(child.pid);
      queue.push(child.pid);
    }
  }
  return out;
}

function taskkill(pid: number): Promise<string> {
  return runSystemTool("taskkill.exe", ["/pid", String(pid), "/T", "/F"], 15_000);
}

/**
 * Kills a process and every descendant, including ones whose parent already
 * exited. Resolves when the kill signals have been sent (Windows: after the
 * process snapshot and taskkill calls finish).
 */
export async function killTree(pid: number, startedAt: number, graceMs: number): Promise<void> {
  if (process.platform === "win32") {
    await taskkill(pid); // stop the leader (and its live subtree) right away
    for (const d of descendantsOf(await windowsProcessSnapshot(), pid, startedAt)) await taskkill(d);
    return;
  }
  signalGroup(pid, "SIGTERM");
  await new Promise<void>((resolve) =>
    setTimeout(() => {
      signalGroup(pid, "SIGKILL");
      resolve();
    }, graceMs).unref()
  );
}

/** After a normal exit, kill leftover descendants (never delays the result). */
async function reapLeftovers(pid: number, startedAt: number): Promise<void> {
  if (process.platform === "win32") {
    for (const d of descendantsOf(await windowsProcessSnapshot(), pid, startedAt)) await taskkill(d);
  } else {
    signalGroup(pid, "SIGKILL");
  }
}

// ─── Execution ───────────────────────────────────────────────────────────────

export function execCheck(spec: CommandSpec, opts: ExecOptions): Promise<ExecResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const graceMs = opts.killGraceMs ?? 2_000;
  const buffer = new TailBuffer(opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
  const start = Date.now();

  const argv = [...(opts.wrapper ?? []), spec.cmd, ...spec.args];
  const [cmd, ...args] = argv as [string, ...string[]];

  return new Promise<ExecResult>((resolve) => {
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let straggler: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    let cleanup: Promise<void> = Promise.resolve();

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (straggler !== undefined) clearTimeout(straggler);
      if (onAbort !== undefined) opts.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        output: buffer.toString(),
        runtime_ms: Date.now() - start,
        timedOut,
        aborted,
        truncated: buffer.truncated,
        cleanup,
      });
    };

    if (opts.signal?.aborted) {
      aborted = true;
      finish(130);
      return;
    }

    const resolved = resolveTrustedExecutable(cmd, { cwd: opts.cwd, env: opts.env });
    if (resolved === null) {
      buffer.push(
        Buffer.from(`[skry] ${cmd}: not found on a trusted PATH entry (entries inside the repository are ignored)\n`)
      );
      finish(127);
      return;
    }

    // cross-spawn wraps Windows .cmd/.bat shims in cmd.exe with correct
    // argument escaping; elsewhere plain spawn is used. Never `shell: true`.
    const spawnFn = process.platform === "win32" ? crossSpawn : nodeSpawn;
    const child = spawnFn(resolved, args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32", // own process group on POSIX
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pid = child.pid;

    /** Settle even if descendants hold a pipe open and 'close' never fires. */
    const forceSettle = (exitCode: number) => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(exitCode);
    };
    const terminate = () => {
      if (pid === undefined) return;
      cleanup = killTree(pid, start, graceMs).catch(() => {});
      straggler ??= setTimeout(() => forceSettle(child.exitCode ?? 137), graceMs + 1_000);
    };
    onAbort = () => {
      aborted = true;
      terminate();
    };
    timer = setTimeout(() => {
      timedOut = true;
      buffer.push(Buffer.from(`\n[skry] timed out after ${timeoutMs} ms\n`));
      terminate();
    }, timeoutMs);
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (c: Buffer) => buffer.push(c));
    child.stderr?.on("data", (c: Buffer) => buffer.push(c));
    child.on("error", (err) => {
      buffer.push(Buffer.from(`\n[skry] failed to start ${cmd}: ${err.message}\n`));
      finish(127);
    });
    // The leader exited. Descendants that inherited stdout/stderr can keep the
    // pipes open indefinitely: give them the grace period, then kill the tree.
    child.on("exit", (code, signal) => {
      if (settled || pid === undefined) return;
      straggler ??= setTimeout(() => {
        cleanup = killTree(pid, start, graceMs).catch(() => {});
        forceSettle(code ?? (signal ? 128 : 1));
      }, graceMs);
    });
    child.on("close", (code, signal) => {
      if (pid !== undefined) cleanup = reapLeftovers(pid, start).catch(() => {});
      finish(code ?? (signal ? 128 : 1));
    });
  });
}
