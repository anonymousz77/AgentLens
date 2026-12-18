import { describe, it, expect } from "vitest";
import { parse } from "./ruff";

describe("ruff parser", () => {
  it("returns zeros for clean output with exit 0", () => {
    const r = parse("All checks passed.", 0);
    expect(r.passed).toBe(0);
    expect(r.failed).toBe(0);
    expect(r.total).toBe(0);
    expect(r.coverage_pct).toBeNull();
  });

  it("parses 'Found N errors' summary", () => {
    const output = `
src/foo.py:3:1: F401 \`os\` imported but unused
src/bar.py:10:5: E501 Line too long (92 > 88 characters)
Found 2 errors.
`;
    const r = parse(output, 1);
    expect(r.failed).toBe(2);
    expect(r.total).toBe(2);
    expect(r.coverage_pct).toBeNull();
  });

  it("falls back to counting per-line diagnostics when no Found line", () => {
    const output = `src/foo.py:3:1: F401 \`os\` imported but unused
src/foo.py:7:1: E302 Expected 2 blank lines, got 1
`;
    const r = parse(output, 1);
    expect(r.failed).toBe(2);
  });

  it("returns zeros for empty output with exit 0", () => {
    const r = parse("", 0);
    expect(r.failed).toBe(0);
    expect(r.total).toBe(0);
  });

  it("returns 0/1 fallback for unparseable non-zero exit", () => {
    const r = parse("ruff: command not found", 1);
    expect(r.failed).toBe(1);
    expect(r.total).toBe(1);
  });
});

describe("ruff parser: summary and diagnostics", () => {
  it("reads the singular summary", () => {
    expect(parse("Found 1 error.", 1).failed).toBe(1);
  });

  it("counts only well-formed path:line:col: CODE lines", () => {
    const out = ["a.py:1:2: E501 long", "a.py:10:20: F401 unused", "a.py:1: E501 no column", "a.py:1:2: lowercase", "a.py:1:2: E long"].join("\n");
    expect(parse(out, 1).failed).toBe(2);
  });

  it("prefers the summary over per-line counting", () => {
    expect(parse("a.py:1:1: E501 x\nFound 4 errors.", 1).failed).toBe(4);
  });
});

describe("ruff parser: exit code", () => {
  it("reads a singular summary even when the exit code is 0", () => {
    expect(parse("Found 1 error.", 0).failed).toBe(1);
  });
});
