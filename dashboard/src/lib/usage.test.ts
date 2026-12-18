import { describe, expect, it } from "vitest";
import type { SessionUsage } from "../api/types";
import { costSourceLabel, costSourceNote, costSourceTone, formatMs, formatTokens, formatUsd, sourceName } from "./usage";

const usage = (extra: Partial<SessionUsage>): SessionUsage => ({
  cost_usd: null,
  cost_source: null,
  capture_source: null,
  model: null,
  token_source: null,
  input_tokens: null,
  output_tokens: null,
  cache_read_tokens: null,
  cache_write_tokens: null,
  sources: [],
  tool_calls: [],
  ...extra,
});

describe("usage labels", () => {
  it("names every cost source, and says Cursor reports none", () => {
    expect(costSourceLabel(usage({ cost_source: "reported" }))).toBe("reported");
    expect(costSourceLabel(usage({ cost_source: "priced" }))).toBe("priced");
    expect(costSourceLabel(usage({ cost_source: "manual" }))).toBe("manual");
    expect(costSourceLabel(usage({ cost_source: "estimated" }))).toBe("estimated");
    expect(costSourceLabel(usage({ cost_source: "unknown", capture_source: "cursor" }))).toBe("not reported by Cursor");
    expect(costSourceLabel(usage({ cost_source: "unknown", capture_source: "claude-code" }))).toBe("not reported");
    expect(costSourceLabel(usage({ cost_source: null }))).toBe("not recorded");
  });

  it("explains where a reported cost came from", () => {
    const otel = { source: "claude-code-otel", cost_source: "reported", cost_usd: 1 } as SessionUsage["sources"][number];
    expect(costSourceNote(usage({ cost_source: "reported", sources: [otel] }))).toMatch(/Claude Code's own figure/);
    const aider = { ...otel, source: "aider" };
    expect(costSourceNote(usage({ cost_source: "reported", sources: [aider] }))).toBe("Aider's own figure.");
    expect(costSourceNote(usage({ cost_source: "unknown", capture_source: "cursor" }))).toMatch(/Cursor does not expose/);
    expect(costSourceNote(usage({ cost_source: "estimated" }))).toMatch(/diff/);
  });

  it("colours the agent's own numbers gold and estimates copper", () => {
    expect(costSourceTone("priced")).toBe("var(--gold-bright)");
    expect(costSourceTone("reported")).toBe("var(--gold-bright)");
    expect(costSourceTone("estimated")).toBe("var(--copper)");
    expect(costSourceTone("unknown")).toBe("var(--text-dim)");
  });

  it("formats numbers for the panel", () => {
    expect(formatTokens(null)).toBe("—");
    expect(formatTokens(1234567)).toBe("1,234,567");
    expect(formatMs(null)).toBe("—");
    expect(formatMs(840)).toBe("840 ms");
    expect(formatMs(12_400)).toBe("12.4 s");
    expect(formatMs(185_000)).toBe("3m 05s");
    expect(formatUsd(0.04212)).toBe("$0.0421");
    expect(formatUsd(174.86)).toBe("$174.86");
    expect(formatUsd(null)).toBe("—");
    expect(sourceName("cursor-hooks")).toBe("Cursor hooks");
    expect(sourceName(null)).toBe("no agent records");
  });
});
