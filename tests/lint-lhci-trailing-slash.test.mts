// USMR Phase 5.5.16-pt195 — LHCI URL trailing-slash vs astro.config.ts
// `trailingSlash: "never"` sync gate.
//
// `astro.config.ts` declares `trailingSlash: "never"` — the
// canonical URL form for every site route omits the trailing
// slash (`/platform`, NOT `/platform/`). The deployed site
// 301-redirects `/foo/` → `/foo` for any non-root path.
//
// LHCI's `collect.url` array (sourced from
// `scripts/fixtures/lhci-assertions.json` and copied verbatim
// into the generated `lighthouserc.json` by
// `scripts/sync-build-config.mjs`) MUST follow the same
// canonicalization. Otherwise CI benchmarks a URL form that:
//   - Production users never hit (canonicalization rewrites
//     them to the no-trailing-slash form).
//   - Includes 301-redirect overhead in real-world delivery
//     (the LHCI static server may also redirect directory paths).
//
// Pre-pt195 the fixture shipped:
//   `["/", "/platform/", "/roadmap/", "/vision/", "/security/",
//    "/faq/"]`
// 5 of 6 had trailing slashes — 5 non-canonical URL forms in
// the benchmark. Same documentation-vs-implementation drift
// class as pt157 (redirects pointing at /faq/ → /faq instead
// of canonical /faq), pt193 (CI Node version vs `.nvmrc`),
// pt183 (`verify:design-md-telemetry` claimed CI-wired but
// wasn't).
//
// pt195 dropped the trailing slashes from the fixture, ran
// `npm run sync:build-config` to flow the change to
// `lighthouserc.json`, and locks the contract here. The gate
// asserts:
//   - The root path `/` is allowed (it's the index, not a
//     subpath; trailing slashes don't apply).
//   - Every non-root URL in `lighthouserc.json` `ci.collect.url`
//     and the source fixture MUST NOT end with `/`.

import { describe, expect, test } from "vitest";
import { readFileSync, existsSync, statSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, relative, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import type { Server } from "node:http";
import ts from "typescript";
import { parse as parseYaml } from "yaml";
import { BUILD } from "../build.config.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const ASTRO_CONFIG = join(ROOT, "astro.config.ts");
const LHCI_RC = join(ROOT, "lighthouserc.json");
const LHCI_FIXTURE = join(ROOT, "scripts", "fixtures", "lhci-assertions.json");
const README = join(ROOT, "README.md");
type LhciConfig = { ci: { collect: { staticDistDir: string; startServerCommand?: string; url: string[] }; upload: { target: string; outputDir: string } } };

// BUILD 1.1-1.2: validate documentation and route files without starting Chrome.
function assertReadme(body: string) {
  expect(body).toMatch(/ci\.collect\.staticDistDir[\s\S]{0,80}`\.build\/dist`/);
  expect(body).toContain("npx --no-install lhci autorun --config=lighthouserc.json");
  expect(body).toMatch(/scripts\/lhci-serve\.mjs` is an optional standalone local helper/);
  expect(body).not.toMatch(/(?:LHCI config|lighthouserc\.json)[^.]{0,80}(?:starts|runs|invokes|consumes)[^.]{0,80}scripts\/lhci-serve\.mjs/i);
  expect(body).not.toMatch(/(?:via|consumed by) `(?:scripts\/lhci-serve\.mjs|lighthouserc\.json)`/i);
}

function assertConfig(rc: LhciConfig, routes: string[]) {
  expect(rc.ci.collect.staticDistDir).toBe(BUILD.dist);
  expect(rc.ci.collect.startServerCommand).toBeUndefined();
  expect(rc.ci.collect.url).toEqual(routes);
  expect(rc.ci.upload).toMatchObject({ target: "filesystem", outputDir: BUILD.reports.lhci });
}

function assertWorkflow(body: string) {
  expect(body).not.toContain("scripts/lhci-serve.mjs");
  const parsed = parseYaml(body) as {
    jobs?: {
      lhci?: {
        steps?: Array<{
          name?: string;
          if?: string;
          "continue-on-error"?: boolean;
          run?: string;
          uses?: string;
          env?: Record<string, string>;
          with?: Record<string, unknown>;
        }>;
      };
    };
  };
  const steps = parsed.jobs?.lhci?.steps ?? [];
  const startIdx = steps.findIndex(
    (s) => s.name === "Record Lighthouse run start timestamp",
  );
  const runIdx = steps.findIndex((s) => s.name === "Run Lighthouse CI");
  const verifyIdx = steps.findIndex(
    (s) => s.name === "Verify fresh Lighthouse reports",
  );
  const uploadIdx = steps.findIndex((s) =>
    (s.uses ?? "").startsWith("actions/upload-artifact@"),
  );

  expect(startIdx).toBeGreaterThanOrEqual(0);
  expect(runIdx).toBeGreaterThan(startIdx);
  expect(verifyIdx).toBeGreaterThan(runIdx);
  expect(uploadIdx).toBeGreaterThan(verifyIdx);

  const startStamp = steps[startIdx]!;
  expect(startStamp.if).toBeUndefined();
  expect(startStamp["continue-on-error"]).toBeUndefined();
  // ASTRA-03: pin the exact millisecond timestamp command so seconds-unit drift fails closed.
  expect(startStamp.run?.trim()).toBe(
    `node -e 'process.stdout.write("LHCI_REPORT_STARTED_AT=" + Date.now() + "\\n")' >> "$GITHUB_ENV"`,
  );

  const runLhci = steps[runIdx]!;
  expect(runLhci.if).toBeUndefined();
  expect(runLhci["continue-on-error"]).toBeUndefined();
  expect(runLhci.run?.trim()).toBe(
    "npx --no-install lhci autorun --config=lighthouserc.json --fail-on-upload-failure",
  );

  const verify = steps[verifyIdx]!;
  expect(verify.if).toBeUndefined();
  expect(verify["continue-on-error"]).toBeUndefined();
  expect(verify.env?.LHCI_VERIFY_REPORTS).toBe("1");
  expect(verify.run?.trim()).toBe(
    "npx --no-install vitest run tests/lint-lhci-trailing-slash.test.mts",
  );

  const upload = steps[uploadIdx]!;
  expect(upload.if).toBe("always()");
  expect(upload.with?.path).toBe(`${BUILD.reports.lhci}/`);
  expect(upload.with?.["if-no-files-found"]).toBe("error");
}

function hasActiveTrailingSlashNever(sourceText: string): boolean {
  const sf = ts.createSourceFile(
    "astro.config.ts",
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  // Collect top-level string-literal const bindings so computed keys resolve accurately.
  const constStrings = new Map<string, string>();
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    if ((stmt.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (
        ts.isIdentifier(decl.name) &&
        decl.initializer &&
        ts.isStringLiteralLike(decl.initializer)
      ) {
        constStrings.set(decl.name.text, decl.initializer.text);
      }
    }
  }
  // ASTRA-06: inspect only the exported default config object (unwrapping defineConfig).
  for (const stmt of sf.statements) {
    if (!ts.isExportAssignment(stmt) || stmt.isExportEquals) continue;
    let expr: ts.Expression = stmt.expression;
    while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
    if (
      ts.isCallExpression(expr) &&
      ts.isIdentifier(expr.expression) &&
      expr.expression.text === "defineConfig" &&
      expr.arguments.length >= 1
    ) {
      expr = expr.arguments[0]!;
      while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
    }
    if (!ts.isObjectLiteralExpression(expr)) return false;
    let effective: string | null = null;
    for (const prop of expr.properties) {
      if (ts.isSpreadAssignment(prop)) {
        // An unanalyzed trailing spread could override an earlier property.
        effective = null;
        continue;
      }
      if (ts.isShorthandPropertyAssignment(prop)) {
        if (prop.name.text === "trailingSlash") {
          effective = constStrings.get(prop.name.text) ?? null;
        }
        continue;
      }
      // ASTRA-06: resolve property names before member-kind filtering so getters/methods cannot override silently.
      if (!("name" in prop) || !prop.name) continue;
      let key: string | null = null;
      if (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)) {
        key = prop.name.text;
      } else if (ts.isComputedPropertyName(prop.name)) {
        let keyExpr = prop.name.expression;
        while (ts.isParenthesizedExpression(keyExpr)) keyExpr = keyExpr.expression;
        if (ts.isStringLiteralLike(keyExpr)) {
          key = keyExpr.text;
        } else if (ts.isIdentifier(keyExpr) && constStrings.has(keyExpr.text)) {
          key = constStrings.get(keyExpr.text)!;
        } else {
          // Unresolved computed key could override an earlier trailingSlash entry.
          effective = null;
          continue;
        }
      }
      if (key === "trailingSlash") {
        effective =
          ts.isPropertyAssignment(prop) &&
          ts.isStringLiteralLike(prop.initializer)
            ? prop.initializer.text
            : null;
      }
    }
    return effective === "never";
  }
  return false;
}

function assertRoutes(dist: string, urls: string[]) {
  expect(existsSync(dist) && statSync(dist).isDirectory(), `missing staticDistDir: ${dist}`).toBe(true);
  for (const url of urls) {
    expect(url).toMatch(/^\/(?:[a-z0-9-]+)?$/);
    const route = url.slice(1);
    const candidates = route ? [join(dist, route, "index.html"), join(dist, `${route}.html`)] : [join(dist, "index.html")];
    expect(candidates.some((p) => existsSync(p) && statSync(p).isFile()), `missing built route: ${url}`).toBe(true);
  }
}

function assertReports(dir: string, routes: string[], notBefore = 0) {
  const manifest = join(dir, "manifest.json");
  expect(existsSync(manifest), `missing uploaded manifest: ${manifest}`).toBe(true);
  expect(statSync(manifest).mtimeMs, "stale manifest").toBeGreaterThanOrEqual(notBefore);
  const entries = JSON.parse(readFileSync(manifest, "utf8")) as Array<{ url: string; htmlPath: string; jsonPath: string }>;
  expect(Array.isArray(entries)).toBe(true);
  const seen = new Set<string>();
  const owners = new Map<string, string>();
  for (const entry of entries) {
    const route = new URL(entry.url).pathname;
    seen.add(route);
    for (const field of ["htmlPath", "jsonPath"] as const) {
      const file = resolve(entry[field]);
      const rel = relative(resolve(dir), file);
      expect(rel !== "" && rel !== ".." && !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(rel)).toBe(true);
      expect(existsSync(file) && statSync(file).isFile() && statSync(file).size > 0, `missing ${field} for ${route}`).toBe(true);
      expect(statSync(file).mtimeMs, `stale ${field} for ${route}`).toBeGreaterThanOrEqual(notBefore);
      expect(owners.get(file) ?? route, `report reused across routes: ${file}`).toBe(route);
      owners.set(file, route);
    }
    const lhr = JSON.parse(readFileSync(resolve(entry.jsonPath), "utf8")) as { requestedUrl?: string; fetchTime?: unknown };
    expect(lhr.requestedUrl).toBe(entry.url);
    // BUILD 1.2: fresh output files can still contain a re-uploaded old audit.
    const fetchedAt = typeof lhr.fetchTime === "string" ? Date.parse(lhr.fetchTime) : NaN;
    expect(Number.isFinite(fetchedAt), `invalid audit fetchTime for ${route}`).toBe(true);
    expect(fetchedAt, `stale audit for ${route}`).toBeGreaterThanOrEqual(notBefore);
  }
  for (const route of routes) expect(seen.has(route), `missing report for ${route}`).toBe(true);
}

describe("LHCI URLs vs astro.config trailingSlash (pt195)", () => {
  test('astro.config.ts declares active trailingSlash: "never" (F-36)', () => {
    expect(existsSync(ASTRO_CONFIG), "astro.config.ts must exist").toBe(true);
    const body = readFileSync(ASTRO_CONFIG, "utf8");
    expect(
      hasActiveTrailingSlashNever(body),
      'astro.config.ts must declare active trailingSlash: "never"',
    ).toBe(true);
    // Negative controls: commented-out declarations do not count.
    expect(
      hasActiveTrailingSlashNever(
        'export default defineConfig({\n  // trailingSlash: "never",\n});\n',
      ),
    ).toBe(false);
    expect(
      hasActiveTrailingSlashNever(
        'export default defineConfig({\n  /* trailingSlash: "never" */\n});\n',
      ),
    ).toBe(false);
    // ASTRA-06 negative controls: unrelated objects, nested props, and trailing overrides must fail.
    expect(
      hasActiveTrailingSlashNever(
        'const defaults = { trailingSlash: "never" };\nexport default defineConfig({ trailingSlash: "always" });\n',
      ),
    ).toBe(false);
    expect(
      hasActiveTrailingSlashNever(
        'export default defineConfig({ build: { trailingSlash: "never" } });\n',
      ),
    ).toBe(false);
    expect(
      hasActiveTrailingSlashNever(
        'export default defineConfig({ trailingSlash: "never", ...override });\n',
      ),
    ).toBe(false);
    expect(
      hasActiveTrailingSlashNever(
        'const key: string = "trailingSlash";\nexport default defineConfig({ trailingSlash: "never", [key]: "always" });\n',
      ),
    ).toBe(false);
    expect(
      hasActiveTrailingSlashNever(
        'const dyn = getKey();\nexport default defineConfig({ trailingSlash: "never", [dyn]: "always" });\n',
      ),
    ).toBe(false);
    expect(
      hasActiveTrailingSlashNever(
        'export default defineConfig({ trailingSlash: "never", ["trailingSlash"]: "always" });\n',
      ),
    ).toBe(false);
    expect(
      hasActiveTrailingSlashNever(
        'const key: string = "trailingSlash";\nexport default defineConfig({ trailingSlash: "never", get [key]() { return "always" as const; } });\n',
      ),
    ).toBe(false);
  });

  test("lighthouserc.json non-root URLs have no trailing slash", () => {
    expect(existsSync(LHCI_RC), "lighthouserc.json must exist").toBe(true);
    const rc = JSON.parse(readFileSync(LHCI_RC, "utf8"));
    const urls: string[] = rc?.ci?.collect?.url ?? [];
    expect(
      urls.length,
      "lighthouserc.json must declare at least one collect URL",
    ).toBeGreaterThan(0);

    const drifts = urls.filter((u) => u !== "/" && u.endsWith("/"));
    if (drifts.length > 0) {
      throw new Error(
        `lighthouserc.json benchmarks ${drifts.length} URL(s) with trailing slashes that contradict astro.config.ts trailingSlash:"never":\n` +
          drifts.map((u) => `  - ${u}`).join("\n") +
          `\nFix: drop trailing slashes from scripts/fixtures/lhci-assertions.json then run \`npm run sync:build-config\` to regenerate lighthouserc.json.`,
      );
    }
    expect(drifts.length).toBe(0);
  });

  test("scripts/fixtures/lhci-assertions.json source-of-truth matches", () => {
    expect(existsSync(LHCI_FIXTURE), "LHCI fixture must exist").toBe(true);
    const fixture = JSON.parse(readFileSync(LHCI_FIXTURE, "utf8"));
    const urls: string[] = fixture?.urls ?? [];
    expect(
      urls.length,
      "LHCI fixture must declare at least one URL",
    ).toBeGreaterThan(0);

    const drifts = urls.filter((u) => u !== "/" && u.endsWith("/"));
    if (drifts.length > 0) {
      throw new Error(
        `scripts/fixtures/lhci-assertions.json declares ${drifts.length} URL(s) with trailing slashes that contradict astro.config.ts trailingSlash:"never":\n` +
          drifts.map((u) => `  - ${u}`).join("\n") +
          `\nFix: drop trailing slashes (the fixture is the source of truth; lighthouserc.json regenerates from it).`,
      );
    }
    expect(drifts.length).toBe(0);
  });
});

// BUILD 1.2: use LHCI's real server; directory requests can redirect before 200.
describe("LHCI static collection contract", () => {
  const rc = JSON.parse(readFileSync(LHCI_RC, "utf8")) as LhciConfig;
  const routes = ["/", "/platform", "/roadmap", "/vision", "/security", "/faq"];

  test("generated config and README describe the actual static server", () => {
    assertConfig(rc, routes);
    const workflow = readFileSync(join(ROOT, ".github/workflows/lighthouse.yml"), "utf8");
    assertWorkflow(workflow);
    expect(() => assertWorkflow(`${workflow}\nrun: node scripts/lhci-serve.mjs`)).toThrow();
    // ASTRA-03 negative controls: disabled or echo-only verification must fail.
    expect(() =>
      assertWorkflow(
        workflow.replace(
          "      - name: Verify fresh Lighthouse reports",
          "      - name: Verify fresh Lighthouse reports\n        if: false",
        ),
      ),
    ).toThrow();
    expect(() =>
      assertWorkflow(
        workflow.replace(
          "run: npx --no-install vitest run tests/lint-lhci-trailing-slash.test.mts",
          "run: echo tests/lint-lhci-trailing-slash.test.mts",
        ),
      ),
    ).toThrow();
    expect(() =>
      assertWorkflow(
        workflow.replace("Date.now()", "Math.floor(Date.now() / 1000)"),
      ),
    ).toThrow();
    const body = readFileSync(README, "utf8");
    assertReadme(body);
    expect(() => assertReadme(body.replace("The generated `lighthouserc.json` uses", "The LHCI config starts `scripts/lhci-serve.mjs`. The generated `lighthouserc.json` uses"))).toThrow();
    expect(() => assertReadme(`${body}\nThe LHCI config starts\n\`scripts/lhci-serve.mjs\`.`)).toThrow();
    expect(() => assertConfig({ ...rc, ci: { ...rc.ci, collect: { ...rc.ci.collect, startServerCommand: "node server.js" } } }, routes)).toThrow();
  });

  test("all configured routes exist and a missing dist fails closed", () => {
    assertRoutes(join(ROOT, BUILD.dist), rc.ci.collect.url);
    const root = mkdtempSync(join(tmpdir(), "lhci-missing-dist-"));
    try { expect(() => assertRoutes(join(root, "absent"), routes)).toThrow(/missing staticDistDir/); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("LHCI FallbackServer serves each built route and rejects an unknown route", async () => {
    const require = createRequire(import.meta.url);
    const FallbackServer = require("@lhci/cli/src/collect/fallback-server.js") as new (root: string, spa: boolean) => { listen(): Promise<void>; close(): Promise<void>; port: number; _server?: Server };
    const server = new FallbackServer(resolve(ROOT, BUILD.dist), false);
    let onError: ((error: Error) => void) | undefined;
    try {
      const listening = server.listen();
      const failed = new Promise<never>((_, reject) => {
        onError = reject;
        server._server?.once("error", onError);
      });
      await Promise.race([listening, failed]);
      for (const route of routes) {
        const response = await fetch(`http://localhost:${server.port}${route}`);
        expect(response.status, route).toBe(200);
        expect((await response.text()).trim().length, route).toBeGreaterThan(0);
      }
      expect((await fetch(`http://localhost:${server.port}/not-a-real-route-5512`)).status).toBe(404);
    } finally {
      if (onError) server._server?.off("error", onError);
      if (server._server?.listening) await server.close();
    }
  }, 30_000);

  test("report checks fail for collect-only and missing report files", () => {
    const root = mkdtempSync(join(tmpdir(), "lhci-reports-"));
    try {
      expect(() => assertReports(root, routes)).toThrow(/missing uploaded manifest/);
      const notBefore = Date.now() - 1_000;
      const entries = routes.map((route, index) => {
        const htmlPath = join(root, `${index}.html`);
        const jsonPath = join(root, `${index}.json`);
        const url = `http://localhost:1234${route}`;
        writeFileSync(htmlPath, "<html>report</html>");
        writeFileSync(jsonPath, JSON.stringify({ requestedUrl: url, fetchTime: new Date(notBefore + 500).toISOString() }));
        return { url, htmlPath, jsonPath };
      });
      writeFileSync(join(root, "manifest.json"), JSON.stringify(entries));
      assertReports(root, routes, notBefore);
      for (const oldEntry of entries) {
        writeFileSync(oldEntry.jsonPath, JSON.stringify({ requestedUrl: oldEntry.url, fetchTime: new Date(notBefore - 1).toISOString() }));
        expect(statSync(oldEntry.jsonPath).mtimeMs).toBeGreaterThanOrEqual(notBefore);
        expect(() => assertReports(root, routes, notBefore)).toThrow(/stale audit/);
        writeFileSync(oldEntry.jsonPath, JSON.stringify({ requestedUrl: oldEntry.url, fetchTime: new Date(notBefore + 500).toISOString() }));
      }
      const oldEntry = entries[0]!;
      writeFileSync(oldEntry.jsonPath, JSON.stringify({ requestedUrl: oldEntry.url, fetchTime: "not-a-date" }));
      expect(() => assertReports(root, routes, notBefore)).toThrow(/invalid audit fetchTime/);
      writeFileSync(oldEntry.jsonPath, JSON.stringify({ requestedUrl: oldEntry.url }));
      expect(() => assertReports(root, routes, notBefore)).toThrow(/invalid audit fetchTime/);
      writeFileSync(oldEntry.jsonPath, JSON.stringify({ requestedUrl: oldEntry.url, fetchTime: new Date(notBefore + 500).toISOString() }));
      expect(() => assertReports(root, routes, Date.now() + 60_000)).toThrow(/stale manifest/);
      writeFileSync(join(root, "manifest.json"), JSON.stringify(entries.map((entry, index) => index === 1 ? { ...entry, htmlPath: entries[0]!.htmlPath } : entry)));
      expect(() => assertReports(root, routes)).toThrow(/report reused across routes/);
      writeFileSync(join(root, "manifest.json"), JSON.stringify(entries));
      rmSync(entries[0]!.htmlPath);
      expect(() => assertReports(root, routes)).toThrow(/missing htmlPath/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test.runIf(process.env.LHCI_VERIFY_REPORTS === "1")("fresh CLI upload contains reports for every route", () => {
    const notBefore = Number(process.env.LHCI_REPORT_STARTED_AT);
    expect(Number.isFinite(notBefore) && notBefore > 0, "LHCI_REPORT_STARTED_AT must be the run's start time in milliseconds").toBe(true);
    assertReports(resolve(process.env.LHCI_REPORT_DIR ?? join(ROOT, BUILD.reports.lhci)), routes, notBefore);
  });
});
