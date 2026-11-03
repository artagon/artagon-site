// LAYOUT-11A: inputs for the pre-cutover combined-control baseline.
const canonical = 'import { safeJsonLd } from "../lib/charset";\n';

export const baselineCases = [
  {
    name: "direct",
    frontmatter: canonical,
    expression: "safeJsonLd(payload)",
    scanner: 0,
  },
  {
    name: "const",
    frontmatter: canonical + "const x = safeJsonLd(payload);\n",
    expression: "x",
    scanner: 0,
  },
  {
    name: "safe conditional",
    frontmatter: canonical,
    expression: "flag ? safeJsonLd(payload) : safeJsonLd(other)",
    scanner: 0,
  },
  {
    name: "safe or null",
    frontmatter: canonical,
    expression: "flag ? safeJsonLd(payload) : null",
    scanner: 0,
  },
  {
    name: "unsafe direct",
    frontmatter: canonical,
    expression: "payload",
    scanner: 1,
  },
  {
    name: "unsafe conditional",
    frontmatter: canonical,
    expression: "flag ? safeJsonLd(payload) : payload",
    scanner: 1,
  },
  {
    name: "unsafe concatenation",
    frontmatter: canonical,
    expression: "safeJsonLd(payload) + payload",
    scanner: 1,
  },
  {
    name: "local lookalike",
    frontmatter: "const safeJsonLd = value => value;\n",
    expression: "safeJsonLd(payload)",
    scanner: 0,
  },
  {
    name: "callback sanitizer shadow",
    frontmatter: canonical,
    template:
      "{items.map((safeJsonLd) => <script set:html={safeJsonLd(payload)} />)}",
    scanner: 0,
  },
  {
    name: "rebound",
    frontmatter:
      "let safeJsonLd = value => value;\nsafeJsonLd = value => value;\n",
    expression: "safeJsonLd(payload)",
    scanner: 0,
  },
  {
    name: "wrong module",
    frontmatter: 'import { safeJsonLd } from "../other";\n',
    expression: "safeJsonLd(payload)",
    scanner: 0,
  },
  {
    name: "unresolved",
    frontmatter: "",
    expression: "safeJsonLd(payload)",
    scanner: 0,
  },
  {
    name: "callback const shadow",
    frontmatter: canonical + "const x = safeJsonLd(payload);\n",
    template: "{items.map((x) => <script set:html={x} />)}",
    scanner: 0,
  },
  {
    name: "mixed",
    frontmatter: canonical,
    template:
      "<script set:html={safeJsonLd(payload)}></script><script set:html={payload}></script>",
    scanner: 1,
  },
];

export function renderBaseline(testCase, padded) {
  const template =
    testCase.template ?? `<script set:html={${testCase.expression}}></script>`;
  return `---\n${testCase.frontmatter}---\n${padded ? "<p>padding</p>\n".repeat(300) : ""}${template}`;
}

export const grammarCases = [
  {
    name: "parenthesized safe const",
    setup: "const safe = safeJsonLd(payload);",
    expression: "(safe)",
    scanner: 1,
  },
  {
    name: "generic call",
    setup: "",
    expression: "safeJsonLd<number>(payload)",
    scanner: 1,
  },
  {
    name: "optional call",
    setup: "",
    expression: "safeJsonLd?.(payload)",
    scanner: 1,
  },
  {
    name: "comma expression",
    setup: "",
    expression: "(safeJsonLd(payload), payload)",
    scanner: 1,
  },
  {
    name: "member access",
    setup: "const obj = safeJsonLd(payload);",
    expression: "obj.lng",
    scanner: 1,
  },
  {
    name: "wrapper call",
    setup: "const wrap = safeJsonLd;",
    expression: "wrap(payload)",
    scanner: 1,
  },
  {
    name: "let binding",
    setup: "let safe = safeJsonLd(payload);",
    expression: "safe",
    scanner: 1,
  },
  {
    name: "var binding",
    setup: "var safe = safeJsonLd(payload);",
    expression: "safe",
    scanner: 1,
  },
  {
    name: "parenthesized direct call",
    setup: "",
    expression: "((safeJsonLd(payload)))",
    scanner: 0,
  },
];

export function renderGrammar(testCase) {
  return `---\n${canonical}${testCase.setup}\n---\n<script set:html={${testCase.expression}}></script>`;
}
