# ADR-0010: Landing and docs on Astro + Starlight; replace the 3D robot concept

- Status: Superseded by [ADR-0015](0015-site-event-display-one-deployment.md)
- Date: 2026-12-11

## Context
The previous landing page (`landing/`) was a scroll-driven 3D robot scene
(React Three Fiber, ~1 MB of JavaScript). The robot model never reached a
premium quality bar, the bundle hurt LCP, and the page showed no real product.
Separately there was no documentation site.

## Decision
- One static site in `site/` built with Astro: the landing page at `/`,
  documentation at `/docs` via Starlight, sharing one visual identity.
- The 3D robot is retired. The page leads with the real product: actual
  dashboard screenshots captured by Playwright from the demo build, a real CLI
  transcript, and an interactive playground that runs Skry's real scoring and
  parser code in the browser (paste test output → score and breakdown).
- Interactive pieces are Astro islands; everything else ships as static HTML.

## Alternatives considered
- **Keep React/Vite SPA for the landing.** Client-rendered content is worse for
  LCP and SEO; docs would need a second tool anyway.
- **Next.js for both.** Capable, but server features are unnecessary for static
  content and the docs story (Starlight) is stronger in Astro.
- **Fix the robot model.** Months of 3D art for a page whose job is to explain a
  developer tool; real UI converts better and is honest.

## Consequences
- `landing/` is removed; the dashboard demo stays a separate Vercel project at
  its existing URL.
- Lighthouse budgets are enforced in CI with Lighthouse CI.
