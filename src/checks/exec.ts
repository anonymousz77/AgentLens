/**
 * Runs one check command as a child process (ADR-0005): no shell, scrubbed
 * environment, timeout, AbortSignal cancellation, process-tree termination and
 * a bounded output buffer that keeps the tail (where runners print summaries).
 */
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { spawn as crossSpawn } from "cross-spawn";
import type { CommandSpec } from "./detect";

export interface ExecOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Max bytes of combined stdout+stderr kept (the tail is kept). */
  maxOutputBytes?: number;
  /** Grace period between SIGTERM and SIGKILL on POSIX. */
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

/** Kills a process and all of its descendants. */
export function killTree(pid: number, graceMs: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  // The child was started as a process-group leader (detached), so -pid
  // addresses the whole group.
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    return; // already gone
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }, graceMs);
  timer.unref();
}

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
    let onAbort: (() => void) | undefined;

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined) opts.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        output: buffer.toString(),
        runtime_ms: Date.now() - start,
        timedOut,
        aborted,
        truncated: buffer.truncated,
      });
    };

    if (opts.signal?.aborted) {
      aborted = true;
      finish(130);
      return;
    }

    // cross-spawn resolves Windows .cmd shims (npm, npx) and escapes their
    // arguments for cmd.exe; elsewhere plain spawn is used. Never `shell: true`.
    const spawnFn = process.platform === "win32" ? crossSpawn : nodeSpawn;
    const child = spawnFn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stop = () => {
      if (child.pid !== undefined && child.exitCode === null) killTree(child.pid, graceMs);
    };
    onAbort = () => {
      aborted = true;
      stop();
    };
    timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    timer.unref();
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (c: Buffer) => buffer.push(c));
    child.stderr?.on("data", (c: Buffer) => buffer.push(c));
    child.on("error", (err) => {
      buffer.push(Buffer.from(`\n[skry] failed to start ${cmd}: ${err.message}\n`));
      finish(127);
    });
    child.on("close", (code, signal) => {
      if (timedOut) buffer.push(Buffer.from(`\n[skry] timed out after ${timeoutMs} ms\n`));
      finish(code ?? (signal ? 128 : 1));
    });
  });
}
