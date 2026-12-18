/**
 * The `skry push` wire format, version 1 (ADR-0008): session summaries only.
 *
 * Every object is strict, so a field the server does not know is a rejection,
 * not a silent addition: a client bug cannot widen what is stored. Numbers are
 * bounded so a summary cannot carry anything but counts.
 */
import { z } from "zod";

export const SCHEMA_VERSION = 1;
/** Sessions per request; the client splits larger pushes. */
export const MAX_BATCH = 50;
/** Request body cap, checked before parsing. */
export const MAX_BODY_BYTES = 1024 * 1024;

const count = z.int().min(0).max(1_000_000_000);
const isoTime = z.iso.datetime({ offset: true });

export const CheckSummary = z.strictObject({
  kind: z.enum(["test", "type", "lint", "coverage"]),
  phase: z.enum(["baseline", "final"]),
  passed: count,
  failed: count,
  total: count,
  coverage_pct: z.number().min(0).max(100).nullable(),
  runtime_ms: count.nullable(),
  cached: z.boolean(),
});

export const UsageSummary = z.strictObject({
  tokens: z.int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  input_tokens: z.int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  output_tokens: z.int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  cache_read_tokens: z.int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  cache_write_tokens: z.int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  cost_usd: z.number().min(0).max(1_000_000).nullable(),
  cost_source: z.enum(["reported", "priced", "manual", "unknown", "estimated"]).nullable(),
  active_ms: count.nullable(),
});

export const SessionSummary = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
  agent: z.string().min(1).max(64).nullable(),
  model: z.string().min(1).max(128).nullable(),
  started_at: isoTime,
  ended_at: isoTime.nullable(),
  score: z.number().min(0).max(100).nullable(),
  score_status: z.string().regex(/^[a-z-]{1,32}$/).nullable(),
  score_breakdown: z
    .array(z.strictObject({ reason: z.string().min(1).max(200), delta: z.number().min(-1000).max(1000) }))
    .max(32),
  checks: z.array(CheckSummary).max(8),
  diff: z.strictObject({ files_changed: count, lines_added: count, lines_removed: count }).nullable(),
  usage: UsageSummary.nullable(),
  tool_calls: z
    .array(
      z.strictObject({
        tool: z.string().min(1).max(64),
        calls: count,
        errors: count,
        total_ms: count.nullable(),
      })
    )
    .max(100),
  regressions: z
    .array(
      z.strictObject({
        description: z.string().min(1).max(300),
        severity: z.enum(["low", "medium", "high", "critical"]),
      })
    )
    .max(50),
  /** Task text after redaction; null unless the user opted in. */
  task: z.string().min(1).max(2000).nullable(),
  /** sha256 of the normalised remote URL (`sha256:<hex>`), or a keyed hash (`h:<hex>`). */
  repo: z.string().regex(/^(sha256:[0-9a-f]{64}|h:[0-9a-f]{16,64})$/).nullable(),
});

export type SessionSummary = z.infer<typeof SessionSummary>;

/** The envelope. Sessions are validated one by one, so one bad row rejects only itself. */
export const IngestEnvelope = z.strictObject({
  schema_version: z.literal(SCHEMA_VERSION),
  sessions: z.array(z.unknown()).min(1).max(MAX_BATCH),
});

export interface Rejection {
  id: string | null;
  reason: string;
}

export interface IngestResponse {
  accepted: number;
  unchanged: number;
  rejected: Rejection[];
}

/** Short, path-free description of why a session failed validation. */
export function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("; ");
}
