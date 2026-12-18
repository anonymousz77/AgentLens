import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readLines, type LineEvent } from "./lines";
import { waitForQuiet } from "./quiet";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "skry-lines-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

async function collect(file: string, opts?: Parameters<typeof readLines>[1]): Promise<LineEvent[]> {
  const out: LineEvent[] = [];
  for await (const ev of readLines(file, opts)) out.push(ev);
  return out;
}

describe("readLines", () => {
  it("splits on LF and CRLF, skips empty lines and yields a last line without a newline", async () => {
    const f = path.join(dir, "a.jsonl");
    fs.writeFileSync(f, "one\r\ntwo\n\nthree");
    expect(await collect(f)).toEqual([
      { kind: "line", text: "one" },
      { kind: "line", text: "two" },
      { kind: "line", text: "three" },
    ]);
  });

  it("keeps multi-byte characters intact across chunk boundaries", async () => {
    const f = path.join(dir, "b.jsonl");
    const long = "é".repeat(700_000); // 1.4 MB, spans two 1 MiB chunks
    fs.writeFileSync(f, `${long}\nend\n`);
    expect(await collect(f)).toEqual([
      { kind: "line", text: long },
      { kind: "line", text: "end" },
    ]);
  });

  it("skips a line over the cap and resumes at the next one", async () => {
    const f = path.join(dir, "c.jsonl");
    fs.writeFileSync(f, `short\n${"x".repeat(3_000_000)}\nafter\n${"y".repeat(50)}`);
    expect(await collect(f, { maxLineBytes: 2_000_000 })).toEqual([
      { kind: "line", text: "short" },
      { kind: "oversize" },
      { kind: "line", text: "after" },
      { kind: "line", text: "y".repeat(50) },
    ]);
    expect(await collect(f, { maxLineBytes: 10 })).toEqual([{ kind: "line", text: "short" }, { kind: "oversize" }, { kind: "line", text: "after" }, { kind: "oversize" }]);
  });

  it("reads from a byte offset to an end offset", async () => {
    const f = path.join(dir, "d.jsonl");
    fs.writeFileSync(f, "aa\nbb\ncc\n");
    expect(await collect(f, { start: 3, end: 6 })).toEqual([{ kind: "line", text: "bb" }]);
  });

  it("returns the same lines as a plain split for any content (property)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.string({ unit: "grapheme", maxLength: 40 }).map((s) => s.replace(/[\r\n]/g, "")), { maxLength: 30 }), async (lines) => {
        const f = path.join(dir, "p.jsonl");
        fs.writeFileSync(f, lines.join("\n"));
        const got = (await collect(f)).map((e) => (e.kind === "line" ? e.text : "<oversize>"));
        expect(got).toEqual(lines.filter((l) => l !== ""));
      }),
      { numRuns: 100 }
    );
    // 100 file writes: hosted Windows runners scan each one and take seconds.
  }, 30_000);
});

describe("waitForQuiet", () => {
  it("returns once nothing changed for the quiet period", async () => {
    const f = path.join(dir, "t.jsonl");
    fs.writeFileSync(f, "a\n");
    let clock = 0;
    let writes = 3;
    const out = await waitForQuiet([f], {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        if (writes-- > 0) fs.appendFileSync(f, "more\n");
      },
    });
    expect(out.quiet).toBe(true);
    expect(out.waitedMs).toBeGreaterThanOrEqual(800);
    expect(out.waitedMs).toBeLessThan(1000);
  });

  it("gives up after the maximum wait while the file keeps growing", async () => {
    const f = path.join(dir, "g.jsonl");
    fs.writeFileSync(f, "a\n");
    let clock = 0;
    const out = await waitForQuiet([f], {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        fs.appendFileSync(f, "more\n");
      },
    });
    expect(out).toEqual({ quiet: false, waitedMs: 5000 });
  });
});
