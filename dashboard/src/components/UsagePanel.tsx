import { useId, useState } from "react";
import type { SessionUsage } from "../api/types";
import { costSourceLabel, costSourceNote, costSourceTone, formatMs, formatTokens, formatUsd, sourceName } from "../lib/usage";

const TOOL_ROWS = 8;

/** `.data-table th` aligns left; numeric headers follow their column. */
const RIGHT = { textAlign: "right" } as const;

const cell = { boxShadow: "1px 0 0 var(--border), 0 1px 0 var(--border)" } as const;

function TokenTile({ label, value }: { label: string; value: number | null }) {
  return (
    <div className="px-4 py-3 min-w-0" style={cell}>
      <dt className="label">{label}</dt>
      <dd className="figure m-0 mt-1 text-lg truncate" style={{ color: value === null ? "var(--text-dim)" : "var(--text-primary)" }}>
        {formatTokens(value)}
      </dd>
      {value === null && (
        <dd className="m-0 text-xs" style={{ color: "var(--text-dim)" }}>
          not reported
        </dd>
      )}
    </div>
  );
}

/**
 * What the session cost and what the agent did to get there: the cost with
 * the rule it came from, the four token counts of the preferred source, the
 * dominant model, and the tool calls.
 */
export default function UsagePanel({ usage }: { usage: SessionUsage }) {
  const [allTools, setAllTools] = useState(false);
  const toolsId = useId();
  const tools = allTools ? usage.tool_calls : usage.tool_calls.slice(0, TOOL_ROWS);
  const totalCalls = usage.tool_calls.reduce((n, t) => n + t.count, 0);
  const totalErrors = usage.tool_calls.reduce((n, t) => n + t.errors, 0);
  const label = costSourceLabel(usage);
  const tone = costSourceTone(usage.cost_source);

  return (
    <section className="panel" aria-labelledby="usage-heading">
      <div className="panel-head">
        <h2 id="usage-heading" className="label" style={{ color: "var(--text-muted)" }}>
          Usage
        </h2>
        <span className="mono-sm truncate" style={{ color: "var(--text-dim)" }}>
          {usage.model ?? "model not reported"}
          <span aria-hidden="true"> · </span>
          <span className="sr-only">, from </span>
          {sourceName(usage.token_source ?? usage.sources[0]?.source ?? null)}
        </span>
      </div>

      <dl className="grid grid-cols-2 sm:grid-cols-[minmax(16rem,1.6fr)_repeat(4,minmax(8rem,1fr))] m-0 overflow-hidden">
        <div className="px-4 py-3 min-w-0 col-span-2 sm:col-span-1" style={{ ...cell, background: "var(--bg-overlay)" }}>
          <dt className="label">Cost</dt>
          <dd className="m-0 mt-1 flex items-baseline gap-3 flex-wrap">
            <span className="figure text-2xl" style={{ color: usage.cost_usd === null ? "var(--text-dim)" : "var(--text-primary)", fontWeight: 500 }}>
              {usage.cost_source === "estimated" && usage.cost_usd !== null ? "~" : ""}
              {formatUsd(usage.cost_usd)}
            </span>
            <span className="label" style={{ color: tone, border: `1px solid ${tone}`, padding: "1px 6px" }}>
              {label}
            </span>
          </dd>
          <dd className="m-0 mt-2 text-xs" style={{ color: "var(--text-muted)", maxWidth: "46ch" }}>
            {costSourceNote(usage)}
          </dd>
        </div>
        <TokenTile label="Input" value={usage.input_tokens} />
        <TokenTile label="Output" value={usage.output_tokens} />
        <TokenTile label="Cache read" value={usage.cache_read_tokens} />
        <TokenTile label="Cache write" value={usage.cache_write_tokens} />
      </dl>

      <div className="flex items-center justify-between gap-4 px-4 pt-3 pb-2">
        <h3 id={toolsId} className="label m-0">
          Tool calls
        </h3>
        {totalCalls > 0 && (
          <span className="mono-sm" style={{ color: "var(--text-dim)" }}>
            {totalCalls.toLocaleString("en-US")} {totalCalls === 1 ? "call" : "calls"}
            {totalErrors > 0 && <span style={{ color: "var(--copper)" }}> · {totalErrors} failed</span>}
          </span>
        )}
      </div>
      {usage.tool_calls.length === 0 ? (
        <p className="px-4 pb-4 m-0 text-sm" style={{ color: "var(--text-muted)" }}>
          {usage.sources.length === 0 ? "No agent records were read for this session." : "No tool calls recorded for this session."}
        </p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="data-table" aria-labelledby={toolsId}>
              <colgroup>
                <col />
                <col style={{ width: "8rem" }} />
                <col style={{ width: "8rem" }} />
                <col style={{ width: "9rem" }} />
              </colgroup>
              <thead>
                <tr>
                  <th className="label" scope="col">Tool</th>
                  <th className="label" scope="col" style={RIGHT}>Calls</th>
                  <th className="label" scope="col" style={RIGHT}>Failed</th>
                  <th className="label" scope="col" style={RIGHT}>Time</th>
                </tr>
              </thead>
              <tbody>
                {tools.map((t, i) => (
                  <tr key={`${t.source}-${t.tool_name}`}>
                    <th
                      scope="row"
                      className="font-medium mono-sm"
                      // Rules as on the data cells: muted, none under the last row.
                      style={{ color: "var(--text-primary)", borderBottom: i === tools.length - 1 ? 0 : "1px solid var(--border-muted)" }}
                    >
                      {t.tool_name}
                    </th>
                    <td className="mono-sm text-right" style={{ color: "var(--text-primary)" }}>
                      {t.count.toLocaleString("en-US")}
                    </td>
                    <td className="mono-sm text-right" style={{ color: t.errors > 0 ? "var(--copper)" : "var(--text-dim)" }}>
                      {t.errors}
                    </td>
                    <td className="mono-sm text-right" style={{ color: "var(--text-muted)" }}>
                      {formatMs(t.total_ms)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {usage.tool_calls.length > TOOL_ROWS && (
            <div className="px-4 py-3" style={{ borderTop: "1px solid var(--border-muted)" }}>
              <button type="button" className="btn" aria-expanded={allTools} onClick={() => setAllTools((v) => !v)}>
                {allTools ? "Show fewer tools" : `Show all ${usage.tool_calls.length} tools`}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
