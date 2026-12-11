# ADR-0012: Runtime floor Node 22, ESM bundle via tsup, TypeScript 6

- Status: Accepted
- Date: 2026-12-11

## Context
The CLI targeted Node ≥ 18 (end of life) and compiled to many CommonJS files
with `tsc`. Hooks invoke `skry` on agent events, so start-up time matters; the
package also needs a typed library API. Ecosystem state (2026-12): Node 22, 24
and 26 are supported LTS lines; `commander` 15 requires Node ≥ 22.12 and `node:sqlite`
is unflagged from 22.13 (ADR-0013); TypeScript 7 (native compiler) is current but its programmatic API
is not yet what dts bundlers and mutation-testing checkers consume.

## Decision
- `engines.node >= 22.13` (unflagged `require(esm)` and `node:sqlite`), CI
  matrix 22/24/26.
- Source stays TypeScript with bundler-style imports; `tsup` emits an ESM CLI
  bundle (`dist/cli.js`) with heavy subsystems split into lazily imported
  chunks, and a library entry (`dist/index.js` + `.cjs` + `.d.ts`).
- TypeScript 6.0 for type-checking and declaration emit; move to 7 when the
  tools that use the compiler API support it.

## Alternatives considered
- **Keep `tsc` multi-file CJS.** Simple; slower cold start (module resolution
  for ~60 files) and no ESM entry.
- **tsdown (Rolldown).** Faster, but pre-1.0; tsup is mature and sufficient.
- **TypeScript 7 now.** Faster checks, but dts generation and Stryker's TS
  checker need the JS compiler API.

## Consequences
- `__dirname` uses are replaced with `import.meta` equivalents.
- Users on Node 18/20 get a clear `engines` error rather than a crash.
