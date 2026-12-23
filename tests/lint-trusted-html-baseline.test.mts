// LAYOUT-11A: keep the pre-cutover scanner/rule baseline observable.
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import {
  baselineCases,
  grammarCases,
  renderBaseline,
  renderGrammar,
} from "./fixtures/trusted-html/baseline-cases.mjs";

const scannerPath = "tests/lint-set-html-safejsonld.test.mts";
const rulePath = "rules/security/no-set-html-directive.yml";
const baselineHashes = new Map([
  [
    scannerPath,
    "4b35907e3cae0e70cde34be2cf748537041e2ed8f20c27d16b09dd2d49836de9",
  ],
  [
    rulePath,
    "f314e49d81ec14a7a0e226749d2844902c5a5db4e27dde6a70769da48a9c81a1",
  ],
]);
const frozenScanner = readFileSync(
  "tests/fixtures/trusted-html/legacy-scanner.ts.txt",
  "utf8",
);
const frozenRulePath = "tests/fixtures/trusted-html/legacy-rule.yml";
const scanner = ts.transpile(frozenScanner, {
  target: ts.ScriptTarget.ES2022,
});

type SgFinding = {
  ruleId?: unknown;
  severity?: unknown;
  range?: {
    start?: { line?: unknown; column?: unknown };
    end?: { line?: unknown; column?: unknown };
  };
};

function currentControls(input: string) {
  const violations = runInNewContext(
    scanner + '\nscanSource(input, "src/components/Fixture.astro")',
    { input },
  ) as unknown[];
  const rule = spawnSync(
    "./node_modules/.bin/sg",
    ["scan", "--rule", frozenRulePath, "--stdin", "--json"],
    { input, encoding: "utf8" },
  );
  if (rule.error || rule.signal || (rule.status !== 0 && rule.status !== 1))
    throw new Error(
      `Pinned ast-grep failed (status=${String(rule.status)}, signal=${String(rule.signal)}): ${rule.error ?? rule.stderr}`,
    );
  const trimmedStderr = rule.stderr.trim();
  let stderrCount = 0;
  if (rule.status === 0) {
    if (trimmedStderr !== "")
      throw new Error(`Unexpected pinned ast-grep stderr: ${rule.stderr}`);
  } else {
    const match = trimmedStderr.match(
      /^Error: (\d+) error\(s\) found in code\.\r?\nHelp: Scan succeeded and found error level diagnostics in the codebase\.$/,
    );
    if (!match) {
      throw new Error(`Unexpected pinned ast-grep stderr: ${rule.stderr}`);
    }
    stderrCount = Number(match[1]);
  }
  const parsed = JSON.parse(rule.stdout) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error(`Expected JSON array from pinned ast-grep, got: ${rule.stdout}`);
  }
  const findings = parsed as SgFinding[];
  const inputLines = input.split("\n");
  const expectedEndLine = inputLines.length - 1;
  const expectedEndCol = inputLines[expectedEndLine]!.length;
  for (const finding of findings) {
    expect(finding.ruleId).toBe("no-set-html-directive");
    expect(finding.severity).toBe("error");
    expect(finding.range?.start).toEqual({ line: 0, column: 0 });
    expect(finding.range?.end).toEqual({
      line: expectedEndLine,
      column: expectedEndCol,
    });
  }
  expect(findings).toHaveLength(stderrCount);
  if (rule.status === 1) {
    expect(findings.length).toBeGreaterThan(0);
  } else {
    expect(findings).toHaveLength(0);
  }
  return {
    violations: violations.length,
    ruleExit: rule.status,
    ruleHits: findings.length,
  };
}

describe("LAYOUT-11A current pre-cutover HTML controls", () => {
  it("keeps both original controls byte-identical before cutover", () => {
    const hasScanner = existsSync(scannerPath);
    const hasRule = existsSync(rulePath);
    // The cutover must replace this assertion only after its new gate is active.
    expect(hasScanner).toBe(true);
    expect(hasRule).toBe(true);
    for (const [path, hash] of baselineHashes) {
      const env = { ...process.env };
      delete env.GIT_DIR;
      delete env.GIT_WORK_TREE;
      delete env.GIT_COMMON_DIR;
      delete env.GIT_INDEX_FILE;
      const staged = spawnSync("git", ["show", `:${path}`], { env });
      expect(staged.error).toBeUndefined();
      expect(staged.status === 0).toBe(existsSync(path));
      if (existsSync(path)) {
        expect(staged.status).toBe(0);
        expect(createHash("sha256").update(staged.stdout).digest("hex")).toBe(
          hash,
        );
        expect(
          createHash("sha256").update(readFileSync(path)).digest("hex"),
        ).toBe(hash);
      }
    }
    if (hasScanner) {
      const live = readFileSync(scannerPath, "utf8");
      const first = live.indexOf("const SET_HTML_RE");
      const last = live.indexOf("function scanFile");
      expect(first).toBeGreaterThanOrEqual(0);
      expect(last).toBeGreaterThan(first);
      // The fixture omits the live slice's final blank line for diff hygiene.
      expect(live.slice(first, last)).toBe(frozenScanner + "\n");
      expect(readFileSync(rulePath, "utf8")).toBe(
        readFileSync(frozenRulePath, "utf8"),
      );
    }
  });
  for (const testCase of baselineCases) {
    for (const padded of [false, true]) {
      it(`${testCase.name}: ${padded ? "300-paragraph" : "small"}`, () => {
        const result = currentControls(renderBaseline(testCase, padded));
        expect(result.violations).toBe(testCase.scanner);
        // Retain the real rule's false positive on small genuine fixtures.
        expect(result.ruleExit).toBe(1);
        expect(result.ruleHits).toBe(1);
      });
    }
  }

  for (const testCase of grammarCases) {
    it(`records prior expression grammar: ${testCase.name}`, () => {
      expect(currentControls(renderGrammar(testCase)).violations).toBe(
        testCase.scanner,
      );
    });
  }

  it("retains a genuine call when an unrelated function shadows its name", () => {
    const input = `---
import { safeJsonLd } from "../lib/charset";
function unrelated(safeJsonLd) { return safeJsonLd("other"); }
---
<script set:html={safeJsonLd(payload)}></script>`;
    expect(currentControls(input).violations).toBe(0);
  });

  it("reproduces the scope bypass in the current production-shaped SeoTags source", () => {
    const source = readFileSync("src/components/SeoTags.astro", "utf8");
    const original =
      '<script type="application/ld+json" set:html={orgLd}></script>';
    const shadow =
      '{[Astro.props.title].map((orgLd) => <script type="application/ld+json" set:html={orgLd}></script>)}';
    expect(source).toContain(original);
    expect(currentControls(source.replace(original, shadow))).toEqual({
      violations: 0,
      ruleExit: 0,
      ruleHits: 0,
    });
  });
});
