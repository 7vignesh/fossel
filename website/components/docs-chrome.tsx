import { groups, pageUrl, type PageLink } from "../lib/content";

// Links are plain anchors on purpose: full page loads, as on the current site,
// and no prefetching of large reference pages.

export function Sidebar({ current }: { current: string }) {
  return (
    <div className="docs-nav" role="navigation" aria-label="Documentation">
      {groups.map((group) => (
        <details key={group.title} className="docs-group" open>
          <summary>{group.title}</summary>
          <ul>
            {group.pages.map((page) => (
              <li key={page.slug}>
                <a href={pageUrl(page.slug)} aria-current={page.slug === current ? "page" : undefined}>
                  {page.title}
                </a>
              </li>
            ))}
          </ul>
        </details>
      ))}
    </div>
  );
}

function PagerLink({ page, rel, label }: { page: PageLink | null; rel: "prev" | "next"; label: string }) {
  if (!page) return <span />;
  return (
    <a className={`docs-pager-${rel}`} href={pageUrl(page.slug)} rel={rel}>
      <span className="docs-pager-label">{label}</span>
      <span className="docs-pager-title">{page.title}</span>
    </a>
  );
}

export function Pager({ prev, next }: { prev: PageLink | null; next: PageLink | null }) {
  if (!prev && !next) return null;
  return (
    <div className="docs-pager" role="navigation" aria-label="Pagination">
      <PagerLink page={prev} rel="prev" label="Previous" />
      <PagerLink page={next} rel="next" label="Next" />
    </div>
  );
}

const FOOTER_LINKS = [
  ["GitHub", "https://github.com/7vignesh/fossel"],
  ["npm", "https://www.npmjs.com/package/fossel"],
  ["Changelog", "https://github.com/7vignesh/fossel/blob/main/CHANGELOG.md"],
  ["Issues", "https://github.com/7vignesh/fossel/issues"],
];

export function SiteFooter() {
  return (
    <footer>
      <div className="foot">
        <a href="/" className="brand" style={{ fontSize: "var(--text-base)" }}>
          <span className="brand-mark">Fo</span> Fossel
        </a>
        <div className="links">
          {FOOTER_LINKS.map(([label, href]) => (
            <a key={label} href={href} target="_blank" rel="noopener noreferrer">
              {label}
            </a>
          ))}
        </div>
        <span>MIT · © 2026 Vignesh Gopikrishnan</span>
      </div>
    </footer>
  );
}
