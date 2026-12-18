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

  it("aider recipe explains the reported cost and the backfill command", () => {
    const recipe = generateAdapterRecipe("aider");
    expect(recipe).toContain("--agent aider");
    expect(recipe).toContain(".aider.chat.history.md");
    expect(recipe).toContain("skry ingest aider");
  });

  it("codex and gemini have their own recipes that read the agent's records", () => {
    for (const tool of ["codex", "gemini"]) {
      const recipe = generateAdapterRecipe(tool);
      expect(recipe).toContain(`skry run --agent ${tool}`);
      expect(recipe).toContain(`skry ingest ${tool}`);
      expect(recipe).toContain("unknown rather than estimated");
    }
  });

  it("two different tools return different recipes", () => {
    const aider = generateAdapterRecipe("aider");
    const claudeCode = generateAdapterRecipe("claude-code");
    expect(aider).not.toBe(claudeCode);
  });
});
