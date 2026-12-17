// Colour roles of the detector hall. The site and dashboard CSS tokens carry
// the same values; this copy is for drawing code (WebGL and SVG).

import type { FileRole } from "./model";

export const PALETTE = {
  vacuum: "#0b0a09",
  steel1: "#1c1a17",
  steel2: "#2a2722",
  steel3: "#3d3932",
  steelLight: "#6f685b",
  ivory: "#ede6d6",
  gold: "#e2b33c",
  goldBright: "#f5d27a",
  goldDeep: "#9a7520",
  copper: "#c8743a",
  red: "#f0533e",
} as const;

/** Colour for whatever lit a module: ordinary track gold, minor copper, severe red. */
export const SIGNAL_COLOR = {
  track: PALETTE.gold,
  minor: PALETTE.copper,
  severe: PALETTE.red,
} as const;

/** Source files fly gold, tests ivory; config, migrations and docs stay muted. */
export const ROLE_COLOR: Record<FileRole, string> = {
  source: PALETTE.gold,
  test: PALETTE.ivory,
  config: "#a59d8c",
  migration: "#a59d8c",
  docs: "#a59d8c",
};

export const ROLE_LABEL: Record<FileRole, string> = {
  source: "Source",
  test: "Test",
  config: "Config",
  migration: "Migration",
  docs: "Docs",
};
