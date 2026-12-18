/**
 * Aider chat history reader (docs/designs/capture.md §7.2).
 *
 * Checked against Aider-AI/aider at 5dc9490 (`aider/coders/base_coder.py`
 * `calculate_and_show_tokens_and_cost`, `aider/io.py` `append_chat_history`,
 * `aider/utils.py` `format_tokens`):
 *
 * - The history is `<git root>/.aider.chat.history.md` unless
 *   `--chat-history-file` or `AIDER_CHAT_HISTORY_FILE` names another file.
 * - Each run of Aider starts with `# aider chat started at YYYY-MM-DD HH:MM:SS`
 *   (local time). Tool output is block-quoted (`> `), and only the first line
 *   of a multi-line output gets the `> `.
 * - The model is announced as `> Model: <name> with <format> edit format` or
 *   `> Main model: <name> with …` (`> Models: <name> with …` in older versions).
 * - After every reply: `> Tokens: <sent> sent[, <n> cache write][, <n> cache
 *   hit], <received> received.`, then ` Cost: $<a> message, $<b> session.` on
 *   the same line, or on the next line (without `> `) when both cache counts
 *   are shown. There is no cost line for a model without prices. Counts are
 *   printed as `950`, `1.2k` (under 10,000) or `12k`, so they are approximate;
 *   older versions printed `1,234`.
 * - For Anthropic models `sent` already includes the cache-write tokens.
 *
 * The reported cost of a run is the sum of its per-message costs. Nothing but
 * these lines is read; prompts and replies are skipped.
 */
import path from "node:path";
import { readLines } from "./lines";
import { emptyParseStats, type AgentUsage, type ParseStats } from "./usage";

export const AIDER_HISTORY_FILE = ".aider.chat.history.md";

/** The history file a wrapped `aider` command writes to. */
export function aiderHistoryFile(repoRoot: string, cwd: string, argv: readonly string[], env: NodeJS.ProcessEnv = process.env): string {
  let named: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--chat-history-file" && i + 1 < argv.length) named = argv[i + 1];
    else if (a.startsWith("--chat-history-file=")) named = a.slice("--chat-history-file=".length);
  }
  named ??= env["AIDER_CHAT_HISTORY_FILE"] || undefined;
  if (named) return path.resolve(cwd, named.replace(/^["']|["']$/g, ""));
  return path.join(repoRoot, AIDER_HISTORY_FILE);
}

/** `950`, `1.2k`, `12k`, `1,234`; null when it is none of these. */
export function parseAiderCount(s: string): number | null {
  const m = /^(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(k?)$/.exec(s.trim());
  if (!m) return null;
  const v = Number(m[1]!.replace(/,/g, ""));
  return Math.round(m[2] ? v * 1000 : v);
}

const COUNT = "(\\d{1,3}(?:,\\d{3})+|\\d+(?:\\.\\d+)?k?)";
const TOKENS = new RegExp(`^(?:>\\s*)?Tokens: ${COUNT} sent(?:, ${COUNT} cache write)?(?:, ${COUNT} cache hit)?, ${COUNT} received\\.(.*)$`);
const COST = /^(?:>\s*)?\s*Cost: \$(\d+(?:\.\d+)?) message, \$(\d+(?:\.\d+)?) session\./;
const STARTED = /^# aider chat started at (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\s*$/;
const MODEL = /^>\s*(?:Main model|Models?): (\S{1,128}) with /;

export interface AiderRun {
  /** Local start time as printed. */
  startedAt: string;
  /** Milliseconds since the epoch, reading the printed time as local time. */
  startedMs: number;
  model: string | null;
  replies: number;
  sent: number;
  cacheWrite: number;
  cacheHit: number;
  received: number;
  /** Sum of message costs; null when a reply had no cost line. */
  costUsd: number | null;
}

export interface AiderHistory {
  runs: AiderRun[];
  /** Replies before the first `# aider chat started at` line in the range (a run that began earlier). */
  orphan: AiderRun | null;
  stats: ParseStats;
}

function localMs(stamp: string): number {
  const [d, t] = stamp.split(" ");
  const [y, mo, da] = d!.split("-").map(Number);
  const [h, mi, s] = t!.split(":").map(Number);
  return new Date(y!, mo! - 1, da!, h!, mi!, s!).getTime();
}

/** Parses the history from `fromOffset` on. */
export async function readAiderHistory(file: string, fromOffset = 0): Promise<AiderHistory> {
  const stats: ParseStats = { ...emptyParseStats(), files: 1 };
  const runs: AiderRun[] = [];
  let orphan: AiderRun | null = null;
  let current: AiderRun | null = null;
  let awaitingCost = false;
  const fresh = (startedAt: string, startedMs: number): AiderRun => ({ startedAt, startedMs, model: null, replies: 0, sent: 0, cacheWrite: 0, cacheHit: 0, received: 0, costUsd: 0 });
  const run = () => (current ??= orphan ??= fresh("", 0));
  const cost = (r: AiderRun, message: string) => {
    if (r.costUsd !== null) r.costUsd += Number(message);
  };
  for await (const ev of readLines(file, { start: fromOffset })) {
    if (ev.kind === "oversize") {
      stats.oversize++;
      continue;
    }
    stats.linesRead++;
    const line = ev.text;
    if (awaitingCost) {
      awaitingCost = false;
      const c = COST.exec(line);
      if (c) {
        cost(run(), c[1]!);
        continue;
      }
      run().costUsd = null;
    }
    const started = STARTED.exec(line);
    if (started) {
      current = fresh(started[1]!, localMs(started[1]!));
      runs.push(current);
      continue;
    }
    const model = MODEL.exec(line);
    if (model) {
      run().model = model[1]!;
      continue;
    }
    const tokens = TOKENS.exec(line);
    if (tokens) {
      const r = run();
      const count = (v: string | undefined) => (v === undefined ? 0 : parseAiderCount(v));
      const sent = count(tokens[1]);
      const write = count(tokens[2]);
      const hit = count(tokens[3]);
      const received = count(tokens[4]);
      if (sent === null || write === null || hit === null || received === null) {
        stats.malformed++;
        continue;
      }
      r.replies++;
      r.sent += sent;
      r.cacheWrite += write;
      r.cacheHit += hit;
      r.received += received;
      const rest = COST.exec(tokens[5]!.trim());
      if (rest) cost(r, rest[1]!);
      else if (tokens[5]!.trim() === "") awaitingCost = true;
      else r.costUsd = null;
      continue;
    }
    if (line.includes("Tokens:") && line.includes(" sent")) stats.malformed++;
  }
  if (awaitingCost) run().costUsd = null;
  return { runs, orphan, stats };
}

/** Usage of the given runs of one history file. */
export function aiderUsage(runs: readonly AiderRun[], stats: ParseStats): AgentUsage | null {
  const used = runs.filter((r) => r.replies > 0);
  if (used.length === 0) return null;
  let sent = 0, write = 0, hit = 0, received = 0;
  let cost: number | null = 0;
  const outByModel = new Map<string, number>();
  for (const r of used) {
    sent += r.sent;
    write += r.cacheWrite;
    hit += r.cacheHit;
    received += r.received;
    cost = cost === null || r.costUsd === null ? null : cost + r.costUsd;
    if (r.model !== null) outByModel.set(r.model, (outByModel.get(r.model) ?? 0) + r.received);
  }
  let model: string | null = null;
  let best = -1;
  for (const [m, o] of [...outByModel].sort(([a], [b]) => (a < b ? -1 : 1))) if (o > best) [best, model] = [o, m];
  const starts = used.map((r) => r.startedMs).filter((t) => t > 0);
  return {
    source: "aider",
    agentSessionId: used[0]!.startedAt ? `aider ${used[0]!.startedAt}` : null,
    model,
    inputTokens: Math.max(0, sent - write),
    outputTokens: received,
    cacheReadTokens: hit,
    cacheWriteTokens: write,
    costUsd: cost === null ? null : Math.round(cost * 1e6) / 1e6,
    costSource: cost === null ? null : "reported",
    toolCalls: [],
    startedAt: starts.length ? new Date(Math.min(...starts)).toISOString() : null,
    endedAt: null,
    activeMs: null,
    parseStats: { ...stats, failed: stats.malformed * 2 > stats.linesRead },
  };
}
