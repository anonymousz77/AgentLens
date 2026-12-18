import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// On Windows a console program started without windowsHide pops up a console
// window, and from a hook or a detached worker (which has no console) every
// git call would flash one at the user. Every child_process call in src/ and
// bench/ must pass windowsHide: true. The one exception is `skry run`, whose
// child is the user's interactive agent and needs the user's console.
const ALLOWED = new Set(["src/commands/run.ts"]);
const FNS = new Set(["execFileSync", "execFile", "spawnSync", "spawn", "execSync", "exec"]);

function tsFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : tsFiles(p);
    return /\.tsx?$/.test(e.name) ? [p] : [];
  });
}

describe("child processes", () => {
  it("every child_process call passes windowsHide: true", () => {
    const root = path.resolve(__dirname, "..");
    const offenders: string[] = [];
    for (const file of [...tsFiles(path.join(root, "src")), ...tsFiles(path.join(root, "bench"))]) {
      const rel = path.relative(root, file).split(path.sep).join("/");
      const text = fs.readFileSync(file, "utf8");
      if (!text.includes("child_process") || ALLOWED.has(rel)) continue;
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const visit = (n: ts.Node): void => {
        if (ts.isCallExpression(n)) {
          const e = n.expression;
          // `exec` only as a bare call: `db.exec` and `regex.exec` are not processes.
          const name = ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) && e.name.text !== "exec" ? e.name.text : "";
          if (FNS.has(name) && !/\bwindowsHide:\s*true\b/.test(n.getText(sf))) {
            offenders.push(`${rel}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`);
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(offenders).toEqual([]);
  });
});
