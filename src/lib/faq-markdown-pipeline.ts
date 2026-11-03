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
const allowedAttributes: Record<string, ReadonlySet<string>> = {
  a: new Set(["href", "title", "rel"]),
  img: new Set(["src", "alt", "title"]),
};
const asciiControlsAndWhitespace = /[\u0000-\u0020\u007f]/g;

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

function normalizeAllowedUrl(input: string): string {
  const candidate = decodeHTML(input).replace(asciiControlsAndWhitespace, "");
  if (candidate.length === 0) {
    throw new TypeError("FAQ Markdown URL is empty after normalization");
  }

  if (candidate.startsWith("#")) return candidate;

  if (/^https:/i.test(candidate)) {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:")
      throw new TypeError("FAQ Markdown URL must use HTTPS");
    return candidate;
  }

  if (/^mailto:/i.test(candidate)) {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "mailto:")
      throw new TypeError("Invalid mailto URL in FAQ Markdown");
    return candidate;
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
    return candidate;
  }

  throw new TypeError("FAQ Markdown URL scheme or form is not allowed");
}

function validateProperties(tagName: string, properties: unknown): void {
  if (!isRecord(properties))
    throw new TypeError(`Malformed ${tagName} attributes`);
  const allowed = allowedAttributes[tagName];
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
      properties[name] = normalizeAllowedUrl(value);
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

  if (allowedAttributes[node.tagName]) {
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
