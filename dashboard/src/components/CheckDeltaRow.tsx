import type { CheckDelta } from "../api/types";
import { checkChange, phaseText } from "../lib/checkText";

const KIND_LABEL: Record<string, string> = {
  test: "Tests",
  type: "Type check",
  lint: "Lint",
  coverage: "Coverage",
};

function CachedTag({ cached }: { cached: number | undefined }) {
  if (cached !== 1) return null;
  return (
    <span className="label ml-2" title="Reused from the check cache: this exact tree was already checked">
      cached
    </span>
  );
}

export default function CheckDeltaRow({ delta }: { delta: CheckDelta }) {
  const c = checkChange(delta);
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
      <td
        className="mono-sm text-right whitespace-nowrap"
        style={{ color: c.tone }}
        title={c.text === "not compared" ? "Skry did not recognise the test output, so tests were not scored. It reads Vitest, Jest, node --test and pytest summaries." : undefined}
      >
        {c.text}
      </td>
    </tr>
  );
}
