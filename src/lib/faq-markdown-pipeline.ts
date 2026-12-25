import { decodeHTML } from "entities";
import rehypeStringify from "rehype-stringify";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import remarkSmartypants from "remark-smartypants";
import { unified, type Plugin } from "unified";
import type { Root as HastRoot } from "hast";
import type { Root as MdastRoot } from "mdast";

/*
 * LAYOUT-11E package roles: unified composes the isolated processor;
 * remark-parse parses Markdown; remark-smartypants preserves Astro's authored
 * typography; remark-rehype converts with raw HTML off; rehype-stringify safely
 * serializes checked HAST; entities decodes references before URL policy checks.
 * The HAST and MDAST type packages keep the tree boundaries explicit at compile time.
 */

type AstNode = {
  type?: unknown;
  tagName?: unknown;
  value?: unknown;
  properties?: unknown;
  children?: unknown;
};

const siteOrigin = new URL("https://artagon.com/");
const allowedElements = new Set([
  "p",
  "strong",
  "em",
  "code",
  "pre",
  "ul",
  "ol",
  "li",
  "a",
  "br",
  "img",
]);
const allowedAttributes: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["a", new Set(["href", "title", "rel"])],
  ["img", new Set(["src", "alt", "title"])],
]);
/*
 * Strict attribute allowlist (check-site-quality spec): only `a[href,title,rel]`
 * and `img[src,alt,title]` are permitted. All other element attributes—including
 * syntax-tagged fenced-code `code[className]` (`language-*`) and non-1 ordered
 * list `ol[start]`—are intentionally rejected at build time.
 */
const asciiControlsAndWhitespace = /[\u0000-\u0020\u007f]/g;
const hasAsciiControlsOrWhitespace = /[\u0000-\u0020\u007f]/;
const mailtoAddressPattern = /^[^/\s?,@]+@[^/\s?,@]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function visitChildren(node: AstNode, visit: (child: unknown) => void): void {
  if (node.children === undefined) return;
  if (!Array.isArray(node.children)) {
    throw new TypeError("Malformed Markdown syntax tree");
  }
  for (const child of node.children) visit(child);
}

function rejectRawMarkdownHtml(node: unknown): void {
  if (!isRecord(node) || typeof node.type !== "string") {
    throw new TypeError("Malformed Markdown syntax tree");
  }
  if (node.type === "html" || node.type === "raw") {
    throw new TypeError("Raw HTML is not allowed in FAQ Markdown");
  }
  visitChildren(node, rejectRawMarkdownHtml);
}

function validateUrlCandidate(candidate: string, kind: "href" | "src"): void {
  if (candidate.length === 0) {
    throw new TypeError("FAQ Markdown URL is empty after normalization");
  }

  if (candidate.startsWith("/")) {
    if (
      candidate.startsWith("//") ||
      candidate.includes("\\") ||
      /%5c/i.test(candidate)
    ) {
      throw new TypeError(
        "FAQ Markdown root-relative URLs must use one slash and no backslash",
      );
    }
    const resolved = new URL(candidate, siteOrigin);
    if (resolved.origin !== siteOrigin.origin) {
      throw new TypeError(
        "FAQ Markdown root-relative URL escaped the site origin",
      );
    }
    return;
  }

  if (kind === "src") {
    throw new TypeError(
      "FAQ Markdown image src URL must be a same-origin single-slash root-relative path",
    );
  }

  if (candidate.startsWith("#")) {
    if (candidate.length === 1) {
      throw new TypeError("FAQ Markdown fragment URL must not be empty");
    }
    return;
  }

  if (/^https:\/\//i.test(candidate)) {
    if (/^https:\/\/[^/?#]*[\\@]/i.test(candidate)) {
      throw new TypeError(
        "FAQ Markdown HTTPS URL authority must not contain backslashes or userinfo",
      );
    }
    const parsed = new URL(candidate);
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname.length === 0 ||
      parsed.username.length > 0 ||
      parsed.password.length > 0
    ) {
      throw new TypeError("FAQ Markdown URL must use HTTPS without userinfo");
    }
    return;
  }

  if (/^mailto:/i.test(candidate)) {
    const parsed = new URL(candidate);
    const recipients = parsed.pathname.split(",").map((part) => part.trim());
    if (
      parsed.protocol !== "mailto:" ||
      parsed.pathname.trim().length === 0 ||
      !recipients.every((address) => mailtoAddressPattern.test(address))
    ) {
      throw new TypeError(
        "Invalid mailto URL in FAQ Markdown: non-empty recipient address required",
      );
    }
    return;
  }

  throw new TypeError("FAQ Markdown URL scheme or form is not allowed");
}

function validateAllowedUrl(input: string, kind: "href" | "src"): void {
  if (hasAsciiControlsOrWhitespace.test(input)) {
    throw new TypeError(
      "FAQ Markdown URL must not contain ASCII control characters or whitespace",
    );
  }
  validateUrlCandidate(input, kind);

  // Decode entity references iteratively for validation only; never overwrite
  // the parsed URL attribute so query parameters like `?a=1&copy=2` stay intact.
  let decoded = input;
  for (let pass = 0; pass < 4; pass++) {
    const next = decodeHTML(decoded);
    if (next === decoded) break;
    decoded = next;
  }
  if (hasAsciiControlsOrWhitespace.test(decoded)) {
    throw new TypeError(
      "FAQ Markdown URL must not decode to ASCII control characters or whitespace",
    );
  }
  validateUrlCandidate(decoded.replace(asciiControlsAndWhitespace, ""), kind);
}

function validateProperties(tagName: string, properties: unknown): void {
  if (!isRecord(properties))
    throw new TypeError(`Malformed ${tagName} attributes`);
  const allowed = allowedAttributes.get(tagName);
  for (const [name, value] of Object.entries(properties)) {
    if (!allowed?.has(name)) {
      throw new TypeError(
        `FAQ Markdown attribute is not allowed: ${tagName}[${name}]`,
      );
    }

    if (name === "href" || name === "src") {
      if (typeof value !== "string") {
        throw new TypeError(
          `FAQ Markdown URL attribute must be a string: ${tagName}[${name}]`,
        );
      }
      validateAllowedUrl(value, name);
      continue;
    }

    if (
      name === "rel" &&
      Array.isArray(value) &&
      value.every((part) => typeof part === "string")
    ) {
      continue;
    }
    if (typeof value !== "string") {
      throw new TypeError(
        `FAQ Markdown attribute must be a string: ${tagName}[${name}]`,
      );
    }
  }

  if (tagName === "a" && typeof properties.href !== "string") {
    throw new TypeError("FAQ Markdown links must have an href");
  }
  if (tagName === "img" && typeof properties.src !== "string") {
    throw new TypeError("FAQ Markdown images must have a src");
  }
}

function validateHast(node: unknown): void {
  if (!isRecord(node) || typeof node.type !== "string") {
    throw new TypeError("Malformed FAQ HTML syntax tree");
  }

  if (node.type === "raw") {
    throw new TypeError("Raw HAST nodes are not allowed in FAQ Markdown");
  }
  if (node.type === "root") {
    visitChildren(node, validateHast);
    return;
  }
  if (node.type === "text") {
    if (typeof node.value !== "string")
      throw new TypeError("Malformed FAQ text node");
    return;
  }
  if (node.type !== "element" || typeof node.tagName !== "string") {
    throw new TypeError(`FAQ Markdown node type is not allowed: ${node.type}`);
  }
  if (!allowedElements.has(node.tagName)) {
    throw new TypeError(
      `FAQ Markdown element is not allowed: <${node.tagName}>`,
    );
  }

  if (allowedAttributes.has(node.tagName)) {
    validateProperties(node.tagName, node.properties ?? {});
  } else if (
    node.properties !== undefined &&
    (!isRecord(node.properties) || Object.keys(node.properties).length > 0)
  ) {
    throw new TypeError(
      `FAQ Markdown element has unexpected attributes: <${node.tagName}>`,
    );
  }
  visitChildren(node, validateHast);
}

const rejectRawHtml: Plugin<[], MdastRoot> = () => (tree) => {
  rejectRawMarkdownHtml(tree);
};

const validateConvertedTree: Plugin<[], HastRoot> = () => (tree) => {
  validateHast(tree);
};

const plainTextParser = unified().use(remarkParse);
const blockPlainTextNodes = new Set([
  "paragraph",
  "listItem",
  "blockquote",
  "heading",
]);

function collectPlainText(node: unknown, parts: string[]): void {
  if (!isRecord(node) || typeof node.type !== "string") return;
  if (
    (node.type === "text" || node.type === "inlineCode") &&
    typeof node.value === "string"
  ) {
    parts.push(node.value);
    return;
  }
  if (node.type === "code" && typeof node.value === "string") {
    parts.push(node.value, " ");
    return;
  }
  if (
    (node.type === "image" || node.type === "imageReference") &&
    typeof node.alt === "string"
  ) {
    parts.push(node.alt);
    return;
  }
  if (node.type === "break") {
    parts.push(" ");
    return;
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectPlainText(child, parts);
    if (blockPlainTextNodes.has(node.type)) parts.push(" ");
  }
}

/** Extracts plain text from FAQ Markdown via remark-parse for JSON-LD output. */
export function faqMarkdownToPlainText(source: string): string {
  const tree = plainTextParser.parse(source);
  const parts: string[] = [];
  collectPlainText(tree, parts);
  return parts.join("").replace(/\s+/g, " ").trim();
}

const processor = unified()
  .use(remarkParse)
  .use(remarkSmartypants)
  .use(rejectRawHtml)
  .use(remarkRehype, { allowDangerousHtml: false })
  .use(validateConvertedTree)
  .use(rehypeStringify);

/** Produces checked but unbranded HTML text for the trusted FAQ export. */
export async function renderFaqMarkdownSource(source: string): Promise<string> {
  const result = await processor.process(source);
  return String(result);
}
