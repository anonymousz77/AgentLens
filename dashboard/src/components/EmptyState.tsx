export default function EmptyState() {
  return (
    <div className="wrap py-20">
      <div className="panel max-w-xl p-8 space-y-6">
        <svg width="48" height="48" viewBox="-24 -24 48 48" fill="none" aria-hidden="true">
          <circle r="21" stroke="var(--border-strong)" strokeWidth="1.5" />
          <circle r="13" stroke="var(--border-strong)" strokeWidth="1.5" />
          <circle r="5" stroke="var(--gold-deep)" strokeWidth="1.5" />
          <circle r="1.8" fill="var(--text-primary)" />
        </svg>
        <div className="space-y-2">
          <h1 className="page-title">No sessions yet</h1>
          <p style={{ color: "var(--text-muted)" }}>
            Record a session and it appears here with its score, regressions, check deltas and diff.
          </p>
        </div>
        <pre className="mono-sm p-4 m-0 overflow-x-auto" style={{ background: "var(--bg-base)", border: "1px solid var(--border)", color: "var(--text-muted)", lineHeight: 1.9 }}>
          <span style={{ color: "var(--text-dim)" }}>$ </span>
          <span style={{ color: "var(--text-primary)" }}>skry session start --agent claude-code</span>
          {"\n"}
          <span style={{ color: "var(--text-dim)" }}># let the agent work</span>
          {"\n"}
          <span style={{ color: "var(--text-dim)" }}>$ </span>
          <span style={{ color: "var(--text-primary)" }}>skry session end</span>
        </pre>
        <p className="text-sm" style={{ color: "var(--text-dim)" }}>
          Or wrap the agent with <code className="mono-sm">skry run</code>, or let <code className="mono-sm">skry watch</code> record
          sessions as files change.
        </p>
      </div>
    </div>
  );
}
