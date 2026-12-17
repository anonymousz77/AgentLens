import { describe, expect, it } from "vitest";
import { formatResult } from "./check";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const base = { kind: "test" as const, passed: 3, failed: 0, total: 3, coverage_pct: null, runtime_ms: 1200, raw_output: "" };

describe("formatResult", () => {
  it("marks results served from the cache", () => {
    expect(strip(formatResult({ ...base, cached: true }))).toContain("(cached, ran in 1200ms)");
    expect(strip(formatResult(base))).toContain("(1200ms)");
    expect(strip(formatResult(base))).not.toContain("cached");
  });
});
