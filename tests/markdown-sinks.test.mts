import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "cheerio";
import { isHTMLString } from "astro/runtime/server/index.js";
import { describe, expect, test } from "vitest";
import { BUILD } from "../build.config.ts";
import { FAQ_CATEGORIES, FAQS } from "../src/data/faq.ts";
import {
  faqMarkdownToPlainText,
  renderFaqMarkdownSource,
} from "../src/lib/faq-markdown-pipeline.ts";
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
      'First paragraph.  \nSecond line.\n\n**strong** *emphasis* `code`\n\n```\nconst safe = true;\n```\n\n- one\n- two\n\n1. three\n2. four\n\n[link](https://example.invalid/path "title") ![alt](/assets/image.png "image title")',
    );
    const $ = load(html, undefined, false);
    const elements = $("*")
      .toArray()
      .filter(
        (element): element is Extract<typeof element, { tagName: string }> =>
          "tagName" in element,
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
    for (const element of elements) {
      expect(allowedTags.has(element.tagName), element.tagName).toBe(true);
      if (element.tagName !== "a" && element.tagName !== "img") {
        expect(
          Object.keys(element.attribs ?? {}),
          `<${element.tagName}> must not carry attributes`,
        ).toEqual([]);
      }
    }
    expect($("br")).toHaveLength(1);
    expect($("a").attr("href")).toBe("https://example.invalid/path");
    expect($("a").attr("title")).toBe("title");
    expect($("img").attr("src")).toBe("/assets/image.png");
    expect($("img").attr("alt")).toBe("alt");
    expect($("img").attr("title")).toBe("image title");
  });

  test("rejects disallowed attributes on allowlisted elements", async () => {
    await expect(
      renderFaqMarkdownSource("```ts\nconst x = 1;\n```"),
    ).rejects.toThrow(/unexpected attributes: <code>/);
    await expect(renderFaqMarkdownSource("2. starts at two")).rejects.toThrow(
      /unexpected attributes: <ol>/,
    );
  });

  test("quoted image alt and link title stay data after HTML parsing", async () => {
    const markdown =
      '![x" onerror="alert(1)](/assets/x.png "alt title") [safe](https://example.invalid/path "x\\" onmouseover=\\"alert(1)")';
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
      '![x&#34;&#x09;onerror=&#34;alert(1)](/assets/x.png "alt&#x09;&#34; onerror=&#34;alert(1)") [safe](https://example.invalid/path "x&#34; onmouseover=&#34;alert(1)")';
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
    "/%5cexample.invalid/path",
    "/&amp;#47;example.invalid/path",
    "http://example.invalid/path",
    "https:example.invalid",
    "https:/example.invalid/path",
    "https://",
    "https://:@example.invalid/path",
    "https://@example.invalid/path",
    "https://user:pass@example.invalid/path",
    "https://example.invalid\\@other.invalid/path",
    "mailto:",
    "mailto:?subject=hello",
    "mailto:not-an-email",
    "mailto:hello@example.invalid,",
    "mailto://example.invalid",
    "#",
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "java&#x73;cript:alert(1)",
    "java&#x09;script:alert(1)",
    "java&amp;#x73;cript:alert(1)",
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

  test.each([
    ...rejectedUrls,
    "https://example.invalid/image.png",
    "mailto:hello@example.invalid",
    "#details",
  ])("rejects disallowed image URL %s", async (url) => {
    await expect(renderFaqMarkdownSource(`![x](<${url}>)`)).rejects.toThrow(
      /URL/,
    );
  });

  test("allows HTTPS, mailto, single-slash same-origin paths, and fragments without corrupting query strings", async () => {
    const html = await renderFaqMarkdownSource(
      "[secure](https://example.invalid/path?a=1&copy=2&reg=us) [email](mailto:hello@example.invalid?subject=Hi%20there) [local](/faq?q=one&copy=2) [fragment](#details) ![diagram](/assets/diagram.png?v=1)",
    );
    const $ = load(html);
    expect(
      $("a")
        .map((_, element) => $(element).attr("href"))
        .get(),
    ).toEqual([
      "https://example.invalid/path?a=1&copy=2&reg=us",
      "mailto:hello@example.invalid?subject=Hi%20there",
      "/faq?q=one&copy=2",
      "#details",
    ]);
    expect($("img").attr("src")).toBe("/assets/diagram.png?v=1");
  });

  test("converts FAQ Markdown to plain text cleanly for JSON-LD", () => {
    expect(
      faqMarkdownToPlainText(
        "**Artagon** supports *OIDC* and _GNAP_ with `DPoP`, [docs](/standards), and ![logo](/assets/x.png).\n\n- First item\n- Second item",
      ),
    ).toBe(
      "Artagon supports OIDC and GNAP with DPoP, docs, and logo. First item Second item",
    );
    expect(
      faqMarkdownToPlainText(
        "Run:\n\n```\nartagon login\n```\n\nThen verify ![Artagon logo][logo].\n\n[logo]: /assets/logo.svg",
      ),
    ).toBe("Run: artagon login Then verify Artagon logo.");
  });

  test("rejects Markdown-generated elements outside the allowlist", async () => {
    await expect(renderFaqMarkdownSource("# Heading")).rejects.toThrow(
      /element is not allowed/,
    );
    await expect(renderFaqMarkdownSource("> quoted text")).rejects.toThrow(
      /element is not allowed/,
    );
  });

  test("built /faq route retains every canonical category, answer, and JSON-LD question", () => {
    const html = readFileSync(join(BUILD.dist, "faq", "index.html"), "utf8");
    const $ = load(html);

    const renderedCategories = $(".faq-category")
      .map((_, el) => $(el).attr("data-category"))
      .get();
    const expectedCategories = FAQ_CATEGORIES.filter((cat) =>
      FAQS.some((faq) => faq.category === cat),
    );
    expect(renderedCategories).toEqual(expectedCategories);

    const items = $(".faq-item");
    expect(items).toHaveLength(FAQS.length);
    for (const faq of FAQS) {
      const categoryBlock = $(
        `.faq-category[data-category="${faq.category}"]`,
      );
      const item = categoryBlock.find(`details.faq-item#${faq.id}`);
      expect(item, `${faq.category}/${faq.id}`).toHaveLength(1);
      expect(item.find(".faq-q-text").text().trim(), faq.id).toBe(faq.question);
      const renderedAnswer = item
        .find(".faq-answer")
        .text()
        .replace(/[‘’]/g, "'")
        .replace(/[“”]/g, '"')
        .replace(/\s+/g, " ")
        .trim();
      expect(renderedAnswer, faq.id).toBe(plainFaqText(faq.answer));
    }

    const ldScripts = $('script[type="application/ld+json"]')
      .toArray()
      .map((el) => JSON.parse($(el).text()) as Record<string, unknown>);
    const faqSchema = ldScripts.find((doc) => doc["@type"] === "FAQPage");
    expect(faqSchema).toBeDefined();
    const entities = faqSchema?.["mainEntity"] as Array<{
      name: string;
      acceptedAnswer: { text: string };
    }>;
    expect(entities).toHaveLength(FAQS.length);
    for (let i = 0; i < FAQS.length; i++) {
      expect(entities[i]?.name).toBe(FAQS[i]!.question);
      // Compare independently against normalized canonical FAQ text (avoid
      // circular comparison against the production converter).
      expect(entities[i]?.acceptedAnswer.text, FAQS[i]!.id).toBe(
        plainFaqText(FAQS[i]!.answer),
      );
    }
  });
});
