# Lighthouse results

Measured on the production build (`npm run build:deploy` in `dashboard/`) with
Lighthouse 13.8.0 (through `@lhci/cli` 0.17.0): mobile emulation, simulated throttling,
3 runs per page, medians below. Machine: the one in [bench/README.md](../../bench/README.md)
(i7-13620H, Windows, power plan "Silent"), using Lighthouse's built-in static server.
Every run is in [results.json](results.json).

| Page | Performance | Accessibility | Best practices | SEO | LCP (ms) | TBT (ms) | CLS | Transfer (KiB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `/` | 99 | 100 | 100 | 100 | 1066 | 127 | 0.038 | 182 |
| `/docs/` | 100 | 100 | 100 | 100 | 907 | 0 | 0.000 | 144 |
| `/docs/quickstart/` | 100 | 100 | 100 | 100 | 906 | 0 | 0.000 | 145 |
| `/404.html` | 100 | 100 | 100 | 66 | 755 | 0 | 0.000 | 142 |
| `/app/` | 98 | 100 | 100 | 100 | 758 | 165 | 0.017 | 312 |

Notes:

- `/404.html` is `noindex` on purpose, which Lighthouse scores as an SEO failure.
- `/app/` is the demo dashboard. Its blocking time comes from React rendering the
  overview and the charts, which load after the first paint.
- The landing page's WebGL scene (~140 KB gzipped) loads on the first pointer,
  scroll or key, or after 6 s, so it is not part of these numbers. The static
  SVG it replaces is.
- Landing page runs: performance 95, 99 and 99. Its layout shift (0.038 in every
  run) is the hero heading re-wrapping when the preloaded web font replaces the
  fallback. Runs vary with load on this machine: a run of the same build minutes
  earlier scored 84, 81 and 100 (median 84, a long first layout while fonts
  arrived). The CI job
  (`site` in `.github/workflows/ci.yml`) asserts on the median of 3 runs:
  performance ≥ 0.9, accessibility and best practices ≥ 0.95, SEO ≥ 0.9
  (except the 404 page), LCP ≤ 2.5 s, CLS ≤ 0.1.
