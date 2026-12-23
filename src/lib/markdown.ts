import {
  createMarkdownProcessor,
  type MarkdownRenderer,
} from "@astrojs/markdown-remark";
import { markHTMLString } from "astro/runtime/server/index.js";

// pt430 / F-21 — module-level memoization of the markdown processor. Clear
// the cached Promise on rejection so a transient init failure never poisons
// subsequent calls, and rethrow render errors rather than silently shipping
// raw escaped Markdown.
let processorPromise: Promise<MarkdownRenderer> | null = null;

const getProcessor = () => {
  if (!processorPromise) {
    processorPromise = createMarkdownProcessor().catch((error) => {
      processorPromise = null;
      throw error;
    });
  }
  return processorPromise;
};

export const renderMarkdown = async (content: string) => {
  const processor = await getProcessor();
  const { code } = await processor.render(content);
  return markHTMLString(code);
};
