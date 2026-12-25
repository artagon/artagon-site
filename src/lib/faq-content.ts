import { FAQ_CATEGORIES, FAQS, type FaqItem } from "../data/faq";

// LAYOUT-11E: build one immutable, runtime-validated canonical set from the
// authored FAQ source. Astro's collection schema validates the loader records.
export type FaqCollectionEntry = Readonly<{
  id: string;
  data: Readonly<Omit<FaqItem, "id">>;
}>;

const allowedCategories = new Set<string>(FAQ_CATEGORIES);
const canonicalFaqs = new Map<string, FaqCollectionEntry>();

for (const { id, category, question, answer } of FAQS) {
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    !allowedCategories.has(category) ||
    typeof question !== "string" ||
    question.length === 0 ||
    typeof answer !== "string" ||
    answer.length === 0
  ) {
    throw new TypeError(`Invalid canonical FAQ entry: ${String(id)}`);
  }

  if (canonicalFaqs.has(id)) {
    throw new TypeError(`Duplicate canonical FAQ id: ${id}`);
  }

  canonicalFaqs.set(
    id,
    Object.freeze({
      id,
      data: Object.freeze({ category, question, answer }),
    }),
  );
}

/** Returns fresh keyed records for Astro's validating content collection. */
export function faqCollectionSeeds(): Record<string, Omit<FaqItem, "id">> {
  return Object.fromEntries(
    [...canonicalFaqs.values()].map(({ id, data }) => [id, { ...data }]),
  );
}

/** Resolve a Content Layer value copy to immutable canonical FAQ data. */
export function resolveCanonicalFaqEntry(value: unknown): FaqCollectionEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(
      "FAQ Markdown requires a validated FAQ collection entry",
    );
  }

  const candidate = value as Record<string, unknown>;
  const id = candidate.id;
  const data = candidate.data;
  if (
    typeof id !== "string" ||
    typeof data !== "object" ||
    data === null ||
    Array.isArray(data)
  ) {
    throw new TypeError(
      "FAQ Markdown requires a validated FAQ collection entry",
    );
  }

  const fields = data as Record<string, unknown>;
  const canonical = canonicalFaqs.get(id);
  if (
    !canonical ||
    fields.category !== canonical.data.category ||
    fields.question !== canonical.data.question ||
    fields.answer !== canonical.data.answer
  ) {
    throw new TypeError(
      `FAQ collection entry does not match canonical data: ${id}`,
    );
  }

  return canonical;
}
