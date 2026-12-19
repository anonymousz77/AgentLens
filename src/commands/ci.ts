import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import pc from "picocolors";
import { scorePR } from "../ci/scorePR";
import { shouldFail } from "../ci/gate";
import { appendJobSummary, formatMarkdownReport, parseGHContext, postStickyComment } from "../ci/github";
import { loadCiConfig, workingTreeConfigDiffers, type ConfigSource } from "../config";
import { printScoreReport } from "../scoring/format";
import { VERSION } from "../version";
import { spawnSync } from "cross-spawn";
import { TOOL_DIR, detectProjectSetup, toolManifest, workflowTemplate } from "../ci/scaffold";

export interface CIOptions {
  base?: string;
  minScore?: number;
  comment?: boolean;
  noFail?: boolean;
  json?: boolean;
  workingTreeConfig?: boolean;
}

// Raw opts shape exactly as Commander delivers them for the `ci` command
export interface RawCICommandOpts {
  base?: string;
  minScore?: string;  // Commander passes option values as strings
  comment?: boolean;
  fail?: boolean;     // Commander negation: true = absent, false = --no-fail passed
  json?: boolean;
  workingTreeConfig?: boolean;
}

export function parseCICommandOpts(raw: RawCICommandOpts): CIOptions {
  return {
    base: raw.base,
    minScore: raw.minScore !== undefined ? parseInt(raw.minScore, 10) : undefined,
    comment: raw.comment,
    noFail: raw.fail === false,
    json: raw.json,
    workingTreeConfig: raw.workingTreeConfig,
  };
}

export async function runCI(cwd: string, opts: CIOptions): Promise<void> {
  const result = await scorePR(cwd, { baseRef: opts.base, workingTreeConfig: opts.workingTreeConfig });
  noteIgnoredWorkingTreeConfig(cwd, result.configSource);

  // Gate settings, like scoring, come from the base commit (HEAD's committed
  // config without a base): a PR cannot lower the bar it is measured against.
  const ciConfig = loadCiConfig(cwd, { ci: result.configSource });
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
    result.regressions,
    result.testNote ?? null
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

const CI_DOCS_URL = "https://agent-lens-one.vercel.app/docs/ci/";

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

  // Fail closed: lock the exact Skry build first (the lockfile carries its
  // integrity hash). Without a lockfile the workflow could not install Skry
  // safely, so nothing is written.
  const toolDir = path.join(cwd, TOOL_DIR);
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "skry-ci-init-"));
  try {
    fs.writeFileSync(path.join(staging, "package.json"), toolManifest(VERSION), "utf8");
    const lock = spawnSync(
      "npm",
      ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
      // cross-spawn resolves npm's .cmd shim on Windows without a shell.
      { cwd: staging, encoding: "utf8", windowsHide: true }
    );
    if (lock.status !== 0 || !fs.existsSync(path.join(staging, "package-lock.json"))) {
      const stderr = String(lock.stderr ?? "").trim();
      const unpublished = /\bE404\b|404 Not Found/.test(stderr);
      console.error(
        pc.red(`  Could not lock skry@${VERSION} from the npm registry; no files were written.`) +
          (stderr ? "\n  " + stderr.split("\n").slice(-3).join("\n  ") : "") +
          (unpublished
            ? `\n  skry@${VERSION} is not published on npm yet, so there is no release to pin.` +
              `\n  ${pc.bold("skry ci")} itself works from a source build; see ${CI_DOCS_URL}`
            : `\n  See ${CI_DOCS_URL}`)
      );
      process.exitCode = 1;
      return;
    }
    fs.mkdirSync(toolDir, { recursive: true });
    fs.copyFileSync(path.join(staging, "package.json"), path.join(toolDir, "package.json"));
    fs.copyFileSync(path.join(staging, "package-lock.json"), path.join(toolDir, "package-lock.json"));
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }

  fs.mkdirSync(workflowDir, { recursive: true });
  fs.writeFileSync(workflowPath, workflowTemplate(detectProjectSetup(cwd)), "utf8");
  console.log(pc.green("✓") + " wrote .github/workflows/skry.yml");
  console.log(pc.green("✓") + ` pinned skry@${VERSION} in .github/skry/package.json + package-lock.json`);

  if (fs.existsSync(path.join(workflowDir, "agentlens.yml"))) {
    console.log(
      pc.yellow("  Found .github/workflows/agentlens.yml from AgentLens.") +
        " It runs `npx agentlens`, which is an unrelated npm package — delete it."
    );
  }
  console.log(pc.dim("  Commit .github/ and open a PR to see Skry CI in action."));
}

/**
 * Says so when the working tree has config edits that this run does not use,
 * so a developer is never surprised that their uncommitted settings were not
 * applied.
 */
function noteIgnoredWorkingTreeConfig(cwd: string, source: NonNullable<ConfigSource["ci"]>): void {
  if (source.workingTree || !workingTreeConfigDiffers(cwd, source.baseSha)) return;
  const from = source.baseSha ? `the config committed at ${source.baseSha.slice(0, 12)}` : "the default config";
  console.warn(
    pc.yellow(
      `skry ci: .skry/config.json in the working tree differs from ${from}, which this run uses. ` +
        "Pass --working-tree-config to score with your local settings (refused in CI)."
    )
  );
}
