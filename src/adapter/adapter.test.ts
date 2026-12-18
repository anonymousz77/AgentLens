import { describe, it, expect } from "vitest";
import { generateAdapterRecipe } from "../commands/adapter";

describe("generateAdapterRecipe", () => {
  it("aider recipe is non-empty and contains skry run", () => {
    const recipe = generateAdapterRecipe("aider");
    expect(recipe.length).toBeGreaterThan(0);
    expect(recipe).toContain("skry run");
  });

  it("aider recipe references the aider tool", () => {
    const recipe = generateAdapterRecipe("aider");
    expect(recipe).toContain("aider");
  });

  it("aider recipe includes a TEMPLATE notice", () => {
    const recipe = generateAdapterRecipe("aider");
    expect(recipe).toContain("TEMPLATE");
  });

  it("claude-code recipe is non-empty and contains skry run", () => {
    const recipe = generateAdapterRecipe("claude-code");
    expect(recipe.length).toBeGreaterThan(0);
    expect(recipe).toContain("skry run");
  });

  it("claude-code recipe points to skry hooks install, not a hand-written hook", () => {
    const recipe = generateAdapterRecipe("claude-code");
    expect(recipe).toContain("skry hooks install");
    expect(recipe).not.toContain("skry session end");
  });

  it("unknown tool returns a non-empty generic recipe", () => {
    const recipe = generateAdapterRecipe("some-unknown-tool");
    expect(recipe.length).toBeGreaterThan(0);
    expect(recipe).toContain("skry run");
    expect(recipe).toContain("some-unknown-tool");
  });

  it("two different tools return different recipes", () => {
    const aider = generateAdapterRecipe("aider");
    const claudeCode = generateAdapterRecipe("claude-code");
    expect(aider).not.toBe(claudeCode);
  });
});
