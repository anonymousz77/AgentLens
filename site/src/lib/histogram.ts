export interface Histogram {
  /** Count per bin. */
  bins: number[];
  /** Lower edge of the first bin and upper edge of the last, in ms. */
  lo: number;
  hi: number;
  /** Samples above `hi`, drawn as a separate overflow bar. */
  overflow: number;
}

/** Fixed-width bins from the minimum to the 99th percentile; the slow tail goes to `overflow`. */
export function histogram(samples: readonly number[], binCount = 40): Histogram {
  const sorted = [...samples].sort((a, b) => a - b);
  const lo = sorted[0] ?? 0;
  const hi = quantile(sorted, 0.99);
  const width = (hi - lo) / binCount || 1;
  const bins = new Array<number>(binCount).fill(0);
  let overflow = 0;
  for (const v of sorted) {
    if (v > hi) overflow++;
    else bins[Math.min(binCount - 1, Math.floor((v - lo) / width))]!++;
  }
  return { bins, lo, hi, overflow };
}

/** Nearest-rank quantile on a sorted array. */
export function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[i]!;
}

/** "0.31 ms", "4.5 ms", "77 ms". */
export function fmtMs(ms: number): string {
  if (ms < 1) return `${ms.toFixed(2)} ms`;
  if (ms < 10) return `${ms.toFixed(1)} ms`;
  return `${Math.round(ms)} ms`;
}
