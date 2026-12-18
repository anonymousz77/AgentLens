import { describe, it, expect } from "vitest";
import { resolveCost } from "./wiring";
import type { CostConfig } from "../types";
import type { AgentUsage } from "../capture/usage";

const config: CostConfig = {
  tokens_per_line: 8,
  base_overhead: 200,
  usd_per_million_tokens: 3,
};

describe("resolveCost", () => {
  it("uses real tokens when both tokensIn and tokensOut are provided", () => {
    const result = resolveCost(
      { tokensIn: 1000, tokensOut: 500, linesAdded: 100, linesRemoved: 50 },
      config
    );
    expect(result.tokens).toBe(1500);
    expect(result.cost_estimated).toBe(0);
    expect(result.cost_usd).toBeCloseTo((1500 / 1_000_000) * 3, 10);
  });

  it("marks cost as real (0) when real tokens are supplied", () => {
    const result = resolveCost(
      { tokensIn: 100, tokensOut: 100, linesAdded: 0, linesRemoved: 0 },
      config
    );
    expect(result.cost_estimated).toBe(0);
  });

  it("falls back to estimate when only tokensIn is provided (no tokensOut)", () => {
    const result = resolveCost(
      { tokensIn: 1000, linesAdded: 10, linesRemoved: 5 },
      config
    );
    expect(result.cost_estimated).toBe(1);
    // tokens = (10+5)*8 + 200 = 320
    expect(result.tokens).toBe(320);
  });

  it("falls back to estimate when only tokensOut is provided (no tokensIn)", () => {
    const result = resolveCost(
      { tokensOut: 500, linesAdded: 10, linesRemoved: 5 },
      config
    );
    expect(result.cost_estimated).toBe(1);
  });

  it("uses diff-based estimate when no token counts provided", () => {
    const result = resolveCost(
      { linesAdded: 50, linesRemoved: 20 },
      config
    );
    expect(result.cost_estimated).toBe(1);
    // tokens = (50+20)*8 + 200 = 760
    expect(result.tokens).toBe(760);
    expect(result.cost_usd).toBeCloseTo((760 / 1_000_000) * 3, 10);
  });

  it("applies the configured rate when computing real cost", () => {
    const customConfig: CostConfig = { ...config, usd_per_million_tokens: 15 };
    const result = resolveCost(
      { tokensIn: 500_000, tokensOut: 500_000, linesAdded: 0, linesRemoved: 0 },
      customConfig
    );
    expect(result.tokens).toBe(1_000_000);
    expect(result.cost_usd).toBeCloseTo(15, 6);
    expect(result.cost_estimated).toBe(0);
  });
});

const usage = (source: AgentUsage["source"], extra: Partial<AgentUsage> = {}): AgentUsage => ({
  source,
  agentSessionId: "a",
  model: "claude-opus-5-5",
  inputTokens: 10,
  outputTokens: 20,
  cacheReadTokens: 30,
  cacheWriteTokens: 40,
  costUsd: null,
  costSource: null,
  toolCalls: [],
  startedAt: null,
  endedAt: null,
  activeMs: null,
  parseStats: null,
  ...extra,
});
const diff = { linesAdded: 10, linesRemoved: 5 };

describe("resolveCost with agent usage (capture design §9)", () => {
  it("reported: complete OTLP beats the priced transcript; its tokens still come from the transcript", () => {
    const r = resolveCost(
      {
        ...diff,
        usage: [
          usage("claude-code-transcript", { costUsd: 1.5, costSource: "priced" }),
          usage("claude-code-otel", { costUsd: 1.62, costSource: "reported", complete: true, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }),
        ],
      },
      config
    );
    expect(r).toEqual({ tokens: 100, cost_usd: 1.62, cost_estimated: 0, cost_source: "reported" });
  });

  it("incomplete OTLP falls back to the priced transcript", () => {
    const r = resolveCost(
      { ...diff, usage: [usage("claude-code-transcript", { costUsd: 1.5, costSource: "priced" }), usage("claude-code-otel", { costUsd: 0.4, costSource: "reported", complete: false })] },
      config
    );
    expect(r).toMatchObject({ cost_usd: 1.5, cost_source: "priced" });
  });

  it("reported: Aider's own session cost", () => {
    const r = resolveCost({ ...diff, usage: [usage("aider", { costUsd: 0.07, costSource: "reported", cacheReadTokens: null, cacheWriteTokens: null })] }, config);
    expect(r).toEqual({ tokens: 30, cost_usd: 0.07, cost_estimated: 0, cost_source: "reported" });
  });

  it("priced beats manual tokens; manual beats unknown", () => {
    const priced = resolveCost({ ...diff, tokensIn: 5, tokensOut: 5, usage: [usage("claude-code-transcript", { costUsd: 2, costSource: "priced" })] }, config);
    expect(priced).toMatchObject({ cost_usd: 2, cost_source: "priced", tokens: 100 });
    const manual = resolveCost({ ...diff, tokensIn: 1000, tokensOut: 500, usage: [usage("codex")], agentIdentified: true }, config);
    expect(manual).toMatchObject({ cost_source: "manual", tokens: 100, cost_estimated: 0 });
    expect(manual.cost_usd).toBeCloseTo((1500 / 1_000_000) * 3, 10);
  });

  it("unknown: an identified agent session with no reported or priced cost is null, never estimated", () => {
    expect(resolveCost({ ...diff, usage: [usage("claude-code-transcript", { costUsd: null, costSource: null })] }, config)).toEqual({
      tokens: 100,
      cost_usd: null,
      cost_estimated: 0,
      cost_source: "unknown",
    });
    const cursor = usage("cursor-hooks", { model: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null });
    expect(resolveCost({ ...diff, usage: [cursor] }, config)).toEqual({ tokens: null, cost_usd: null, cost_estimated: 0, cost_source: "unknown" });
    expect(resolveCost({ ...diff, agentIdentified: true }, config)).toEqual({ tokens: null, cost_usd: null, cost_estimated: 0, cost_source: "unknown" });
  });

  it("a transcript that failed to parse gives no tokens and no price", () => {
    const failed = usage("claude-code-transcript", {
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      parseStats: { files: 1, linesRead: 10, malformed: 8, oversize: 0, outOfWindow: 0, skippedByType: {}, failed: true },
    });
    expect(resolveCost({ ...diff, usage: [failed], agentIdentified: true }, config)).toMatchObject({ tokens: null, cost_usd: null, cost_source: "unknown" });
  });

  it("estimated: only sessions no agent reader identified", () => {
    expect(resolveCost({ ...diff, usage: [] }, config)).toMatchObject({ cost_source: "estimated", cost_estimated: 1, tokens: 320 });
  });

  it("tokens prefer the transcript, then OTLP, then the other readers", () => {
    const otelOnly = resolveCost({ ...diff, usage: [usage("claude-code-otel", { inputTokens: 7, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), usage("codex")] }, config);
    expect(otelOnly.tokens).toBe(7);
    const codex = resolveCost({ ...diff, usage: [usage("codex", { cacheWriteTokens: null })] }, config);
    expect(codex.tokens).toBe(60);
  });
});
