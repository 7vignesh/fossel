/**
 * Generates what the Next.js app renders, using the repository's existing site
 * generator. Nothing here is a second copy of docs content or CSS.
 *
 * Writes website/.generated/ (ignored by git):
 *   legacy/     the current production site, built as it is today. The app
 *               imports its docs.css, and the tests compare against it.
 *   docs.json   navigation and rendered article HTML for the ported pages
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GROUPS } from "../../site/nav.mjs";
import { buildSite, renderFragment } from "../../scripts/build-site.mjs";
import { loadSiteData } from "../../scripts/site-reference.mjs";

/** The largest and one of the smallest docs pages, to bracket the overhead. */
const PORTED = ["cli", "gemini-cli"];

const WEBSITE = resolve(import.meta.dirname, "..");
const ROOT = resolve(WEBSITE, "..");
const GENERATED = join(WEBSITE, ".generated");

mkdirSync(GENERATED, { recursive: true });
buildSite({ outDir: join(GENERATED, "legacy") });

let data;
const getData = () =>
  (data ??= loadSiteData(join(ROOT, "site", "data"), join(ROOT, "bench", "results", "neural-compare.json")));

const flat = GROUPS.flatMap((group) => group.pages);
const link = (page) => (page ? { slug: page.slug, title: page.title } : null);

const pages = PORTED.map((slug) => {
  const index = flat.findIndex((page) => page.slug === slug);
  if (index === -1) throw new Error(`"${slug}" is not listed in site/nav.mjs`);
  const fragment = readFileSync(join(ROOT, "site", "pages", `${slug}.html`), "utf8");
  return {
    slug,
    title: flat[index].title,
    description: flat[index].description,
    html: renderFragment(fragment, slug, getData),
    prev: link(flat[index - 1]),
    next: link(flat[index + 1]),
  };
});

const groups = GROUPS.filter((group) => group.pages.length > 0).map((group) => ({
  title: group.title,
  pages: group.pages.map(link),
}));

writeFileSync(join(GENERATED, "docs.json"), JSON.stringify({ groups, pages }), "utf8");
console.log(`Prepared ${pages.length} docs pages`);
