/**
 * `skry otel serve`: runs the local OTLP/HTTP JSON receiver in the foreground
 * (docs/designs/capture.md §7.1). Loaded with a dynamic import so other
 * commands do not pay for the HTTP server.
 */
import pc from "picocolors";
import { DEFAULT_OTEL_PORT } from "../otel/port";
import { startReceiver } from "../otel/server";
import { otelEnvBlock, otelStatus } from "../otel/settings";
import { openOtelStore, otelStorePath, storeSummary } from "../otel/store";

export interface OtelServeOptions {
  port?: string;
}

export function parsePort(v: string | undefined): number {
  if (v === undefined) return DEFAULT_OTEL_PORT;
  if (!/^\d{1,5}$/.test(v) || Number(v) < 1 || Number(v) > 65535) throw new Error(`--port must be a number from 1 to 65535, not ${v}`);
  return Number(v);
}

/** The settings `env` block, for users who configure Claude Code themselves. */
export function settingsBlock(port: number): string {
  return JSON.stringify({ env: otelEnvBlock(port) }, null, 2);
}

export async function runOtelServe(opts: OtelServeOptions): Promise<void> {
  const port = parsePort(opts.port);
  const file = otelStorePath();
  const db = openOtelStore(file);
  let receiver;
  try {
    receiver = await startReceiver({
      db,
      port,
      onExport: (signal, kept) => {
        if (kept > 0) process.stdout.write(pc.dim(`  ${new Date().toISOString()} ${signal}: ${kept} kept`) + "\n");
      },
    });
  } catch (err) {
    db.close();
    if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") throw new Error(`port ${port} on 127.0.0.1 is in use; pass --port <n>`);
    throw err;
  }
  const summary = storeSummary(db);
  console.log(
    pc.green(pc.bold(`✓ Receiving Claude Code telemetry on http://127.0.0.1:${receiver.port}`)) +
      ` ${pc.dim("(OTLP/HTTP JSON: /v1/logs, /v1/metrics)")}` +
      `\n  ${pc.dim("store:")} ${pc.cyan(file)} ${pc.dim(`(${summary.events} events, ${summary.points} metric points; kept 30 days)`)}`
  );
  const status = otelStatus({ repoRoot: process.cwd() });
  if (status.port === null) {
    console.log(
      pc.yellow("\n! Claude Code is not set up to send telemetry here.") +
        `\n  Run ${pc.bold("skry hooks install --otel")}, or add this to your Claude Code user settings` +
        " (project and local settings cannot set these variables):\n\n" +
        settingsBlock(receiver.port)
          .split("\n")
          .map((l) => "  " + l)
          .join("\n") +
        "\n"
    );
  } else if (status.port !== receiver.port) {
    console.log(pc.yellow(`\n! Claude Code sends telemetry to ${status.endpoint} (${status.file}), not to this port.`));
  }
  console.log(pc.dim("  Ctrl+C to stop."));
  await new Promise<void>((resolve) => {
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      void receiver.close().then(() => {
        db.close();
        resolve();
      });
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
  console.log(pc.dim(`\n  stopped after ${receiver.stats.requests} requests (${receiver.stats.events} events, ${receiver.stats.points} metric points kept)`));
}
