// A session seen as a collision event: the changed files are what flies out
// of the vertex, the project's checks are the detector layers around it, and
// regressions are what punches through. Pure data, no rendering; shared by the
// dashboard's session view and the public site.

import type { SessionDetail } from "../api/types";

export type LayerKind = "test" | "type" | "lint";

export interface EventLayer {
  kind: LayerKind;
  /** Human label, e.g. "Tests". */
  label: string;
  /** What the figure counts, e.g. "passing" or "errors". */
  unit: string;
  before: number | null;
  after: number | null;
  /** True when the change made this check worse. */
  worse: boolean;
  /** True when the change made this check better. */
  better: boolean;
}

export type FileRole = "source" | "test" | "config" | "docs" | "migration";

export interface EventFile {
  path: string;
  added: number;
  removed: number;
  role: FileRole;
  /** Regression descriptions the detector attributed to this file. */
  regressions: string[];
  /** Worst severity among this file's regressions, or null. */
  severity: EventRegression["severity"] | null;
}

export interface EventRegression {
  description: string;
  file: string | null;
  severity: "low" | "medium" | "high" | "critical";
}

export interface SessionEvent {
  id: string;
  agent: string | null;
  task: string | null;
  startedAt: string;
  durationMs: number | null;
  score: number | null;
  files: EventFile[];
  layers: EventLayer[];
  regressions: EventRegression[];
  buildBreak: boolean;
  linesAdded: number;
  linesRemoved: number;
}

/** Path named by a `diff --git` line, with or without the a/ b/ prefixes. */
function headerPath(rest: string): { path: string; prefixed: boolean } {
  const prefixed = /^a\/(.+) b\/(.+)$/.exec(rest);
  if (prefixed) return { path: prefixed[2]!, prefixed: true };
  // diff.noprefix: "path path". Unambiguous when both halves match.
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === " " && rest.slice(0, half) === rest.slice(half + 1)) {
    return { path: rest.slice(half + 1), prefixed: false };
  }
  return { path: rest, prefixed: false };
}

/**
 * Splits a unified diff into per-file added/removed line counts, in diff
 * order. Only lines inside hunks count, so a removed line that itself starts
 * with "--" (a SQL comment, say) is still a removal. Headers written with
 * diff.noprefix or diff.mnemonicPrefix are read from the ---/+++ lines.
 */
export function parsePatchFiles(patch: string): Array<{ path: string; added: number; removed: number }> {
  const files: Array<{ path: string; added: number; removed: number }> = [];
  let current: { path: string; added: number; removed: number } | null = null;
  let inHunk = false;
  let prefixed = true;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const parsed = headerPath(line.slice("diff --git ".length));
      current = { path: parsed.path, added: 0, removed: 0 };
      prefixed = parsed.prefixed;
      files.push(current);
      inHunk = false;
      continue;
    }
    if (current === null) continue;
    if (!inHunk) {
      if (line.startsWith("@@")) inHunk = true;
      else if (!prefixed && line.startsWith("+++ ") && line !== "+++ /dev/null") {
        current.path = line.slice(4).replace(/^[a-z]\//, "");
      }
      continue;
    }
    if (line.startsWith("+")) current.added += 1;
    else if (line.startsWith("-")) current.removed += 1;
  }
  return files;
}

export function fileRole(path: string): FileRole {
  const lower = path.toLowerCase();
  if (/\.(test|spec)\.[^.]+$/.test(lower) || /(^|\/)(test|tests|__tests__)\//.test(lower)) return "test";
  if (/(^|\/)migrations?\//.test(lower) || lower.endsWith(".sql")) return "migration";
  if (lower.endsWith(".md") || lower.endsWith(".mdx") || lower.startsWith("docs/")) return "docs";
  if (
    /(^|\/)(package\.json|package-lock\.json|tsconfig[^/]*\.json|eslint\.config\.[cm]?js|\.eslintrc[^/]*|vite\.config\.[cm]?[jt]s|pyproject\.toml)$/.test(
      lower,
    ) ||
    /(^|\/)config\//.test(lower)
  ) {
    return "config";
  }
  return "source";
}

const SEVERITY_RANK = { low: 0, medium: 1, high: 2, critical: 3 } as const;

export function worstSeverity(list: readonly EventRegression["severity"][]): EventRegression["severity"] | null {
  let worst: EventRegression["severity"] | null = null;
  for (const s of list) if (worst === null || SEVERITY_RANK[s] > SEVERITY_RANK[worst]) worst = s;
  return worst;
}

/** High and critical regressions draw red; low and medium draw copper. */
export function isSevere(severity: EventRegression["severity"] | null): boolean {
  return severity === "high" || severity === "critical";
}

const LAYER_META: Record<LayerKind, { label: string; unit: string; higherIsBetter: boolean }> = {
  test: { label: "Tests", unit: "passing", higherIsBetter: true },
  type: { label: "Types", unit: "errors", higherIsBetter: false },
  lint: { label: "Lint", unit: "errors", higherIsBetter: false },
};

function layerFigure(kind: LayerKind, check: { passed: number; failed: number } | null): number | null {
  if (check === null) return null;
  return kind === "test" ? check.passed : check.failed;
}

export function eventFromDetail(detail: SessionDetail): SessionEvent {
  const { session } = detail;
  const patch = detail.diff?.patch ?? "";
  const regressions: EventRegression[] = detail.regressions.map((r) => ({
    description: r.description,
    file: r.file,
    severity: r.severity,
  }));

  const files: EventFile[] = parsePatchFiles(patch).map((f) => ({
    ...f,
    role: fileRole(f.path),
    regressions: regressions.filter((r) => r.file === f.path).map((r) => r.description),
    severity: worstSeverity(regressions.filter((r) => r.file === f.path).map((r) => r.severity)),
  }));

  const layers: EventLayer[] = (["test", "type", "lint"] as const).map((kind) => {
    const meta = LAYER_META[kind];
    const before = layerFigure(kind, detail.baseline_checks.find((c) => c.kind === kind) ?? null);
    const after = layerFigure(kind, detail.final_checks.find((c) => c.kind === kind) ?? null);
    const known = before !== null && after !== null;
    const delta = known ? after - before : 0;
    const worse = known && (meta.higherIsBetter ? delta < 0 : delta > 0);
    const better = known && (meta.higherIsBetter ? delta > 0 : delta < 0);
    return { kind, label: meta.label, unit: meta.unit, before, after, worse, better };
  });

  const started = Date.parse(session.started_at);
  const ended = session.ended_at === null ? Number.NaN : Date.parse(session.ended_at);

  return {
    id: session.id,
    agent: session.agent_name,
    task: session.task,
    startedAt: session.started_at,
    durationMs: Number.isFinite(ended) && Number.isFinite(started) ? ended - started : null,
    score: detail.score,
    files,
    layers,
    regressions,
    buildBreak: regressions.some((r) => r.severity === "critical" && /build break/i.test(r.description)),
    linesAdded: files.reduce((n, f) => n + f.added, 0),
    linesRemoved: files.reduce((n, f) => n + f.removed, 0),
  };
}
