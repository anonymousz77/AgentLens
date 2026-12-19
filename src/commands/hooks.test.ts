import { describe, expect, it } from "vitest";
import { notOnPathHint } from "./hooks";

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("notOnPathHint", () => {
  it("offers a fix that works before the package is published", () => {
    const text = plain(notOnPathHint());
    expect(text).toMatch(/npm link/);
    expect(text).toMatch(/npm i -g skry\b.*once it is published/);
    expect(text).not.toMatch(/Install Skry globally \(npm i -g skry\)/);
  });
});
