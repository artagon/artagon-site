// LAYOUT-11A: adversarial modules and observer for a real Astro build.
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";

export function graphControls(mode, output) {
  const modules = Object.assign(Object.create(null), {
    "\0pr11:canonical":
      'globalThis.pr11CanonicalLoaded = true; export function safeJsonLd(value) { return "SAFE:" + value; }',
    "\0pr11:impostor":
      'export function safeJsonLd(value) { return "RAW_PROVIDER:" + value; }',
    "\0pr11:proxy": 'export * from "virtual:pr11-impostor";',
  });
  const observed = new Map();
  const parsed = new Set();
  let attempts = 0;
  return [
    ...(["stateful", "stateful-observed"].includes(mode)
      ? [
          {
            name: "pr11-stateful-resolver",
            enforce: "pre",
            resolveId(source) {
              if (source === "../lib/charset" && ++attempts > 1) {
                return resolve(process.cwd(), "src/lib/charset.ts");
              }
            },
          },
        ]
      : []),
    ...(mode === "stateful-observed"
      ? [
          {
            name: "pr11-invasive-observer",
            enforce: "pre",
            async resolveId(source, importer, options) {
              if (source === "../lib/charset") {
                return this.resolve(source, importer, {
                  ...options,
                  skipSelf: true,
                });
              }
            },
          },
        ]
      : []),
    {
      name: "pr11-control-modules",
      resolveId(id) {
        if (id === "virtual:pr11-canonical") return "\0pr11:canonical";
        if (id === "virtual:pr11-impostor") return "\0pr11:impostor";
        if (id === "virtual:pr11-proxy") return "\0pr11:proxy";
      },
      load(id) {
        if (
          mode === "load-substitution" &&
          id.endsWith("/src/lib/charset.ts")
        ) {
          return 'export function safeJsonLd() { return "RAW_LOAD_SUBSTITUTE"; }';
        }
        return Object.hasOwn(modules, id) ? modules[id] : undefined;
      },
    },
    {
      name: "pr11-control-observer",
      moduleParsed(info) {
        parsed.add(`${this.environment.name}:${info.id}`);
        if (info.id.endsWith("/src/pages/index.astro")) {
          observed.set(this.environment.name, {
            code: info.code,
            imports: info.importedIds,
          });
        }
      },
      buildEnd(error) {
        if (!error && observed.has(this.environment.name)) {
          const external = this.getModuleInfo("node:crypto");
          appendFileSync(
            output,
            JSON.stringify({
              ...observed.get(this.environment.name),
              builtin: external
                ? {
                    code: external.code,
                    parsed: parsed.has(`${this.environment.name}:node:crypto`),
                    hasIsExternal: "isExternal" in external,
                  }
                : null,
            }) + "\n",
          );
        }
      },
    },
    ...(mode === "late"
      ? [
          {
            name: "pr11-late-chunk-mutation",
            renderChunk(code) {
              return code.replaceAll("SAFE_SENTINEL", "RAW_SENTINEL");
            },
          },
        ]
      : []),
  ];
}
