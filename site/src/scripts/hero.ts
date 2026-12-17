// Hero event display: switches demo sessions, links the track list and the
// 3D scene both ways, and pins callouts to the detector layers. The SVG
// picture is always there first; WebGL loads after the page is idle and
// replaces it only once a frame has rendered.

import type { SessionEvent } from "@event/model";
import { isSevere } from "@event/model";
import { layoutEvent } from "@event/layout";
import { describeEvent, eventSvg } from "@event/svg";
import { ROLE_COLOR, ROLE_LABEL } from "@event/palette";
import type { DisplayFrame, EventDisplay, ScreenAnchor } from "@event/scene";
import { fmtDuration, layerText, plural, scoreTone } from "../lib/format";

const SVG_NS = "http://www.w3.org/2000/svg";

function webglAvailable(): boolean {
  try {
    const canvas = document.createElement("canvas");
    return Boolean(canvas.getContext("webgl2") ?? canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

/**
 * Runs `fn` once, on the visitor's first sign of life (pointer, touch, wheel,
 * scroll or key) or after a few seconds, whichever comes first. three.js is
 * ~140 KB gzipped; loading it on intent keeps it off the critical path.
 */
function whenEngaged(fn: () => void, fallbackMs = 6000): void {
  const events = ["pointermove", "pointerdown", "touchstart", "wheel", "scroll", "keydown"] as const;
  let done = false;
  const go = () => {
    if (done) return;
    done = true;
    for (const e of events) window.removeEventListener(e, go);
    window.clearTimeout(timer);
    fn();
  };
  for (const e of events) window.addEventListener(e, go, { passive: true, once: true });
  const timer = window.setTimeout(go, fallbackMs);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * The detector's place on the stage: as large as the height allows, and when
 * the callout column is showing, kept clear of it with room for leader lines.
 * `clearRight` is the x (in stage pixels) the detector must stay left of.
 */
function heroFrame(width: number, height: number, clearRight: number | null): DisplayFrame {
  // Legend mode: exactly the box CSS gives the flat picture before this script
  // runs (a centred square, outer chamber at 4.75 of ±5), so nothing shifts.
  if (clearRight === null) {
    return { centerX: width / 2, centerY: height / 2, radius: (Math.min(width, height) / 2) * 0.95 };
  }
  const right = clearRight - 40;
  // At the resting tilt the outer chambers reach ~1.06 radii from centre on screen.
  const radius = Math.min(height * 0.47, (right / 2) * 0.92);
  const centerX = right - radius * 1.06;
  return { centerX, centerY: height / 2, radius };
}

/** Below 75rem the callouts are a numbered legend under the stage (see Hero.astro). */
const legendQuery = window.matchMedia("(max-width: 75rem)");

export function mountHero(): void {
  const frame = document.querySelector<HTMLElement>("[data-hero-display]");
  const json = document.querySelector<HTMLScriptElement>("[data-hero-events]");
  if (!frame || !json?.textContent) return;

  const events = JSON.parse(json.textContent) as SessionEvent[];
  const svgHost = frame.querySelector<HTMLElement>("[data-hero-svg]")!;
  const glHost = frame.querySelector<HTMLElement>("[data-hero-gl]")!;
  const description = frame.querySelector<HTMLElement>("[data-hero-description]")!;
  const hint = frame.querySelector<HTMLElement>("[data-hero-hint]")!;
  const calloutList = frame.querySelector<HTMLElement>("[data-callouts]")!;
  const calloutLines = frame.querySelector<SVGSVGElement>("[data-callout-lines]")!;
  const focusBox = frame.querySelector<HTMLElement>("[data-focus-readout]")!;
  const tabs = [...document.querySelectorAll<HTMLButtonElement>("[data-event-index]")];
  const readout = document.querySelector<HTMLElement>("[data-readout]")!;
  const trackList = document.querySelector<HTMLElement>("[data-tracks]")!;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  let current = 0;
  let pinned: number | null = null;
  let display: EventDisplay | null = null;
  let hovered: number | null = null;

  const field = (name: string) => readout.querySelector<HTMLElement>(`[data-field="${name}"]`);

  function renderTracks(ev: SessionEvent): void {
    trackList.replaceChildren(
      ...ev.files.map((f, i) => {
        const li = el("li");
        const button = el("button", "track");
        button.type = "button";
        button.dataset.file = String(i);
        button.setAttribute("aria-pressed", "false");
        const swatch = el("span", "track__swatch");
        const severe = isSevere(f.severity);
        swatch.style.setProperty(
          "--swatch",
          f.severity === null ? ROLE_COLOR[f.role] : severe ? "var(--red)" : "var(--copper)",
        );
        button.append(
          swatch,
          el("span", "track__path figure", f.path),
          el("span", "track__role", ROLE_LABEL[f.role]),
          el("span", "track__lines figure", `+${f.added} −${f.removed}`),
        );
        if (f.regressions.length > 0) {
          button.append(el("span", `track__flag ${severe ? "is-worse" : "is-minor"}`, f.regressions[0]));
        }
        li.append(button);
        return li;
      }),
    );
  }

  function renderEvent(index: number): void {
    current = index;
    pinned = null;
    hovered = null;
    focusBox.hidden = true;
    hint.hidden = false;
    const ev = events[index]!;
    tabs.forEach((t, i) => t.setAttribute("aria-pressed", String(i === index)));

    field("task")!.textContent = ev.task ?? "No task recorded";
    field("agent")!.textContent = `${ev.agent ?? "unknown agent"} · ${fmtDuration(ev.durationMs)}`;
    field("change")!.textContent = `${ev.files.length} files · +${ev.linesAdded} −${ev.linesRemoved}`;
    for (const layer of ev.layers) {
      const cell = field(`layer-${layer.kind}`)!;
      cell.textContent = layerText(layer);
      cell.className = layer.worse ? "is-worse" : layer.better ? "is-better" : "";
    }
    const score = field("score")!;
    score.textContent = String(ev.score ?? "n/a");
    score.className = `readout__score tone-${scoreTone(ev.score)}`;

    const values: Record<string, { text: string; worse: boolean }> = {
      calorimeter: { text: `+${ev.linesAdded} −${ev.linesRemoved} lines`, worse: false },
      muon: { text: plural(ev.regressions.length, "regression"), worse: ev.regressions.some((r) => isSevere(r.severity)) },
    };
    for (const layer of ev.layers) values[layer.kind] = { text: layerText(layer), worse: layer.worse };
    for (const item of calloutList.querySelectorAll<HTMLElement>("[data-callout]")) {
      const v = values[item.dataset.callout!];
      const value = item.querySelector<HTMLElement>("[data-callout-value]")!;
      value.textContent = v?.text ?? "";
      value.classList.toggle("is-worse", v?.worse ?? false);
    }

    renderTracks(ev);
    description.textContent = describeEvent(ev);
    svgHost.innerHTML = eventSvg(ev, layoutEvent(ev), { title: describeEvent(ev) });
    display?.setEvent(ev);
  }

  /** The picked track's file, lines and check effect, shown on the stage. */
  function showFocus(): void {
    const file = hovered ?? pinned;
    const f = file === null ? undefined : events[current]!.files[file];
    focusBox.hidden = f === undefined;
    hint.hidden = f !== undefined;
    if (!f) return;
    focusBox.querySelector<HTMLElement>("[data-focus-path]")!.textContent = f.path;
    focusBox.querySelector<HTMLElement>("[data-focus-lines]")!.textContent = `+${f.added} −${f.removed} lines`;
    focusBox.querySelector<HTMLElement>("[data-focus-role]")!.textContent = ROLE_LABEL[f.role];
    const effect = focusBox.querySelector<HTMLElement>("[data-focus-effect]")!;
    effect.textContent = f.regressions[0] ?? "No check got worse";
    effect.className = `focus-readout__effect${f.severity === null ? "" : isSevere(f.severity) ? " is-worse" : " is-minor"}`;
  }

  function markActive(file: number | null): void {
    hovered = file;
    showFocus();
    for (const b of trackList.querySelectorAll<HTMLElement>(".track")) {
      b.dataset.active = String(b.dataset.file === String(file));
    }
  }

  function setPinned(file: number | null): void {
    pinned = file;
    showFocus();
    for (const b of trackList.querySelectorAll<HTMLButtonElement>(".track")) {
      b.setAttribute("aria-pressed", String(b.dataset.file === String(file)));
    }
    display?.focusFile(file);
  }

  // ── Session switching ─────────────────────────────────────────────────────
  tabs.forEach((tab, i) => tab.addEventListener("click", () => i !== current && renderEvent(i)));

  // ── Track list ↔ scene ────────────────────────────────────────────────────
  const fileOf = (target: EventTarget | null) => {
    const b = (target as HTMLElement | null)?.closest<HTMLElement>(".track");
    return b ? Number(b.dataset.file) : null;
  };
  trackList.addEventListener("pointerover", (e) => {
    const f = fileOf(e.target);
    if (f !== null) {
      markActive(f);
      display?.focusFile(f);
    }
  });
  trackList.addEventListener("pointerleave", () => {
    markActive(null);
    display?.focusFile(pinned);
  });
  trackList.addEventListener("focusin", (e) => {
    const f = fileOf(e.target);
    if (f !== null) display?.focusFile(f);
  });
  trackList.addEventListener("focusout", () => display?.focusFile(pinned));
  trackList.addEventListener("click", (e) => {
    const f = fileOf(e.target);
    if (f !== null) setPinned(pinned === f ? null : f);
  });

  // ── Callouts pinned to the detector ───────────────────────────────────────
  const callouts = [...calloutList.querySelectorAll<HTMLElement>("[data-callout]")];
  function placeCallouts(anchors: ScreenAnchor[]): void {
    const stage = calloutLines.getBoundingClientRect();
    const gl = glHost.getBoundingClientRect();
    const placed = anchors.map((a) => ({ ...a, x: a.x + gl.left - stage.left, y: a.y + gl.top - stage.top }));
    const severeKey = (key: string) =>
      callouts.find((c) => c.dataset.callout === key)?.querySelector(".is-worse") != null;

    if (legendQuery.matches) {
      // Numbered pins on the rings; the legend under the stage carries the text.
      calloutLines.innerHTML = placed
        .map((a) => {
          const n = callouts.findIndex((c) => c.dataset.callout === a.key) + 1;
          const severe = severeKey(a.key);
          return (
            `<circle cx="${a.x}" cy="${a.y}" r="8" fill="#0b0a09" stroke="${severe ? "#f0533e" : "#e2b33c"}" stroke-width="1"/>` +
            `<text x="${a.x}" y="${a.y + 3.5}" text-anchor="middle" font-size="10" font-family="Martian Mono Variable, monospace" fill="${severe ? "#f0533e" : "#f5d27a"}">${n}</text>`
          );
        })
        .join("");
      return;
    }

    const minGap = 50;
    placed.sort((a, b) => a.y - b.y);
    let floor = 8;
    const ys = placed.map((a) => {
      const y = Math.max(floor, Math.min(stage.height - 48, a.y - 12));
      floor = y + minGap;
      return y;
    });
    // Push back up if the stack ran off the bottom.
    for (let i = ys.length - 1; i > 0; i--) {
      if (ys[i]! > stage.height - 48) ys[i] = stage.height - 48;
      if (ys[i - 1]! > ys[i]! - minGap) ys[i - 1] = ys[i]! - minGap;
    }
    const lines: string[] = [];
    placed.forEach((a, i) => {
      const item = callouts.find((c) => c.dataset.callout === a.key);
      if (!item) return;
      const y = ys[i]!;
      item.style.setProperty("--y", `${y}px`);
      const labelX = item.offsetLeft - 14;
      const severe = severeKey(a.key);
      const stroke = severe ? "#f0533e" : "#9a7520";
      lines.push(
        `<polyline points="${a.x},${a.y} ${labelX - 24},${y + 11} ${labelX},${y + 11}" fill="none" stroke="${stroke}" stroke-width="1"/>`,
        `<circle cx="${a.x}" cy="${a.y}" r="2.5" fill="${severe ? "#f0533e" : "#e2b33c"}"/>`,
      );
    });
    calloutLines.innerHTML = lines.join("");
  }

  /** Left edge of the callout column in stage pixels, or null in legend mode. */
  const calloutEdge = (): number | null => {
    if (legendQuery.matches) return null;
    const first = calloutList.querySelector<HTMLElement>("[data-callout]");
    return first ? first.offsetLeft : null;
  };

  /** Sizes the flat picture to the same frame the 3D scene uses. */
  function placeSvg(): DisplayFrame {
    const w = glHost.clientWidth;
    const h = glHost.clientHeight;
    const f = heroFrame(w, h, calloutEdge());
    // The SVG's viewBox is ±5 units; the outer chamber sits at 4.75.
    const half = (f.radius * 5) / 4.75;
    Object.assign(svgHost.style, {
      inset: "auto",
      left: `${f.centerX - half}px`,
      top: `${f.centerY - half}px`,
      width: `${half * 2}px`,
      height: `${half * 2}px`,
    });
    return f;
  }

  // Static picture: place callouts against the flat layout's anchor angles.
  function placeStaticCallouts(): void {
    const f = placeSvg();
    if (display) return;
    const cx = f.centerX;
    const cy = f.centerY;
    const scale = f.radius / 4.75;
    const anchors: ScreenAnchor[] = [
      { key: "test", r: 1.3, a: 0.3 },
      { key: "type", r: 1.95, a: 0.18 },
      { key: "lint", r: 2.58, a: 0.06 },
      { key: "calorimeter", r: 3.85, a: -0.06 },
      { key: "muon", r: 4.75, a: -0.2 },
    ].map(({ key, r, a }) => ({
      key: key as ScreenAnchor["key"],
      x: cx + r * Math.cos(a * Math.PI) * scale,
      y: cy - r * Math.sin(a * Math.PI) * scale,
    }));
    placeCallouts(anchors);
  }
  // After the first frame has painted, so measuring never forces the page's
  // first layout inside the start-up task.
  requestAnimationFrame(() => setTimeout(placeStaticCallouts, 0));
  window.addEventListener("resize", placeStaticCallouts);

  // ── WebGL ─────────────────────────────────────────────────────────────────
  if (!webglAvailable()) {
    hint.textContent = "Synthetic demo session. Your browser has no WebGL, so this is the flat view.";
    return;
  }
  const saveData = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true;
  if (saveData) return;

  whenEngaged(async () => {
    const { EventDisplay } = await import("@event/scene");
    display = new EventDisplay(glHost, {
      reducedMotion,
      frame: (w, h) => heroFrame(w, h, calloutEdge()),
      onHover: (file) => markActive(file),
      onSelect: (file) => setPinned(file),
      onFrame: (anchors) => placeCallouts(anchors),
      onContextLost: () => {
        frame.dataset.glReady = "false";
        display?.dispose();
        display = null;
        placeStaticCallouts();
      },
    });
    display.setEvent(events[current]!);
    requestAnimationFrame(() => {
      frame.dataset.glReady = "true";
    });
  });
}
