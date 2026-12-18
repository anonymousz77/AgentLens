import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CANARY, generateClaudeTranscript, responseLines, type ResponseSpec } from "../../test/fixtures/capture/generate";
import { TranscriptAccumulator, claudeProjectsRoots, readClaudeTranscript, resolveTranscriptFiles } from "./claudeTranscript";
import type { AgentUsage } from "./usage";

let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skry-transcript-")));
  env = { CLAUDE_CONFIG_DIR: root };
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

async function read(fx: ReturnType<typeof generateClaudeTranscript>): Promise<AgentUsage> {
  const found = resolveTranscriptFiles(fx.transcriptPath, fx.sessionId, { CLAUDE_CONFIG_DIR: path.dirname(fx.projectsDir) });
  if ("rejected" in found) throw new Error(found.rejected);
  return readClaudeTranscript(found.files, fx.window, fx.sessionId);
}

function expectUsage(actual: AgentUsage, expected: AgentUsage): void {
  const { costUsd: a, ...restA } = actual;
  const { costUsd: e, ...restE } = expected;
  expect(restA).toEqual(restE);
  if (e === null) expect(a).toBeNull();
  else expect(a).toBeCloseTo(e, 9);
}

describe("Claude Code transcript reader: contract with generated fixtures", () => {
  const variants = [
    { name: "split responses only", opts: {} },
    { name: "subagents", opts: { subagents: 3 } },
    { name: "a truncated last line", opts: { truncateLast: true } },
    { name: "lines outside the window (a resumed session)", opts: { outsideWindow: 3 } },
    { name: "malformed lines", opts: { garbage: 4 } },
    { name: "mid-stream copies with smaller output counts", opts: { streamedCopies: 2 } },
    { name: "no request ids (older transcripts)", opts: { noRequestIds: true } },
    { name: "everything at once", opts: { subagents: 2, truncateLast: true, outsideWindow: 2, garbage: 2, streamedCopies: 1, responses: 60 } },
  ];
  for (const [i, v] of variants.entries()) {
    it(`matches the expected usage: ${v.name}`, async () => {
      for (const seed of [11 + i, 101 + i, 1001 + i]) {
        const dir = path.join(root, `s${seed}`);
        const fx = generateClaudeTranscript(dir, { seed, ...v.opts });
        expectUsage(await read(fx), fx.expected);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("prices a session whose models are all listed, and reports null for an unlisted one", async () => {
    const priced = generateClaudeTranscript(path.join(root, "a"), { seed: 7, subagents: 1 });
    const usage = await read(priced);
    expect(usage.costSource).toBe("priced");
    expect(usage.costUsd).toBeGreaterThan(0);

    const unknown = generateClaudeTranscript(path.join(root, "b"), { seed: 7, unknownModel: true });
    const u2 = await read(unknown);
    expect(u2.costUsd).toBeNull();
    expect(u2.costSource).toBeNull();
    // Tokens are still counted: only the price is unknown.
    expect(u2.outputTokens).toBe(unknown.expected.outputTokens);
    expect(u2.outputTokens).toBeGreaterThan(0);
  });

  it("names the model with the most output tokens as the session model", async () => {
    const fx = generateClaudeTranscript(path.join(root, "m"), { seed: 3, subagents: 4 });
    const usage = await read(fx);
    expect(usage.model).toBe(fx.expected.model);
    expect(Object.keys(usage.responsesByModel ?? {})).toContain("claude-haiku-5-5");
  });

  it("withholds the numbers when more than half the lines are malformed", async () => {
    const fx = generateClaudeTranscript(path.join(root, "g"), { seed: 5, responses: 2 });
    const lines = fs.readFileSync(fx.transcriptPath, "utf8").split("\n").filter(Boolean);
    fs.appendFileSync(fx.transcriptPath, Array.from({ length: lines.length + 2 }, () => "<html>not a transcript</html>").join("\n") + "\n");
    const usage = await read(fx);
    expect(usage.parseStats?.failed).toBe(true);
    expect(usage.inputTokens).toBeNull();
    expect(usage.outputTokens).toBeNull();
    expect(usage.costUsd).toBeNull();
    expect(usage.toolCalls).toEqual([]);
  });

  it("skips and counts a line over the 8 MiB cap without reading it", async () => {
    const fx = generateClaudeTranscript(path.join(root, "o"), { seed: 9, responses: 3 });
    const huge = JSON.stringify({ type: "user", message: { role: "user", content: "x".repeat(8 * 1024 * 1024 + 10) }, timestamp: new Date(fx.window.startMs + 1000).toISOString() });
    fs.appendFileSync(fx.transcriptPath, huge + "\n");
    const usage = await read(fx);
    expect(usage.parseStats?.oversize).toBe(1);
    expect(usage.outputTokens).toBe(fx.expected.outputTokens);
  });

  it("matches tool calls to results by id: count, errors and duration; unmatched calls have no duration", () => {
    const acc = new TranscriptAccumulator({ startMs: 0, endMs: Number.MAX_SAFE_INTEGER });
    const t0 = Date.parse("2026-12-18T10:00:00Z");
    const resp: ResponseSpec = {
      messageId: "msg_1",
      requestId: "req_1",
      model: "claude-opus-5-5",
      at: t0,
      input: 1,
      output: 2,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      blocks: [
        { id: "t1", name: "Bash", resultAfterMs: 1500, error: true },
        { id: "t2", name: "Bash", resultAfterMs: 500, error: false },
        { id: "t3", name: "Read", resultAfterMs: null, error: false },
      ],
      sidechain: false,
    };
    for (const l of responseLines(resp, { sessionId: "s", cwd: "/w" })) acc.line(l);
    const result = (id: string, ms: number, isError: boolean) =>
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: CANARY, ...(isError ? { is_error: true } : {}) }] }, timestamp: new Date(t0 + ms).toISOString() });
    acc.line(result("t1", 1500, true));
    acc.line(result("t2", 500, false));
    expect(acc.result("s").toolCalls).toEqual([
      { name: "Bash", count: 2, errors: 1, totalMs: 2000 },
      { name: "Read", count: 1, errors: 0, totalMs: null },
    ]);
  });

  it("prices 1-hour cache writes at 2x and 5-minute ones at 1.25x the input rate", () => {
    const acc = new TranscriptAccumulator({ startMs: 0, endMs: Number.MAX_SAFE_INTEGER });
    const line = (cc: unknown) =>
      JSON.stringify({
        type: "assistant",
        requestId: "r",
        timestamp: "2026-12-18T10:00:00Z",
        message: { id: "m", model: "claude-opus-5-5", content: [], usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 1_000_000, ...(cc ? { cache_creation: cc } : {}) } },
      });
    acc.line(line({ ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000_000 }));
    expect(acc.result(null).costUsd).toBeCloseTo(8, 9);
    const old = new TranscriptAccumulator({ startMs: 0, endMs: Number.MAX_SAFE_INTEGER });
    // No split recorded (older transcripts): the 5-minute cache, the only one then.
    old.line(line(null));
    expect(old.result(null).costUsd).toBeCloseTo(5, 9);
  });
});

describe("splitting a response across lines never changes the totals (property)", () => {
  const response = fc.record({
    input: fc.nat({ max: 100_000 }),
    output: fc.nat({ max: 100_000 }),
    cacheRead: fc.nat({ max: 1_000_000 }),
    cacheWrite5m: fc.nat({ max: 100_000 }),
    cacheWrite1h: fc.nat({ max: 100_000 }),
    blocks: fc.integer({ min: 1, max: 6 }),
    copies: fc.integer({ min: 0, max: 3 }),
    model: fc.constantFrom("claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"),
  });

  it("holds for any number of blocks, mid-stream copies and line order", () => {
    fc.assert(
      fc.property(fc.array(response, { minLength: 1, maxLength: 12 }), fc.integer(), (specs, shuffleSeed) => {
        const t0 = Date.parse("2026-12-18T10:00:00Z");
        const toSpec = (s: (typeof specs)[number], i: number, blocks: number): ResponseSpec => ({
          messageId: `msg_${i}`,
          requestId: `req_${i}`,
          model: s.model,
          at: t0 + i * 1000,
          input: s.input,
          output: s.output,
          cacheRead: s.cacheRead,
          cacheWrite5m: s.cacheWrite5m,
          cacheWrite1h: s.cacheWrite1h,
          blocks: Array.from({ length: blocks }, (_, b) => (b % 2 === 0 ? "text" : "thinking")),
          sidechain: false,
        });
        const ctx = { sessionId: "s", cwd: "/w" };
        const whole = new TranscriptAccumulator({ startMs: 0, endMs: Number.MAX_SAFE_INTEGER });
        specs.forEach((s, i) => responseLines(toSpec(s, i, 1), ctx).forEach((l) => whole.line(l)));

        const lines = specs.flatMap((s, i) => responseLines(toSpec(s, i, s.blocks), ctx, s.copies));
        // Deterministic shuffle: lines of different responses interleave.
        let x = shuffleSeed >>> 0;
        for (let k = lines.length - 1; k > 0; k--) {
          x = (Math.imul(1664525, x) + 1013904223) >>> 0;
          const j = x % (k + 1);
          [lines[k], lines[j]] = [lines[j]!, lines[k]!];
        }
        const split = new TranscriptAccumulator({ startMs: 0, endMs: Number.MAX_SAFE_INTEGER });
        lines.forEach((l) => split.line(l));

        const a = whole.result("s");
        const b = split.result("s");
        expect([b.inputTokens, b.outputTokens, b.cacheReadTokens, b.cacheWriteTokens, b.model]).toEqual([
          a.inputTokens,
          a.outputTokens,
          a.cacheReadTokens,
          a.cacheWriteTokens,
          a.model,
        ]);
        expect(b.costUsd).toBeCloseTo(a.costUsd!, 9);
        expect(b.requestIds).toEqual(a.requestIds);
      }),
      { numRuns: 200 }
    );
  });
});

describe("transcript path containment (threat C2)", () => {
  it("reads a transcript under $CLAUDE_CONFIG_DIR/projects with its subagents", () => {
    const fx = generateClaudeTranscript(root, { seed: 1, subagents: 2 });
    const found = resolveTranscriptFiles(fx.transcriptPath, fx.sessionId, env);
    expect("files" in found && found.files).toHaveLength(3);
    expect(claudeProjectsRoots(env)[0]).toBe(fs.realpathSync.native(path.join(root, "projects")));
  });

  it("ignores a transcript path outside the projects directory", () => {
    const outside = path.join(root, "elsewhere.jsonl");
    fs.writeFileSync(outside, "{}\n");
    expect(resolveTranscriptFiles(outside, "s", env)).toEqual({ rejected: "outside-projects" });
    expect(resolveTranscriptFiles(path.join(root, "projects", "..", "elsewhere.jsonl"), "s", env)).toEqual({ rejected: "outside-projects" });
    expect(resolveTranscriptFiles(path.join(root, "missing.jsonl"), "s", env)).toEqual({ rejected: "missing" });
  });

  it("follows links to their real path and rejects one that leads outside", () => {
    const secret = path.join(root, "secret");
    fs.mkdirSync(secret);
    fs.writeFileSync(path.join(secret, "s.jsonl"), "{}\n");
    fs.mkdirSync(path.join(root, "projects"), { recursive: true });
    // A junction needs no privilege on Windows; a symlink elsewhere.
    fs.symlinkSync(secret, path.join(root, "projects", "link"), process.platform === "win32" ? "junction" : "dir");
    expect(resolveTranscriptFiles(path.join(root, "projects", "link", "s.jsonl"), "s", env)).toEqual({ rejected: "outside-projects" });
  });

  it("drops a subagent transcript that links outside the projects directory", () => {
    const fx = generateClaudeTranscript(root, { seed: 2, subagents: 1 });
    const outsideDir = path.join(root, "out");
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(outsideDir, "agent-x.jsonl"), "{}\n");
    const subDir = path.join(path.dirname(fx.transcriptPath), fx.sessionId, "subagents");
    fs.symlinkSync(outsideDir, path.join(subDir, "evil.jsonl"), process.platform === "win32" ? "junction" : "dir");
    const found = resolveTranscriptFiles(fx.transcriptPath, fx.sessionId, env);
    expect("files" in found && found.files.every((f) => f.startsWith(fs.realpathSync.native(path.join(root, "projects"))))).toBe(true);
    expect("files" in found && found.files).toHaveLength(2);
  });
});
