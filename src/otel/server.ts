/**
 * `skry otel serve`: a local OTLP/HTTP receiver for Claude Code's events and
 * metrics, JSON encoding only (docs/designs/capture.md §7.1, threat C5).
 *
 * - Binds 127.0.0.1 only.
 * - `Host` must be `127.0.0.1:<port>` or `localhost:<port>`, so a page served
 *   from another name that resolves to this machine (DNS rebinding) is refused.
 * - Only `Content-Type: application/json`: a browser must send a CORS
 *   preflight for that, and the receiver answers no CORS headers to anything.
 *   Requests that carry an `Origin` header are refused outright.
 * - Bodies over 4 MiB get 413, before or after decompression.
 */
import http from "node:http";
import zlib from "node:zlib";
import type { Db } from "../db/driver";
import { parseLogs, parseMetrics } from "./otlp";
import { purgeExpired, storeTelemetry } from "./store";

export { DEFAULT_OTEL_PORT } from "./port";
export const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** How often retention runs while the receiver is up. */
const PURGE_EVERY_MS = 60 * 60 * 1000;

export interface ReceiverStats {
  requests: number;
  rejected: number;
  events: number;
  points: number;
}

export interface ReceiverOptions {
  db: Db;
  port: number;
  now?: () => number;
  /** Called after each accepted export, for the foreground status line. */
  onExport?: (signal: "logs" | "metrics", kept: number) => void;
}

export interface Receiver {
  server: http.Server;
  port: number;
  stats: ReceiverStats;
  close(): Promise<void>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(text);
}

function mediaType(header: string | undefined): string {
  return (header ?? "").split(";")[0]!.trim().toLowerCase();
}

export function hostAllowed(host: string | undefined, port: number): boolean {
  if (host === undefined) return false;
  const h = host.toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      reject(new HttpError(413, `body over ${MAX_BODY_BYTES} bytes`));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk: Buffer) => {
      if (failed) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        failed = true;
        reject(new HttpError(413, `body over ${MAX_BODY_BYTES} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (!failed) reject(err);
    });
  });
}

function decode(raw: Buffer, encoding: string | undefined): Buffer {
  const enc = (encoding ?? "identity").trim().toLowerCase();
  if (enc === "identity" || enc === "") return raw;
  if (enc === "gzip") {
    try {
      return zlib.gunzipSync(raw, { maxOutputLength: MAX_BODY_BYTES });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw new HttpError(413, `body over ${MAX_BODY_BYTES} bytes after decompression`);
      throw new HttpError(400, "body is not valid gzip");
    }
  }
  throw new HttpError(415, `Content-Encoding ${enc} is not supported; use gzip or none`);
}

/** Handles one request; exported for tests that drive it without a socket. */
export async function handleOtlp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: ReceiverOptions,
  stats: ReceiverStats
): Promise<void> {
  stats.requests++;
  try {
    if (!hostAllowed(req.headers.host, opts.port)) throw new HttpError(403, "Host must be 127.0.0.1 or localhost with this port");
    if (req.headers.origin !== undefined) throw new HttpError(403, "requests from web pages are not accepted");
    const url = (req.url ?? "").split("?")[0];
    const signal = url === "/v1/logs" ? "logs" : url === "/v1/metrics" ? "metrics" : null;
    if (signal === null) throw new HttpError(404, "only /v1/logs and /v1/metrics are served");
    if (req.method !== "POST") throw new HttpError(405, "only POST is accepted");
    const type = mediaType(req.headers["content-type"]);
    if (type === "application/x-protobuf") {
      throw new HttpError(415, "protobuf is not supported: set OTEL_EXPORTER_OTLP_PROTOCOL=http/json");
    }
    if (type !== "application/json") throw new HttpError(415, "Content-Type must be application/json (OTEL_EXPORTER_OTLP_PROTOCOL=http/json)");
    const body = decode(await readBody(req), req.headers["content-encoding"] as string | undefined);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      throw new HttpError(400, "body is not valid JSON");
    }
    const now = (opts.now ?? Date.now)();
    if (signal === "logs") {
      const { kept } = parseLogs(parsed, now);
      storeTelemetry(opts.db, kept, [], now);
      stats.events += kept.length;
      opts.onExport?.("logs", kept.length);
    } else {
      const { kept } = parseMetrics(parsed);
      storeTelemetry(opts.db, [], kept, now);
      stats.points += kept.length;
      opts.onExport?.("metrics", kept.length);
    }
    // ExportLogsServiceResponse / ExportMetricsServiceResponse: full success.
    send(res, 200, {});
  } catch (err) {
    stats.rejected++;
    if (err instanceof HttpError) {
      if (err.status === 413) res.setHeader("Connection", "close");
      send(res, err.status, { code: err.status, message: err.message });
      if (err.status === 413) req.resume();
    } else {
      send(res, 500, { code: 500, message: "the receiver could not store this export" });
    }
  }
}

/** Starts the receiver on 127.0.0.1. Rejects when the port is taken. */
export function startReceiver(opts: ReceiverOptions): Promise<Receiver> {
  const stats: ReceiverStats = { requests: 0, rejected: 0, events: 0, points: 0 };
  const server = http.createServer((req, res) => {
    void handleOtlp(req, res, { ...opts, port: (server.address() as { port: number }).port }, stats);
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  const now = opts.now ?? Date.now;
  purgeExpired(opts.db, now());
  const purge = setInterval(() => purgeExpired(opts.db, now()), PURGE_EVERY_MS);
  purge.unref();
  return new Promise((resolve, reject) => {
    server.once("error", (err) => {
      clearInterval(purge);
      reject(err);
    });
    server.listen(opts.port, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        server,
        port,
        stats,
        close: () =>
          new Promise<void>((done) => {
            clearInterval(purge);
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}
