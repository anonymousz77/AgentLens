/**
 * `skry ingest <agent> --session <id> [file]` (docs/designs/capture.md §7.2):
 * attaches one agent session's usage to a Skry session that was not run
 * through `skry run --agent` (backfill). `--dry-run` lists the agent sessions
 * found, with their time spans, for the user to pick from. Nothing is picked
 * by time overlap: with several candidates the user names one with
 * `--agent-session`. Attaching replaces the session's earlier usage from the
 * same agent, so it can be repeated.
 */
import fs from "node:fs";
import path from "node:path";
import pc from "picocolors";
import { listAgentSessions, readableAgent, type AgentSessionCandidate, type ReadableAgent } from "../capture/agentRun";
import { getUsageRows, storeUsage, totalTokens, type AgentUsage, type UsageSource } from "../capture/usage";
import { loadCostConfig } from "../config";
import { formatCostLine } from "../cost/format";
import { isInitialized, openDatabase } from "../db/database";
import { all, transaction, type Db } from "../db/driver";
import { getDiff, getSessionById, updateSessionCost } from "../db/sessions";
import { assertGitRepo } from "../git/snapshot";
import { resolveCost, type ResolvedCost } from "../run/wiring";
import type { Session } from "../types";

export interface IngestOptions {
  session: string;
  file?: string;
  agentSession?: string;
  dryRun?: boolean;
  json?: boolean;
}

export interface IngestResult {
  session: { id: string; started_at: string; ended_at: string | null };
  candidates: Array<{ file: string; usage: AgentUsage; overlaps: boolean }>;
  /** The agent session attached (or that would be, with `--dry-run`); null when none was picked. */
  attached: { file: string; usage: AgentUsage } | null;
  cost: ResolvedCost | null;
}

/** A session by full id or unique prefix (the `#1a2b3c4d` Skry prints). */
export function resolveSession(db: Db, id: string): Session {
  const exact = getSessionById(db, id);
  if (exact) return exact;
  if (!/^[0-9a-f-]{4,36}$/i.test(id)) throw new Error(`Session not found: ${id}`);
  const rows = all<Session>(db, "SELECT * FROM sessions WHERE id LIKE ? ORDER BY started_at DESC LIMIT 2", `${id.toLowerCase()}%`);
  if (rows.length === 0) throw new Error(`Session not found: ${id}`);
  if (rows.length > 1) throw new Error(`Session id ${id} is ambiguous: give more characters`);
  return rows[0]!;
}

function overlaps(u: AgentUsage, s: { started_at: string; ended_at: string | null }): boolean {
  const start = Date.parse(s.started_at);
  const end = s.ended_at === null ? Infinity : Date.parse(s.ended_at);
  const a = u.startedAt === null ? null : Date.parse(u.startedAt);
  const b = u.endedAt === null ? a : Date.parse(u.endedAt);
  return a !== null && b !== null && a <= end && b >= start;
}

function pick(cands: readonly AgentSessionCandidate[], agentSession: string | undefined): AgentSessionCandidate | null {
  if (agentSession !== undefined) {
    const found = cands.filter((c) => (c.usage.agentSessionId ?? "") === agentSession);
    if (found.length === 1) return found[0]!;
    if (found.length > 1) throw new Error(`Agent session ${agentSession} appears in ${found.length} files: name the file`);
    throw new Error(`Agent session not found: ${agentSession}`);
  }
  return cands.length === 1 ? cands[0]! : null;
}

/** Stored rows as the cost resolver takes them (tool calls are not needed for cost). */
function storedUsage(db: Db, sessionId: string): AgentUsage[] {
  return getUsageRows(db, sessionId).map((r) => ({
    source: r.source as UsageSource,
    agentSessionId: r.agent_session_id,
    model: r.model,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheReadTokens: r.cache_read_tokens,
    cacheWriteTokens: r.cache_write_tokens,
    costUsd: r.cost_usd,
    costSource: r.cost_source === "reported" || r.cost_source === "priced" ? r.cost_source : null,
    toolCalls: [],
    startedAt: r.started_at,
    endedAt: r.ended_at,
    activeMs: r.active_ms,
    parseStats: r.parse_stats,
  }));
}

/**
 * The session's cost once `row` is attached. Claude Code's reported OTLP cost
 * (§7.1) is decided when the session is captured and its completeness is not
 * stored, so a session that has it keeps it; a manual cost stays unless the
 * new row reports one.
 */
export function costAfterIngest(db: Db, session: Session, row: AgentUsage, repoRoot: string): ResolvedCost | null {
  const stored = storedUsage(db, session.id).filter((u) => u.source !== row.source);
  if (session.cost_source === "reported" && stored.some((u) => u.source === "claude-code-otel")) return null;
  const diff = getDiff(db, session.id);
  const resolved = resolveCost(
    {
      linesAdded: diff?.lines_added ?? 0,
      linesRemoved: diff?.lines_removed ?? 0,
      usage: [...stored.filter((u) => u.source !== "claude-code-otel"), row],
      agentIdentified: true,
    },
    loadCostConfig(repoRoot)
  );
  if (resolved.cost_source === "unknown" && session.cost_source === "manual") return null;
  return resolved;
}

export async function ingestAgentUsage(repoRoot: string, agent: ReadableAgent, opts: IngestOptions): Promise<IngestResult> {
  const db = openDatabase(repoRoot);
  try {
    const session = resolveSession(db, opts.session);
    if (session.ended_at === null) throw new Error(`Session ${session.id.slice(0, 8)} is still open: attach usage after it ends`);
    let file: string | undefined;
    if (opts.file !== undefined) {
      file = path.resolve(repoRoot, opts.file);
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`No such file: ${opts.file}`);
    }
    const cands = await listAgentSessions(agent, { repoRoot, cwd: repoRoot, argv: [] }, file);
    const candidates = cands.map((c) => ({ ...c, overlaps: overlaps(c.usage, session) }));
    const chosen = pick(cands, opts.agentSession);
    const span = { id: session.id, started_at: session.started_at, ended_at: session.ended_at };
    if (chosen === null) return { session: span, candidates, attached: null, cost: null };
    const cost = costAfterIngest(db, session, chosen.usage, repoRoot);
    if (!opts.dryRun) {
      transaction(db, () => {
        // Replaces the session's earlier usage from this agent (ingest is repeatable).
        storeUsage(db, session.id, [chosen.usage]);
        if (cost !== null) updateSessionCost(db, session.id, cost.tokens, cost.cost_usd, cost.cost_estimated, cost.cost_source);
      });
    }
    return { session: span, candidates, attached: chosen, cost };
  } finally {
    db.close();
  }
}

function describe(u: AgentUsage): string {
  const tokens = totalTokens(u);
  const parts = [
    u.model ?? "model unknown",
    tokens === null ? "tokens not reported" : `${tokens.toLocaleString("en-US")} tokens`,
    u.costUsd === null ? "cost not reported" : `$${u.costUsd.toFixed(4)} reported`,
  ];
  const tools = u.toolCalls.reduce((n, t) => n + t.count, 0);
  if (tools > 0) parts.push(`${tools} tool call${tools === 1 ? "" : "s"}`);
  return parts.join(", ");
}

export async function runIngest(cwd: string, agentName: string, opts: IngestOptions): Promise<void> {
  const agent = readableAgent(agentName);
  if (agent === null) {
    console.error(pc.red(`skry ingest: unknown agent "${agentName}" (codex, gemini or aider)`));
    process.exit(1);
  }
  try {
    assertGitRepo(cwd);
    if (!isInitialized(cwd)) throw new Error("Not initialized. Run `skry init` first.");
    const r = await ingestAgentUsage(cwd, agent, opts);
    if (opts.json) {
      console.log(JSON.stringify(r, null, 2));
      if (!opts.dryRun && r.attached === null) process.exitCode = 1;
      return;
    }
    const sid = pc.cyan("#" + r.session.id.slice(0, 8));
    console.log(`Session ${sid}: ${r.session.started_at} to ${r.session.ended_at ?? "open"}`);
    if (r.candidates.length === 0) {
      console.log(pc.yellow(`No ${agent} sessions found${opts.file ? ` in ${opts.file}` : " for this repository"}.`));
      if (!opts.dryRun) process.exitCode = 1;
      return;
    }
    if (opts.dryRun || r.attached === null) {
      console.log(`${r.candidates.length} ${agent} session${r.candidates.length === 1 ? "" : "s"} found:`);
      for (const c of r.candidates) {
        const mark = r.attached !== null && c.usage === r.attached.usage ? pc.green("→ ") : "  ";
        console.log(`${mark}${c.usage.agentSessionId ?? "(no id)"}  ${c.usage.startedAt ?? "?"} to ${c.usage.endedAt ?? "?"}${c.overlaps ? pc.dim("  overlaps this session") : ""}`);
        console.log(pc.dim(`    ${describe(c.usage)}  ${c.file}`));
      }
      if (r.attached === null) {
        console.log(pc.yellow("Several agent sessions: pick one with --agent-session <id>."));
        if (!opts.dryRun) process.exitCode = 1;
        return;
      }
      if (opts.dryRun) {
        console.log(pc.dim(`Dry run: nothing written.${r.cost ? ` The cost would become ${formatCostLine(r.cost)}.` : ""}`));
        return;
      }
    }
    console.log(pc.green("✓") + ` Attached ${agent} session ${r.attached!.usage.agentSessionId ?? "(no id)"}: ${describe(r.attached!.usage)}`);
    console.log(pc.dim(r.cost ? `Cost: ${formatCostLine(r.cost)}` : "Cost unchanged (the session already has a better source)."));
  } catch (err) {
    console.error(pc.red("skry ingest: " + (err instanceof Error ? err.message : String(err))));
    process.exit(1);
  }
}
