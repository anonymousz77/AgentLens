import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { SessionDetail } from "../api/types";
import { eventFromDetail, isSevere } from "../event/model";
import { layoutEvent } from "../event/layout";
import { describeEvent, eventSvg } from "../event/svg";
import { ROLE_COLOR, ROLE_LABEL } from "../event/palette";
import type { EventDisplay } from "../event/scene";

function webglAvailable(): boolean {
  try {
    const canvas = document.createElement("canvas");
    return Boolean(canvas.getContext("webgl2") ?? canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

type Mode = "svg" | "loading" | "gl";

/**
 * The session drawn as a collision event: changed files are tracks, the
 * project's checks are the detector layers, regressions light the outer
 * chambers. A static SVG renders first; the interactive WebGL display replaces
 * it once three.js has loaded and drawn a frame.
 */
/** `children` render under the track list, in the column beside the picture. */
export default function EventPanel({ detail, children }: { detail: SessionDetail; children?: ReactNode }) {
  const event = useMemo(() => eventFromDetail(detail), [detail]);
  const svg = useMemo(
    () => eventSvg(event, layoutEvent(event), { title: `Event display for session ${event.id}` }),
    [event],
  );
  const glHost = useRef<HTMLDivElement>(null);
  const display = useRef<EventDisplay | null>(null);
  const [mode, setMode] = useState<Mode>("svg");
  const [hovered, setHovered] = useState<number | null>(null);
  const [pinned, setPinned] = useState<number | null>(null);
  const focused = hovered ?? pinned;

  // Mount the 3D display once; later sessions reuse it through setEvent.
  useEffect(() => {
    const host = glHost.current;
    if (!host || !webglAvailable()) return;
    const saveData = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true;
    if (saveData) return;
    let cancelled = false;
    setMode("loading");
    void import("../event/scene").then(({ EventDisplay }) => {
      if (cancelled) return;
      let first = true;
      display.current = new EventDisplay(host, {
        reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
        // Leave room for the slight resting tilt, which brings the near face forward.
        frame: (w, h) => ({ centerX: w / 2, centerY: h / 2, radius: Math.min(w, h) * 0.44 }),
        onHover: (file) => setHovered(file),
        onSelect: (file) => setPinned((p) => (file === null || p === file ? null : file)),
        onFrame: () => {
          if (first) {
            first = false;
            setMode("gl");
          }
        },
        onContextLost: () => {
          display.current?.dispose();
          display.current = null;
          setMode("svg");
        },
      });
      display.current.setEvent(event);
    });
    return () => {
      cancelled = true;
      display.current?.dispose();
      display.current = null;
    };
    // The display is created once per mount; event changes go through the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    setHovered(null);
    setPinned(null);
    display.current?.setEvent(event);
  }, [event]);

  useEffect(() => {
    display.current?.focusFile(focused);
  }, [focused]);

  return (
    <section className="panel" aria-labelledby="event-heading">
      <div className="panel-head">
        <h2 id="event-heading" className="label" style={{ color: "var(--text-muted)" }}>
          Event display
        </h2>
        <span className="mono-sm" style={{ color: "var(--text-dim)" }}>
          {mode === "gl" ? "Drag to rotate · point at a track" : mode === "loading" ? "Loading 3D view…" : "Static view"}
        </span>
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,0.9fr)]">
        <figure className="m-0 relative" style={{ aspectRatio: "1 / 1", background: "var(--bg-base)" }}>
          <div
            className="absolute inset-0 p-4"
            style={{ opacity: mode === "gl" ? 0 : 1, transition: "opacity 300ms var(--ease-out)" }}
            aria-hidden={mode === "gl"}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
          <div ref={glHost} className="absolute inset-0" style={{ opacity: mode === "gl" ? 1 : 0, transition: "opacity 300ms var(--ease-out)" }} />
          <figcaption className="sr-only">{describeEvent(event)}</figcaption>
        </figure>
        <div className="border-t lg:border-t-0 lg:border-l" style={{ borderColor: "var(--border)" }}>
          <p className="label px-4 pt-3 pb-2 m-0">Tracks · {event.files.length} files</p>
          {event.files.length === 0 ? (
            <p className="px-4 pb-4 text-sm" style={{ color: "var(--text-dim)" }}>
              {import.meta.env.VITE_DATA_SOURCE === "cloud"
                ? "File names stay on the developer's machine; Skry Cloud keeps counts only."
                : "No files changed in this session."}
            </p>
          ) : (
            <ul className="m-0 p-0 list-none max-h-[28rem] overflow-y-auto">
              {event.files.map((f, i) => {
                const severe = isSevere(f.severity);
                const swatch = f.severity === null ? ROLE_COLOR[f.role] : severe ? "var(--red)" : "var(--copper)";
                const active = focused === i;
                return (
                  <li key={f.path}>
                    <button
                      type="button"
                      aria-pressed={pinned === i}
                      onMouseEnter={() => setHovered(i)}
                      onMouseLeave={() => setHovered(null)}
                      onFocus={() => setHovered(i)}
                      onBlur={() => setHovered(null)}
                      onClick={() => setPinned((p) => (p === i ? null : i))}
                      className="w-full text-left px-4 py-2 grid gap-x-3 gap-y-1 items-baseline"
                      style={{
                        gridTemplateColumns: "0.5rem minmax(0,1fr) auto",
                        border: 0,
                        borderTop: "1px solid var(--border-muted)",
                        background: pinned === i ? "var(--gold-wash)" : active ? "var(--bg-overlay)" : "transparent",
                        color: "inherit",
                        font: "inherit",
                        cursor: "pointer",
                      }}
                    >
                      <span aria-hidden="true" style={{ width: 8, height: 8, background: swatch, transform: "rotate(45deg)" }} />
                      <span className="mono-sm truncate" style={{ color: "var(--text-primary)" }} title={f.path}>
                        {f.path}
                      </span>
                      <span className="mono-sm whitespace-nowrap" style={{ color: "var(--text-dim)" }}>
                        <span style={{ color: "var(--gold-bright)" }}>+{f.added}</span>{" "}
                        <span style={{ color: "var(--text-dim)" }}>−{f.removed}</span>
                      </span>
                      <span />
                      <span className="text-xs" style={{ color: f.regressions.length ? (severe ? "var(--red)" : "var(--copper)") : "var(--text-dim)", gridColumn: "2 / 4" }}>
                        {f.regressions[0] ?? ROLE_LABEL[f.role]}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {children}
        </div>
      </div>
    </section>
  );
}
