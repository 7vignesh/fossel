import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Framework floor",
  robots: { index: false, follow: false },
};

/** No client components, CSS or content. Remove before production cutover. */
export default function FrameworkFloor() {
  return <h1>Framework floor</h1>;
}
