import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bisectFirstBad } from "./bisect";

describe("bisectFirstBad properties", () => {
  const scenario = fc
    .integer({ min: 2, max: 5000 })
    .chain((n) => fc.record({ n: fc.constant(n), first: fc.integer({ min: 1, max: n - 1 }) }));

  it("finds the first bad index of any monotone history", async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ n, first }) => {
        expect(await bisectFirstBad(n, (i) => i >= first)).toBe(first);
      })
    );
  });

  it("probes at most ceil(log2(n)) distinct commits, never the endpoints", async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ n, first }) => {
        const probes: number[] = [];
        await bisectFirstBad(n, (i) => {
          probes.push(i);
          return i >= first;
        });
        expect(new Set(probes).size).toBe(probes.length);
        expect(probes.length).toBeLessThanOrEqual(Math.ceil(Math.log2(n)));
        for (const p of probes) {
          expect(p).toBeGreaterThanOrEqual(1);
          expect(p).toBeLessThanOrEqual(n - 2);
        }
      })
    );
  });

  it("gives the same answer for a synchronous and an asynchronous oracle", async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ n, first }) => {
        const sync = await bisectFirstBad(n, (i) => i >= first);
        const async_ = await bisectFirstBad(n, async (i) => i >= first);
        expect(async_).toBe(sync);
      })
    );
  });

  it("returns -1 when there is nothing to search", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: -5, max: 1 }), async (n) => {
        expect(await bisectFirstBad(n, () => true)).toBe(-1);
      })
    );
  });
});
