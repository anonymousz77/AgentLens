# ADR-0011: Releases with Changesets, npm trusted publishing and an SBOM

- Status: Accepted
- Date: 2026-12-11

## Context
`skry` is a CLI that runs inside developers' repositories and CI pipelines, so
the integrity of what is published matters as much as what the code does. A
long-lived npm token in CI secrets is a standing liability.

## Decision
- Changesets for versioning: contributors add a changeset per user-visible
  change; a maintainer turns them into a version bump and `CHANGELOG.md`
  section with `npm run changeset:version` in an ordinary release PR
  (amended 2026-12-18: no bot PR, see below).
- Publishing from GitHub Actions with npm **trusted publishing** (OIDC): the
  registry trusts this repository's `release.yml` workflow; no npm token is
  stored. Provenance attestations are generated automatically.
- A CycloneDX SBOM (`npm sbom --sbom-format cyclonedx`) is attached to every
  GitHub Release.
- The first publish of a brand-new package name is done once by the owner
  (trusted publishers are configured per existing package), after which all
  releases are automated.

## Alternatives considered
- **semantic-release from commit messages.** Fully automatic, but couples
  versioning to commit wording and gives contributors no place to write
  user-facing release notes.
- **Manual `npm publish` from a laptop.** No provenance, depends on one machine.
- **Token-based CI publishing.** Works on day one, but a leaked token can
  publish anything; trusted publishing removes the secret.

## Amendment (2026-12-18): no bot pull request
The first design let `changesets/action` open a "Version Packages" pull
request. That needs the repository setting that lets GitHub Actions create
pull requests, and a PR opened with the workflow token does not trigger CI, so
it would be merged without checks. The version bump is now an ordinary pull
request, made by a maintainer, which runs the full CI. The `Release` workflow
acts only when `main` holds a version with no GitHub Release and no pending
changesets: it publishes to npm when trusted publishing is enabled (repository
variable `NPM_TRUSTED_PUBLISHING`), then tags the commit and creates the
GitHub Release with the changelog section and the SBOM. Until the package
exists on npm, releases are still tagged and published on GitHub.

## Consequences
- Release workflow requires `id-token: write`, npm ≥ 11.5.1 and Node ≥ 22.14 in CI
  (npm trusted-publishing requirements).
- One-time owner step for the first publish is documented in CONTRIBUTING.
