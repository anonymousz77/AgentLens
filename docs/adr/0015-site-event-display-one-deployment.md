# ADR-0015: One deployment for site and demo; the session as an event display

- Status: Accepted (supersedes [ADR-0010](0010-site-astro-starlight-no-robot.md))
- Date: 2026-12-17

## Context
ADR-0010 chose Astro with Starlight for the landing page and docs, retired 3D
entirely, and kept the dashboard demo as a separate Vercel project. Building
it surfaced three problems:

1. **Starlight brings its own look.** Its theme can be recoloured but not
   re-laid-out without ejecting most components; the docs read as a different
   product from the landing page.
2. **Two projects, two origins.** The demo already lives on the only Vercel
   project (`agent-lens`, `agent-lens-one.vercel.app`). A second project would
   split one product across two domains and two deploy pipelines.
3. **"No 3D" threw out the one picture that explains the product.** A session
   is a before/after measurement across several checks: a natural fit for a
   particle-detector *event display*, where changed files are tracks leaving a
   vertex, the project's checks are detector layers, and regressions are the
   signals that punch through to the outer chambers. ADR-0010's objection was
   to decorative 3D that cost 1 MB up front and showed nothing real, not to a
   view of real data.

## Decision
- **Site:** Astro (static output) in `site/`, with a hand-built docs layout over
  a content collection instead of Starlight. One stylesheet, one type system
  (Saira for text, Martian Mono for figures and code) and one palette
  (black and gold; copper for minor regressions, red for severe ones) across
  the landing page, docs, 404 page and dashboard.
- **One deployment:** the existing `agent-lens` project serves the site at `/`
  and the demo dashboard at `/app/`. `dashboard/vercel.json` builds both
  (`npm run build:deploy`) and `dashboard/scripts/assemble-deploy.mjs` copies
  the dashboard build into the site output. Old `/app/...` links keep working.
  The dashboard is built with base `/app/` only in demo mode; the CLI still
  serves it from its own root and the router sends every path to `/app`.
- **Event display:** `dashboard/src/event/` holds one model of a session as an
  event (`model.ts`), a deterministic layout (`layout.ts`), an SVG renderer
  (`svg.ts`) and a three.js renderer (`scene.ts`). The site's hero and the
  dashboard's session view share it. The site imports it and the real scoring,
  bisect and CI-report code through Vite aliases, so the calculator, the bisect
  replay and the PR-comment preview run the shipped code, not copies.
- **Loading budget:** the SVG is server-rendered and is the LCP element; the
  WebGL scene (~140 KB gzipped) loads on first interaction or after 6 s, and
  only replaces the SVG after its first frame. Reduced motion, `saveData`, no
  WebGL and a lost context all keep the SVG.

## Alternatives considered
- **Keep Starlight and theme it.** Cheapest for docs, but the docs would still
  look like every other Starlight site and the navigation model differs from
  the landing page.
- **Separate Vercel project for the site.** Cleaner build isolation, but a
  second domain for one product, and the demo URL that is already shared would
  have to redirect.
- **React Three Fiber for the display.** Already in the dashboard's past; it
  adds React reconciliation to a scene that changes only when the session
  changes. Vanilla three.js with instancing and render-on-demand is smaller and
  is also usable from the Astro page without React.
- **No 3D (ADR-0010).** The SVG alone carries the information; the 3D view adds
  depth separation between layers and direct manipulation (rotate, isolate a
  file's tracks), and costs nothing until the visitor engages.

## Consequences
- `landing/` and the dashboard's constellation scene, landing page, magnetic
  cursor and animated background are deleted, together with
  `@react-three/fiber`, `drei`, `postprocessing` and `framer-motion`.
- The Vercel build installs `dashboard/` and `site/` dependencies only; the site
  uses type-only imports and Node built-ins from the CLI source, so the root
  install is not needed. `three` resolves from `dashboard/node_modules`.
- The dashboard's type check excludes `*.test.ts`; those tests run under the
  root Vitest config.
- The `site` CI job builds the same output Vercel serves and runs Lighthouse CI
  on it with budgets (median of 3 runs: performance at least 0.9, accessibility
  and best practices at least 0.95, LCP at most 2.5 s, CLS at most 0.1). The
  latest local measurement is in [site/lighthouse](../../site/lighthouse/README.md).
  The same job then runs the Playwright suite in `site/e2e` against that output:
  every page at 375, 768 and 1440 px (no horizontal overflow, one visible `h1`,
  no console errors) and the interactions (hero event switcher and track pinning,
  WebGL hand-off, score calculator, bisect, mobile menu, docs pager, and the
  /app overview → sessions → session flow).
