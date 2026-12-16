import { describe, expect, it } from "vitest";
import { hardenProcessEnv } from "./bootstrap";

describe("hardenProcessEnv", () => {
  it("stops Windows from resolving executables in the current directory", () => {
    const env: NodeJS.ProcessEnv = {};
    hardenProcessEnv(env, "win32");
    expect(env["NoDefaultCurrentDirectoryInExePath"]).toBe("1");
  });

  it("leaves other platforms unchanged", () => {
    const env: NodeJS.ProcessEnv = {};
    hardenProcessEnv(env, "linux");
    expect(env).toEqual({});
  });
});
