/**
 * Hook input boundary (docs/designs/capture.md §5.1, threat C1).
 *
 * Agents pass hooks a JSON object that can carry the user's prompt, the
 * assistant's last message or the user's email. Only the allow-listed fields
 * below are copied into a typed record; the parsed object is dropped right
 * after, so nothing else can reach a log line or the database. Errors carry a
 * code only, never the input text (a JSON.parse message can quote it).
 */
import type { Readable } from "node:stream";

export const MAX_INPUT_BYTES = 1024 * 1024;

export type HookAgent = "claude-code" | "cursor";

export interface HookInput {
  agent: HookAgent;
  /** Event name from the installed command line (the input's own name is not trusted). */
  event: string;
  agentSessionId: string;
  transcriptPath: string | null;
  cwd: string | null;
  /** SessionStart: startup | resume | clear | compact. */
  source: string | null;
  /** SessionEnd / sessionEnd reason. */
  reason: string | null;
  model: string | null;
  /** Cursor: the open workspace folders. */
  workspaceRoots: string[];
  /** Cursor postToolUse(Failure): tool name and duration in milliseconds. */
  toolName: string | null;
  durationMs: number | null;
  /** Cursor postToolUse(Failure): the call's id, for de-duplication. */
  toolUseId: string | null;
  /** Cursor postToolUseFailure: the failure was the user interrupting the call. */
  interrupted: boolean;
}

export type HookInputErrorCode = "input-too-large" | "bad-json" | "bad-session-id";

export class HookInputError extends Error {
  constructor(readonly code: HookInputErrorCode) {
    super(code);
    this.name = "HookInputError";
  }
}

/** Agent session ids become file names and argv elements: a strict pattern keeps them inert (threat C7). */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

const MAX_PATH = 4096;
const MAX_NAME = 256;

function str(v: unknown, max: number): string | null {
  return typeof v === "string" && v.length > 0 && v.length <= max ? v : null;
}

/** Tool names are stored and shown: anything outside this pattern is stored as "unknown". */
const TOOL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.:/ -]{0,127}$/;
const TOOL_USE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function toolName(v: unknown): string | null {
  if (typeof v !== "string" || v.length === 0) return null;
  return TOOL_NAME.test(v) ? v : "unknown";
}

function duration(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

export function parseHookInput(agent: HookAgent, event: string, raw: string): HookInput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The SyntaxError's message quotes the input; it is not kept.
    throw new HookInputError("bad-json");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new HookInputError("bad-json");
  const o = parsed as Record<string, unknown>;

  const id = agent === "cursor" ? o["conversation_id"] : o["session_id"];
  if (typeof id !== "string" || id === "." || id === ".." || !SESSION_ID_PATTERN.test(id)) {
    throw new HookInputError("bad-session-id");
  }

  if (agent === "claude-code") {
    return {
      agent,
      event,
      agentSessionId: id,
      transcriptPath: str(o["transcript_path"], MAX_PATH),
      cwd: str(o["cwd"], MAX_PATH),
      source: str(o["source"], MAX_NAME),
      reason: str(o["reason"], MAX_NAME),
      model: str(o["model"], MAX_NAME),
      workspaceRoots: [],
      toolName: null,
      durationMs: null,
      toolUseId: null,
      interrupted: false,
    };
  }
  const roots = Array.isArray(o["workspace_roots"])
    ? (o["workspace_roots"] as unknown[]).map((r) => str(r, MAX_PATH)).filter((r): r is string => r !== null)
    : [];
  return {
    agent,
    event,
    agentSessionId: id,
    transcriptPath: null,
    cwd: roots[0] ?? null,
    source: null,
    reason: str(o["reason"], MAX_NAME),
    model: str(o["model"], MAX_NAME),
    workspaceRoots: roots,
    toolName: toolName(o["tool_name"]),
    durationMs: duration(o["duration"]),
    toolUseId: typeof o["tool_use_id"] === "string" && TOOL_USE_ID.test(o["tool_use_id"]) ? o["tool_use_id"] : null,
    interrupted: o["is_interrupt"] === true,
  };
}

/** Reads a stream to a string, refusing more than `limit` bytes. */
export async function readLimited(stream: Readable, limit = MAX_INPUT_BYTES): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buf.length;
    if (size > limit) {
      stream.destroy();
      throw new HookInputError("input-too-large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}
