import type { EventLayer } from "@event/model";

export function fmtDuration(ms: number | null): string {
  if (ms === null) return "running";
  const minutes = Math.round(ms / 60_000);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** "339 → 336 passing", "0 → 3 errors"; "n/a" when a phase did not run. */
export function layerText(layer: EventLayer): string {
  const v = (n: number | null) => (n === null ? "n/a" : String(n));
  return `${v(layer.before)} → ${v(layer.after)} ${layer.unit}`;
}

export type Tone = "good" | "warn" | "bad";

/** Same bands the dashboard uses: 80+ good, 50–79 warning, below 50 bad. */
export function scoreTone(score: number | null): Tone {
  if (score === null || score < 50) return "bad";
  return score < 80 ? "warn" : "good";
}

/** "1 regression", "3 regressions". */
export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}
