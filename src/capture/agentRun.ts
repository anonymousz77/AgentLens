/**
 * Usage of a `skry run --agent codex|gemini|aider` run (docs/designs/capture.md
 * §7.2): the agent's session files are recorded before the command starts
 * and compared after it ends, so exactly what the run wrote is read. Nothing
 * is attached by time overlap.
 */
import fs from "node:fs";
import path from "node:path";
import { aiderHistoryFile, aiderUsage, readAiderHistory } from "./aider";
import { codexHome, listRollouts, mergeUsage, readCodexRollout } from "./codex";
import { fingerprints, geminiUsage, listGeminiChats, replayGeminiFile } from "./gemini";
import type { AgentUsage } from "./usage";

export type ReadableAgent = "codex" | "gemini" | "aider";

/** The agents whose records Skry reads, by the names `--agent` accepts. */
export function readableAgent(name: string | null | undefined): ReadableAgent | null {
  const n = (name ?? "").trim().toLowerCase();
  if (n === "codex" || n === "codex-cli") return "codex";
  if (n === "gemini" || n === "gemini-cli") return "gemini";
  if (n === "aider") return "aider";
  return null;
}

export interface TrackingContext {
  repoRoot: string;
  cwd: string;
  /** The wrapped command, for options such as Aider's `--chat-history-file`. */
  argv: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export interface AgentTracking {
  agent: ReadableAgent;
  /** Repository-relative paths kept out of both snapshots (files the agent writes for itself). */
  exclude: string[];
  /** Records the agent's files as they are now. Call right before the command starts. */
  start(): Promise<void>;
  /** Reads what the run added. `span` is the session's start and end. */
  collect(span: { startedAt: string | null; endedAt: string }): Promise<AgentUsage[]>;
}

/**
 * What Aider writes at the repository root besides the chat history: its
 * prompt history and the repo-map tag caches (`aider/repomap.py`).
 */
const AIDER_OWN_FILES = [".aider.input.history", ".aider.tags.cache.v3", ".aider.tags.cache.v4"];

/** Lines within this margin of the session's span still count (clock steps, buffered writes). */
const SPAN_MARGIN_MS = 5000;

function relInside(repoRoot: string, file: string): string | null {
  const rel = path.relative(repoRoot, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.split(path.sep).join("/") : null;
}

function sizeOf(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

export function trackAgent(agent: ReadableAgent, ctx: TrackingContext): AgentTracking {
  const env = ctx.env ?? process.env;
  if (agent === "codex") {
    let before = new Map<string, number>();
    const home = codexHome(env);
    return {
      agent,
      exclude: [],
      async start() {
        before = listRollouts(home);
      },
      async collect(span) {
        const startMs = (span.startedAt ? Date.parse(span.startedAt) : 0) - SPAN_MARGIN_MS;
        const endMs = Date.parse(span.endedAt) + SPAN_MARGIN_MS;
        const rows: AgentUsage[] = [];
        const seenResponses = new Set<string>();
        for (const [file, size] of [...listRollouts(home)].sort(([a], [b]) => (a < b ? -1 : 1))) {
          const prev = before.get(file);
          if (prev !== undefined && size <= prev) continue;
          const u = await readCodexRollout(file, { fromOffset: prev ?? 0, window: { startMs, endMs }, repoRoot: ctx.repoRoot, seenResponses }).catch(() => null);
          if (u !== null) rows.push(u);
        }
        return mergeUsage(rows);
      },
    };
  }
  if (agent === "gemini") {
    let before = new Map<string, { size: number; fp: Map<string, string> }>();
    return {
      agent,
      exclude: [],
      async start() {
        before = new Map();
        for (const [file, size] of listGeminiChats(ctx.repoRoot, env)) {
          const chat = await replayGeminiFile(file).catch(() => null);
          if (chat !== null) before.set(file, { size, fp: fingerprints(chat) });
        }
      },
      async collect() {
        const rows: AgentUsage[] = [];
        for (const [file, size] of listGeminiChats(ctx.repoRoot, env)) {
          const prev = before.get(file);
          if (prev !== undefined && prev.size === size) continue;
          const chat = await replayGeminiFile(file).catch(() => null);
          if (chat === null) continue;
          const u = geminiUsage(chat, prev?.fp ?? null);
          if (u !== null) rows.push(u);
        }
        return mergeUsage(rows);
      },
    };
  }
  const file = aiderHistoryFile(ctx.repoRoot, ctx.cwd, ctx.argv, env);
  let offset = 0;
  const inside = relInside(ctx.repoRoot, file);
  return {
    agent,
    // Files Aider keeps for itself at the repository root, and its chat history: never the agent's work.
    exclude: [...(inside === null ? [] : [inside]), ...AIDER_OWN_FILES],
    async start() {
      offset = sizeOf(file);
    },
    async collect() {
      // A history that shrank was replaced: read it whole.
      const size = sizeOf(file);
      if (size === 0 || size === offset) return [];
      const h = await readAiderHistory(file, size < offset ? 0 : offset).catch(() => null);
      if (h === null) return [];
      const u = aiderUsage(h.orphan ? [h.orphan, ...h.runs] : h.runs, h.stats);
      return u === null ? [] : [u];
    },
  };
}

export interface AgentSessionCandidate {
  file: string;
  usage: AgentUsage;
}

/**
 * The agent sessions `skry ingest` can attach: every Codex rollout and Gemini
 * chat of the repository (or the named file), and every Aider run of its
 * history. Whole files and runs, never limited by time.
 */
export async function listAgentSessions(agent: ReadableAgent, ctx: TrackingContext, file?: string): Promise<AgentSessionCandidate[]> {
  const env = ctx.env ?? process.env;
  const all = { startMs: -Infinity, endMs: Infinity };
  const out: AgentSessionCandidate[] = [];
  if (agent === "codex") {
    const files = file !== undefined ? [file] : [...listRollouts(codexHome(env)).keys()];
    for (const f of files) {
      const u = await readCodexRollout(f, { window: all, repoRoot: file !== undefined ? null : ctx.repoRoot }).catch((err: unknown) => {
        if (file !== undefined) throw err;
        return null;
      });
      if (u !== null) out.push({ file: f, usage: u });
    }
  } else if (agent === "gemini") {
    const files = file !== undefined ? [file] : [...listGeminiChats(ctx.repoRoot, env).keys()];
    for (const f of files) {
      const chat = await replayGeminiFile(f).catch((err: unknown) => {
        if (file !== undefined) throw err;
        return null;
      });
      const u = chat === null ? null : geminiUsage(chat, null);
      if (u !== null) out.push({ file: f, usage: u });
    }
  } else {
    const f = file ?? aiderHistoryFile(ctx.repoRoot, ctx.cwd, [], env);
    if (file === undefined && sizeOf(f) === 0) return out;
    const h = await readAiderHistory(f);
    for (const run of h.orphan ? [h.orphan, ...h.runs] : h.runs) {
      const u = aiderUsage([run], h.stats);
      if (u !== null) out.push({ file: f, usage: u });
    }
  }
  return out.sort((a, b) => (a.usage.startedAt ?? "").localeCompare(b.usage.startedAt ?? ""));
}
