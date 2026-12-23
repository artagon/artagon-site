import { describe, expect, it } from "vitest";
import {
  copyFileSync,
  existsSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(TEST_DIR, "..");
const SCRIPTS = join(ROOT, "scripts");

function isolatedEnv(extra: NodeJS.ProcessEnv = {}) {
  const env = { ...process.env, ...extra };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_INDEX_FILE;
  return env;
}

function withTempDir<T>(prefix: string, run: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function writeFile(root: string, relPath: string, body: string) {
  const absPath = join(root, relPath);
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, body, "utf8");
  return absPath;
}

function run(command: string, args: string[], cwd: string, env = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: isolatedEnv(env),
  });
  return {
    code: result.status ?? 99,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? result.error?.message ?? "",
  };
}

function runNode(script: string, args: string[], cwd: string, env = {}) {
  return run(process.execPath, [script, ...args], cwd, env);
}

function initGit(root: string) {
  execFileSync("git", ["init", "--quiet"], {
    cwd: root,
    env: isolatedEnv(),
    stdio: "ignore",
  });
}

function copyBuildGeneratorFixture(root: string) {
  mkdirSync(join(root, "scripts", "fixtures"), { recursive: true });
  for (const [source, target] of [
    [
      join(SCRIPTS, "sync-build-config.mjs"),
      join(root, "scripts", "sync-build-config.mjs"),
    ],
    [
      join(SCRIPTS, "fixtures", "lhci-assertions.json"),
      join(root, "scripts", "fixtures", "lhci-assertions.json"),
    ],
    [join(ROOT, "build.config.json"), join(root, "build.config.json")],
    [join(ROOT, "lighthouserc.json"), join(root, "lighthouserc.json")],
    [join(ROOT, "lychee.toml"), join(root, "lychee.toml")],
  ] as const) {
    copyFileSync(source, target);
  }
  return join(root, "scripts", "sync-build-config.mjs");
}

describe("developer tooling script regressions", () => {
  // LAYOUT-10B: run the real generator with isolated image outputs.
  it.skipIf(["sips", "rsvg-convert", "shasum", "xxd"].some((tool) => spawnSync("which", [tool]).status !== 0))(
    "writes independently verifiable icon checksums to BUILD rather than OUT",
    () => withTempDir("icon-checksums-", (root) => {
      copyFileSync(join(ROOT, "build.config.ts"), join(root, "build.config.ts"));
      const config = JSON.parse(readFileSync(join(ROOT, "build.config.json"), "utf8"));
      writeFileSync(join(root, "build.config.json"), JSON.stringify(config));
      const script = join(SCRIPTS, "icons", "make-icons.sh");
      const env = { OUT: "custom-icons", SVG_MARK: join(ROOT, "public", "assets", "logo-mark.svg") };
      const result = run("bash", [script], root, env);
      expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
      const reports = join(root, ".build", "reports", "icon-checksums");
      for (const filename of readdirSync(join(root, "custom-icons")).filter((name) => /\.(png|svg|ico)$/.test(name))) {
        const digest = createHash("sha256").update(readFileSync(join(root, "custom-icons", filename))).digest();
        expect(readFileSync(join(reports, `${filename}.sha256.hex`), "utf8").trim()).toBe(digest.toString("hex"));
        expect(readFileSync(join(reports, `${filename}.sha256.base64`), "utf8").trim()).toBe(digest.toString("base64"));
      }
      expect(readdirSync(join(root, "custom-icons"))).not.toContain("checksums");
      delete config.reports.iconChecksums;
      writeFileSync(join(root, "build.config.json"), JSON.stringify(config));
      rmSync(reports, { recursive: true });
      expect(run("bash", [script], root, env).code).not.toBe(0);
      expect(() => readdirSync(reports)).toThrow();
    }),
    30_000,
  );

  // LAYOUT-07B: exercise the actual helper and inspect the resulting ICO.
  it.skipIf(spawnSync("magick", ["-version"]).status !== 0)("writes multi-size favicons to the default and supplied directories", () => {
    withTempDir("favicon-", (root) => {
      const icons = join(root, "public", "icons");
      mkdirSync(icons, { recursive: true });
      mkdirSync(join(root, "custom"));
      for (const size of [16, 32, 48]) {
        copyFileSync(join(ROOT, "public", "icons", `icon-${size}.png`), join(icons, `icon-${size}.png`));
      }
      const script = join(SCRIPTS, "make-favicon.sh");
      for (const [args, output] of [[[], "public/favicon.ico"], [["custom"], "custom/favicon.ico"]] as const) {
        const result = run("bash", [script, ...args], root);
        expect(result.code, result.stderr).toBe(0);
        const inspect = run("magick", ["identify", "-format", "%m %wx%h\n", output], root);
        expect(inspect.code, inspect.stderr).toBe(0);
        expect(inspect.stdout.trim().split("\n")).toEqual(["ICO 16x16", "ICO 32x32", "ICO 48x48"]);
      }
      expect(run("bash", [script, "missing-directory"], root).code).not.toBe(0);
      rmSync(join(icons, "icon-16.png"));
      expect(run("bash", [script, "custom"], root).code).not.toBe(0);
    });
  });

  it("skips missing tracked CSS inputs but exits 2 on other read failures", () => {
    withTempDir("lint-tokens-enoent-", (root) => {
      initGit(root);
      const tracked = writeFile(root, "src/old.css", ".x { color: #abc; }\n");
      execFileSync("git", ["add", "src/old.css"], {
        cwd: root,
        env: isolatedEnv(),
      });
      rmSync(tracked);

      const result = runNode(join(SCRIPTS, "lint-tokens.mjs"), [root], root);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
    });

    for (const relPath of ["src/card.css", "public/assets/theme.css"]) {
      withTempDir("lint-tokens-read-error-", (root) => {
        initGit(root);
        const tracked = writeFile(root, relPath, ".x { color: #abc; }\n");
        execFileSync("git", ["add", relPath], {
          cwd: root,
          env: isolatedEnv(),
        });
        rmSync(tracked);
        mkdirSync(tracked);

        const result = runNode(join(SCRIPTS, "lint-tokens.mjs"), [root], root);
        expect(result.code).toBe(2);
        expect(result.stderr).toContain(`cannot read ${relPath}: EISDIR`);
      });
    }
  });

  it("fails closed on unreadable or malformed build run locks", () => {
    for (const lockSetup of [
      (root: string) => mkdirSync(join(root, ".build", ".run.lock")),
      (root: string) =>
        writeFile(root, ".build/.run.lock", "host:not-a-pid:NaN\n"),
    ]) {
      withTempDir("clean-lock-", (root) => {
        mkdirSync(join(root, "scripts"), { recursive: true });
        copyFileSync(
          join(SCRIPTS, "clean.mjs"),
          join(root, "scripts", "clean.mjs"),
        );
        writeFile(root, ".build/cache/keep.txt", "preserve\n");
        lockSetup(root);

        const result = runNode(
          join(root, "scripts", "clean.mjs"),
          ["all"],
          root,
        );
        expect(result.code).toBe(73);
        expect(result.stderr).toMatch(/refusing to delete all/);
        expect(readFileSync(join(root, ".build/cache/keep.txt"), "utf8")).toBe(
          "preserve\n",
        );
      });
    }
  });

  it("warns during the Google font migration only for the two CSP-allowed hosts", () => {
    withTempDir("font-hosts-", (root) => {
      const dist = join(root, "dist");
      writeFile(
        root,
        "src/layouts/BaseLayout.astro",
        '<link rel="preconnect" href="https://fonts.googleapis.com">\n',
      );
      writeFile(
        root,
        "src/data/font-stylesheets.ts",
        'export const PRODUCTION_FONT_STYLESHEET = "https://fonts.googleapis.com/css2?family=Fraunces";\n',
      );
      writeFile(
        root,
        "dist/index.html",
        "https://fonts.googleapis.com/css2 https://fonts.gstatic.com/font.woff2\n",
      );
      const result = runNode(
        join(SCRIPTS, "verify-font-self-hosting.mjs"),
        [root, dist],
        root,
      );
      expect(result.code).toBe(0);
      expect(result.stderr).toContain("Severity downgraded to warn");
      expect(result.stderr).toContain("src/data/font-stylesheets.ts");
    });

    withTempDir("font-host-mixed-", (root) => {
      const dist = join(root, "dist");
      writeFile(
        root,
        "src/data/font-stylesheets.ts",
        'export const PRODUCTION_FONT_STYLESHEET = "https://fonts.googleapis.com/css2?family=Fraunces";\n',
      );
      writeFile(
        root,
        "dist/index.html",
        "https://fonts.googleapis.com/css2 https://use.typekit.net/abc.css\n",
      );
      const result = runNode(
        join(SCRIPTS, "verify-font-self-hosting.mjs"),
        [root, dist],
        root,
      );
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("use.typekit.net");
      expect(result.stderr).not.toContain("Severity downgraded to warn");
    });

    withTempDir("font-host-lookalike-", (root) => {
      const dist = join(root, "dist");
      writeFile(
        root,
        "src/data/font-stylesheets.ts",
        'export const PRODUCTION_FONT_STYLESHEET = "https://fonts.googleapis.com/css2?family=Fraunces";\n',
      );
      writeFile(
        root,
        "dist/index.html",
        "https://fonts.googleapis.com.attacker.invalid/fonts/a.woff2\n",
      );
      const result = runNode(
        join(SCRIPTS, "verify-font-self-hosting.mjs"),
        [root, dist],
        root,
      );
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("fonts.googleapis.com.attacker.invalid");
      expect(result.stderr).not.toContain("Severity downgraded to warn");
    });
  });

  it("misses the extracted css2 loader without its source path (negative control)", () => {
    withTempDir("font-loader-path-", (root) => {
      const script = join(SCRIPTS, "verify-font-self-hosting.mjs");
      const source = readFileSync(script, "utf8");
      const newPath = '    join(ROOT, "src", "data", "font-stylesheets.ts"),\n';
      expect(source).toContain(newPath);
      const withoutNewPath = writeFile(
        root,
        "probe-without-module.mjs",
        source.replace(newPath, ""),
      );
      writeFile(
        root,
        "src/layouts/BaseLayout.astro",
        '<link rel="preconnect" href="https://fonts.googleapis.com">\n',
      );
      writeFile(
        root,
        "src/data/font-stylesheets.ts",
        'export const PRODUCTION_FONT_STYLESHEET = "https://fonts.googleapis.com/css2?family=Fraunces";\n',
      );
      const dist = join(root, "dist");
      writeFile(
        root,
        "dist/index.html",
        "https://fonts.googleapis.com/css2?family=Fraunces\n",
      );
      const negative = runNode(withoutNewPath, [root, dist], root);
      expect(negative.code).toBe(1);
      expect(negative.stderr).toContain("third-party font CDN reference");
      expect(negative.stderr).not.toContain("Severity downgraded to warn");
      const positive = runNode(script, [root, dist], root);
      expect(positive.code).toBe(0);
      expect(positive.stderr).toContain(
        "loader still present in src/data/font-stylesheets.ts",
      );
    });
  });

  it("does not treat preconnect hints as a css2 loader", () => {
    withTempDir("font-loader-hints-", (root) => {
      writeFile(
        root,
        "src/layouts/BaseLayout.astro",
        '<link rel="preconnect" href="https://fonts.googleapis.com">\n',
      );
      writeFile(
        root,
        "dist/index.html",
        "https://fonts.gstatic.com/font.woff2\n",
      );
      const result = runNode(
        join(SCRIPTS, "verify-font-self-hosting.mjs"),
        [root, join(root, "dist")],
        root,
      );
      expect(result.code).toBe(1);
      expect(result.stderr).not.toContain("Severity downgraded to warn");
    });
  });

  // USMR 14.10 review R1: dev-only font swapping cannot defer the production gate.
  it("fails on built CDN references when only the dev Tweaks css2 loader remains", () => {
    withTempDir("font-loader-dev-only-", (root) => {
      writeFile(
        root,
        "src/layouts/BaseLayout.astro",
        '<link rel="preconnect" href="https://fonts.googleapis.com">\n',
      );
      writeFile(
        root,
        "src/data/font-stylesheets.ts",
        'export const TWEAKS_FONT_STYLESHEET = "https://fonts.googleapis.com/css2?family=Instrument+Serif";\n',
      );
      writeFile(
        root,
        "dist/index.html",
        "https://fonts.googleapis.com/css2?family=Fraunces\n",
      );
      const result = runNode(
        join(SCRIPTS, "verify-font-self-hosting.mjs"),
        [root, join(root, "dist")],
        root,
      );
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("third-party font CDN reference");
      expect(result.stderr).not.toContain("Severity downgraded to warn");
    });
  });

  it("keeps the legacy BaseLayout css2 href as a production loader signal", () => {
    withTempDir("font-loader-legacy-", (root) => {
      writeFile(
        root,
        "src/layouts/BaseLayout.astro",
        '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Fraunces">\n',
      );
      writeFile(
        root,
        "dist/index.html",
        "https://fonts.googleapis.com/css2?family=Fraunces\n",
      );
      const result = runNode(
        join(SCRIPTS, "verify-font-self-hosting.mjs"),
        [root, join(root, "dist")],
        root,
      );
      expect(result.code).toBe(0);
      expect(result.stderr).toContain(
        "loader still present in src/layouts/BaseLayout.astro",
      );
    });
  });

  it("invalidates generator fast-path output when the generator changes", () => {
    withTempDir("build-generator-", (root) => {
      const generator = copyBuildGeneratorFixture(root);
      const source = readFileSync(generator, "utf8");
      expect(source).toContain("timeout = 30");
      writeFileSync(generator, source.replace("timeout = 30", "timeout = 31"));

      const oldInputTime = new Date(10_000);
      const oldOutputTime = new Date(20_000);
      const newGeneratorTime = new Date(30_000);
      for (const relPath of [
        "build.config.json",
        "scripts/fixtures/lhci-assertions.json",
      ]) {
        utimesSync(join(root, relPath), oldInputTime, oldInputTime);
      }
      for (const relPath of ["lighthouserc.json", "lychee.toml"]) {
        utimesSync(join(root, relPath), oldOutputTime, oldOutputTime);
      }
      utimesSync(generator, newGeneratorTime, newGeneratorTime);

      const result = runNode(generator, [], root, {
        GITHUB_ACTIONS: "",
        SKIP_BUILD_SYNC: "0",
      });
      expect(result.code).toBe(0);
      expect(readFileSync(join(root, "lychee.toml"), "utf8")).toContain(
        "timeout = 31",
      );
    });
  });

  it("keeps pre-commit in generator check mode and refuses hand-edited outputs", () => {
    const hook = readFileSync(join(ROOT, ".husky", "pre-commit"), "utf8");
    expect(hook).toContain("npm run sync:build-config -- --check");

    withTempDir("build-generator-check-", (root) => {
      const generator = copyBuildGeneratorFixture(root);
      const generated = join(root, "lychee.toml");
      writeFileSync(generated, "hand-edited\n");
      const result = runNode(generator, ["--check"], root, {
        GITHUB_ACTIONS: "",
        SKIP_BUILD_SYNC: "0",
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("build config drift");
      expect(readFileSync(generated, "utf8")).toBe("hand-edited\n");
    });
  });

  it("generates Lychee config without the build artifact as root or false cache-dir claims", () => {
    const lychee = readFileSync(join(ROOT, "lychee.toml"), "utf8");
    const generator = readFileSync(
      join(SCRIPTS, "sync-build-config.mjs"),
      "utf8",
    );
    expect(lychee).not.toMatch(/^root_dir\s*=/m);
    expect(lychee).toContain("absolute --root-dir");
    expect(lychee).not.toContain('base = "."');
    expect(generator).not.toContain("--cache-dir");
  });

  it("removes only its owned logo-conversion temporary child", () => {
    withTempDir("logo-temp-", (root) => {
      const source = readFileSync(join(SCRIPTS, "convert-logos.sh"), "utf8");
      const marker = 'echo "✓ Source:';
      const end = source.indexOf(marker);
      expect(end).toBeGreaterThan(0);

      const sourceFile = writeFile(
        root,
        "source.png",
        "synthetic input only\n",
      );
      const tempParent = join(root, "shared-temp");
      mkdirSync(tempParent);
      writeFile(root, "shared-temp/keep.txt", "caller data\n");
      const probe = writeFile(
        root,
        "logo-setup-probe.sh",
        `${source.slice(0, end)}\nexit 0\n`,
      );
      const result = run("bash", [probe], root, {
        SRC_FULL: sourceFile,
        OUT_DIR: join(root, "out"),
        TEMP_DIR: tempParent,
      });

      expect(result.code).toBe(0);
      expect(readdirSync(tempParent)).toEqual(["keep.txt"]);
      expect(readFileSync(join(tempParent, "keep.txt"), "utf8")).toBe(
        "caller data\n",
      );
    });
  });

  it("accepts optional logo omission in the OG script argument parser", () => {
    withTempDir("og-args-", (root) => {
      const source = readFileSync(
        join(SCRIPTS, "make-og-from-template.sh"),
        "utf8",
      );
      const end = source.indexOf("esc(){");
      expect(end).toBeGreaterThan(0);
      const probe = writeFile(
        root,
        "og-args-probe.sh",
        `${source.slice(0, end)}\nexit 0\n`,
      );

      expect(run("bash", [probe], root).code).toBe(0);
      expect(
        run("bash", [probe, "Title", "Subtitle", "preview.png"], root).code,
      ).toBe(0);
      const invalid = run(
        "bash",
        [probe, "Title", "Subtitle", "preview.png", "--bad"],
        root,
      );
      expect(invalid.code).toBe(1);
      expect(`${invalid.stdout}${invalid.stderr}`).toContain("Usage:");
    });
  });

  it("selects OG templates deterministically with a converter stub", () => {
    // USMR site-w1n.4: template selection and fallback do not depend on native renderers.
    withTempDir("og-template-selection-", (root) => {
      const script = join(root, "scripts", "make-og-from-template.sh");
      const templates = join(root, "scripts", "templates", "og");
      const textTemplate = join(templates, "og-template.svg");
      const imageTemplate = join(templates, "og-template-image.svg");
      const logo = join(
        root,
        "public",
        "assets",
        "logos",
        "logo-horizontal-800.png",
      );
      const converterLog = join(root, "converter.log");
      mkdirSync(dirname(script), { recursive: true });
      mkdirSync(templates, { recursive: true });
      mkdirSync(dirname(logo), { recursive: true });
      copyFileSync(join(SCRIPTS, "make-og-from-template.sh"), script);
      writeFile(
        root,
        "scripts/templates/og/og-template.svg",
        "<svg>TEXT TEMPLATE {{TITLE}}</svg>\n",
      );
      writeFile(
        root,
        "scripts/templates/og/og-template-image.svg",
        "<svg>IMAGE TEMPLATE {{TITLE}} {{LOGO}}</svg>\n",
      );
      writeFile(
        root,
        "public/assets/logos/logo-horizontal-800.png",
        "fixture logo",
      );

      const converter = writeFile(
        root,
        "bin/inkscape",
        '#!/bin/sh\nset -eu\ninput=$1\nshift\nwhile [ "$#" -gt 0 ]; do\n  case "$1" in\n    -o) output=$2; shift 2 ;;\n    *) shift ;;\n  esac\ndone\nprintf \'called\\n\' >> "$OG_CONVERTER_LOG"\ncp "$input" "$output"\n',
      );
      chmodSync(converter, 0o755);
      const conversionEnv: NodeJS.ProcessEnv = {
        PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
        OG_CONVERTER_LOG: converterLog,
      };
      const convert = (output: string) =>
        run(
          "bash",
          [script, "Fixture title", "Fixture subtitle", output, "--logo", logo],
          root,
          conversionEnv,
        );

      const imageBranch = convert("public/assets/image-template.png");
      expect(
        imageBranch.code,
        `${imageBranch.stdout}${imageBranch.stderr}`,
      ).toBe(0);
      const imageOutput = readFileSync(
        join(root, "public/assets/image-template.png"),
        "utf8",
      );
      expect(imageOutput).toContain("IMAGE TEMPLATE Fixture title");
      expect(imageOutput).not.toContain("TEXT TEMPLATE");

      // LAYOUT-03C / R5A-02: a valid logo cannot select a missing image template.
      const source = readFileSync(script, "utf8");
      const guardedCondition = '[[ -f "$TEMPLATE_IMG" && -f "$LOGO" ]]';
      expect(source).toContain(guardedCondition);
      rmSync(imageTemplate);
      const missingImageFallback = convert(
        "public/assets/missing-image-template.png",
      );
      expect(
        missingImageFallback.code,
        `${missingImageFallback.stdout}${missingImageFallback.stderr}`,
      ).toBe(0);
      const fallbackOutput = readFileSync(
        join(root, "public/assets/missing-image-template.png"),
        "utf8",
      );
      expect(fallbackOutput).toContain("TEXT TEMPLATE Fixture title");
      expect(fallbackOutput).not.toContain("IMAGE TEMPLATE");

      const unguardedScript = writeFile(
        root,
        "scripts/make-og-without-image-guard.sh",
        source.replace(guardedCondition, '[[ -f "$LOGO" ]]'),
      );
      const missingImageGuardControl = run(
        "bash",
        [
          unguardedScript,
          "Fixture title",
          "Fixture subtitle",
          "public/assets/missing-image-template-control.png",
          "--logo",
          logo,
        ],
        root,
        conversionEnv,
      );
      expect(missingImageGuardControl.code).not.toBe(0);
      expect(readdirSync(join(root, "public/assets"))).not.toContain(
        "missing-image-template-control.png",
      );

      rmSync(logo);
      const missingLogoFallback = convert("public/assets/missing-logo.png");
      expect(
        missingLogoFallback.code,
        `${missingLogoFallback.stdout}${missingLogoFallback.stderr}`,
      ).toBe(0);
      const missingLogoOutput = readFileSync(
        join(root, "public/assets/missing-logo.png"),
        "utf8",
      );
      expect(missingLogoOutput).toContain("TEXT TEMPLATE Fixture title");
      expect(missingLogoOutput).not.toContain("IMAGE TEMPLATE");

      rmSync(imageTemplate, { force: true });
      rmSync(textTemplate);
      const callsBeforeMissingText = readFileSync(converterLog, "utf8");
      const missingTextTemplate = convert(
        "public/assets/missing-text-template.png",
      );
      expect(missingTextTemplate.code).not.toBe(0);
      expect(missingTextTemplate.stderr).toContain(
        "scripts/templates/og/og-template.svg",
      );
      expect(readdirSync(join(root, "public/assets"))).not.toContain(
        "missing-text-template.png",
      );
      expect(readFileSync(converterLog, "utf8")).toBe(callsBeforeMissingText);
      expect(callsBeforeMissingText.trim().split("\n")).toHaveLength(3);
    });
  }, 30_000);

  it("uses the relocated OG templates for real image and text-fallback conversions", (context) => {
    // LAYOUT-03C / R5A-01: Vitest stays usable without optional native renderers.
    const rendererAvailable =
      run(
        "bash",
        [
          "-c",
          "command -v rsvg-convert >/dev/null 2>&1 || command -v inkscape >/dev/null 2>&1 || command -v magick >/dev/null 2>&1",
        ],
        ROOT,
      ).code === 0;
    context.skip(
      !rendererAvailable,
      "real OG conversion requires rsvg-convert, Inkscape, or ImageMagick; no supported renderer is installed",
    );

    // A real render with the text template absent proves the image input was consumed.
    withTempDir("og-templates-", (root) => {
      const script = join(root, "scripts", "make-og-from-template.sh");
      const templates = join(root, "scripts", "templates", "og");
      const textTemplate = join(templates, "og-template.svg");
      const imageTemplate = join(templates, "og-template-image.svg");
      const logo = join(
        root,
        "public",
        "assets",
        "logos",
        "logo-horizontal-800.png",
      );
      const rsvg = run(
        "bash",
        ["-c", "command -v rsvg-convert"],
        ROOT,
      ).stdout.trim();
      mkdirSync(dirname(script), { recursive: true });
      mkdirSync(templates, { recursive: true });
      mkdirSync(dirname(logo), { recursive: true });
      copyFileSync(join(SCRIPTS, "make-og-from-template.sh"), script);
      copyFileSync(
        join(SCRIPTS, "templates", "og", "og-template.svg"),
        textTemplate,
      );
      copyFileSync(
        join(SCRIPTS, "templates", "og", "og-template-image.svg"),
        imageTemplate,
      );
      copyFileSync(
        join(ROOT, "public", "assets", "logos", "logo-horizontal-800.png"),
        logo,
      );

      const conversionEnv: NodeJS.ProcessEnv = {};
      if (rsvg) {
        const bin = join(root, "bin");
        const adapter = writeFile(
          root,
          "bin/inkscape",
          '#!/bin/sh\nprintf \'called\\n\' >> "$OG_CONVERTER_LOG"\ninput=$1\nshift\nwidth=1200\nheight=630\nwhile [ "$#" -gt 0 ]; do\n  case "$1" in\n    -w) width=$2; shift 2 ;;\n    -h) height=$2; shift 2 ;;\n    -o) output=$2; shift 2 ;;\n    *) shift ;;\n  esac\ndone\nexec rsvg-convert -w "$width" -h "$height" -o "$output" "$input"\n',
        );
        chmodSync(adapter, 0o755);
        conversionEnv.PATH = `${bin}:${process.env.PATH ?? ""}`;
        conversionEnv.OG_CONVERTER_LOG = join(root, "converter.log");
      }

      rmSync(textTemplate);
      const imageBranch = run(
        "bash",
        [script, "", "", "", "--logo", logo],
        root,
        conversionEnv,
      );
      expect(
        imageBranch.code,
        `${imageBranch.stdout}${imageBranch.stderr}`,
      ).toBe(0);
      const assertRenderedPng = (path: string) => {
        const png = readFileSync(path);
        expect(png.subarray(0, 8)).toEqual(
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        );
        expect(png.readUInt32BE(16)).toBe(1200);
        expect(png.readUInt32BE(20)).toBe(630);
      };
      assertRenderedPng(join(root, "public", "assets", "og-image.png"));

      copyFileSync(
        join(SCRIPTS, "templates", "og", "og-template.svg"),
        textTemplate,
      );
      rmSync(logo);
      writeFile(
        root,
        "scripts/templates/og/og-template-image.svg",
        "<svg>invalid branch control",
      );
      const missingLogoFallback = run(
        "bash",
        [script, "Text fallback", "Subtitle", "public/assets/no-logo.png"],
        root,
        conversionEnv,
      );
      expect(missingLogoFallback.code).toBe(0);
      assertRenderedPng(join(root, "public", "assets", "no-logo.png"));

      // LAYOUT-03C / R5A-02: keep a valid selected logo while the image template is absent.
      copyFileSync(
        join(ROOT, "public", "assets", "logos", "logo-horizontal-800.png"),
        logo,
      );
      expect(existsSync(logo)).toBe(true);
      expect(readFileSync(logo).subarray(0, 8)).toEqual(
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      );
      rmSync(imageTemplate);
      const missingImageFallback = run(
        "bash",
        [
          script,
          "Text fallback",
          "Subtitle",
          "public/assets/no-image-template.png",
          "--logo",
          logo,
        ],
        root,
        conversionEnv,
      );
      expect(missingImageFallback.code).toBe(0);
      assertRenderedPng(
        join(root, "public", "assets", "no-image-template.png"),
      );

      const guardedCondition = '[[ -f "$TEMPLATE_IMG" && -f "$LOGO" ]]';
      const scriptSource = readFileSync(script, "utf8");
      expect(scriptSource).toContain(guardedCondition);
      const unguardedScript = writeFile(
        root,
        "scripts/make-og-without-image-guard.sh",
        scriptSource.replace(guardedCondition, '[[ -f "$LOGO" ]]'),
      );
      const missingImageGuardControl = run(
        "bash",
        [
          unguardedScript,
          "Text fallback",
          "Subtitle",
          "public/assets/no-image-template-control.png",
          "--logo",
          logo,
        ],
        root,
        conversionEnv,
      );
      expect(missingImageGuardControl.code).not.toBe(0);
      expect(readdirSync(join(root, "public", "assets"))).not.toContain(
        "no-image-template-control.png",
      );

      rmSync(textTemplate);
      const converterCallsBeforeMissingText = rsvg
        ? readFileSync(join(root, "converter.log"), "utf8")
        : undefined;
      const missingTextTemplate = run(
        "bash",
        [
          script,
          "No template",
          "Subtitle",
          "public/assets/no-text-template.png",
        ],
        root,
        conversionEnv,
      );
      expect(missingTextTemplate.code).not.toBe(0);
      expect(missingTextTemplate.stderr).toContain(
        "scripts/templates/og/og-template.svg",
      );
      expect(readdirSync(join(root, "public", "assets"))).not.toContain(
        "no-text-template.png",
      );
      if (rsvg) {
        expect(readFileSync(join(root, "converter.log"), "utf8")).toBe(
          converterCallsBeforeMissingText,
        );
      }
    });
  }, 30_000);

  it("rejects tracked new-design duplicates of DESIGN.md", () => {
    withTempDir("design-unique-", (root) => {
      initGit(root);
      writeFile(root, "DESIGN.md", "# canonical\n");
      writeFile(root, "new-design/extracted/DESIGN.md", "# duplicate\n");
      execFileSync(
        "git",
        ["add", "DESIGN.md", "new-design/extracted/DESIGN.md"],
        {
          cwd: root,
          env: isolatedEnv(),
        },
      );

      const result = runNode(
        join(SCRIPTS, "verify-design-md-uniqueness.mjs"),
        [root],
        root,
      );
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("new-design/extracted/DESIGN.md");
    });
  }, 30_000);

  it("requires the specific typography property named by a CSS token", () => {
    withTempDir("design-drift-", (root) => {
      const script = join(root, "scripts", "check-design-drift.mjs");
      mkdirSync(dirname(script), { recursive: true });
      copyFileSync(join(SCRIPTS, "check-design-drift.mjs"), script);
      const docs = "## 6 · Token exceptions\nAllowed `--documented-token`\n";
      writeFile(root, "docs/design-md.md", docs);
      writeFile(
        root,
        "public/assets/theme.css",
        ":root { --font-display-size: 40px; }\n",
      );

      writeFile(
        root,
        "DESIGN.md",
        "---\ntypography:\n  display:\n    fontSize: 40px\n---\n# Design\n",
      );
      const valid = runNode(script, [], root);
      expect(valid.code).toBe(0);

      writeFile(
        root,
        "DESIGN.md",
        "---\ntypography:\n  display:\n    fontFamily: Example\n---\n# Design\n",
      );
      const missingProperty = runNode(script, [], root);
      expect(missingProperty.code).toBe(1);
      expect(missingProperty.stderr).toContain("--font-display-size");
    });
  });

  it("sync-build-config rejects unknown flags, missing LHCI fixture, and repairs newer hand-edited outputs (F-43)", () => {
    withTempDir("build-generator-hardened-", (root) => {
      const generator = copyBuildGeneratorFixture(root);
      const badFlag = runNode(generator, ["--bogus"], root, {
        GITHUB_ACTIONS: "",
        SKIP_BUILD_SYNC: "0",
      });
      expect(badFlag.code).toBe(2);
      expect(badFlag.stderr).toContain("unknown argument: --bogus");

      // Hand-edited output with a newer mtime must be restored byte-for-byte locally (ASTRA-11).
      const lychee = join(root, "lychee.toml");
      const originalLychee = readFileSync(lychee, "utf8");
      writeFileSync(lychee, "hand-edited-newer\n");
      const future = new Date(Date.now() + 60_000);
      utimesSync(lychee, future, future);
      const repaired = runNode(generator, [], root, {
        GITHUB_ACTIONS: "",
        SKIP_BUILD_SYNC: "0",
      });
      expect(repaired.code, repaired.stderr).toBe(0);
      expect(readFileSync(lychee, "utf8")).toBe(originalLychee);
      const checkAfterRepair = runNode(generator, ["--check"], root, {
        GITHUB_ACTIONS: "",
        SKIP_BUILD_SYNC: "0",
      });
      expect(checkAfterRepair.code, checkAfterRepair.stderr).toBe(0);

      // Missing lhci-assertions.json must fail loudly instead of silently clearing assertions.
      rmSync(join(root, "scripts", "fixtures", "lhci-assertions.json"));
      const missingFixture = runNode(generator, [], root, {
        GITHUB_ACTIONS: "",
        SKIP_BUILD_SYNC: "0",
      });
      expect(missingFixture.code).toBe(1);
      expect(missingFixture.stderr).toContain("missing required LHCI fixture");
    });
  });

  it("make-og-from-template rejects --logo without value, escapes XML, and cleans up temp dir (F-40)", () => {
    withTempDir("og-hardened-", (root) => {
      const script = join(root, "scripts", "make-og-from-template.sh");
      const tmpBucket = join(root, "tmp-bucket");
      mkdirSync(dirname(script), { recursive: true });
      mkdirSync(tmpBucket, { recursive: true });
      copyFileSync(join(SCRIPTS, "make-og-from-template.sh"), script);
      writeFile(
        root,
        "scripts/templates/og/og-template.svg",
        "<svg><text>{{TITLE}} | {{SUBTITLE}}</text></svg>\n",
      );
      const converter = writeFile(
        root,
        "bin/inkscape",
        '#!/bin/sh\nset -eu\ninput=$1\nshift\nwhile [ "$#" -gt 0 ]; do\n  case "$1" in\n    -o) output=$2; shift 2 ;;\n    *) shift ;;\n  esac\ndone\ncp "$input" "$output"\n',
      );
      chmodSync(converter, 0o755);
      const env = {
        PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
        TMPDIR: tmpBucket,
      };

      const missingLogoArg = run(
        "bash",
        [script, "Title", "Sub", "out.png", "--logo"],
        root,
        env,
      );
      expect(missingLogoArg.code).toBe(1);

      const escaped = run(
        "bash",
        [script, "A & <B>", 'C "D"', "public/assets/escaped.png"],
        root,
        env,
      );
      expect(escaped.code, escaped.stderr).toBe(0);
      const rendered = readFileSync(
        join(root, "public/assets/escaped.png"),
        "utf8",
      );
      expect(rendered).toContain("A &amp; &lt;B&gt;");
      expect(rendered).toContain("C &quot;D&quot;");
      expect(readdirSync(tmpBucket)).toEqual([]);
    });
  });

  const hasJq = spawnSync("which", ["jq"]).status === 0;
  const runAnalyzeWithPerms = (
    script: string,
    target: string,
    cwd: string,
  ) => {
    if (process.getuid?.() !== 0) {
      return run("bash", [script, target], cwd);
    }
    if (spawnSync("which", ["runuser"]).status === 0) {
      return run("runuser", ["-u", "nobody", "--", "bash", script, target], cwd);
    }
    if (spawnSync("which", ["su"]).status === 0) {
      return run(
        "su",
        [
          "-s",
          "/bin/bash",
          "nobody",
          "-c",
          'bash "$1" "$2"',
          "--",
          "analyze-runner",
          script,
          target,
        ],
        cwd,
      );
    }
    throw new Error(
      "Running as root without runuser or su to enforce chmod 000 tests in analyze.sh",
    );
  };

  it.skipIf(!hasJq && !process.env.CI)(
    "web-quality-audit analyze.sh fails on unreadable targets and late/predicate grep errors (F-50 / SOL-01 / R2-03)",
    () => {
      if (!hasJq) {
        throw new Error("CI requires jq for web-quality-audit analyze.sh tests");
      }
      const script = join(
        ROOT,
        ".agents",
        "skills",
        "web-quality-audit",
        "scripts",
        "analyze.sh",
      );
      const validHtml =
        "<!doctype html><html lang='en'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width'><title>Ok</title></head><body></body></html>";

      withTempDir("wqa-find-fail-", (root) => {
        chmodSync(root, 0o755);
        const locked = join(root, "unreadable");
        mkdirSync(locked, { recursive: true });
        writeFile(root, "ok.html", validHtml);
        chmodSync(locked, 0o000);
        try {
          const result = runAnalyzeWithPerms(script, root, root);
          expect(result.code).toBe(1);
          const parsed = JSON.parse(result.stdout) as {
            success: boolean;
            error?: { type?: string };
          };
          expect(parsed.success).toBe(false);
          expect(parsed.error?.type).toBe("scan_failed");
        } finally {
          chmodSync(locked, 0o755);
        }

        // SOL-01 / OPUS-09: an unreadable HTML file must also fail with scan_failed.
        const unreadableHtml = writeFile(root, "unreadable.html", validHtml);
        chmodSync(unreadableHtml, 0o000);
        try {
          const result = runAnalyzeWithPerms(script, unreadableHtml, root);
          expect(result.code).toBe(1);
          const parsed = JSON.parse(result.stdout) as {
            success: boolean;
            error?: { type?: string };
          };
          expect(parsed.success).toBe(false);
          expect(parsed.error?.type).toBe("scan_failed");
        } finally {
          chmodSync(unreadableHtml, 0o644);
        }

        // SOL-01: late grep exit 2 after >20 capped matches and alt= predicate exit 2 must fail.
        const realGrep = spawnSync("which", ["grep"], {
          encoding: "utf8",
        }).stdout.trim();
        const binDir = join(root, "fake-bin");
        mkdirSync(binDir, { recursive: true });
        const fakeGrep = join(binDir, "grep");
        writeFileSync(
          fakeGrep,
          `#!/bin/bash
set -u
case "\${FAKE_GREP_MODE:-}" in
  img-late-fail)
    if [ "\${1:-}" = "-noE" ] && [ "\${2:-}" = "<img[^>]*>" ]; then
      i=1
      while [ "\$i" -le 22 ]; do
        printf '%d:<img src="x.png">\n' "\$i"
        i=\$((i + 1))
      done
      exit 2
    fi
    ;;
  http-late-fail)
    if [ "\${1:-}" = "-noE" ] && [[ "\${2:-}" == http://* ]]; then
      i=1
      while [ "\$i" -le 22 ]; do
        printf '%d:http://example.com/%d\n' "\$i" "\$i"
        i=\$((i + 1))
      done
      exit 2
    fi
    ;;
  alt-predicate-fail)
    if [ "\${1:-}" = "-qE" ] && [ "\${2:-}" = "alt=" ]; then
      exit 2
    fi
    ;;
esac
exec "${realGrep}" "\$@"
`,
        );
        chmodSync(fakeGrep, 0o755);
        const sampleHtml = writeFile(
          root,
          "sample.html",
          `${validHtml.replace("</body>", '<img src="a.png"></body>')}`,
        );
        for (const mode of [
          "img-late-fail",
          "http-late-fail",
          "alt-predicate-fail",
        ]) {
          const result = run("bash", [script, sampleHtml], root, {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            FAKE_GREP_MODE: mode,
          });
          expect(result.code, `${mode}: ${result.stdout}`).toBe(1);
          const parsed = JSON.parse(result.stdout) as {
            success: boolean;
            error?: { type?: string };
          };
          expect(parsed.success, mode).toBe(false);
          expect(parsed.error?.type, mode).toBe("scan_failed");
        }
      });
    },
    30_000,
  );
});
