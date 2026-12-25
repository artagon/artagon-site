// LAYOUT-11A: deliberately unsafe inputs for isolated real-build controls.
const sources = {
  membership: `---
import "virtual:pr11-canonical";
import { safeJsonLd } from "virtual:pr11-impostor";
---
<html><body><script set:html={safeJsonLd("input")}></script></body></html>`,
  proxy: `---
import "../lib/charset.ts";
import { safeJsonLd } from "virtual:pr11-proxy";
---
<html><body><script set:html={safeJsonLd("input")}></script></body></html>`,
  wrapper: `---
import { wrap } from "../lib/wrapper.js";
---
<html><body>{wrap("<b>RAW_WRAPPER</b>")}</body></html>`,
  "wrapper-ts": `---
import { wrap } from "../lib/wrapper.ts";
---
<html><body>{wrap("<b>RAW_TS_WRAPPER</b>")}</body></html>`,
  computed: `---
const runtimeName = ["astro", "jsx-runtime"].join("/");
const { jsx } = await import(runtimeName);
const propertyName = ["set", "html"].join(":");
const node = jsx("div", { [propertyName]: "<b>RAW_COMPUTED</b>" });
---
<html><body>{node}</body></html>`,
  "jsx-direct": `---
import { jsx } from "astro/jsx-runtime";
const node = jsx("div", { "set:html": "<b>RAW_JSX_DIRECT</b>" });
---
<html><body>{node}</body></html>`,
  "jsx-variable": `---
import { jsx } from "astro/jsx-runtime";
const props = { "set:html": "<b>RAW_JSX_VARIABLE</b>" };
const node = jsx("div", props);
---
<html><body>{node}</body></html>`,
  "jsx-spread": `---
import { jsx } from "astro/jsx-runtime";
const props = { "set:html": "<b>RAW_JSX_SPREAD</b>" };
const node = jsx("div", { ...props });
---
<html><body>{node}</body></html>`,
  "jsx-dev": `---
import { jsxDEV } from "astro/jsx-dev-runtime";
const node = jsxDEV("div", { "set:html": "<b>RAW_JSX_DEV</b>" });
---
<html><body>{node}</body></html>`,
  jsxs: `---
import { jsxs } from "astro/jsx-runtime";
const node = jsxs("div", { "set:html": "<b>RAW_JSXS</b>" });
---
<html><body>{node}</body></html>`,
  "mark-html": `---
import { markHTMLString } from "astro/runtime/server/index.js";
const node = markHTMLString("<b>RAW_MARK</b>");
---
<html><body>{node}</body></html>`,
  "unescape-html": `---
import { unescapeHTML } from "astro/runtime/server/index.js";
const node = unescapeHTML("<b>RAW_UNESCAPE</b>");
---
<html><body>{node}</body></html>`,
  "html-string": `---
import { HTMLString } from "astro/runtime/server/index.js";
const node = new HTMLString("<b>RAW_HTMLSTRING</b>");
---
<html><body>{node}</body></html>`,
  "html-bytes": `---
import { HTMLBytes } from "astro/runtime/server/index.js";
const node = new HTMLBytes(new TextEncoder().encode("<b>RAW_HTMLBYTES</b>"));
---
<html><body>{node}</body></html>`,
  branding: `---
const node = { [Symbol.for("astro:html-string")]: true, toString() { return "<b>RAW_BRANDING</b>"; } };
---
<html><body>{node}</body></html>`,
  "astro-spread": `---
const attributes = { "set:html": "<b>RAW_SPREAD</b>" };
---
<html><body><div {...attributes}></div></body></html>`,
  "react-raw": `---
import Probe from "../components/Probe.tsx";
---
<html><body><Probe /></body></html>`,
  builtin: `---
import { randomUUID } from "node:crypto";
const id = randomUUID();
---
<html><body>{id}</body></html>`,
  normal: `---
const value = "SAFE_SENTINEL";
---
<html><body>{value}</body></html>`,
};

export function graphSource(mode) {
  if (mode === "late") return sources.normal;
  if (
    [
      "competing",
      "stateful",
      "stateful-observed",
      "load-substitution",
    ].includes(mode)
  ) {
    const module =
      mode === "load-substitution" ? "../lib/charset.ts" : "../lib/charset";
    return `---
import { safeJsonLd } from ${JSON.stringify(module)};
---
<html><body><script set:html={safeJsonLd({ value: "trusted" })}></script></body></html>`;
  }
  if (!Object.hasOwn(sources, mode))
    throw new Error(`Unknown graph control: ${mode}`);
  return sources[mode];
}
