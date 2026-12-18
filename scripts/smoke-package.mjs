// Packs the package, installs the tarball into an empty project and checks what a
// consumer sees: the ESM import, the TypeScript types and the `skry` binary.
// Usage: node scripts/smoke-package.mjs   (run `npm run build:cli` first)
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
import { existsSync } from "node:fs";
import { dirname } from "node:path";

// Run npm without a shell: through its JS entry point on Windows, plain `npm` elsewhere.
const npmCli = [process.env["npm_execpath"], join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")].find(
  (f) => f && f.endsWith(".js") && existsSync(f)
);
const npm = npmCli ? [process.execPath, npmCli] : ["npm"];

function run(command, args, cwd) {
  const [bin, ...prefix] = Array.isArray(command) ? command : [command];
  args = [...prefix, ...args];
  command = bin;
  const r = spawnSync(command, args, { cwd, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) {
    process.stderr.write(`${command} ${args.join(" ")} failed (${r.status})\n${r.stdout}\n${r.stderr}\n`);
    process.exit(1);
  }
  return r.stdout;
}

const work = mkdtempSync(join(tmpdir(), "skry-smoke-"));
try {
  const packDir = join(work, "pack");
  mkdirSync(packDir);
  run(npm, ["pack", "--pack-destination", packDir, "--ignore-scripts"], root);
  const tarball = join(packDir, readdirSync(packDir).find((f) => f.endsWith(".tgz")));

  const app = join(work, "app");
  mkdirSync(app);
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  run(npm, ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarball, "typescript@~6.0.3", "@types/node@22"], app);

  writeFileSync(
    join(app, "use.mjs"),
    [
      'import { computeScore, DEFAULT_CONFIG, detectRegressions, selectParsers, bisectFirstBad, VERSION } from "skry";',
      "const r = computeScore({ baseline: [], final: [] }, DEFAULT_CONFIG.scoring);",
      'if (r.score !== 100 || typeof VERSION !== "string") throw new Error("unexpected score");',
      'if (typeof detectRegressions !== "function" || typeof selectParsers !== "function" || typeof bisectFirstBad !== "function") throw new Error("missing export");',
    ].join("\n")
  );
  run(process.execPath, ["use.mjs"], app);

  writeFileSync(
    join(app, "use.ts"),
    [
      'import { computeScore, DEFAULT_CONFIG, type ScoreResult, type Check } from "skry";',
      "const checks: Check[] = [];",
      "const r: ScoreResult = computeScore({ baseline: checks, final: checks }, DEFAULT_CONFIG.scoring);",
      "export const score: number = r.score;",
      '// @ts-expect-error unknown exports must not type-check',
      'import { notExported } from "skry";',
      "void notExported;",
    ].join("\n")
  );
  writeFileSync(
    join(app, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext", target: "es2023", strict: true, noEmit: true, types: ["node"], skipLibCheck: false }, files: ["use.ts"] })
  );
  run(process.execPath, [join(app, "node_modules", "typescript", "bin", "tsc"), "-p", "."], app);

  const version = run(process.execPath, [join(app, "node_modules", "skry", "dist", "cli", "index.js"), "--version"], app).trim();
  process.stdout.write(`package smoke test passed (skry ${version})\n`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
