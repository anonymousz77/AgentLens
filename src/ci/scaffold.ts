/**
 * `skry ci init` scaffolding.
 *
 * Supply-chain rule: the generated workflow never resolves Skry from the
 * registry at run time (`npx --yes skry@…` would execute whatever owns that
 * name, with the job's GITHUB_TOKEN). Instead Skry is pinned in a tool
 * manifest at `.github/skry/package.json` whose committed lockfile carries the
 * tarball integrity hash; CI installs it with `npm ci` and runs the local bin.
 */
import fs from "node:fs";
import path from "node:path";

export const TOOL_DIR = path.join(".github", "skry");

export type ProjectSetup = "npm" | "pnpm" | "yarn" | "python" | "none";

/** Picks the dependency-install steps the project's own checks need. */
export function detectProjectSetup(repoRoot: string): ProjectSetup {
  const has = (f: string) => fs.existsSync(path.join(repoRoot, f));
  if (has("pnpm-lock.yaml")) return "pnpm";
  if (has("yarn.lock")) return "yarn";
  if (has("package-lock.json")) return "npm";
  if (has("pyproject.toml") || has("requirements.txt") || has("setup.py")) return "python";
  return "none";
}

function setupSteps(setup: ProjectSetup): string {
  switch (setup) {
    case "npm":
      return "      - name: Install project dependencies\n        run: npm ci\n";
    case "pnpm":
      return (
        "      - uses: pnpm/action-setup@v4\n" +
        "      - name: Install project dependencies\n        run: pnpm install --frozen-lockfile\n"
      );
    case "yarn":
      return "      - name: Install project dependencies\n        run: corepack enable && yarn install --immutable\n";
    case "python":
      return (
        "      - uses: actions/setup-python@v6\n        with:\n          python-version: '3.12'\n" +
        "      - name: Install project dependencies\n" +
        "        run: |\n" +
        "          python -m pip install --upgrade pip\n" +
        "          if [ -f requirements.txt ]; then pip install -r requirements.txt; fi\n" +
        "          if [ -f pyproject.toml ]; then pip install -e '.[dev]' || pip install -e .; fi\n" +
        "          pip install pytest mypy ruff\n"
      );
    case "none":
      return "      # Add the steps that install your project's dependencies here so Skry can run its checks.\n";
  }
}

export function workflowTemplate(setup: ProjectSetup): string {
  return `name: Skry CI
on:
  pull_request:
    branches: [main, master]
permissions:
  contents: read
  pull-requests: write
jobs:
  skry:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v7
        with:
          node-version: '24'
${setupSteps(setup)}      - name: Install the pinned Skry CLI from its lockfile
        run: npm ci --prefix .github/skry --ignore-scripts --no-audit --no-fund
      - name: Score this pull request
        run: .github/skry/node_modules/.bin/skry ci --comment
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
`;
}

/** The tool manifest that pins the exact Skry version CI installs. */
export function toolManifest(version: string): string {
  return (
    JSON.stringify(
      {
        name: "skry-ci-tooling",
        private: true,
        description:
          "Pins the Skry CLI used by .github/workflows/skry.yml. Install with `npm ci --prefix .github/skry`; commit package-lock.json.",
        devDependencies: { skry: version },
      },
      null,
      2
    ) + "\n"
  );
}
