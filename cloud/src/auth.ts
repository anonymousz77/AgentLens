/**
 * API key handling. A key is `skry_<prefix>_<secret>`: a 12-hex public prefix
 * used to find the row and a 64-hex secret of which only sha256 is stored.
 */
import { createHash, timingSafeEqual } from "node:crypto";

const KEY_RE = /^skry_([0-9a-f]{12})_([0-9a-f]{64})$/;

export interface ParsedKey {
  prefix: string;
  secret: string;
}

/** Reads `Authorization: Bearer skry_...`; null for anything else. */
export function parseApiKey(authorization: string | null): ParsedKey | null {
  if (authorization === null) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  if (!m) return null;
  const k = KEY_RE.exec(m[1]!);
  return k ? { prefix: k[1]!, secret: k[2]! } : null;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

// Compared against when no row matches the prefix, so an unknown prefix costs
// the same hash-and-compare as a wrong secret.
const DUMMY_HASH = sha256Hex("skry-no-such-key");

/** Constant-time check of a secret against the stored sha256 (hex). */
export function secretMatches(secret: string, storedHashHex: string | null): boolean {
  const expected = Buffer.from(storedHashHex ?? DUMMY_HASH, "hex");
  const actual = createHash("sha256").update(secret, "utf8").digest();
  if (expected.length !== actual.length) {
    timingSafeEqual(actual, actual);
    return false;
  }
  const equal = timingSafeEqual(actual, expected);
  return equal && storedHashHex !== null;
}
