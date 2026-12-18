/**
 * Redaction for `skry push` (ADR-0008). Two layers:
 *
 * - `scrubText` replaces anything that looks like a secret, an email, a URL
 *   with credentials or a file path inside free text. It runs on every text
 *   that leaves the machine (task text when opted in, regression
 *   descriptions, score breakdown reasons).
 * - A per-field policy decides whether a field is sent as is, as a keyed
 *   hash, scrubbed, or not at all.
 */
import { createHash, createHmac } from "node:crypto";

/** Replacement patterns, most specific first. Each match becomes `[redacted:<kind>]`. */
const SECRET_PATTERNS: Array<[kind: string, re: RegExp]> = [
  ["private-key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
  ["url-credentials", /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+(?::[^\s/@]*)?@[^\s]*/gi],
  ["token", /\bgh[pousr]_[A-Za-z0-9]{20,}/g],
  ["token", /\bgithub_pat_[A-Za-z0-9_]{20,}/g],
  ["token", /\bglpat-[A-Za-z0-9_-]{20,}/g],
  ["token", /\bsk-ant-[A-Za-z0-9_-]{20,}/g],
  ["token", /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g],
  ["token", /\b(?:sk|rk|pk)_(?:live|test)_[0-9A-Za-z]{16,}/g],
  ["token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ["token", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["token", /\bnpm_[A-Za-z0-9]{36}\b/g],
  ["token", /\bAIza[0-9A-Za-z_-]{35}/g],
  ["token", /\bskry_[0-9a-f]{12}_[0-9a-f]{64}\b/g],
  ["token", /\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{16,}/g],
  ["bearer", /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi],
  [
    "assignment",
    /\b((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|auth|credential)s?\s*[:=]\s*)("[^"]+"|'[^']+'|[^\s,;]+)/gi,
  ],
  ["email", /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
  // Long hex or base64 runs: keys, hashes, encoded blobs.
  ["blob", /\b[A-Fa-f0-9]{32,}\b/g],
  ["blob", /\b[A-Za-z0-9+/_-]{40,}={0,2}/g],
];

/** File paths: absolute (POSIX, Windows, UNC, home) and relative ones with a directory and an extension. */
const PATH_PATTERNS: RegExp[] = [
  /(?:[A-Za-z]:[\\/]|\\\\)[^\s"'<>|]+/g,
  /(?:^|(?<=[\s("'=:]))~?\/(?:[^\s"'<>/]+\/)*[^\s"'<>/]+/g,
  /\b(?:[\w.-]+[\\/])+[\w-]+\.[A-Za-z0-9]{1,8}\b/g,
];

export function scrubText(text: string): string {
  let out = text;
  for (const [kind, re] of SECRET_PATTERNS) {
    out = out.replace(re, (...m: string[]) => (kind === "assignment" ? `${m[1]}[redacted:secret]` : `[redacted:${kind}]`));
  }
  for (const re of PATH_PATTERNS) out = out.replace(re, "[path]");
  return out;
}

export type TaskMode = "drop" | "hash" | "redact";
export type FieldMode = "keep" | "hash" | "drop";

export interface RedactionPolicy {
  /** Task text: not sent by default; `redact` sends it scrubbed, `hash` as a keyed hash. */
  task: TaskMode;
  agent: FieldMode;
  model: FieldMode;
  /** Repository identity is always a hash; `drop` leaves it out. */
  repo: "hash" | "drop";
  /** Regression descriptions (counts, never code); severities are always sent. */
  regressions: "keep" | "drop";
}

export const DEFAULT_POLICY: RedactionPolicy = {
  task: "drop",
  agent: "keep",
  model: "keep",
  repo: "hash",
  regressions: "keep",
};

const STRICTNESS: Record<string, number> = { keep: 0, redact: 1, hash: 2, drop: 3 };

/** The stricter of two policies, field by field (repository config can only tighten). */
export function strictest(a: RedactionPolicy, b: Partial<RedactionPolicy>): RedactionPolicy {
  const out = { ...a };
  for (const field of Object.keys(a) as Array<keyof RedactionPolicy>) {
    const other = b[field];
    if (other !== undefined && STRICTNESS[other]! > STRICTNESS[out[field]]!) {
      (out as Record<string, string>)[field] = other;
    }
  }
  return out;
}

const MODES: Record<keyof RedactionPolicy, readonly string[]> = {
  task: ["drop", "hash", "redact"],
  agent: ["keep", "hash", "drop"],
  model: ["keep", "hash", "drop"],
  repo: ["hash", "drop"],
  regressions: ["keep", "drop"],
};

/** Reads a `redact` object from config; unknown fields and values are ignored. */
export function parsePolicy(raw: unknown): Partial<RedactionPolicy> {
  if (typeof raw !== "object" || raw === null) return {};
  const out: Partial<RedactionPolicy> = {};
  for (const [field, allowed] of Object.entries(MODES)) {
    const v = (raw as Record<string, unknown>)[field];
    if (typeof v === "string" && allowed.includes(v)) (out as Record<string, string>)[field] = v;
  }
  return out;
}

/**
 * `h:` + 32 hex characters. With a salt (shared by a team in each member's
 * user config) it is an HMAC, so the values cannot be recovered by hashing a
 * list of likely names; without one it is a plain domain-separated sha256.
 */
export function keyedHash(value: string, salt: string | null): string {
  const digest = salt
    ? createHmac("sha256", salt).update(value, "utf8").digest("hex")
    : createHash("sha256").update(`skry:${value}`, "utf8").digest("hex");
  return `h:${digest.slice(0, 32)}`;
}
