// LAYOUT-11A: real-build controls for provider membership and late transforms.
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { graphSource } from "./fixtures/trusted-html/graph-sources.mjs";

const scratch = resolve(".build/.tmp/trusted-html-fixtures");
const astroBin = resolve("node_modules/astro/bin/astro.mjs");
const realConfig = pathToFileURL(resolve("astro.config.ts")).href;
const fixture = pathToFileURL(
  resolve("tests/fixtures/trusted-html/graph-controls.mjs"),
).href;

type Mode =
  | "membership"
  | "normal"
  | "late"
  | "competing"
  | "load-substitution"
  | "proxy"
  | "stateful"
  | "stateful-observed"
  | "wrapper"
  | "wrapper-ts"
  | "computed"
  | "jsx-direct"
  | "jsx-dev"
  | "jsxs"
  | "jsx-variable"
  | "jsx-spread"
  | "html-string"
  | "html-bytes"
  | "mark-html"
  | "unescape-html"
  | "branding"
  | "astro-spread"
  | "react-raw"
  | "builtin";

function runBuild(mode: Mode) {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "graph-control-"));
  try {
    mkdirSync(join(dir, "src/pages"), { recursive: true });
    mkdirSync(join(dir, "src/lib"), { recursive: true });
    copyFileSync(
      resolve("src/lib/charset.ts"),
      join(dir, "src/lib/charset.ts"),
    );
    writeFileSync(
      join(dir, "src/lib/charset.js"),
      'export function safeJsonLd() { return "RAW_COMPETING_JS"; }\n',
    );
    writeFileSync(
      join(dir, "src/lib/wrapper.js"),
      'import { jsx } from "astro/jsx-runtime"; export function wrap(value) { return jsx("div", { "set:html": value }); }\n',
    );
    writeFileSync(
      join(dir, "src/lib/wrapper.ts"),
      'import { jsx } from "astro/jsx-runtime"; export function wrap(value: string) { return jsx("div", { "set:html": value }); }\n',
    );
    if (mode === "react-raw") {
      mkdirSync(join(dir, "src/components"), { recursive: true });
      writeFileSync(
        join(dir, "src/components/Probe.tsx"),
        'export default function Probe() { return <div dangerouslySetInnerHTML={{ __html: "<b>RAW_REACT</b>" }} />; }\n',
      );
    }
    const source = graphSource(mode);
    writeFileSync(join(dir, "src/pages/index.astro"), source);
    writeFileSync(
      join(dir, "astro.config.mjs"),
      `import base from ${JSON.stringify(realConfig)};
import { graphControls } from ${JSON.stringify(fixture)};
export default { ...base, outDir: "./dist/", cacheDir: "./cache/",
 vite: { ...base.vite, plugins: [...(base.vite?.plugins ?? []), ...graphControls(${JSON.stringify(mode)}, ${JSON.stringify(join(dir, "observed.jsonl"))})] } };`,
    );
    const result = spawnSync(process.execPath, [astroBin, "build"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1" },
      timeout: 90_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (result.error || result.signal || result.status !== 0)
      throw new Error(
        `Astro fixture failed (status=${String(result.status)}, signal=${String(result.signal)}): ${result.error ?? result.stderr}\n${result.stdout}`,
      );
    const observations = readFileSync(join(dir, "observed.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            code: string;
            imports: string[];
            builtin: null | {
              code: string | null;
              parsed: boolean;
              hasIsExternal: boolean;
            };
          },
      );
    return {
      observations,
      html: readFileSync(join(dir, "dist/index.html"), "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("LAYOUT-11A actual build graph controls", () => {
  it("does not establish a binding by canonical module membership alone", () => {
    const result = runBuild("membership");
    expect(
      result.observations.some(
        ({ imports }) =>
          imports.includes("\0pr11:canonical") &&
          imports.includes("\0pr11:impostor"),
      ),
    ).toBe(true);
    expect(result.html).toContain("RAW_PROVIDER:input");
  }, 90_000);

  it("shows a renderChunk plugin can mutate after moduleParsed", () => {
    const normal = runBuild("normal");
    const altered = runBuild("late");
    expect(normal.html).toContain("SAFE_SENTINEL");
    expect(
      altered.observations.some(({ code }) => code.includes("SAFE_SENTINEL")),
    ).toBe(true);
    expect(
      altered.observations.every(({ code }) => !code.includes("RAW_SENTINEL")),
    ).toBe(true);
    expect(altered.html).toContain("RAW_SENTINEL");
  }, 180_000);

  it("records an external builtin without moduleParsed or isExternal metadata", () => {
    const result = runBuild("builtin");
    expect(
      result.observations.some(
        ({ builtin }) =>
          builtin?.code === null && !builtin.parsed && !builtin.hasIsExternal,
      ),
    ).toBe(true);
  }, 90_000);

  it("shows a competing JS file wins an extensionless import", () => {
    const result = runBuild("competing");
    expect(result.html).toContain("RAW_COMPETING_JS");
    expect(
      result.observations.some(({ imports }) =>
        imports.some((id) => id.endsWith("/charset.js")),
      ),
    ).toBe(true);
  }, 90_000);

  it("shows a load plugin can substitute a canonical-looking module ID", () => {
    const result = runBuild("load-substitution");
    expect(result.html).toContain("RAW_LOAD_SUBSTITUTE");
    expect(
      result.observations.some(({ imports }) =>
        imports.some((id) => id.endsWith("/charset.ts")),
      ),
    ).toBe(true);
  }, 90_000);

  it("shows export-star proxy and canonical side-effect import can coexist", () => {
    const result = runBuild("proxy");
    expect(result.html).toContain("RAW_PROVIDER:input");
    expect(
      result.observations.some(
        ({ imports }) =>
          imports.some((id) => id.endsWith("/charset.ts")) &&
          imports.includes("\0pr11:proxy"),
      ),
    ).toBe(true);
  }, 90_000);

  it("shows an imported wrapper can construct a raw JSX node", () => {
    const result = runBuild("wrapper");
    expect(result.html).toContain("<b>RAW_WRAPPER</b>");
  }, 90_000);

  it("shows an imported TypeScript wrapper can construct a raw JSX node", () => {
    const result = runBuild("wrapper-ts");
    expect(result.html).toContain("<b>RAW_TS_WRAPPER</b>");
  }, 90_000);

  it("shows computed imports and properties can construct a raw JSX node", () => {
    const result = runBuild("computed");
    expect(result.html).toContain("<b>RAW_COMPUTED</b>");
  }, 90_000);

  for (const [mode, marker] of [
    ["jsx-direct", "<b>RAW_JSX_DIRECT</b>"],
    ["jsx-dev", "<b>RAW_JSX_DEV</b>"],
    ["jsxs", "<b>RAW_JSXS</b>"],
    ["jsx-variable", "<b>RAW_JSX_VARIABLE</b>"],
    ["jsx-spread", "<b>RAW_JSX_SPREAD</b>"],
    ["html-string", "<b>RAW_HTMLSTRING</b>"],
    ["html-bytes", "<b>RAW_HTMLBYTES</b>"],
    ["mark-html", "<b>RAW_MARK</b>"],
    ["unescape-html", "<b>RAW_UNESCAPE</b>"],
    ["branding", "<b>RAW_BRANDING</b>"],
    ["react-raw", "<b>RAW_REACT</b>"],
  ] as const) {
    it(`records actual raw output from ${mode}`, () => {
      expect(runBuild(mode).html).toContain(marker);
    }, 90_000);
  }

  it("records actual Astro spread output for security analysis", () => {
    const result = runBuild("astro-spread");
    expect(
      result.observations.some(({ code }) => code.includes("spreadAttributes")),
    ).toBe(true);
    // This exact compiled spread drops the value; it is not proof about other spread forms.
    expect(result.html).not.toContain("RAW_SPREAD");
  }, 90_000);

  it("shows an extra resolver call can alter a stateful resolution", () => {
    const unobserved = runBuild("stateful");
    const invasive = runBuild("stateful-observed");
    expect(unobserved.html).toContain("RAW_COMPETING_JS");
    expect(invasive.html).not.toContain("RAW_COMPETING_JS");
    expect(invasive.html).toContain("trusted");
    expect(unobserved.html).not.toEqual(invasive.html);
  }, 180_000);
});
