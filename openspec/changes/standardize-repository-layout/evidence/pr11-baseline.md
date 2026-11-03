# LAYOUT-11A: pre-cutover HTML-control baseline

This records current-tree reproduction controls, not approval of a replacement gate. The original scanner and YAML are retained unchanged. The executable Vitest cases use the pinned project tools; build controls copy the current Astro configuration into an isolated project under this change's ignored scratch directory and remove each generated project afterward.

Run from the repository root:

```text
rtk npx --no-install vitest run tests/lint-trusted-html-baseline.test.mts tests/lint-trusted-html-parser-baseline.test.mts tests/lint-trusted-html-graph-baseline.test.mts tests/lint-trusted-html-output-baseline.test.mts tests/lint-set-html-safejsonld.test.mts
```

The two original controls have Git blob IDs `32d460247b95488efc089cedd497a2e5d7a2230a` (scanner) and `439e6afcb5d8803f543e34325c537b97c8a78178` (rule). The baseline test checks both working-tree and index SHA-256 hashes before cutover. It separately retains a scanner slice and rule snapshot under tests/fixtures/trusted-html/ so the baseline is inspectable independently of later rule retirement; the scanner fixture omits one final blank line, which the test restores when comparing to the live slice. The pre-cutover integrity assertion itself must be replaced only in the atomic cutover after the new gate is active.

## Existing scanner and pinned YAML

Each row is tested in both a small and a 300-paragraph padded Astro fixture. A scanner count of zero means the source scanner accepted it; YAML exit 1 means the pinned rule reported the directive. The padded input is synthetic and is not a substitute for an actual production-shaped source control.

| Control                                                                                  | Scanner violations | YAML exit |
| ---------------------------------------------------------------------------------------- | -----------------: | --------: |
| Genuine direct, const, safe conditional, safe/null                                       |             0 each |    1 each |
| Unsafe direct, unsafe conditional, concatenation, mixed safe/unsafe                      |             1 each |    1 each |
| Local lookalike, callback shadow, rebound, wrong module, unresolved, shadowed safe const |             0 each |    1 each |

The YAML therefore reports genuine small fixtures, while the scanner accepts these lookalikes; neither result establishes safe binding. The executable control additionally modifies the current SeoTags source in memory to shadow its safe const in a callback: both current guards accept that synthetic production-shaped bypass. Separate controls preserve the prior expression grammar and an unrelated-shadow positive.

## Build, parser and output controls

The fixtures assert real rendered output and observation, not only source shapes:

- The actual configured resolver chooses a competing extensionless JavaScript file; a load plugin can substitute the body of a canonical-looking TypeScript module; and an export-star proxy can coexist with a side-effect import of the canonical module.
- A deliberately stateful resolver changes output when an observer makes an extra nested resolve call. The current test's observer is intentionally invasive and is not a proposed gate.
- Imported JavaScript and TypeScript wrappers, direct and computed Astro JSX runtime calls, JSX variable/spread props and dev-runtime variants, raw runtime helpers, HTMLString, HTMLBytes, HTML-string branding and React dangerouslySetInnerHTML emit their synthetic raw markers. The tested Astro attribute spread instead drops its marker; that observation does not generalize to all spread forms.
- A later renderChunk hook changes output after moduleParsed has observed the original code. Module-ID membership alone also admits a canonical side-effect import next to an impostor provider. An external builtin appears in the graph without moduleParsed or an isExternal property.
- The parser reports malformed input. Source-map controls exercise ASCII, an astral prefix, two sinks on one line, nearest-preceding lookup without an exact segment, and multiple original mappings for one generated position.
- A custom Astro prerenderer can inject output before the first astro:build:generated hook; a conflicting public HTML file can replace an apparent route. A snapshot of the resulting files is not, by itself, a trusted baseline.

These controls document the need for the task 11.2 fail-closed implementation and its independent positive/negative checks. They do not activate a new production gate or establish the safety of the current FAQ renderer.
