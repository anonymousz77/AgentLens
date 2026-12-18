import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { HookInputError, MAX_INPUT_BYTES, parseHookInput, readLimited } from "./hookInput";
import { Readable } from "node:stream";

const claude = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    session_id: "abc-123",
    transcript_path: "/home/u/.claude/projects/p/abc-123.jsonl",
    cwd: "/work/repo",
    hook_event_name: "SessionStart",
    source: "startup",
    model: "claude-opus-5-5",
    ...extra,
  });

describe("parseHookInput (Claude Code)", () => {
  it("copies only the allow-listed fields", () => {
    const input = parseHookInput("claude-code", "SessionStart", claude({ prompt: "secret", last_assistant_message: "x" }));
    expect(input).toEqual({
      agent: "claude-code",
      event: "SessionStart",
      agentSessionId: "abc-123",
      transcriptPath: "/home/u/.claude/projects/p/abc-123.jsonl",
      cwd: "/work/repo",
      source: "startup",
      reason: null,
      model: "claude-opus-5-5",
      workspaceRoots: [],
      toolName: null,
      durationMs: null,
      toolUseId: null,
      interrupted: false,
    });
    expect(JSON.stringify(input)).not.toContain("secret");
  });

  it("takes the event from the installed command, not the input", () => {
    expect(parseHookInput("claude-code", "SessionEnd", claude({ hook_event_name: "SessionStart" })).event).toBe("SessionEnd");
  });

  it("ignores fields of the wrong type instead of copying them", () => {
    const input = parseHookInput("claude-code", "SessionStart", claude({ model: { id: "m" }, reason: 5, cwd: ["/x"] }));
    expect(input.model).toBeNull();
    expect(input.reason).toBeNull();
    expect(input.cwd).toBeNull();
  });

  it.each(["", "a b", "../x", "a/b", "x".repeat(129), "é"])("rejects the session id %j", (id) => {
    expect(() => parseHookInput("claude-code", "SessionStart", claude({ session_id: id }))).toThrow(
      expect.objectContaining({ code: "bad-session-id" })
    );
  });

  it("rejects a missing session id", () => {
    expect(() => parseHookInput("claude-code", "SessionStart", JSON.stringify({ cwd: "/x" }))).toThrow(
      expect.objectContaining({ code: "bad-session-id" })
    );
  });

  it("rejects input that is not a JSON object", () => {
    for (const raw of ["", "nope", "[1]", "null", "42"]) {
      expect(() => parseHookInput("claude-code", "SessionStart", raw)).toThrow(
        expect.objectContaining({ code: "bad-json" })
      );
    }
  });

  it("drops over-long strings", () => {
    expect(parseHookInput("claude-code", "SessionStart", claude({ cwd: "x".repeat(5000) })).cwd).toBeNull();
  });

  it("never carries the input text in its error message", () => {
    try {
      parseHookInput("claude-code", "SessionStart", '{"prompt": "CANARY-123", broken');
      throw new Error("expected a failure");
    } catch (e) {
      expect(e).toBeInstanceOf(HookInputError);
      expect(String((e as Error).message)).not.toContain("CANARY");
      expect(String((e as Error).stack)).not.toContain("CANARY");
    }
  });
});

describe("parseHookInput (Cursor)", () => {
  it("maps conversation_id and keeps only counts and names", () => {
    const input = parseHookInput(
      "cursor",
      "postToolUse",
      JSON.stringify({
        conversation_id: "conv_1",
        hook_event_name: "postToolUse",
        workspace_roots: ["/work/repo", 7, "/other"],
        tool_name: "Shell",
        duration: 1520,
        user_email: "someone@example.com",
        tool_input: { command: "rm -rf /" },
      })
    );
    expect(input.agentSessionId).toBe("conv_1");
    expect(input.workspaceRoots).toEqual(["/work/repo", "/other"]);
    expect(input.toolName).toBe("Shell");
    expect(input.durationMs).toBe(1520);
    expect(JSON.stringify(input)).not.toContain("example.com");
    expect(JSON.stringify(input)).not.toContain("rm -rf");
  });

  it("ignores a negative or non-finite duration", () => {
    const parse = (duration: unknown) =>
      parseHookInput("cursor", "postToolUse", JSON.stringify({ conversation_id: "c", duration })).durationMs;
    expect(parse(-1)).toBeNull();
    expect(parse("12")).toBeNull();
    expect(parse(1e400)).toBeNull();
  });
});

const RECORD_KEYS = [
  "agent",
  "agentSessionId",
  "cwd",
  "durationMs",
  "event",
  "interrupted",
  "model",
  "reason",
  "source",
  "toolName",
  "toolUseId",
  "transcriptPath",
  "workspaceRoots",
];

describe("allow-list property (threat C1)", () => {
  it("no value outside the allow-list ever reaches the parsed record", () => {
    const allowed = new Set(["session_id", "transcript_path", "cwd", "hook_event_name", "source", "reason", "model"]);
    fc.assert(
      fc.property(
        fc.dictionary(
          fc.string({ minLength: 1, maxLength: 12 }).filter((k) => !allowed.has(k) && k !== "__proto__"),
          fc.jsonValue()
        ),
        (extra) => {
          const raw = JSON.stringify({ ...extra, session_id: "s1" }).replace(/}$/, ',"zz_canary":"CANARY-7f3a"}');
          const parsed = parseHookInput("claude-code", "SessionStart", raw);
          expect(JSON.stringify(parsed)).not.toContain("CANARY-7f3a");
          expect(Object.keys(parsed).sort()).toEqual(RECORD_KEYS);
        }
      ),
      { numRuns: 300 }
    );
  });
});

describe("readLimited", () => {
  it("reads a stream under the limit", async () => {
    await expect(readLimited(Readable.from([Buffer.from("ab"), Buffer.from("c")]), 10)).resolves.toBe("abc");
  });

  it("refuses input over the limit", async () => {
    await expect(readLimited(Readable.from([Buffer.alloc(6), Buffer.alloc(6)]), 10)).rejects.toMatchObject({
      code: "input-too-large",
    });
  });

  it("caps hook input at 1 MiB", () => {
    expect(MAX_INPUT_BYTES).toBe(1024 * 1024);
  });
});
