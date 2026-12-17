import { describe, expect, it } from "vitest";
import { getDemoSession, getDemoSessions } from "../../../src/server/demo";
import { eventFromDetail, fileRole, parsePatchFiles } from "./model";
import { DETECTOR, crossingAngle, helix, layoutEvent, radiusOf, segmentAt } from "./layout";
import { eventSvg } from "./svg";

const events = getDemoSessions().map((s) => eventFromDetail(getDemoSession(s.id)!));

describe("event model", () => {
  it("splits a patch into per-file counts in diff order", () => {
    const patch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,3 @@",
      " keep",
      "-old",
      "+new",
      "+more",
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1 +1 @@",
      "-x",
      "+y",
    ].join("\n");
    expect(parsePatchFiles(patch)).toEqual([
      { path: "src/a.ts", added: 2, removed: 1 },
      { path: "README.md", added: 1, removed: 1 },
    ]);
  });

  it("counts hunk lines that look like headers, and reads unprefixed headers", () => {
    const patch = [
      "diff --git db/schema.sql db/schema.sql",
      "index 1111111..2222222 100644",
      "--- db/schema.sql",
      "+++ db/schema.sql",
      "@@ -1,2 +1,2 @@",
      "-- old index",
      "+++ counter",
      " select 1;",
      "diff --git w/src/b.ts i/src/b.ts",
      "--- w/src/b.ts",
      "+++ i/src/b.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
    ].join("\n");
    expect(parsePatchFiles(patch)).toEqual([
      { path: "db/schema.sql", added: 1, removed: 1 },
      { path: "src/b.ts", added: 1, removed: 1 },
    ]);
  });

  it("classifies files the way the regression detector does for tests", () => {
    expect(fileRole("src/auth/session.test.ts")).toBe("test");
    expect(fileRole("tests/integration/test_api.py")).toBe("test");
    expect(fileRole("db/migrations/0012_idx.sql")).toBe("migration");
    expect(fileRole("docs/api/orders.md")).toBe("docs");
    expect(fileRole("eslint.config.js")).toBe("config");
    expect(fileRole("src/config/env.ts")).toBe("config");
    expect(fileRole("src/api/orders.ts")).toBe("source");
  });

  it("carries every file, line and regression of the session", () => {
    for (const s of getDemoSessions()) {
      const ev = eventFromDetail(getDemoSession(s.id)!);
      expect(ev.files).toHaveLength(s.files_changed);
      expect(ev.linesAdded).toBe(s.lines_added);
      expect(ev.linesRemoved).toBe(s.lines_removed);
      expect(ev.regressions).toHaveLength(s.regressions_count);
      expect(ev.score).toBe(s.score);
    }
  });

  it("flags the one build-break session and marks its test layer worse", () => {
    const breaks = events.filter((e) => e.buildBreak);
    expect(breaks).toHaveLength(1);
    expect(breaks[0]!.layers.find((l) => l.kind === "test")!.worse).toBe(true);
  });
});

describe("event layout", () => {
  it("is deterministic", () => {
    expect(layoutEvent(events[5]!)).toEqual(layoutEvent(events[5]!));
  });

  it("starts every track at the vertex and gives every file at least one", () => {
    for (const ev of events) {
      const layout = layoutEvent(ev);
      for (const t of layout.tracks) expect(t.points[0]).toEqual([0, 0, 0]);
      const withTracks = new Set(layout.tracks.map((t) => t.file));
      expect(withTracks.size).toBe(ev.files.length);
    }
  });

  it("sends exactly one muon per regressed file through to the chambers", () => {
    for (const ev of events) {
      const layout = layoutEvent(ev);
      const muons = layout.tracks.filter((t) => t.regression);
      expect(muons).toHaveLength(ev.files.filter((f) => f.regressions.length > 0).length);
      for (const m of muons) expect(m.severe).toBe(ev.files[m.file]!.severity === "high" || ev.files[m.file]!.severity === "critical");
      for (const m of muons) {
        expect(radiusOf(m.points[m.points.length - 1]!)).toBeGreaterThanOrEqual(DETECTOR.muon.outer);
      }
      for (const t of layout.tracks.filter((x) => !x.regression)) {
        expect(t.reach).toBeLessThanOrEqual(DETECTOR.calorimeter.inner + 0.12);
      }
    }
  });

  it("keeps hits and deposits inside the detector", () => {
    for (const ev of events) {
      const { hits, deposits } = layoutEvent(ev);
      for (const h of hits) {
        const segments =
          h.layer === "muon" ? DETECTOR.muon.chambers : DETECTOR.layers.find((l) => l.kind === h.layer)!.segments;
        expect(h.segment).toBeGreaterThanOrEqual(0);
        expect(h.segment).toBeLessThan(segments);
      }
      for (const d of deposits) {
        expect(d.energy).toBeGreaterThan(0);
        expect(d.energy).toBeLessThanOrEqual(1);
        expect(d.wedge).toBeLessThan(DETECTOR.calorimeter.wedges);
      }
    }
  });

  it("curls a low-momentum track inside the tracker and lets a stiff one out", () => {
    const curler = helix(0, 0.6, 0, 3);
    expect(Math.max(...curler.map(radiusOf))).toBeLessThan(1.25);
    const stiff = helix(0, 30, 0, 3);
    expect(radiusOf(stiff[stiff.length - 1]!)).toBeGreaterThanOrEqual(3);
    expect(crossingAngle(stiff, 2)).not.toBeNull();
    expect(segmentAt(Math.PI * 2 - 1e-9, 60)).toBe(59);
  });
});

describe("event svg", () => {
  it("never puts repository text into the markup unescaped", () => {
    const base = events[0]!;
    const hostile = {
      ...base,
      id: `x"><img src=x onerror=alert(1)>`,
      task: `<script>alert(1)</script>`,
      files: base.files.map((f) => ({ ...f, path: `"><script>alert(1)</script>.ts` })),
    };
    const svg = eventSvg(hostile, layoutEvent(hostile), { title: `Session ${hostile.id} <b>` });
    expect(svg).not.toMatch(/<script|<img|<b>|onerror=alert\(1\)"/);
    // The only attribute carrying text is the escaped label.
    expect(svg).toContain("aria-label=\"Session x&#34;&#62;&#60;img");
  });
});
