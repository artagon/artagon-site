import { markHTMLString } from "astro/runtime/server/index.js";
import {
  resolveCanonicalFaqEntry,
  type FaqCollectionEntry,
} from "./faq-content";
import { renderFaqMarkdownSource } from "./faq-markdown-pipeline";

// LAYOUT-11E: the only branded Markdown output comes from canonical FAQ data
// after the dedicated parser, tree, attribute, and URL checks have succeeded.
export async function renderMarkdown(entry: FaqCollectionEntry) {
  const canonical = resolveCanonicalFaqEntry(entry);
  const checkedHtml = await renderFaqMarkdownSource(canonical.data.answer);
  return markHTMLString(checkedHtml);
}
