"use client";

import { useEffect } from "react";

const CHECK =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

/** Copy buttons live inside generated article HTML, so one listener serves them
 * all. If the clipboard is unavailable, the code is selected instead. */
export function CodeCopy() {
  useEffect(() => {
    async function onClick(event: MouseEvent) {
      const button = event.target instanceof Element ? event.target.closest(".code-copy") : null;
      const code = button?.closest(".code")?.querySelector("pre code");
      const label = button?.querySelector(".code-copy-label");
      const icon = button?.querySelector(".code-copy-icon");
      if (!code || !label || !icon || label.textContent !== "copy") return;

      const copyIcon = icon.innerHTML;
      try {
        await navigator.clipboard.writeText(code.textContent ?? "");
        label.textContent = "copied";
        icon.innerHTML = CHECK;
      } catch {
        getSelection()?.selectAllChildren(code);
        label.textContent = "selected";
      }
      setTimeout(() => {
        label.textContent = "copy";
        icon.innerHTML = copyIcon;
      }, 1600);
    }
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, []);

  return null;
}
