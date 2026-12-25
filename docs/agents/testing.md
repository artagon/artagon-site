# Testing

User-facing test docs are in `docs/AUTOMATED_TESTING.md`. This page holds the contracts agents must keep.

Run `npm run check` (`astro check`) to type-check source, components, configuration, and included tests under `astro/tsconfigs/strictest`; `.github/workflows/design-md-lint.yml` runs it after `npm ci` (USMR 14.7).

## Three runners, disjoint by what they import

| Runner                          | Owns                                                          | Config                                     | Discovery                                                                                             |
| ------------------------------- | ------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| Playwright (`@playwright/test`) | `tests/**/*.spec.ts`                                          | `playwright.config.ts`                     | `testMatch: "**/*.spec.ts"` (overrides the default)                                                   |
| vitest                          | `tests/**/*.test.mts`                                         | `vitest.config.ts`                         | `include: ["tests/**/*.test.mts"]`, with an explicit `exclude` for the legacy `tweaks-state.test.mts` |
| node:test                       | `tests/**/*.test.mjs` plus the legacy `tweaks-state.test.mts` | `package.json` `test:node` / `test:tweaks` | No glob; each file is listed by name                                                                  |

The globs must stay disjoint. Playwright's default glob (`**/*.@(spec|test).?(c|m)[jt]s?(x)`) overlaps both other runners. Loading `vitest` and `@playwright/test` in one process fails with a `Symbol($$jest-matchers-object)` collision (PR #46; fixed in `7b51428` / `9a3981b`).

Adding a third kind of runner means every runner config gets an explicit `include` / `exclude`.

## Agent browser verification

The browser tools have three distinct lanes:

- Use `playwright-cli` for agent verification of a rendered page and for generating new Playwright spec code. `.playwright/cli.config.json` uses an isolated in-memory Chromium profile through the installed Chrome channel and writes output under `.build/reports/playwright-cli/`. Run it from the repo root: relative `--filename`, `state-save`, and video paths resolve against the repo root, and every explicit path must sit under `.build/reports/playwright-cli/`.
- Use the `playwright` MCP server for exploratory work and long-running browser sessions.
- Use the Playwright test runner for the automated spec suite and CI.

Playwright CLI rules:

- Run `rtk npx --no-install playwright-cli` from the repo root.
- Never pass `--config`, `--persistent`, `--profile`, `attach`, or `--extension`.
- Never install `@latest` or run `npm init playwright`.
- Serve pages with `npx astro preview --port 4400`.
- Get user approval before `gh ... --attach` or any other external write.

The coordinator decided to keep the `playwright` MCP entry for exploratory work. The CLI nests Playwright `1.64.0-alpha` and drives system Chrome stable, while the test runner uses `@playwright/test` `1.59.1`; check CLI-generated spec code against the runner's API before adding it to the suite.

## Browser-profile isolation

Every Playwright project comes from `devices[...]` in `playwright.config.ts`, which creates an ephemeral context per test. Never call `chromium.launchPersistentContext` with a real profile path. That exposes the developer's browser keychain and cookies to the test run.

Playwright specs must not wait for `networkidle`; wait on the locator, hydration marker, or response the test needs.

## Device matrix (15 projects)

- Desktop: `chromium`, `firefox`, `webkit`, `Edge` (msedge channel), `Chrome` (chrome channel).
- Mobile: `Mobile Chrome` (Pixel 5), `Mobile Chrome (Pixel 7)`, `Mobile Chrome (Galaxy S9+)`, `Mobile Safari` (iPhone 12), `Mobile Safari (iPhone 14 Pro Max)`.
- Tablet: `Tablet Safari` (iPad Pro 11), `Tablet Safari (iPad Mini)`, `Tablet Chrome (Galaxy Tab S4)`.
- Large: `TV` (1920×1080), `TV 4K` (3840×2160 HiDPI).

The CI image (`mcr.microsoft.com/playwright:vX.Y.Z-jammy`) bundles chromium, firefox, and webkit. The `test` job installs the Edge and Chrome stable channels with `npx playwright install msedge` / `chrome`.

Adding a device project means updating `projects[]` in `playwright.config.ts` and checking that `TOTAL_SHARDS` in `.github/workflows/playwright.yml` still splits evenly.

## Scoping by device class

- Smoke and a11y-contract assertions run on every project.
- Mouse-driven tests skip on touch projects with `test.skip(({ isMobile }) => isMobile, ...)`. The touch-affordance gap is tracked by `openspec/changes/enhance-a11y-coverage/`.
- The axe-core WCAG audit is mandatory and runs on chromium, webkit, and Mobile Safari: `tests/home-axe.spec.ts` audits `/` and `tests/styling-a11y.spec.ts` covers the remaining marketing routes in the `accessibility` CI job.
- Visual snapshots are opt-in and chromium-only. `tests/styling-snapshots.spec.ts` skips unless `VISUAL_REGRESSION=1`, and skips every project except `chromium`. Run them locally with `VISUAL_REGRESSION=1 npx playwright test styling-snapshots.spec.ts`. The trusted-main `workflow_dispatch` update-snapshots job seeds the tracked Linux baselines (`*-chromium-linux.png`). Local Darwin and Windows runs write gitignored host PNGs. Additional engines need their own tracked baselines before their skip is removed.
- Cross-engine color and backdrop differences are guarded structurally (computed-style reads in `tests/header.spec.ts`, plus the axe audit), not by pixel diffs.

**Palette-sensitive snapshots (USMR 14.89, `site-ukx`).** The global `expect.toHaveScreenshot` policy in `playwright.config.ts` sets `threshold: 0.01`, `maxDiffPixelRatio: 0.001`, and `animations: "disabled"` for both visual suites. The threshold controls each pixel's perceived color difference; Playwright's default `0.2` misses the historical dark-surface palette shifts. The separate pixel budget permits at most 0.1% differing pixels after that color filter. `tests/visual-palette-threshold.test.mjs` imports the same `tests/helpers/visual-screenshot-policy.ts` constant as the production configuration under node:test and exercises Playwright's installed comparator with in-memory historical palette pairs and patches above/below the budget. These synthetic controls establish comparator sensitivity. Real-render calibration in the pinned `v1.59.1-jammy` image (2026-11-03, `site-grc`): against the committed baselines, exactly the 18 midnight snapshots fail (they predate the midnight palette fix) and all 21 twilight and `/vision` snapshots render byte-identical; after regeneration, two reruns pass with no diff. The committed baselines are unchanged: the trusted-main update-snapshots job below must reseed the 18 midnight PNGs after this policy reaches `main`, and `visual-regression` fails until it does. That reseed blocks closure of `site-ukx`.

### Intentional visual changes

Snapshot generation and PR publication are split into two jobs (`F-11`, `F-26`):

- **`generate-snapshots`** (`permissions: { contents: read }`, `persist-credentials: false`) runs on any `workflow_dispatch` ref inside the pinned `v1.59.1-jammy` container, builds independently, updates Linux baselines, and uploads the `visual-regression-baselines-<run_id>-<attempt>` artifact.
- **`update-snapshots`** (`needs: [generate-snapshots]`, `if: github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'`, `permissions: { contents: write, pull-requests: write }`) runs outside the container without `npm ci` or build steps, downloads the artifact, and opens the baseline PR to `main`.

**Preferred PR workflow (no admin bypass required):**

1. Dispatch **Playwright Tests** via `workflow_dispatch` on your feature branch. `generate-snapshots` uploads the verified `v1.59.1-jammy` PNGs as an artifact without needing write permissions (`update-snapshots` skips on non-`main` refs).
2. Download and review the `visual-regression-baselines-*` artifact, extract it into `tests/` (matching the `tests/` upload prefix for `*-chromium-linux.png` snapshots), commit the updated PNGs to your PR branch, and merge once all 13 required checks (including `visual-regression`) pass.

**Trusted-main fallback (USMR 14.82, `site-pep`):**

Prerequisite: **Allow GitHub Actions to create and approve pull requests** must be enabled in the repository's Actions settings. The coordinator verified it was enabled on 2026-10-26 (`can_approve_pull_request_reviews: true`). If PR creation fails after the branch is pushed, delete the orphan `ci/update-snapshots-<run_id>` branch, then dispatch the workflow again.

1. Dispatch the **Playwright Tests** workflow on `main`.
2. When baselines change, `update-snapshots` downloads the artifact from `generate-snapshots`, commits them to `ci/update-snapshots-<run_id>`, and opens a PR to `main`. With no snapshot changes, it creates no branch or PR.
3. Select **Approve workflows to run** in the merge box (or close and reopen the PR). GitHub documents approval-required runs for a PR opened with `GITHUB_TOKEN`; see [GITHUB_TOKEN — When GITHUB_TOKEN triggers workflow runs](https://docs.github.com/en/actions/concepts/security/github_token#when-github_token-triggers-workflow-runs).
4. Review the updated baselines and merge the PR after all 13 required checks pass. A mismatch fails the `visual-regression` check (selected as required pending `site-pep` activation).

The owner chose PRs with zero required approvals, admin bypass, blocked force-pushes and deletions, and disabled squash merging on 2026-10-26. The coordinator applies protection after this workflow change merges; see [the branch-protection configuration](../build-artifacts.md#generator-adjacent-codeowners).

## Same-run Playwright build reuse

`modernize-build-pipeline` tasks 3.1–3.3 (`site-j2l.4`) give the Playwright workflow one read-only `build` producer in the same pinned container and Node runtime as its browser consumers. It performs the initial lifecycle build once. The five `test` shards, `visual-regression`, and `accessibility` download the exact `needs.build.outputs.artifact-id` into `.build` and verify it before any suite runs. The four isolated schema-validation builds in `tests/content-collections.spec.ts` remain intentional. Trusted-main `update-snapshots`, deployment, and Lighthouse keep their own independent builds; they never consume a PR build artifact.

`node scripts/verify-build-provenance.mjs --write` writes `provenance.json` under `BUILD.reports.buildProvenance` (`.build/reports/build-provenance`) and publishes its SHA-256 and producer attempt through job outputs. `--verify` checks the manifest digest, checkout SHA, workflow run ID, producer attempt, actual Node version, SHA-256 digests of `package-lock.json`, `build.config.json`, and `astro.config.ts`, and the complete recursive build-output file set and hashes. A missing, modified, extra, or non-regular file fails before tests; this is byte/provenance verification within one run, not a signed cross-workflow attestation.

The required `merge-reports` check always runs after `build`, `test`, `visual-regression`, and `accessibility`. Report download/merge/upload still runs after failed shards when the build succeeded and the workflow was not cancelled. Its final enforcement step always runs: build, test, and accessibility must succeed on every event; visual regression must also succeed on PRs and pushes. Manual `workflow_dispatch` may accept the intentional visual-regression skip on either main or another ref. Every other upstream skip, failure, or cancellation fails enforcement. Report errors also fail the job. All 13 required check names stay unchanged.

The build artifact has **1-day retention**. For **Re-run failed jobs**, the consumer verifies against `needs.build.outputs.producer-run-attempt`, not its own newer `GITHUB_RUN_ATTEMPT`; an attempt-2 consumer can therefore use a valid attempt-1 producer artifact. If download fails because that artifact expired, choose **Re-run all jobs** to regenerate it. Do not substitute another run's artifact or bypass verification.

## Gotchas

- `lint:tokens` walks `git ls-files`, so a new untracked CSS file looks clean. Re-run the gate after `git add`.
- Several vitest lint gates read `.build/dist`; run `npm --ignore-scripts=false run build` first so lifecycle hooks run even when npm globally ignores scripts. `tests/lint-rss-discovery.test.mts` and `tests/lint-visual-regression-selectors.test.mts` fail when the build is missing instead of skipping.

## Known CI issues

From the 2026-10-20 review (beads under epic `site-2m1`):

- The trusted-main `workflow_dispatch` update-snapshots job seeded the initial 39 Chromium Linux baselines, including the masked `/vision` footer; under USMR 14.89 (`site-ukx` / `site-grc`), the 18 midnight baselines (plus `vision-twilight-mobile` under Astro 7) were reseeded (`14.89b`) via `generate-snapshots` (run `51818892667`). Snapshot updates now use the split PR procedure above, and `visual-regression` is among the owner's selected required checks. `site-2m1.38` uses `#playground` for the home explore snapshot, restores `#pillars` coverage on `/platform`, and scopes the vision domain-card snapshot to `#executive-summary`.
- The active `self-host-woff2-fonts` change will require a full visual-baseline re-seed after the font files move into the repository.
- The header hit-area tests remain `test.fixme` (`site-2m1.32`); the GitHub icon renders a visible 34 × 34 px chip inside a 44 × 44 px hit area (`DESIGN.md` §6.1).
