import type { ReactNode } from "react";

/** Deliberately empty: this root layout exists only to measure the framework. */
export default function FloorLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
