import { beforeEach, describe, expect, it, vi } from "vitest";
import { readEnv, readIntEnv, resetEnvWarnings } from "./env";

beforeEach(() => resetEnvWarnings());

describe("readEnv", () => {
  it("reads SKRY_* first", () => {
    const warn = vi.fn();
    expect(readEnv("DASHBOARD_PORT", { SKRY_DASHBOARD_PORT: "5000", AGENTLENS_DASHBOARD_PORT: "6000" }, warn)).toBe("5000");
    expect(warn).not.toHaveBeenCalled();
  });

  it("falls back to AGENTLENS_* with a single deprecation notice", () => {
    const warn = vi.fn();
    const env = { AGENTLENS_DASHBOARD_PORT: "6000" };
    expect(readEnv("DASHBOARD_PORT", env, warn)).toBe("6000");
    expect(readEnv("DASHBOARD_PORT", env, warn)).toBe("6000");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain("SKRY_DASHBOARD_PORT");
  });

  it("treats empty strings as unset", () => {
    expect(readEnv("WATCH_QUIET", { SKRY_WATCH_QUIET: "", AGENTLENS_WATCH_QUIET: "" }, vi.fn())).toBeUndefined();
  });
});

describe("readIntEnv", () => {
  it.each([
    [{ SKRY_WATCH_QUIET: "30" }, 30],
    [{ SKRY_WATCH_QUIET: "abc" }, 45],
    [{ SKRY_WATCH_QUIET: "-5" }, 45],
    [{ SKRY_WATCH_QUIET: "2.5" }, 45],
    [{}, 45],
  ])("%o → %d", (env, expected) => {
    expect(readIntEnv("WATCH_QUIET", 45, env)).toBe(expected);
  });
});
