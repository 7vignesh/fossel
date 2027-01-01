"use client";

import { useEffect, useRef, useState } from "react";

/** Opens the docs sidebar as a drawer on small screens. The sidebar and its
 * backdrop are static markup; only the button needs state. */
export function MenuButton() {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    document.body.classList.toggle("docs-menu-open", open);
    if (!open) return;

    const close = () => setOpen(false);
    const onSidebarClick = (event: Event) => {
      if (event.target instanceof Element && event.target.closest("a")) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      close();
      button.current?.focus();
    };
    // Growing past the breakpoint must not leave the drawer state behind.
    const wide = matchMedia("(min-width: 901px)");
    const scrim = document.querySelector(".docs-scrim");
    const sidebar = document.getElementById("docs-sidebar");

    scrim?.addEventListener("click", close);
    sidebar?.addEventListener("click", onSidebarClick);
    document.addEventListener("keydown", onKeyDown);
    wide.addEventListener("change", close);
    return () => {
      scrim?.removeEventListener("click", close);
      sidebar?.removeEventListener("click", onSidebarClick);
      document.removeEventListener("keydown", onKeyDown);
      wide.removeEventListener("change", close);
    };
  }, [open]);

  return (
    <button
      ref={button}
      type="button"
      className="icon-btn docs-menu-btn"
      data-docs-menu=""
      aria-label="Toggle navigation"
      aria-expanded={open}
      aria-controls="docs-sidebar"
      onClick={() => setOpen(!open)}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M4 6h16M4 12h16M4 18h16" />
      </svg>
    </button>
  );
}
