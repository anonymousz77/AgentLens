/**
 * Claude model prices for the `priced` cost source (docs/designs/capture.md
 * §9). Rates are USD per million tokens from Anthropic's published price list
 * (https://platform.claude.com/docs/en/about-claude/pricing), taken on
 * PRICING_TAKEN. A model that is not listed, or a request whose pricing
 * modifiers the list does not cover, is priced as null: never a guess.
 *
 * Model ids are the Claude API ids (also used by Claude Platform on AWS,
 * Microsoft Foundry and Google Cloud). Bedrock-style ids
 * (`anthropic.…`, `us.anthropic.…`) are deliberately absent: AWS sets its own
 * prices there, including a regional premium.
 */

export const PRICING_TAKEN = "2026-12-18";
export const PRICING_SOURCE = "https://platform.claude.com/docs/en/about-claude/pricing";

export interface Rates {
  input: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  output: number;
}

interface ModelPrice {
  /** Standard rates. */
  base: Rates;
  /**
   * Claude Haiku 5.5 charges more for a request whose prompt (input, cache
   * reads and cache writes together) is over this many tokens.
   */
  longPrompt?: { over: number; rates: Rates };
  /** Fast mode input and output rates; cache multipliers apply on top. */
  fast?: { input: number; output: number };
  /** Cache read rate as a multiple of input (0.1 unless the list says otherwise). */
  cacheReadMultiplier: number;
  /** Claude 4.6 and later: US-only inference (`inference_geo: "us"`) costs 1.1x. */
  geoUs: boolean;
}

const r = (input: number, cacheWrite5m: number, cacheWrite1h: number, cacheRead: number, output: number): Rates => ({
  input,
  cacheWrite5m,
  cacheWrite1h,
  cacheRead,
  output,
});

const FABLE_5_2: ModelPrice = { base: r(8, 10, 16, 0.2, 40), fast: { input: 16, output: 80 }, cacheReadMultiplier: 0.025, geoUs: true };
const FABLE_5_1: ModelPrice = { base: r(10, 12.5, 20, 0.25, 50), cacheReadMultiplier: 0.025, geoUs: true };
const FABLE_5: ModelPrice = { base: r(10, 12.5, 20, 1, 50), cacheReadMultiplier: 0.1, geoUs: true };
const OPUS_5_5: ModelPrice = { base: r(4, 5, 8, 0.2, 20), fast: { input: 8, output: 40 }, cacheReadMultiplier: 0.05, geoUs: true };
const OPUS_5: ModelPrice = { base: r(5, 6.25, 10, 0.5, 25), fast: { input: 10, output: 50 }, cacheReadMultiplier: 0.1, geoUs: true };
const OPUS_4_6_TO_4_8: ModelPrice = { base: r(5, 6.25, 10, 0.5, 25), cacheReadMultiplier: 0.1, geoUs: true };
const OPUS_4_5: ModelPrice = { base: r(5, 6.25, 10, 0.5, 25), cacheReadMultiplier: 0.1, geoUs: false };
const OPUS_4_AND_4_1: ModelPrice = { base: r(15, 18.75, 30, 1.5, 75), cacheReadMultiplier: 0.1, geoUs: false };
const SONNET_5_5: ModelPrice = { base: r(2, 2.5, 4, 0.1, 10), cacheReadMultiplier: 0.05, geoUs: true };
const SONNET_5: ModelPrice = { base: r(2, 2.5, 4, 0.2, 10), cacheReadMultiplier: 0.1, geoUs: true };
const SONNET_4_6: ModelPrice = { base: r(3, 3.75, 6, 0.3, 15), cacheReadMultiplier: 0.1, geoUs: true };
const SONNET_4_AND_4_5: ModelPrice = { base: r(3, 3.75, 6, 0.3, 15), cacheReadMultiplier: 0.1, geoUs: false };
const HAIKU_5_5: ModelPrice = {
  base: r(0.1, 0.125, 0.2, 0.01, 0.5),
  longPrompt: { over: 100_000, rates: r(0.5, 0.625, 1, 0.05, 2.5) },
  cacheReadMultiplier: 0.1,
  geoUs: true,
};
const HAIKU_4_5: ModelPrice = { base: r(1, 1.25, 2, 0.1, 5), cacheReadMultiplier: 0.1, geoUs: false };

/** Per Claude API model id. Mythos rates equal Fable's at the same version. */
const MODELS: Readonly<Record<string, ModelPrice>> = {
  "claude-fable-5-2": FABLE_5_2,
  "claude-mythos-5-2": FABLE_5_2,
  "claude-fable-5-1": FABLE_5_1,
  "claude-mythos-5-1": FABLE_5_1,
  "claude-fable-5": FABLE_5,
  "claude-mythos-5": FABLE_5,
  "claude-opus-5-5": OPUS_5_5,
  "claude-opus-5": OPUS_5,
  "claude-opus-4-8": OPUS_4_6_TO_4_8,
  "claude-opus-4-7": OPUS_4_6_TO_4_8,
  "claude-opus-4-6": OPUS_4_6_TO_4_8,
  "claude-opus-4-5": OPUS_4_5,
  "claude-opus-4-5-20251101": OPUS_4_5,
  "claude-opus-4-1": OPUS_4_AND_4_1,
  "claude-opus-4-1-20250805": OPUS_4_AND_4_1,
  "claude-opus-4-0": OPUS_4_AND_4_1,
  "claude-opus-4-20250514": OPUS_4_AND_4_1,
  "claude-sonnet-5-5": SONNET_5_5,
  "claude-sonnet-5": SONNET_5,
  "claude-sonnet-4-6": SONNET_4_6,
  "claude-sonnet-4-5": SONNET_4_AND_4_5,
  "claude-sonnet-4-5-20250929": SONNET_4_AND_4_5,
  "claude-sonnet-4-0": SONNET_4_AND_4_5,
  "claude-sonnet-4-20250514": SONNET_4_AND_4_5,
  "claude-haiku-5-5": HAIKU_5_5,
  "claude-haiku-4-5": HAIKU_4_5,
  "claude-haiku-4-5-20251001": HAIKU_4_5,
};

export function isPricedModel(model: string): boolean {
  return Object.prototype.hasOwnProperty.call(MODELS, model);
}

export interface PricedRequest {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Cache writes to the 5-minute cache. */
  cacheWrite5mTokens: number;
  /** Cache writes to the 1-hour cache. */
  cacheWrite1hTokens: number;
  /** `usage.speed`: "standard" (or absent) or "fast". */
  speed?: string | null;
  /** `usage.service_tier`: only "standard" (or absent) is priced. */
  serviceTier?: string | null;
  /** `usage.inference_geo`: "global" (or absent) or "us". */
  inferenceGeo?: string | null;
}

/**
 * Cost of one API response in USD, or null when the model or one of its
 * pricing modifiers is not in the published list this table was taken from.
 */
export function priceRequest(req: PricedRequest): number | null {
  const price = Object.prototype.hasOwnProperty.call(MODELS, req.model) ? MODELS[req.model] : undefined;
  if (price === undefined) return null;
  const tier = req.serviceTier ?? "standard";
  if (tier !== "standard") return null;

  const prompt = req.inputTokens + req.cacheReadTokens + req.cacheWrite5mTokens + req.cacheWrite1hTokens;
  let rates = price.longPrompt !== undefined && prompt > price.longPrompt.over ? price.longPrompt.rates : price.base;

  const speed = req.speed ?? "standard";
  if (speed === "fast") {
    if (price.fast === undefined) return null;
    const input = price.fast.input;
    rates = { input, cacheWrite5m: input * 1.25, cacheWrite1h: input * 2, cacheRead: input * price.cacheReadMultiplier, output: price.fast.output };
  } else if (speed !== "standard") {
    return null;
  }

  let multiplier = 1;
  const geo = req.inferenceGeo ?? "global";
  if (geo === "us") {
    if (!price.geoUs) return null;
    multiplier = 1.1;
  } else if (geo !== "global") {
    return null;
  }

  const usd =
    req.inputTokens * rates.input +
    req.cacheWrite5mTokens * rates.cacheWrite5m +
    req.cacheWrite1hTokens * rates.cacheWrite1h +
    req.cacheReadTokens * rates.cacheRead +
    req.outputTokens * rates.output;
  return (usd * multiplier) / 1_000_000;
}
