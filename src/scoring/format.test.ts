import { afterEach, describe, expect, it, vi } from "vitest";
import { printScoreReport, unrecognisedTestNote } from "./format";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const t = (failed: number, unparsed?: number | boolean) => ({ kind: "test" as const, failed, unparsed });

describe("unrecognisedTestNote", () => {
  it("is null when both test results were read", () => {
    expect(unrecognisedTestNote([t(0)], [t(2)])).toBeNull();
    expect(unrecognisedTestNote([], [])).toBeNull();
  });

  it("says the baseline output was not recognised and tests were not scored", () => {
    expect(unrecognisedTestNote([t(0, 1)], [t(0)])).toMatch(/baseline test output was not recognised.*tests were not scored/i);
  });

  it("says a failing final run with unrecognised output counts as a suite that produced no results", () => {
    expect(unrecognisedTestNote([t(0)], [t(1, true)])).toMatch(/final test run failed.*not recognised.*no results/i);
  });

  it("says a clean final run with unrecognised output was not scored", () => {
    expect(unrecognisedTestNote([t(0)], [t(0, 1)])).toMatch(/final test output was not recognised.*not scored/i);
  });

  it("names the runners Skry reads", () => {
    expect(unrecognisedTestNote([t(0, 1)], [t(0, 1)])).toMatch(/Vitest, Jest, node --test and pytest/);
  });
});

describe("printScoreReport", () => {
  afterEach(() => vi.restoreAllMocks());

  it("prints the note when there is one", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    printScoreReport({ score: 100, breakdown: [] }, [], "Test output was not recognised.");
    const text = log.mock.calls.map((c) => strip(String(c[0]))).join("\n");
    expect(text).toContain("! Test output was not recognised.");
    expect(text).not.toContain("baseline unchanged");
  });
});
