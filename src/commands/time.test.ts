import { describe, expect, it } from "vitest";
import { localTime } from "./time";

describe("localTime", () => {
  it("formats an ISO time or epoch milliseconds in local time, the way skry sessions shows it", () => {
    const iso = "2026-12-18T10:05:00.000Z";
    const expected = new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    expect(localTime(iso)).toBe(expected);
    expect(localTime(Date.parse(iso))).toBe(expected);
  });

  it("returns text it cannot read unchanged", () => {
    expect(localTime("not a time")).toBe("not a time");
  });
});
