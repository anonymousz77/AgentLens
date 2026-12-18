/**
 * Streaming line splitter for untrusted JSONL (threat C6): reads a file in
 * fixed-size chunks, yields one line at a time, and never holds more than one
 * line plus one chunk in memory. A line longer than the cap is skipped (its
 * bytes are discarded as they arrive) and reported as oversize.
 */
import fs from "node:fs";

export const MAX_LINE_BYTES = 8 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;

export type LineEvent = { kind: "line"; text: string } | { kind: "oversize" };

export interface ReadLinesOptions {
  /** Byte offset to start at (a resumed log read from where it was before). */
  start?: number;
  /** Byte offset to stop at (exclusive); default: the end of the file. */
  end?: number;
  maxLineBytes?: number;
}

/**
 * Yields every line of a file (without its `\n` or `\r\n`). A last line with
 * no newline is yielded too: it may be a partial write, which the caller's
 * parser rejects. Empty lines are skipped.
 */
export async function* readLines(file: string, opts: ReadLinesOptions = {}): AsyncGenerator<LineEvent> {
  const cap = opts.maxLineBytes ?? MAX_LINE_BYTES;
  const fh = await fs.promises.open(file, "r");
  try {
    const end = opts.end ?? (await fh.stat()).size;
    let pos = opts.start ?? 0;
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    // Pieces of the current line that started in earlier chunks.
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let skipping = false;
    const finish = (tail: Buffer): LineEvent | null => {
      let line = pendingBytes === 0 ? tail : Buffer.concat([...pending, tail], pendingBytes + tail.length);
      pending = [];
      pendingBytes = 0;
      if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
      if (line.length === 0) return null;
      return { kind: "line", text: line.toString("utf8") };
    };
    while (pos < end) {
      const want = Math.min(CHUNK_BYTES, end - pos);
      const { bytesRead } = await fh.read(buf, 0, want, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      const chunk = buf.subarray(0, bytesRead);
      let from = 0;
      for (;;) {
        const nl = chunk.indexOf(0x0a, from);
        if (nl === -1) break;
        if (skipping) {
          skipping = false;
        } else if (pendingBytes + (nl - from) > cap) {
          pending = [];
          pendingBytes = 0;
          yield { kind: "oversize" };
        } else {
          const ev = finish(chunk.subarray(from, nl));
          if (ev !== null) yield ev;
        }
        from = nl + 1;
      }
      if (from < chunk.length && !skipping) {
        const rest = chunk.subarray(from);
        if (pendingBytes + rest.length > cap) {
          pending = [];
          pendingBytes = 0;
          skipping = true;
          yield { kind: "oversize" };
        } else {
          // The chunk buffer is reused: keep a copy.
          pending.push(Buffer.from(rest));
          pendingBytes += rest.length;
        }
      }
    }
    if (!skipping && pendingBytes > 0) {
      const ev = finish(Buffer.alloc(0));
      if (ev !== null) yield ev;
    }
  } finally {
    await fh.close();
  }
}
