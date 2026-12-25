import { getCollection } from "astro:content";
export { formatPostDate, postDateParts } from "./writing-format";

// USMR 14.12: one draft filter and publication order for home, index,
// details, and RSS. CollectionEntry inference remains intact.
export async function getPublishedPosts() {
  const posts = (await getCollection("writing"))
    .filter((post) => !post.data.draft)
    .sort((a, b) => b.data.published.getTime() - a.data.published.getTime());
  const authors = await getAuthorNames();
  for (const post of posts) {
    if (post.data.author && !authors.has(post.data.author)) {
      throw new Error(
        `Writing post "${post.id}" references unknown author "${post.data.author}"`,
      );
    }
  }
  return posts;
}

export async function getAuthorNames() {
  return new Map(
    (await getCollection("authors")).map((author) => [
      author.id,
      author.data.name,
    ]),
  );
}
