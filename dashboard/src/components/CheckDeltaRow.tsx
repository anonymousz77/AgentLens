import type { CheckDelta } from "../api/types";

const KIND_LABEL: Record<string, string> = {
  test: "Tests",
  type: "Type check",
  lint: "Lint",
  coverage: "Coverage",
};

function phaseText(kind: string, c: CheckDelta["baseline"]): string {
  if (!c) return "did not run";
  if (kind === "test") return `${c.passed} / ${c.total} passing${c.coverage_pct !== null ? ` · ${c.coverage_pct.toFixed(1)}%` : ""}`;
  if (kind === "coverage") return c.coverage_pct !== null ? `${c.coverage_pct.toFixed(1)}%` : "n/a";
  return `${c.failed} error${c.failed === 1 ? "" : "s"}`;
}

/**
 * Signed change, coloured by whether it is good for the codebase. Worse tests
 * are high severity (red); worse types, lint or coverage are minor (copper).
 */
function change(delta: CheckDelta): { text: string; tone: string } {
  const sign = (n: number, digits = 0) => `${n > 0 ? "+" : n < 0 ? "−" : "±"}${Math.abs(n).toFixed(digits)}`;
  if (delta.kind === "test") {
    const parts = [`${sign(delta.passed_delta)} passing`];
    if (delta.failed_delta !== 0) parts.push(`${sign(delta.failed_delta)} failing`);
    const bad = delta.passed_delta < 0 || delta.failed_delta > 0;
    const good = !bad && (delta.passed_delta > 0 || delta.failed_delta < 0);
    return { text: parts.join(", "), tone: bad ? "var(--red)" : good ? "var(--gold-bright)" : "var(--text-dim)" };
  }
  if (delta.kind === "coverage" && delta.coverage_delta !== null) {
    const d = delta.coverage_delta;
    return { text: `${sign(d, 1)} pp`, tone: d < 0 ? "var(--copper)" : d > 0 ? "var(--gold-bright)" : "var(--text-dim)" };
  }
  const d = delta.failed_delta;
  return { text: `${sign(d)} errors`, tone: d > 0 ? "var(--copper)" : d < 0 ? "var(--gold-bright)" : "var(--text-dim)" };
}

function CachedTag({ cached }: { cached: number | undefined }) {
  if (cached !== 1) return null;
  return (
    <span className="label ml-2" title="Reused from the check cache: this exact tree was already checked">
      cached
    </span>
  );
}

export default function CheckDeltaRow({ delta }: { delta: CheckDelta }) {
  const c = change(delta);
  return (
    <tr>
      <th scope="row" className="text-left font-medium" style={{ color: "var(--text-primary)" }}>
        {KIND_LABEL[delta.kind] ?? delta.kind}
      </th>
      <td className="mono-sm" style={{ color: "var(--text-muted)" }}>
        {phaseText(delta.kind, delta.baseline)}
        <CachedTag cached={delta.baseline?.cached} />
      </td>
      <td className="mono-sm" style={{ color: "var(--text-primary)" }}>
        {phaseText(delta.kind, delta.final)}
        <CachedTag cached={delta.final?.cached} />
      </td>
      <td className="mono-sm text-right whitespace-nowrap" style={{ color: c.tone }}>
        {c.text}
      </td>
    </tr>
  );
}
