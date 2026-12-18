import { describe, expect, it } from "vitest";
import { PRICING_TAKEN, isPricedModel, priceRequest, type PricedRequest } from "./pricing";

const M = 1_000_000;
const req = (model: string, extra: Partial<PricedRequest> = {}): PricedRequest => ({
  model,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
  ...extra,
});

describe("pricing table (published list, taken " + PRICING_TAKEN + ")", () => {
  // Each row: model, input, 5m write, 1h write, cache read, output (USD per MTok), as published.
  const published: Array<[string, number, number, number, number, number]> = [
    ["claude-fable-5-2", 8, 10, 16, 0.2, 40],
    ["claude-mythos-5-2", 8, 10, 16, 0.2, 40],
    ["claude-fable-5-1", 10, 12.5, 20, 0.25, 50],
    ["claude-fable-5", 10, 12.5, 20, 1, 50],
    ["claude-opus-5-5", 4, 5, 8, 0.2, 20],
    ["claude-opus-5", 5, 6.25, 10, 0.5, 25],
    ["claude-opus-4-8", 5, 6.25, 10, 0.5, 25],
    ["claude-opus-4-7", 5, 6.25, 10, 0.5, 25],
    ["claude-opus-4-6", 5, 6.25, 10, 0.5, 25],
    ["claude-opus-4-5-20251101", 5, 6.25, 10, 0.5, 25],
    ["claude-opus-4-1-20250805", 15, 18.75, 30, 1.5, 75],
    ["claude-opus-4-20250514", 15, 18.75, 30, 1.5, 75],
    ["claude-sonnet-5-5", 2, 2.5, 4, 0.1, 10],
    ["claude-sonnet-5", 2, 2.5, 4, 0.2, 10],
    ["claude-sonnet-4-6", 3, 3.75, 6, 0.3, 15],
    ["claude-sonnet-4-5-20250929", 3, 3.75, 6, 0.3, 15],
    ["claude-sonnet-4-20250514", 3, 3.75, 6, 0.3, 15],
    ["claude-haiku-5-5", 0.1, 0.125, 0.2, 0.01, 0.5],
    ["claude-haiku-4-5-20251001", 1, 1.25, 2, 0.1, 5],
  ];
  for (const [model, input, w5, w1h, read, output] of published) {
    // 100,000 tokens at a time: at most the prompt size before Haiku 5.5's long-prompt rates.
    it(`${model}: each kind of token costs the published rate`, () => {
      expect(priceRequest(req(model, { inputTokens: M / 10 }))).toBeCloseTo(input / 10, 9);
      expect(priceRequest(req(model, { cacheWrite5mTokens: M / 10 }))).toBeCloseTo(w5 / 10, 9);
      expect(priceRequest(req(model, { cacheWrite1hTokens: M / 10 }))).toBeCloseTo(w1h / 10, 9);
      expect(priceRequest(req(model, { cacheReadTokens: M / 10 }))).toBeCloseTo(read / 10, 9);
      expect(priceRequest(req(model, { outputTokens: M }))).toBeCloseTo(output, 9);
    });
  }

  it("matches a total Claude Code itself reported for one model on a real session", () => {
    // Token counts and cost from a Claude Code `cost-state` record (Opus 5.5):
    // the table reproduces Claude Code's own figure to the cent.
    const cost = priceRequest(
      req("claude-opus-5-5", {
        inputTokens: 115_042,
        outputTokens: 1_829_622,
        cacheReadTokens: 389_228_217,
        cacheWrite5mTokens: 3_365_644,
        cacheWrite1hTokens: 5_392_140,
      })
    );
    expect(cost).toBeCloseTo(174.8636, 3);
  });

  it("charges Claude Haiku 5.5's higher rates for a prompt over 100,000 tokens", () => {
    expect(priceRequest(req("claude-haiku-5-5", { inputTokens: 100_000, outputTokens: M }))).toBeCloseTo(0.01 + 0.5, 9);
    // Cache reads count toward the prompt length.
    expect(priceRequest(req("claude-haiku-5-5", { inputTokens: 1, cacheReadTokens: 100_000, outputTokens: M }))).toBeCloseTo(
      (1 * 0.5 + 100_000 * 0.05) / M + 2.5,
      9
    );
  });

  it("applies fast mode rates with the cache multipliers on top, and only where fast mode exists", () => {
    expect(priceRequest(req("claude-opus-5-5", { inputTokens: M, outputTokens: M, speed: "fast" }))).toBeCloseTo(8 + 40, 9);
    expect(priceRequest(req("claude-opus-5-5", { cacheReadTokens: M, speed: "fast" }))).toBeCloseTo(8 * 0.05, 9);
    expect(priceRequest(req("claude-opus-5-5", { cacheWrite1hTokens: M, speed: "fast" }))).toBeCloseTo(16, 9);
    expect(priceRequest(req("claude-fable-5-2", { outputTokens: M, speed: "fast" }))).toBeCloseTo(80, 9);
    expect(priceRequest(req("claude-sonnet-5-5", { outputTokens: M, speed: "fast" }))).toBeNull();
  });

  it("applies 1.1x for US-only inference on Claude 4.6 and later, and refuses it on earlier models", () => {
    expect(priceRequest(req("claude-sonnet-4-6", { outputTokens: M, inferenceGeo: "us" }))).toBeCloseTo(16.5, 9);
    expect(priceRequest(req("claude-opus-5-5", { outputTokens: M, inferenceGeo: "global" }))).toBeCloseTo(20, 9);
    expect(priceRequest(req("claude-haiku-4-5-20251001", { outputTokens: M, inferenceGeo: "us" }))).toBeNull();
    expect(priceRequest(req("claude-opus-5-5", { outputTokens: M, inferenceGeo: "eu" }))).toBeNull();
  });

  it("never guesses: unknown models, Bedrock ids and other service tiers are null", () => {
    expect(priceRequest(req("claude-unlisted-9", { inputTokens: 1 }))).toBeNull();
    expect(priceRequest(req("us.anthropic.claude-opus-5-5", { inputTokens: 1 }))).toBeNull();
    expect(priceRequest(req("gpt-5", { inputTokens: 1 }))).toBeNull();
    expect(priceRequest(req("claude-opus-5-5", { inputTokens: 1, serviceTier: "priority" }))).toBeNull();
    expect(priceRequest(req("claude-opus-5-5", { inputTokens: 1, speed: "turbo" }))).toBeNull();
    expect(priceRequest(req("toString", { inputTokens: 1 }))).toBeNull();
    expect(isPricedModel("constructor")).toBe(false);
    expect(isPricedModel("claude-opus-5-5")).toBe(true);
  });
});
