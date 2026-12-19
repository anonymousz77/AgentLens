import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parse as eslint } from "./eslint";
import { parse as jest } from "./jest";
import { parse as jsTest } from "./jsTest";
import { parse as mypy } from "./mypy";
import { parse as nodeTest } from "./nodeTest";
import { parse as pytest } from "./pytest";
import { parse as ruff } from "./ruff";
import { parse as tsc } from "./tsc";
import { parse as vitest } from "./vitest";
import { selectParsers } from "./index";
import type { ParseResult } from "./types";

const parsers = { eslint, jest, jsTest, mypy, nodeTest, pytest, ruff, tsc, vitest };
/** Parsers of test output: unrecognised output is unparsed, never a clean 0/0. */
const TEST_PARSERS = new Set<string>(["jest", "jsTest", "nodeTest", "pytest", "vitest"]);
const count = fc.integer({ min: 0, max: 100_000 });
const exitCode = fc.integer({ min: -1, max: 255 });
const ansi = (s: string) => `\x1b[32m${s}\x1b[39m`;

/** Output that looks like tool output: real lines mixed with noise, ANSI and CRLF. */
const noisyText = fc.oneof(
  fc.string({ maxLength: 300 }),
  fc.string({ unit: "binary", maxLength: 300 }),
  fc.array(
    fc.constantFrom(
      "Tests  ",
      "Tests: ",
      "Test Suites: ",
      " total",
      "ℹ tests ",
      "# pass ",
      "# fail ",
      "no tests ran",
      "passed",
      "failed",
      " | ",
      "(",
      ")",
      "error TS",
      "Found ",
      " errors",
      "problems",
      "All files |",
      "TOTAL",
      "%",
      " in 1.2s",
      "\n",
      "\r\n",
      "\x1b[",
      "99999999999999999999",
      "-1",
      "1e9"
    ),
    { maxLength: 40 }
  ).map((parts) => parts.join(""))
);

function expectWellFormed(r: ParseResult): void {
  for (const n of [r.passed, r.failed, r.total]) {
    expect(Number.isInteger(n)).toBe(true);
    expect(n).toBeGreaterThanOrEqual(0);
  }
  expect(r.total).toBeGreaterThanOrEqual(r.failed);
  if (r.coverage_pct !== null) {
    expect(Number.isFinite(r.coverage_pct)).toBe(true);
    expect(r.coverage_pct).toBeGreaterThanOrEqual(0);
  }
}

describe("parsers on arbitrary input", () => {
  for (const [name, parse] of Object.entries(parsers)) {
    it(`${name} never throws and always returns well-formed counts`, () => {
      fc.assert(
        fc.property(noisyText, exitCode, (output, code) => {
          expectWellFormed(parse(output, code));
        }),
        { numRuns: 500 }
      );
    });

    it(`${name} is pure: the same output always gives the same result`, () => {
      fc.assert(
        fc.property(noisyText, exitCode, (output, code) => {
          expect(parse(output, code)).toEqual(parse(output, code));
        })
      );
    });

    it(`${name} stays fast on long adversarial lines`, () => {
      const nasty = [
        "1 a ".repeat(20_000),
        "Tests  " + "1 passed | ".repeat(20_000),
        "Tests: " + "1 passed, ".repeat(20_000),
        "ℹ pass 1\n".repeat(20_000),
        "● Test suite failed to run\n".repeat(20_000),
        "error TS".repeat(20_000),
        "\n".repeat(50_000),
      ];
      const start = Date.now();
      for (const text of nasty) parse(text, 1);
      expect(Date.now() - start).toBeLessThan(2_000);
    });

    it(`${name} reports a crash (non-zero exit, no recognisable output) as a failure, never as clean`, () => {
      fc.assert(
        fc.property(fc.constantFrom("", "boom", "Segmentation fault", "\n\n"), fc.integer({ min: 1, max: 255 }), (output, code) => {
          expect(parse(output, code).failed).toBeGreaterThan(0);
        })
      );
    });

    if (TEST_PARSERS.has(name)) {
      it(`${name} reports output with no test summary as unparsed, never as zero results`, () => {
        // No digits, so no summary of any runner can appear.
        const text = fc.string({ maxLength: 300 }).map((s) => s.replace(/\d/g, ""));
        fc.assert(
          fc.property(text, exitCode, (output, code) => {
            const r = parse(output, code);
            expect(r.unparsed).toBe(true);
            expect(r.passed).toBe(0);
            expect(r.failed).toBe(code === 0 ? 0 : 1);
          })
        );
      });
    } else {
      it(`${name} reports a clean exit with no output as zero results`, () => {
        expect(parse("", 0)).toEqual({ passed: 0, failed: 0, total: 0, coverage_pct: null });
      });
    }
  }

  it("selectParsers picks the Python tools only for Python projects", () => {
    expect(selectParsers("python").test).toBe(pytest);
    expect(selectParsers("python").type).toBe(mypy);
    expect(selectParsers("python").lint).toBe(ruff);
    for (const eco of ["js", null] as const) {
      const set = selectParsers(eco);
      expect([set.test, set.type, set.lint]).toEqual([jsTest, tsc, eslint]);
    }
  });
});

describe("parsers round-trip generated summaries", () => {
  it("vitest: failed/passed/skipped/todo in vitest's order, coloured or not", () => {
    fc.assert(
      fc.property(count, count, count, count, fc.boolean(), (failed, passed, skipped, todo, colour) => {
        const parts: string[] = [];
        if (failed) parts.push(`${failed} failed`);
        if (passed) parts.push(`${passed} passed`);
        if (skipped) parts.push(`${skipped} skipped`);
        if (todo) parts.push(`${todo} todo`);
        fc.pre(parts.length > 0);
        const body = `${parts.join(" | ")} (${failed + passed + skipped + todo})`;
        const output = ` Test Files  1 passed (1)\n      Tests  ${colour ? ansi(body) : body}\n   Duration  1.2s\n`;
        const r = vitest(output, failed > 0 ? 1 : 0);
        expect(r).toEqual({ passed, failed, total: passed + failed, coverage_pct: null });
      })
    );
  });

  it("vitest: reads the coverage table", () => {
    fc.assert(
      fc.property(count, fc.integer({ min: 0, max: 10_000 }).map((n) => n / 100), (passed, pct) => {
        const out = `      Tests  ${passed || 1} passed (${passed || 1})\nAll files             |   ${pct.toFixed(2)} |   75.00 |\n`;
        expect(vitest(out, 0).coverage_pct).toBeCloseTo(pct, 2);
      })
    );
  });

  it("pytest: failed, passed and noise outcomes in any order", () => {
    const noise = fc.array(fc.constantFrom("2 warnings", "1 skipped", "3 deselected", "1 xfailed"), { maxLength: 3 });
    fc.assert(
      fc.property(count, count, fc.integer({ min: 0, max: 50 }), noise, fc.boolean(), fc.double({ min: 0.01, max: 999, noNaN: true }), (failed, passed, errors, extra, passedFirst, secs) => {
        fc.pre(failed + passed > 0);
        const outcomes: string[] = [];
        if (failed) outcomes.push(`${failed} failed`);
        if (passed) outcomes.push(`${passed} passed`);
        if (passedFirst) outcomes.reverse();
        if (errors) outcomes.push(`${errors} error${errors === 1 ? "" : "s"}`);
        const line = `=== ${[...outcomes, ...extra].join(", ")} in ${secs.toFixed(2)}s ===`;
        const r = pytest(`collected stuff\n${line}\n`, failed + errors ? 1 : 0);
        // Setup and teardown errors fail their tests.
        expect(r).toEqual({ passed, failed: failed + errors, total: passed + failed + errors, coverage_pct: null });
      })
    );
  });

  it("pytest: reads the pytest-cov TOTAL row with and without branch columns", () => {
    fc.assert(
      fc.property(count, fc.integer({ min: 0, max: 100 }), fc.boolean(), (stmts, pct, branches) => {
        const row = branches ? `TOTAL    ${stmts}   10   20   3   ${pct}%` : `TOTAL    ${stmts}   10   ${pct}%`;
        const out = `${row}\n===== 1 passed in 0.10s =====\n`;
        expect(pytest(out, 0).coverage_pct).toBe(pct);
      })
    );
  });

  it("jest: failed/skipped/todo/passed in Jest's order, never the 'Test Suites:' line", () => {
    fc.assert(
      fc.property(count, count, count, count, count, fc.boolean(), (failed, skipped, todo, passed, badSuites, colour) => {
        const parts: string[] = [];
        if (failed) parts.push(`${failed} failed`);
        if (skipped) parts.push(`${skipped} skipped`);
        if (todo) parts.push(`${todo} todo`);
        if (passed) parts.push(`${passed} passed`);
        parts.push(`${failed + skipped + todo + passed} total`);
        const body = parts.join(", ");
        const output =
          `Test Suites: ${badSuites + 1} failed, ${badSuites + 7} total\n` +
          `Tests:       ${colour ? ansi(body) : body}\nSnapshots:   0 total\nTime:        1.2 s\n`;
        for (const parse of [jest, jsTest]) {
          expect(parse(output, failed ? 1 : 0)).toEqual({ passed, failed, total: passed + failed, coverage_pct: null });
        }
      })
    );
  });

  it("jest and vitest: each suite that failed to load is one failure next to tests that ran, none when nothing ran", () => {
    fc.assert(
      fc.property(count, count, fc.integer({ min: 1, max: 20 }), (failed, passed, broken) => {
        const ran = failed + passed;
        const jestOut =
          "  ● Test suite failed to run\n\n    SyntaxError\n\n".repeat(broken) +
          `Tests:       ${failed ? `${failed} failed, ` : ""}${passed ? `${passed} passed, ` : ""}${ran} total\n`;
        const vitestOut =
          `⎯⎯⎯⎯⎯⎯ Failed Suites ${broken} ⎯⎯⎯⎯⎯⎯⎯\n\n` +
          (ran ? `      Tests  ${[failed ? `${failed} failed` : "", passed ? `${passed} passed` : ""].filter(Boolean).join(" | ")} (${ran})\n` : "      Tests  no tests\n");
        const expected = ran ? { passed, failed: failed + broken, total: ran + broken, coverage_pct: null } : { passed: 0, failed: 0, total: 0, coverage_pct: null };
        expect(jest(jestOut, 1)).toEqual(expected);
        expect(vitest(vitestOut, 1)).toEqual(expected);
      })
    );
  });

  it("node --test: spec and TAP summaries; cancelled tests failed, skipped and todo ignored", () => {
    fc.assert(
      fc.property(count, count, count, count, count, fc.constantFrom("ℹ", "#"), (pass, fail, cancelled, skipped, todo, mark) => {
        const lines = [
          `tests ${pass + fail + cancelled + skipped + todo}`,
          "suites 0",
          `pass ${pass}`,
          `fail ${fail}`,
          `cancelled ${cancelled}`,
          `skipped ${skipped}`,
          `todo ${todo}`,
          "duration_ms 12.5",
        ];
        const output = "✔ a (1ms)\n" + lines.map((l) => `${mark} ${l}`).join("\n") + "\n";
        const expected = { passed: pass, failed: fail + cancelled, total: pass + fail + cancelled, coverage_pct: null };
        expect(nodeTest(output, fail + cancelled ? 1 : 0)).toEqual(expected);
        expect(jsTest(output, fail + cancelled ? 1 : 0)).toEqual(expected);
      })
    );
  });

  it("jsTest adds up the summaries of several runs (one per workspace)", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(count, count), { minLength: 1, maxLength: 5 }), (runs) => {
        const output = runs
          .map(([p, f]) => `> test\n      Tests  ${[f ? `${f} failed` : "", `${p} passed`].filter(Boolean).join(" | ")} (${p + f})\n`)
          .join("\n");
        const passed = runs.reduce((n, [p]) => n + p, 0);
        const failed = runs.reduce((n, [, f]) => n + f, 0);
        expect(jsTest(output, failed ? 1 : 0)).toEqual({ passed, failed, total: passed + failed, coverage_pct: null });
      })
    );
  });

  it("tsc: one diagnostic per 'error TSxxxx' line", () => {
    const diag = fc.tuple(fc.stringMatching(/^[a-z]{1,8}\.ts$/), fc.integer({ min: 1, max: 999 }), fc.integer({ min: 1000, max: 9999 }), fc.string({ maxLength: 20 }).map((s) => s.replace(/[\r\n]/g, " ").replace(/error TS/g, "")));
    fc.assert(
      fc.property(fc.array(diag, { maxLength: 40 }), (diags) => {
        const out = diags.map(([f, line, code, msg]) => `${f}(${line},1): error TS${code}: ${msg}`).join("\n") + `\nFound ${diags.length} errors.\n`;
        const r = tsc(out, diags.length ? 2 : 0);
        expect(r).toEqual({ passed: 0, failed: diags.length, total: diags.length, coverage_pct: null });
      })
    );
  });

  it("eslint: error count from the problems line, warnings excluded", () => {
    fc.assert(
      fc.property(count, count, (errors, warnings) => {
        fc.pre(errors + warnings > 0);
        const n = errors + warnings;
        const out = `/x.js\n  1:1  error  nope\n\n✖ ${n} problem${n === 1 ? "" : "s"} (${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"})\n`;
        expect(eslint(out, errors ? 1 : 0)).toEqual({ passed: 0, failed: errors, total: errors, coverage_pct: null });
      })
    );
  });

  it("mypy: the 'Found N errors' summary, and a clean 'Success' line", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 100_000 }), fc.integer({ min: 1, max: 5000 }), (errors, files) => {
        const out = `Found ${errors} error${errors === 1 ? "" : "s"} in ${files} file${files === 1 ? "" : "s"} (checked 9 source files)\n`;
        expect(mypy(out, 1)).toEqual({ passed: 0, failed: errors, total: errors, coverage_pct: null });
      })
    );
    expect(mypy("Success: no issues found in 3 source files", 0).failed).toBe(0);
  });

  it("mypy: without a summary, counts 'error:' diagnostics", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 60 }), (n) => {
        const out = Array.from({ length: n }, (_, i) => `a.py:${i + 1}: error: bad`).join("\n");
        expect(mypy(out, 1).failed).toBe(n);
      })
    );
  });

  it("ruff: the 'Found N errors' summary, and per-line diagnostics as the fallback", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 100_000 }), (errors) => {
        expect(ruff(`Found ${errors} error${errors === 1 ? "" : "s"}.\n`, 1)).toEqual({ passed: 0, failed: errors, total: errors, coverage_pct: null });
      })
    );
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 60 }), (n) => {
        const out = Array.from({ length: n }, (_, i) => `a.py:${i + 1}:1: E501 Line too long`).join("\n");
        expect(ruff(out, 1).failed).toBe(n);
      })
    );
  });
});
