import type { ReactNode } from "react";
import { THEME_SCRIPT } from "../../lib/theme";
import "../../.generated/legacy/docs/docs.css";

// The same request the current site makes. Self-hosting the fonts is a later,
// separate change, so that it does not blur this comparison.
const FONTS =
  "https://fonts.googleapis.com/css2?family=Geist+Mono:wght@300..700&family=Instrument+Serif:ital@0;1&family=Geist:wght@300..700&display=swap";

export default function DocsLayout({ children }: { children: ReactNode }) {
  return (
    // The head script sets data-theme before React hydrates.
    <html lang="en" data-theme="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link href={FONTS} rel="stylesheet" />
      </head>
      <body className="grid-bg">{children}</body>
    </html>
  );
}
