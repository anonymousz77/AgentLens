// Deterministic detector geometry for a SessionEvent. Pure numbers: the WebGL
// scene and the static SVG both draw from this, so the picture a visitor sees
// before WebGL loads (or without it) is the same event, flattened.
//
// Coordinates: x right, y up, z along the beam toward the viewer. Units are
// arbitrary detector units; the outermost chamber sits at radius ~4.8.

import { isSevere, type EventFile, type FileRole, type LayerKind, type SessionEvent } from "./model";

export const DETECTOR = {
  beamPipe: 0.16,
  // The detector is drawn as a thick slice of the barrel (halfLength along z),
  // so rotating it shows depth without the outer layers hiding the tracks.
  layers: [
    { kind: "test", inner: 1.05, outer: 1.3, halfLength: 0.3, segments: 36 },
    { kind: "type", inner: 1.75, outer: 1.95, halfLength: 0.36, segments: 48 },
    { kind: "lint", inner: 2.4, outer: 2.58, halfLength: 0.42, segments: 60 },
  ] as const,
  calorimeter: { inner: 3.0, outer: 3.85, wedges: 30, cells: 6, halfLength: 0.48 },
  muon: { inner: 4.35, outer: 4.75, chambers: 12, halfLength: 0.55 },
} as const;

export type Vec3 = readonly [number, number, number];

export interface TrackGeom {
  /** Index into event.files. */
  file: number;
  role: FileRole;
  /** A regression track: straight, punches through to the muon chambers. */
  regression: boolean;
  /** High or critical regression (drawn red); otherwise low or medium (copper). */
  severe: boolean;
  points: Vec3[];
  /** Tube radius in detector units. */
  width: number;
  /** Radius the track stopped at. */
  reach: number;
}

/** What lit a module or cell: an ordinary track, or a regression by severity. */
export type Signal = "track" | "minor" | "severe";

export interface Deposit {
  wedge: number;
  /** 0..1, share of the calorimeter cell stack lit. */
  energy: number;
  signal: Signal;
}

export interface Hit {
  layer: LayerKind | "muon";
  segment: number;
  signal: Signal;
}

const SIGNAL_RANK: Record<Signal, number> = { track: 0, minor: 1, severe: 2 };

function stronger(a: Signal, b: Signal): Signal {
  return SIGNAL_RANK[a] >= SIGNAL_RANK[b] ? a : b;
}

function signalOf(t: TrackGeom): Signal {
  return t.regression ? (t.severe ? "severe" : "minor") : "track";
}

export interface EventLayout {
  tracks: TrackGeom[];
  deposits: Deposit[];
  hits: Hit[];
  /** Azimuth of each file's jet, by file index. */
  azimuths: number[];
}

/** FNV-1a, so the same file always flies out at the same angle. */
export function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function unit(h: number, salt: number): number {
  return (hash32(`${h}:${salt}`) % 10_000) / 10_000;
}

const TAU = Math.PI * 2;

/** Spreads jets around the ring: hashed start, then pushed apart if crowded. */
function jetAzimuths(files: readonly EventFile[]): number[] {
  const raw = files.map((f) => (hash32(f.path) / 0xffffffff) * TAU);
  const minGap = Math.min(0.5, TAU / Math.max(files.length, 1) * 0.7);
  const order = raw.map((a, i) => ({ a, i })).sort((p, q) => p.a - q.a);
  for (let pass = 0; pass < 4; pass++) {
    for (let k = 1; k < order.length; k++) {
      const prev = order[k - 1]!;
      const cur = order[k]!;
      if (cur.a - prev.a < minGap) cur.a = prev.a + minGap;
    }
  }
  const out = new Array<number>(files.length);
  for (const { a, i } of order) out[i] = a % TAU;
  return out;
}

/**
 * A charged track in a solenoid field: a helix that starts at the vertex
 * heading along `phi`, curving with radius `curvature` (sign = charge),
 * drifting along z at `dz` per unit of arc. Stops at `stopRadius` or after
 * most of a loop, whichever comes first.
 */
export function helix(phi: number, curvature: number, dz: number, stopRadius: number, step = 0.06): Vec3[] {
  const q = Math.sign(curvature) || 1;
  const R = Math.abs(curvature);
  // Centre of the circle, to the left (q > 0) or right of the start direction.
  const cx = -q * R * Math.sin(phi);
  const cy = q * R * Math.cos(phi);
  const vx = -cx;
  const vy = -cy;
  const points: Vec3[] = [[0, 0, 0]];
  const maxTurn = 1.7 * Math.PI;
  const dTheta = step / R;
  for (let theta = dTheta; theta <= maxTurn; theta += dTheta) {
    const a = q * theta;
    const x = cx + vx * Math.cos(a) - vy * Math.sin(a);
    const y = cy + vx * Math.sin(a) + vy * Math.cos(a);
    const z = dz * theta * R;
    const r = Math.hypot(x, y);
    if (r >= stopRadius) {
      points.push([x, y, z]);
      break;
    }
    points.push([x, y, z]);
  }
  return points;
}

export function radiusOf(p: Vec3): number {
  return Math.hypot(p[0], p[1]);
}

function angleOf(x: number, y: number): number {
  const a = Math.atan2(y, x);
  return a < 0 ? a + TAU : a;
}

/** Where a polyline first crosses radius r, as an azimuth; null if it never does. */
export function crossingAngle(points: readonly Vec3[], r: number): number | null {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const ra = radiusOf(a);
    const rb = radiusOf(b);
    if ((ra - r) * (rb - r) <= 0 && ra !== rb) {
      const t = (r - ra) / (rb - ra);
      return angleOf(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t);
    }
  }
  return null;
}

export function segmentAt(angle: number, segments: number): number {
  return Math.floor(((angle % TAU) / TAU) * segments) % segments;
}

export function layoutEvent(event: SessionEvent): EventLayout {
  const azimuths = jetAzimuths(event.files);
  const tracks: TrackGeom[] = [];
  const calo = DETECTOR.calorimeter;
  const muon = DETECTOR.muon;

  event.files.forEach((file, fileIndex) => {
    const size = file.added + file.removed;
    const h = hash32(file.path);
    const phi0 = azimuths[fileIndex]!;
    // One track per few changed lines, like a jet: more change, more tracks.
    const count = Math.max(1, Math.min(7, Math.round(Math.sqrt(size) * 0.9)));
    const momentum = size / count;
    const charge = file.added >= file.removed ? 1 : -1;
    for (let k = 0; k < count; k++) {
      const spread = (k - (count - 1) / 2) * 0.085 + (unit(h, k) - 0.5) * 0.05;
      const q = k % 2 === 0 ? charge : -charge;
      // Higher momentum, stiffer track; small edits curl up inside the tracker.
      const curvature = q * (0.75 + momentum * 0.32 + unit(h, k + 40) * 0.6);
      const dz = (unit(h, k + 80) - 0.5) * 0.5;
      const points = helix(phi0 + spread, curvature, dz, calo.inner + 0.02);
      tracks.push({
        file: fileIndex,
        role: file.role,
        regression: false,
        severe: false,
        points,
        width: 0.011 + Math.min(momentum, 12) * 0.0009,
        reach: radiusOf(points[points.length - 1]!),
      });
    }
    if (file.regressions.length > 0) {
      // A regression is the muon of the event: nearly straight, it crosses every
      // layer and the calorimeter and is the only thing reaching the chambers.
      const points = helix(phi0 + 0.04, 40 * charge, (unit(h, 99) - 0.5) * 0.12, muon.outer + 0.05, 0.08);
      const severe = isSevere(file.severity);
      tracks.push({
        file: fileIndex,
        role: file.role,
        regression: true,
        severe,
        points,
        width: severe ? 0.024 : 0.017,
        reach: muon.outer,
      });
    }
  });

  // Calorimeter: energy lands in the wedge each track enters, by momentum.
  const energy = new Array<number>(calo.wedges).fill(0);
  const wedgeSignal = new Array<Signal>(calo.wedges).fill("track");
  for (const t of tracks) {
    const at = crossingAngle(t.points, calo.inner);
    if (at === null) continue;
    const w = segmentAt(at, calo.wedges);
    const f = event.files[t.file]!;
    energy[w] = energy[w]! + (t.regression ? 6 : (f.added + f.removed) / 4);
    wedgeSignal[w] = stronger(wedgeSignal[w]!, signalOf(t));
  }
  const maxEnergy = Math.max(1, ...energy);
  const deposits: Deposit[] = [];
  energy.forEach((e, wedge) => {
    if (e > 0) {
      deposits.push({ wedge, energy: Math.max(0.17, Math.min(1, e / maxEnergy)), signal: wedgeSignal[wedge]! });
    }
  });

  // Hits: which module of each layer a track crosses (strongest signal wins).
  const hitMap = new Map<string, Hit>();
  const addHit = (layer: Hit["layer"], segment: number, signal: Signal) => {
    const key = `${layer}:${segment}`;
    const prev = hitMap.get(key);
    hitMap.set(key, { layer, segment, signal: prev ? stronger(prev.signal, signal) : signal });
  };
  for (const t of tracks) {
    for (const layer of DETECTOR.layers) {
      const at = crossingAngle(t.points, (layer.inner + layer.outer) / 2);
      if (at !== null) addHit(layer.kind, segmentAt(at, layer.segments), signalOf(t));
    }
    if (t.regression) {
      const at = crossingAngle(t.points, (muon.inner + muon.outer) / 2);
      if (at !== null) addHit("muon", segmentAt(at, muon.chambers), signalOf(t));
    }
  }
  const hits = [...hitMap.values()];

  return { tracks, deposits, hits, azimuths };
}
