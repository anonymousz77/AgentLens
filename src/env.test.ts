import { describe, expect, it } from "vitest";
import { readEnv, readIntEnv } from "./env";

describe("readEnv", () => {
  it("reads SKRY_* variables", () => {
    expect(readEnv("DASHBOARD_PORT", { SKRY_DASHBOARD_PORT: "5000" })).toBe("5000");
  });

  it("treats empty strings as unset", () => {
    expect(readEnv("WATCH_QUIET", { SKRY_WATCH_QUIET: "" })).toBeUndefined();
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
