import { describe, expect, it, vi } from "vitest";
import { snapshotChecker } from "./snapshotChecks";
import type { PreCheckResult } from "../pipeline";

const result = (passed: number): PreCheckResult[] => [
  { kind: "test", passed, failed: 0, total: passed, coverage_pct: null, runtime_ms: 1, raw_output: "" },
];

describe("snapshotChecker", () => {
  it("uses the live-tree run when nothing changed on disk since the snapshot", async () => {
    let events = 0;
    const runLive = vi.fn(async () => result(1));
    const runAtSnapshot = vi.fn(async () => result(2));
    const check = snapshotChecker({ events: () => events, runLive, runAtSnapshot, settle: async () => {} });
    expect(await check("s1", 0)).toEqual(result(1));
    expect(runAtSnapshot).not.toHaveBeenCalled();
  });

  it("re-checks the snapshot in isolation when files changed during the live run", async () => {
    let events = 0;
    const runLive = vi.fn(async () => {
      events++; // the next session's agent edits a file while checks run
      return result(1);
    });
    const runAtSnapshot = vi.fn(async () => result(2));
    const check = snapshotChecker({ events: () => events, runLive, runAtSnapshot, settle: async () => {} });
    expect(await check("s1", 0)).toEqual(result(2));
    expect(runAtSnapshot).toHaveBeenCalledWith("s1");
  });

  it("counts writes that are only reported after the run (watcher write-finish delay)", async () => {
    let events = 0;
    const check = snapshotChecker({
      events: () => events,
      runLive: async () => result(1),
      runAtSnapshot: async () => result(2),
      settle: async () => {
        events++;
      },
    });
    expect(await check("s1", 0)).toEqual(result(2));
  });

  it("lets the live run store its results only if no file changed during it", async () => {
    let events = 0;
    const verdicts: boolean[] = [];
    const check = snapshotChecker({
      events: () => events,
      runLive: async (_sha, mayStore) => {
        events++; // edited (and perhaps reverted) while checks ran
        verdicts.push(await mayStore());
        return result(1);
      },
      runAtSnapshot: async () => result(2),
      settle: async () => {},
    });
    expect(await check("s1", 0)).toEqual(result(2));
    expect(verdicts).toEqual([false]);

    const quiet = snapshotChecker({
      events: () => 0,
      runLive: async (_sha, mayStore) => {
        verdicts.push(await mayStore());
        return result(1);
      },
      runAtSnapshot: async () => result(2),
      settle: async () => {},
    });
    expect(await quiet("s1", 0)).toEqual(result(1));
    expect(verdicts).toEqual([false, true]);
  });

  it("skips the live run when files already changed between the snapshot and the check", async () => {
    const runLive = vi.fn(async () => result(1));
    const check = snapshotChecker({ events: () => 3, runLive, runAtSnapshot: async () => result(2), settle: async () => {} });
    expect(await check("s1", 1)).toEqual(result(2));
    expect(runLive).not.toHaveBeenCalled();
  });
});
