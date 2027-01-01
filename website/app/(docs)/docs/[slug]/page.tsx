import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CodeCopy } from "../../../../components/code-copy";
import { MenuButton } from "../../../../components/menu-button";
import { Pager, SiteFooter, Sidebar } from "../../../../components/docs-chrome";
import { ThemeToggle } from "../../../../components/theme-toggle";
import { pages } from "../../../../lib/content";

type Props = { params: Promise<{ slug: string }> };

export const dynamicParams = false;

export function generateStaticParams() {
  return pages.map(({ slug }) => ({ slug }));
}

async function findPage(params: Props["params"]) {
  const { slug } = await params;
  return pages.find((page) => page.slug === slug) ?? notFound();
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const page = await findPage(params);
  return { title: `${page.title} - Fossel docs`, description: page.description };
}

export default async function DocsPage({ params }: Props) {
  const page = await findPage(params);
  return (
    <>
      <nav aria-label="Site">
        <div className="nav-inner">
          <div className="docs-brandrow">
            <MenuButton />
            <a href="/" className="brand" aria-label="Fossel home">
              <span className="brand-mark">Fo</span> Fossel
            </a>
            <span className="docs-crumb">Docs</span>
          </div>
          <div className="nav-actions">
            <ThemeToggle />
            <a href="https://github.com/7vignesh/fossel" target="_blank" rel="noopener noreferrer" className="btn btn-ghost">
              GitHub
            </a>
          </div>
        </div>
      </nav>
      <div className="docs-shell">
        <aside id="docs-sidebar" className="docs-sidebar">
          <Sidebar current={page.slug} />
        </aside>
        <div className="docs-scrim" />
        <main className="docs-main">
          <article className="docs-article">
            <h1>{page.title}</h1>
            {/* display: contents keeps the wrapper out of layout. */}
            <div style={{ display: "contents" }} data-docs-body dangerouslySetInnerHTML={{ __html: page.html }} />
            <Pager prev={page.prev} next={page.next} />
          </article>
        </main>
      </div>
      <SiteFooter />
      <CodeCopy />
    </>
  );
}
