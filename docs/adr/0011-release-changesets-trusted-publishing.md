# ADR-0011: Releases with Changesets, npm trusted publishing and an SBOM

- Status: Accepted
- Date: 2026-12-11

## Context
`skry` is a CLI that runs inside developers' repositories and CI pipelines, so
the integrity of what is published matters as much as what the code does. A
long-lived npm token in CI secrets is a standing liability.

## Decision
- Changesets for versioning: contributors add a changeset per user-visible
  change; a bot PR aggregates them into a version bump and `CHANGELOG.md`.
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

## Consequences
- Release workflow requires `id-token: write`, npm ≥ 11.5.1 and Node ≥ 22.14 in CI
  (npm trusted-publishing requirements).
- One-time owner step for the first publish is documented in CONTRIBUTING.
