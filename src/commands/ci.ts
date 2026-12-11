import fs from "node:fs";
import path from "node:path";
import pc from "picocolors";
import { scorePR } from "../ci/scorePR";
import { shouldFail } from "../ci/gate";
import { appendJobSummary, formatMarkdownReport, parseGHContext, postStickyComment } from "../ci/github";
import { loadCiConfig } from "../config";
import { printScoreReport } from "../scoring/format";
import { VERSION } from "../version";
import { spawnSync } from "node:child_process";
import { TOOL_DIR, detectProjectSetup, toolManifest, workflowTemplate } from "../ci/scaffold";

export interface CIOptions {
  base?: string;
  minScore?: number;
  comment?: boolean;
  noFail?: boolean;
  json?: boolean;
}

// Raw opts shape exactly as Commander delivers them for the `ci` command
export interface RawCICommandOpts {
  base?: string;
  minScore?: string;  // Commander passes option values as strings
  comment?: boolean;
  fail?: boolean;     // Commander negation: true = absent, false = --no-fail passed
  json?: boolean;
}

export function parseCICommandOpts(raw: RawCICommandOpts): CIOptions {
  return {
    base: raw.base,
    minScore: raw.minScore !== undefined ? parseInt(raw.minScore, 10) : undefined,
    comment: raw.comment,
    noFail: raw.fail === false,
    json: raw.json,
  };
}

export async function runCI(cwd: string, opts: CIOptions): Promise<void> {
  const result = scorePR(cwd, { baseRef: opts.base });

  const ciConfig = loadCiConfig(cwd);
  const minScore = opts.minScore ?? ciConfig.min_score;
  const noFail = opts.noFail ?? false;

  const pass = !shouldFail(result.score, result.regressions, minScore, noFail);

  if (opts.json) {
    process.stdout.write(
      JSON.stringify(
        {
          score: result.score,
          breakdown: result.breakdown,
          regressions: result.regressions,
          pass,
          baselineMode: result.baselineMode,
          ...(result.baselineNote ? { baselineNote: result.baselineNote } : {}),
        },
        null,
        2
      ) + "\n"
    );
    process.exit(pass ? 0 : 1);
  }

  // Human-readable output
  const modeLabel =
    result.baselineMode === "delta"
      ? pc.cyan("delta mode")
      : pc.dim("clean baseline");

  console.log("");
  console.log(pc.bold("Skry CI") + "  " + modeLabel);
  if (result.baselineNote) {
    console.log(pc.yellow(`  note: ${result.baselineNote}`));
  }

  printScoreReport(
    { score: result.score, breakdown: result.breakdown },
    result.regressions
  );

  const gateLabel = pass
    ? pc.green("✓ PASS") + pc.dim(` (score ${result.score} ≥ min ${minScore})`)
    : pc.red("✗ FAIL") + pc.dim(` (score ${result.score} < min ${minScore})`);
  console.log("");
  console.log(pc.bold("Gate: ") + gateLabel);

  // GitHub Actions job summary
  appendJobSummary(formatMarkdownReport(result, pass));

  // Sticky PR comment
  if (opts.comment) {
    const token = process.env["GITHUB_TOKEN"];
    const ctx = parseGHContext();
    if (token && ctx) {
      await postStickyComment(
        ctx.prNumber,
        ctx.owner,
        ctx.repo,
        token,
        formatMarkdownReport(result, pass)
      );
    } else if (opts.comment) {
      console.warn(
        pc.dim("  (skipping PR comment — GITHUB_TOKEN or PR context not available)")
      );
    }
  }

  process.exit(pass ? 0 : 1);
}

export function runCIInit(cwd: string, opts: { force?: boolean } = {}): void {
  const workflowDir = path.join(cwd, ".github", "workflows");
  const workflowPath = path.join(workflowDir, "skry.yml");

  if (fs.existsSync(workflowPath) && !opts.force) {
    console.log(
      pc.yellow("  .github/workflows/skry.yml already exists.") +
        " Pass --force to overwrite."
    );
    return;
  }

  const setup = detectProjectSetup(cwd);
  fs.mkdirSync(workflowDir, { recursive: true });
  fs.writeFileSync(workflowPath, workflowTemplate(setup), "utf8");

  const toolDir = path.join(cwd, TOOL_DIR);
  fs.mkdirSync(toolDir, { recursive: true });
  fs.writeFileSync(path.join(toolDir, "package.json"), toolManifest(VERSION), "utf8");

  console.log(pc.green("✓") + " wrote .github/workflows/skry.yml");
  console.log(pc.green("✓") + ` wrote .github/skry/package.json (pins skry@${VERSION})`);

  // The lockfile carries the tarball's integrity hash, so CI installs exactly
  // this build of Skry and never resolves the name from the registry at run time.
  const lock = spawnSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: toolDir,
    stdio: "ignore",
    shell: process.platform === "win32",
  });
  if (lock.status === 0) {
    console.log(pc.green("✓") + " locked it in .github/skry/package-lock.json");
  } else {
    console.log(
      pc.yellow("  Could not create the lockfile automatically.") +
        ` Run ${pc.bold("npm install --package-lock-only --prefix .github/skry")} and commit it.`
    );
  }

  if (fs.existsSync(path.join(workflowDir, "agentlens.yml"))) {
    console.log(
      pc.yellow("  Found .github/workflows/agentlens.yml from AgentLens.") +
        " It runs `npx agentlens`, which is an unrelated npm package — delete it."
    );
  }
  console.log(pc.dim("  Commit .github/ and open a PR to see Skry CI in action."));
}
