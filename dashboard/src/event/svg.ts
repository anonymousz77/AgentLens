// The event drawn flat (looking down the beam) as an SVG string. It is the
// first paint on the site, the picture without WebGL, and the reduced-motion
// view; it is built from the same layout as the 3D scene.

import { DETECTOR, type EventLayout } from "./layout";
import type { SessionEvent } from "./model";
import { PALETTE, ROLE_COLOR, SIGNAL_COLOR } from "./palette";

const TAU = Math.PI * 2;
const f = (n: number) => (Math.round(n * 1000) / 1000).toString();

/** Annular sector path between radii r0..r1 and angles a0..a1 (radians). */
function sector(r0: number, r1: number, a0: number, a1: number): string {
  const p = (r: number, a: number) => `${f(r * Math.cos(a))} ${f(r * Math.sin(a))}`;
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M${p(r0, a0)}L${p(r1, a0)}A${f(r1)} ${f(r1)} 0 ${large} 1 ${p(r1, a1)}L${p(r0, a1)}A${f(r0)} ${f(r0)} 0 ${large} 0 ${p(r0, a0)}Z`;
}

function escapeXml(text: string): string {
  return text.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export interface SvgOptions {
  /** Accessible name for the picture. */
  title: string;
}

export function eventSvg(event: SessionEvent, layout: EventLayout, options: SvgOptions): string {
  const parts: string[] = [];
  const hitSet = new Map(layout.hits.map((h) => [`${h.layer}:${h.segment}`, h.signal]));

  // Muon chambers.
  const mu = DETECTOR.muon;
  for (let i = 0; i < mu.chambers; i++) {
    const a0 = (i / mu.chambers) * TAU + 0.03;
    const a1 = ((i + 1) / mu.chambers) * TAU - 0.03;
    const hit = hitSet.get(`muon:${i}`);
    parts.push(
      `<path d="${sector(mu.inner, mu.outer, a0, a1)}" fill="${hit ? SIGNAL_COLOR[hit] : PALETTE.steel1}" fill-opacity="${hit ? 0.85 : 1}" stroke="${PALETTE.steel3}" stroke-width="0.012"/>`,
    );
  }

  // Calorimeter wedges and their lit cells.
  const calo = DETECTOR.calorimeter;
  const cellDepth = (calo.outer - calo.inner) / calo.cells;
  const deposits = new Map(layout.deposits.map((d) => [d.wedge, d]));
  for (let w = 0; w < calo.wedges; w++) {
    const a0 = (w / calo.wedges) * TAU + 0.012;
    const a1 = ((w + 1) / calo.wedges) * TAU - 0.012;
    const d = deposits.get(w);
    const lit = d ? Math.max(1, Math.round(d.energy * calo.cells)) : 0;
    for (let c = 0; c < calo.cells; c++) {
      const on = c < lit;
      const color = d ? SIGNAL_COLOR[d.signal] : PALETTE.gold;
      parts.push(
        `<path d="${sector(calo.inner + c * cellDepth + 0.01, calo.inner + (c + 1) * cellDepth - 0.01, a0, a1)}" fill="${on ? color : PALETTE.steel1}" fill-opacity="${on ? 0.92 - c * 0.08 : 1}" stroke="${PALETTE.steel2}" stroke-width="0.008"/>`,
      );
    }
  }

  // Tracker layers, module by module.
  for (const layer of DETECTOR.layers) {
    for (let s = 0; s < layer.segments; s++) {
      const a0 = (s / layer.segments) * TAU + 0.008;
      const a1 = ((s + 1) / layer.segments) * TAU - 0.008;
      const hit = hitSet.get(`${layer.kind}:${s}`);
      const fill = hit === undefined ? PALETTE.steel2 : hit === "track" ? PALETTE.goldDeep : SIGNAL_COLOR[hit];
      parts.push(`<path d="${sector(layer.inner, layer.outer, a0, a1)}" fill="${fill}"/>`);
    }
  }

  // Beam pipe and vertex.
  parts.push(
    `<circle r="${DETECTOR.beamPipe}" fill="none" stroke="${PALETTE.steelLight}" stroke-width="0.02"/>`,
  );

  // Tracks, regressions last so they sit on top.
  const ordered = [...layout.tracks].sort((a, b) => Number(a.regression) - Number(b.regression));
  for (const t of ordered) {
    const color = t.regression ? (t.severe ? PALETTE.red : PALETTE.copper) : ROLE_COLOR[t.role];
    const pts = t.points.map((p) => `${f(p[0])},${f(p[1])}`).join(" ");
    parts.push(
      `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="${f(t.width * 2.2)}" stroke-linecap="round" stroke-linejoin="round" data-file="${t.file}"/>`,
    );
  }
  parts.push(`<circle r="0.07" fill="${PALETTE.ivory}"/>`);

  const label = escapeXml(options.title);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-5 -5 10 10" role="img" aria-label="${label}">` +
    `<g transform="scale(1,-1)">${parts.join("")}</g></svg>`
  );
}

/** Plain-language summary of an event, for screen readers and captions. */
export function describeEvent(event: SessionEvent): string {
  const layers = event.layers
    .map((l) => `${l.label.toLowerCase()} ${l.before ?? "n/a"} to ${l.after ?? "n/a"} ${l.unit}`)
    .join(", ");
  const regressions = event.regressions.length === 1 ? "1 regression" : `${event.regressions.length} regressions`;
  return `Session ${event.id}: ${event.files.length} files changed, ${regressions}, ${layers}, score ${event.score ?? "not scored"}.`;
}
