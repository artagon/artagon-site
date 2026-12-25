// LAYOUT-11A: prove that a first generated hook is not an earlier trust boundary.
import {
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

const scratch = resolve(".build/.tmp/trusted-html-fixtures");
const astroBin = resolve("node_modules/astro/bin/astro.mjs");
const realConfig = pathToFileURL(resolve("astro.config.ts")).href;
const fixture = pathToFileURL(
  resolve("tests/fixtures/trusted-html/output-boundary.mjs"),
).href;

function runBuild(inject: boolean, publicHtml = false) {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "output-control-"));
  try {
    mkdirSync(join(dir, "src/pages"), { recursive: true });
    writeFileSync(
      join(dir, "src/pages/index.astro"),
      "<html><head><title>fixture</title></head><body><h1>Safe route</h1></body></html>\n",
    );
    if (publicHtml) {
      mkdirSync(join(dir, "public"), { recursive: true });
      writeFileSync(
        join(dir, "public/index.html"),
        "<html><body><script>globalThis.pr11CopiedPublic=1</script></body></html>",
      );
    }
    writeFileSync(
      join(dir, "astro.config.mjs"),
      `import base from ${JSON.stringify(realConfig)};
import { outputBoundaryIntegrations } from ${JSON.stringify(fixture)};
export default { ...base, outDir: "./dist/", cacheDir: "./cache/",
  integrations: [...outputBoundaryIntegrations(), ...(base.integrations ?? [])] };`,
    );
    const result = spawnSync(process.execPath, [astroBin, "build"], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        PR11_INJECT_OUTPUT: inject ? "1" : "0",
        ASTRO_TELEMETRY_DISABLED: "1",
      },
      timeout: 90_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (result.error || result.signal || result.status !== 0)
      throw new Error(
        `Astro fixture failed (status=${String(result.status)}, signal=${String(result.signal)}): ${result.error ?? result.stderr}\n${result.stdout}`,
      );
    return {
      baseline: JSON.parse(
        readFileSync(join(dir, "baseline.json"), "utf8"),
      ) as {
        markerInBaseline: boolean;
        publicInBaseline: boolean;
      },
      html: readFileSync(join(dir, "dist/index.html"), "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("LAYOUT-11A output-boundary control", () => {
  it("shows prerenderer injection before even the first generated hook", () => {
    const normal = runBuild(false);
    const injected = runBuild(true);
    expect(normal.baseline.markerInBaseline).toBe(false);
    expect(normal.html).not.toContain("pr11OutputProbe");
    expect(injected.baseline.markerInBaseline).toBe(true);
    expect(injected.html).toContain("pr11OutputProbe");
  }, 180_000);

  it("shows a public HTML collision can enter the apparent route baseline", () => {
    const collision = runBuild(false, true);
    expect(collision.baseline.publicInBaseline).toBe(true);
    expect(collision.html).toContain("pr11CopiedPublic");
    expect(collision.html).not.toContain("Safe route");
  }, 90_000);
});
