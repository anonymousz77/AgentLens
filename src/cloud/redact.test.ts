import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY, keyedHash, parsePolicy, scrubText, strictest } from "./redact";

const alnum = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split("");
const hexChars = "0123456789abcdef".split("");
const str = (chars: string[], min: number, max: number) =>
  fc.array(fc.constantFrom(...chars), { minLength: min, maxLength: max }).map((a) => a.join(""));

/** Generated secrets in the formats ADR-0008 names. */
const secrets = fc.oneof(
  str(alnum, 36, 40).map((s) => `ghp_${s}`),
  str(alnum, 22, 40).map((s) => `github_pat_${s}`),
  str(alnum, 24, 48).map((s) => `sk-ant-api03-${s}`),
  str(alnum, 24, 48).map((s) => `sk-proj-${s}`),
  str(alnum, 24, 32).map((s) => `sk_live_${s}`),
  str("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".split(""), 16, 16).map((s) => `AKIA${s}`),
  str(alnum, 35, 35).map((s) => `AIza${s}`),
  str(alnum, 12, 30).map((s) => `xoxb-${s}`),
  fc.tuple(str(alnum, 10, 30), str(alnum, 10, 60), str(alnum, 10, 40)).map(([a, b, c]) => `eyJ${a}.eyJ${b}.${c}`),
  fc.tuple(str(alnum, 3, 10), str(alnum, 6, 20)).map(([u, p]) => `postgres://${u}:${p}@db.internal:5432/app`),
  fc.tuple(str(alnum, 2, 12), str(alnum, 2, 12)).map(([u, d]) => `${u}@${d}.com`),
  str(hexChars, 64, 64).map((h) => `skry_${h.slice(0, 12)}_${h}`),
  str(alnum, 40, 60).map((s) => `-----BEGIN RSA PRIVATE KEY-----\n${s}\n-----END RSA PRIVATE KEY-----`),
  fc.tuple(fc.constantFrom("password", "api_key", "token", "secret"), str(alnum, 6, 20)).map(([k, v]) => `${k}=${v}`)
);

const words = fc.array(fc.constantFrom("fix", "the", "login", "bug", "and", "add", "tests", "for", "retry", "(see", "notes)"), {
  maxLength: 8,
}).map((w) => w.join(" "));

describe("scrubText", () => {
  it("removes every generated secret wherever it sits in the text", () => {
    fc.assert(
      fc.property(words, secrets, words, (before, secret, after) => {
        const out = scrubText(`${before} ${secret} ${after}`);
        // The secret's distinctive body must not survive in any form.
        const body = secret.replace(/^(ghp_|github_pat_|sk-ant-api03-|sk-proj-|sk_live_|AKIA|AIza|xoxb-|skry_)/, "");
        expect(out).not.toContain(secret);
        if (body.length >= 12) expect(out).not.toContain(body.slice(0, 12));
        expect(out).toMatch(/\[redacted:[a-z-]+\]/);
      }),
      { numRuns: 400 }
    );
  });

  it("replaces file paths of every shape", () => {
    for (const p of [
      "/home/dev/app/src/auth.ts",
      "C:\\Users\\dev\\repo\\src\\index.ts",
      "D:/work/repo/package.json",
      "\\\\server\\share\\secret.txt",
      "~/projects/app/.env",
      "src/components/Button.tsx",
      "lib\\util\\paths.py",
    ]) {
      expect(scrubText(`failed in ${p} today`)).toBe("failed in [path] today");
    }
  });

  it("leaves ordinary descriptions alone", () => {
    for (const text of [
      "1 test regressed (were passing, now failing)",
      "Test suite failed to run (build break)",
      "coverage delta (+1.5pp)",
      "type errors added (3)",
      "3 lint errors introduced",
    ]) {
      expect(scrubText(text)).toBe(text);
    }
  });

  it("is total and idempotent on arbitrary text", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (s) => {
        const once = scrubText(s);
        expect(scrubText(once)).toBe(once);
      }),
      { numRuns: 500 }
    );
  });
});

describe("redaction policy", () => {
  it("takes the stricter value per field and ignores unknown values", () => {
    const loose = { ...DEFAULT_POLICY, task: "redact" as const, agent: "keep" as const };
    expect(strictest(loose, parsePolicy({ task: "hash", agent: "drop", model: "nonsense", repo: "keep" }))).toEqual({
      ...loose,
      task: "hash",
      agent: "drop",
    });
    expect(strictest(DEFAULT_POLICY, parsePolicy({ task: "redact" })).task).toBe("drop");
  });

  it("hashes deterministically, keyed by the salt", () => {
    expect(keyedHash("claude-code", null)).toBe(keyedHash("claude-code", null));
    expect(keyedHash("claude-code", "a")).not.toBe(keyedHash("claude-code", "b"));
    expect(keyedHash("claude-code", "a")).toMatch(/^h:[0-9a-f]{32}$/);
  });
});
