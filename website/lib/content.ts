import docs from "../.generated/docs.json";

export type PageLink = { slug: string; title: string };
export type DocsPage = PageLink & {
  description: string;
  /** Rendered from a committed fragment in site/pages, so it is trusted. */
  html: string;
  prev: PageLink | null;
  next: PageLink | null;
};

export const groups: { title: string; pages: PageLink[] }[] = docs.groups;
export const pages: DocsPage[] = docs.pages;

export function pageUrl(slug: string): string {
  return slug === "index" ? "/docs/" : `/docs/${slug}/`;
}
