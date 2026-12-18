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

const MODULES = new Set(["node:child_process", "child_process", "cross-spawn"]);

/**
 * Local names that start a process in one file: named imports from
 * child_process or cross-spawn under any alias (`spawn as nodeSpawn`), and
 * namespace or default imports (`cp.spawn(...)`, `crossSpawn.sync(...)`).
 */
function processNames(sf: ts.SourceFile): { direct: Set<string>; namespaces: Set<string> } {
  const direct = new Set<string>();
  const namespaces = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || !MODULES.has(st.moduleSpecifier.text)) continue;
    const clause = st.importClause;
    if (!clause) continue;
    if (clause.name) (st.moduleSpecifier.text === "cross-spawn" ? direct : namespaces).add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) if (FNS.has((el.propertyName ?? el.name).text)) direct.add(el.name.text);
    }
  }
  return { direct, namespaces };
}

/** Whether a call passes windowsHide: true literally, or through a spread of a helper in the same file that sets it. */
function passesWindowsHide(call: ts.CallExpression, sf: ts.SourceFile): boolean {
  if (/\bwindowsHide:\s*true\b/.test(call.getText(sf))) return true;
  for (const arg of call.arguments) {
    if (!ts.isObjectLiteralExpression(arg)) continue;
    for (const prop of arg.properties) {
      if (!ts.isSpreadAssignment(prop)) continue;
      const target = ts.isCallExpression(prop.expression) ? prop.expression.expression : prop.expression;
      if (!ts.isIdentifier(target)) continue;
      const decl = sf.statements.find(
        (st) =>
          (ts.isFunctionDeclaration(st) && st.name?.text === target.text) ||
          (ts.isVariableStatement(st) && st.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === target.text))
      );
      if (decl && /\bwindowsHide:\s*true\b/.test(decl.getText(sf))) return true;
    }
  }
  return false;
}

describe("child processes", () => {
  it("every child_process call passes windowsHide: true", () => {
    const root = path.resolve(__dirname, "..");
    const offenders: string[] = [];
    let checked = 0;
    for (const file of [...tsFiles(path.join(root, "src")), ...tsFiles(path.join(root, "bench"))]) {
      const rel = path.relative(root, file).split(path.sep).join("/");
      const text = fs.readFileSync(file, "utf8");
      if (!/child_process|cross-spawn/.test(text) || ALLOWED.has(rel)) continue;
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const { direct, namespaces } = processNames(sf);
      const visit = (n: ts.Node): void => {
        if (ts.isCallExpression(n)) {
          const e = n.expression;
          const starts =
            (ts.isIdentifier(e) && direct.has(e.text)) ||
            (ts.isPropertyAccessExpression(e) &&
              ts.isIdentifier(e.expression) &&
              ((namespaces.has(e.expression.text) && FNS.has(e.name.text)) || (direct.has(e.expression.text) && e.name.text === "sync")));
          if (starts) {
            checked++;
            if (!passesWindowsHide(n, sf)) offenders.push(`${rel}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`);
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(offenders).toEqual([]);
    expect(checked).toBeGreaterThan(40); // the scan really found the call sites
  });
});
