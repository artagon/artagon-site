import { load } from "cheerio";
import { isHTMLString } from "astro/runtime/server/index.js";
import { describe, expect, test } from "vitest";
import { FAQS } from "../src/data/faq.ts";
import { renderFaqMarkdownSource } from "../src/lib/faq-markdown-pipeline.ts";
import { renderMarkdown } from "../src/lib/markdown.ts";
import type { FaqCollectionEntry } from "../src/lib/faq-content.ts";

const asCollectionEntry = (faq: (typeof FAQS)[number]): FaqCollectionEntry =>
  JSON.parse(
    JSON.stringify({
      id: faq.id,
      data: {
        category: faq.category,
        question: faq.question,
        answer: faq.answer,
      },
    }),
  ) as FaqCollectionEntry;

const plainFaqText = (answer: string) =>
  answer
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();

describe("trusted FAQ Markdown sink", () => {
  test("all current FAQ answers render from JSON-round-tripped collection values", async () => {
    for (const faq of FAQS) {
      const html = String(await renderMarkdown(asCollectionEntry(faq)));
      const $ = load(html);
      const renderedText = $.root()
        .text()
        .replace(/[‘’]/g, "'")
        .replace(/[“”]/g, '"')
        .replace(/\s+/g, " ")
        .trim();
      expect(renderedText, faq.id).toBe(plainFaqText(faq.answer));
    }
  });

  test("accepts identical copies and rejects plain, unrelated, and modified entries", async () => {
    const canonical = FAQS[0]!;
    const copy = asCollectionEntry(canonical);
    const rendered = await renderMarkdown(copy);
    const pipelineText = await renderFaqMarkdownSource(copy.data.answer);
    expect(isHTMLString(rendered)).toBe(true);
    expect(isHTMLString(pipelineText)).toBe(false);
    await expect(
      renderMarkdown("plain Markdown" as unknown as FaqCollectionEntry),
    ).rejects.toThrow(/validated FAQ collection entry/);
    await expect(
      renderMarkdown({
        id: "not-an-faq",
        data: {
          category: canonical.category,
          question: canonical.question,
          answer: canonical.answer,
        },
      }),
    ).rejects.toThrow(/canonical data/);

    for (const data of [
      { ...copy.data, answer: `${copy.data.answer} changed` },
      { ...copy.data, question: `${copy.data.question} changed` },
      { ...copy.data, category: "Security & Compliance" },
    ]) {
      await expect(
        renderMarkdown({ id: canonical.id, data } as FaqCollectionEntry),
      ).rejects.toThrow(/canonical data/);
    }
  });

  test("renders only the explicit element and attribute allowlists", async () => {
    const html = await renderFaqMarkdownSource(
      'First paragraph.  \nSecond line.\n\n**strong** *emphasis* `code`\n\n```\nconst safe = true;\n```\n\n- one\n- two\n\n1. three\n2. four\n\n[link](https://example.invalid/path "title") ![alt](https://example.invalid/image.png "image title")',
    );
    const $ = load(html, undefined, false);
    const tags = new Set(
      $("*")
        .toArray()
        .flatMap((element) => ("tagName" in element ? [element.tagName] : [])),
    );
    const allowedTags = new Set([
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
    for (const tag of tags) expect(allowedTags.has(tag), tag).toBe(true);
    expect($("br")).toHaveLength(1);
    expect($("a").attr("href")).toBe("https://example.invalid/path");
    expect($("a").attr("title")).toBe("title");
    expect($("img").attr("src")).toBe("https://example.invalid/image.png");
    expect($("img").attr("alt")).toBe("alt");
    expect($("img").attr("title")).toBe("image title");
  });

  test("quoted image alt and link title stay data after HTML parsing", async () => {
    const markdown =
      '![x" onerror="alert(1)](https://example.invalid/x "alt title") [safe](https://example.invalid/path "x\\" onmouseover=\\"alert(1)")';
    const html = await renderFaqMarkdownSource(markdown);
    const $ = load(html, undefined, false);
    const image = $("img").first();
    const link = $("a").first();

    expect(image.attr("alt")).toBe('x" onerror="alert(1)');
    expect(Object.keys(image.get(0)?.attribs ?? {}).sort()).toEqual([
      "alt",
      "src",
      "title",
    ]);
    expect(link.attr("title")).toBe('x" onmouseover="alert(1)');
    expect(Object.keys(link.get(0)?.attribs ?? {}).sort()).toEqual([
      "href",
      "title",
    ]);
    expect($("[onerror], [onmouseover], [onclick], script")).toHaveLength(0);
  });

  test("entity and control variants in attribute text stay data after parsing", async () => {
    const markdown =
      '![x&#34;&#x09;onerror=&#34;alert(1)](https://example.invalid/x "alt&#x09;&#34; onerror=&#34;alert(1)") [safe](https://example.invalid/path "x&#34; onmouseover=&#34;alert(1)")';
    const html = await renderFaqMarkdownSource(markdown);
    const $ = load(html, undefined, false);
    const image = $("img").first();
    const link = $("a").first();

    expect(image.attr("alt")).toBe('x"\tonerror="alert(1)');
    expect(image.attr("title")).toBe('alt\t" onerror="alert(1)');
    expect(link.attr("title")).toBe('x" onmouseover="alert(1)');
    expect(Object.keys(image.get(0)?.attribs ?? {}).sort()).toEqual([
      "alt",
      "src",
      "title",
    ]);
    expect(Object.keys(link.get(0)?.attribs ?? {}).sort()).toEqual([
      "href",
      "title",
    ]);
    expect($("[onerror], [onmouseover], [onclick], script, svg")).toHaveLength(
      0,
    );
  });

  test.each([
    "<script>alert(1)</script>",
    '<img src="x" onerror="alert(1)">',
    '<div onclick="alert(1)">text</div>',
  ])("rejects raw HTML and event-handler input: %s", async (source) => {
    await expect(renderFaqMarkdownSource(source)).rejects.toThrow(/Raw HTML/);
  });

  const rejectedUrls = [
    "//example.invalid/path",
    "/\\\\example.invalid/path",
    "http://example.invalid/path",
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "java&#x73;cript:alert(1)",
    "java&#x09;script:alert(1)",
    "vbscript:alert(1)",
    "file:///etc/passwd",
    "blob:https://example.invalid/id",
    "data:text/html,alert(1)",
    "DATA:image/png;base64,AAAA",
  ];

  test.each(rejectedUrls)("rejects disallowed link URL %s", async (url) => {
    await expect(renderFaqMarkdownSource(`[x](<${url}>)`)).rejects.toThrow(
      /URL/,
    );
  });

  test.each(rejectedUrls)("rejects disallowed image URL %s", async (url) => {
    await expect(renderFaqMarkdownSource(`![x](<${url}>)`)).rejects.toThrow(
      /URL/,
    );
  });

  test("allows HTTPS, mailto, single-slash same-origin paths, and fragments", async () => {
    const html = await renderFaqMarkdownSource(
      "[secure](https://example.invalid/path) [email](mailto:hello@example.invalid) [local](/faq?q=one) [fragment](#details)",
    );
    const $ = load(html);
    expect(
      $("a")
        .map((_, element) => $(element).attr("href"))
        .get(),
    ).toEqual([
      "https://example.invalid/path",
      "mailto:hello@example.invalid",
      "/faq?q=one",
      "#details",
    ]);
  });

  test("rejects Markdown-generated elements outside the allowlist", async () => {
    await expect(renderFaqMarkdownSource("# Heading")).rejects.toThrow(
      /element is not allowed/,
    );
    await expect(renderFaqMarkdownSource("> quoted text")).rejects.toThrow(
      /element is not allowed/,
    );
  });
});
