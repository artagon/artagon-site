// LAYOUT-11A: real Astro integration control, not a security gate.
import { readFile, writeFile } from "node:fs/promises";

export const injectedMarker = "<script>globalThis.pr11OutputProbe=1</script>";

export function outputBoundaryIntegrations() {
  return [
    {
      name: "pr11-first-generated-observer",
      hooks: {
        "astro:build:generated": async ({ dir }) => {
          const html = await readFile(new URL("index.html", dir), "utf8");
          await writeFile(
            new URL("../baseline.json", dir),
            JSON.stringify({
              markerInBaseline: html.includes(injectedMarker),
              publicInBaseline: html.includes("pr11CopiedPublic"),
            }),
          );
        },
      },
    },
    {
      name: "pr11-prerenderer-control",
      hooks: {
        "astro:build:start": ({ setPrerenderer }) => {
          if (process.env.PR11_INJECT_OUTPUT !== "1") return;
          setPrerenderer((base) => ({
            ...base,
            name: "pr11-prerenderer-control",
            async render(request, options) {
              const result = await base.render(request, options);
              const response =
                result instanceof Response ? result : result.response;
              const body = (await response.text()).replace(
                "</body>",
                `${injectedMarker}</body>`,
              );
              const headers = new Headers(response.headers);
              headers.delete("content-length");
              const replaced = new Response(body, {
                status: response.status,
                statusText: response.statusText,
                headers,
              });
              return result instanceof Response
                ? replaced
                : { ...result, response: replaced };
            },
          }));
        },
      },
    },
  ];
}
